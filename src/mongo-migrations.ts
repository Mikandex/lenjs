import './runtime.js';
import { createHash, randomUUID } from 'node:crypto';
import type { MongoDatabase } from './mongodb.js';
import type { MigrationStatus } from './db/migrations.js';
export interface MongoMigration {
  id: string;
  up: (db: MongoDatabase) => unknown | Promise<unknown>;
  down?: (db: MongoDatabase) => unknown | Promise<unknown>;
  checksum?: string;
}
type History = { _id: string; checksum: string; appliedAt: Date };
type Lock = { _id: string; owner: string; expires: Date };
const digest = (migration: MongoMigration) =>
  migration.checksum ??
  createHash('sha256')
    .update(migration.up.toString())
    .update(migration.down?.toString() ?? '')
    .digest('hex');
/** Mongo schema/index migrations are serialized by a renewable lease, and are not transactional DDL. */
export class MongoMigrationRunner {
  constructor(private readonly db: MongoDatabase) {}
  private ordered(migrations: readonly MongoMigration[]) {
    const ids = new Set<string>();
    for (const migration of migrations) {
      if (!/^[A-Za-z0-9_-]+$/.test(migration.id) || ids.has(migration.id))
        throw new Error('Invalid or duplicate migration id');
      ids.add(migration.id);
    }
    return [...migrations].sort((a, b) => a.id.localeCompare(b.id));
  }
  async status(
    migrations: readonly MongoMigration[],
  ): Promise<MigrationStatus[]> {
    const history = await this.db.collection<History>('_lenjs_migrations'),
      applied = new Map(
        (await history.find({}).toArray()).map((row) => [
          row._id,
          row.checksum,
        ]),
      ),
      ordered = this.ordered(migrations);
    for (const id of applied.keys())
      if (!ordered.some((migration) => migration.id === id))
        throw new Error(`Applied migration is missing: ${id}`);
    return ordered.map((migration) => {
      const checksum = digest(migration);
      if (applied.has(migration.id) && applied.get(migration.id) !== checksum)
        throw new Error(`Migration checksum changed: ${migration.id}`);
      return { id: migration.id, checksum, applied: applied.has(migration.id) };
    });
  }
  private async locked<T>(
    callback: (check: () => void) => Promise<T>,
  ): Promise<T> {
    const locks = await this.db.collection<Lock>('_lenjs_migration_locks'),
      owner = randomUUID(),
      now = new Date();
    try {
      await locks.updateOne(
        { _id: 'schema', expires: { $lte: now } },
        { $set: { owner, expires: new Date(Date.now() + 60000) } },
        { upsert: true },
      );
    } catch (error) {
      if ((error as { code?: number }).code === 11000)
        throw new Error('Another migration holds the lock');
      throw error;
    }
    let lost = false;
    const timer = setInterval(() => {
      void locks
        .updateOne(
          { _id: 'schema', owner },
          { $set: { expires: new Date(Date.now() + 60000) } },
        )
        .then((result) => {
          if (!result.matchedCount) lost = true;
        })
        .catch(() => {
          lost = true;
        });
    }, 15000);
    timer.unref();
    try {
      return await callback(() => {
        if (lost)
          throw new Error(
            'Migration lock was lost; inspect migration status before retrying',
          );
      });
    } finally {
      clearInterval(timer);
      await locks.deleteOne({ _id: 'schema', owner });
    }
  }
  async apply(migrations: readonly MongoMigration[]): Promise<string[]> {
    return this.locked(async (check) => {
      const status = await this.status(migrations),
        applied = status.filter((row) => row.applied).map((row) => row.id);
      if (
        status.some((row) => !row.applied && applied.some((id) => id > row.id))
      )
        throw new Error('Migration sorts before applied history');
      const completed: string[] = [],
        history = await this.db.collection<History>('_lenjs_migrations');
      for (const migration of this.ordered(migrations).filter(
        (migration) => !applied.includes(migration.id),
      )) {
        check();
        await migration.up(this.db);
        check();
        await history.insertOne({
          _id: migration.id,
          checksum: digest(migration),
          appliedAt: new Date(),
        });
        completed.push(migration.id);
      }
      return completed;
    });
  }
  async rollback(
    migrations: readonly MongoMigration[],
    steps = 1,
  ): Promise<string[]> {
    if (!Number.isSafeInteger(steps) || steps < 1)
      throw new Error('Invalid rollback count');
    return this.locked(async (check) => {
      const applied = new Set(
          (await this.status(migrations))
            .filter((row) => row.applied)
            .map((row) => row.id),
        ),
        selected = this.ordered(migrations)
          .filter((migration) => applied.has(migration.id))
          .reverse()
          .slice(0, steps);
      for (const migration of selected)
        if (!migration.down)
          throw new Error(`Migration cannot be reversed: ${migration.id}`);
      const history = await this.db.collection<History>('_lenjs_migrations');
      for (const migration of selected) {
        check();
        await migration.down!(this.db);
        check();
        await history.deleteOne({ _id: migration.id });
      }
      return selected.map((migration) => migration.id);
    });
  }
}
