import '../runtime.js';
import { createHash } from 'node:crypto';
import type { AsyncDatabase } from './async.js';
import type { MigrationStatus } from './migrations.js';
export interface AsyncMigration {
  id: string;
  up: (db: AsyncDatabase) => unknown | Promise<unknown>;
  down?: (db: AsyncDatabase) => unknown | Promise<unknown>;
  checksum?: string;
}
const digest = (migration: AsyncMigration) =>
  migration.checksum ??
  createHash('sha256')
    .update(migration.up.toString())
    .update(migration.down?.toString() ?? '')
    .digest('hex');
export class AsyncMigrationRunner {
  constructor(private readonly db: AsyncDatabase) {}
  private async init() {
    await this.db.execute(
      'CREATE TABLE IF NOT EXISTS _lenjs_migrations (id VARCHAR(255) PRIMARY KEY,checksum VARCHAR(64) NOT NULL,applied_at VARCHAR(40) NOT NULL)',
    );
  }
  private ordered(migrations: readonly AsyncMigration[]): AsyncMigration[] {
    const ids = new Set<string>();
    for (const migration of migrations) {
      if (!/^[A-Za-z0-9_-]+$/.test(migration.id) || ids.has(migration.id))
        throw new Error('Invalid or duplicate migration id');
      ids.add(migration.id);
    }
    return [...migrations].sort((a, b) => a.id.localeCompare(b.id));
  }
  async status(
    migrations: readonly AsyncMigration[],
  ): Promise<MigrationStatus[]> {
    await this.init();
    const ordered = this.ordered(migrations),
      rows = (
        await this.db.execute(
          'SELECT id,checksum FROM _lenjs_migrations ORDER BY id',
        )
      ).rows,
      applied = new Map(
        rows.map((row) => [String(row.id), String(row.checksum)]),
      );
    for (const id of applied.keys())
      if (!ordered.some((migration) => migration.id === id))
        throw new Error(`Applied migration is missing: ${id}`);
    return ordered.map((migration) => {
      const checksum = digest(migration);
      if (applied.has(migration.id) && applied.get(migration.id) !== checksum)
        throw new Error(`Migration checksum changed: ${migration.id}`);
      return { id: migration.id, applied: applied.has(migration.id), checksum };
    });
  }
  private async locked<T>(callback: () => Promise<T>): Promise<T> {
    await this.init();
    if (this.db.dialect === 'mysql')
      return this.db.withConnection(async () => {
        const parsed = new URL(this.db.url),
          name =
            'lenjs:' +
            createHash('sha256')
              .update(
                parsed.hostname +
                  parsed.port +
                  parsed.pathname +
                  this.db.namespace,
              )
              .digest('hex')
              .slice(0, 48);
        const row = (
          await this.db.execute('SELECT GET_LOCK(?, 5) AS acquired', [name])
        ).rows[0];
        if (Number(row?.acquired) !== 1)
          throw new Error('Could not acquire migration lock');
        try {
          return await callback();
        } finally {
          await this.db.execute('SELECT RELEASE_LOCK(?)', [name]);
        }
      });
    return this.db.transaction(async () => {
      if (this.db.dialect === 'postgresql')
        await this.db.execute('SELECT pg_advisory_xact_lock(?)', [
          Number.parseInt(
            createHash('sha256')
              .update(this.db.namespace || 'lenjs')
              .digest('hex')
              .slice(0, 7),
            16,
          ),
        ]);
      return callback();
    });
  }
  async apply(migrations: readonly AsyncMigration[]): Promise<string[]> {
    return this.locked(async () => {
      const status = await this.status(migrations),
        applied = status.filter((row) => row.applied).map((row) => row.id);
      if (
        status.some((row) => !row.applied && applied.some((id) => id > row.id))
      )
        throw new Error('A migration sorts before an applied migration');
      const completed: string[] = [];
      for (const migration of this.ordered(migrations).filter(
        (migration) => !applied.includes(migration.id),
      )) {
        await migration.up(this.db);
        await this.db.execute(
          'INSERT INTO _lenjs_migrations (id,checksum,applied_at) VALUES (?,?,?)',
          [migration.id, digest(migration), new Date().toISOString()],
        );
        completed.push(migration.id);
      }
      return completed;
    });
  }
  async rollback(
    migrations: readonly AsyncMigration[],
    steps = 1,
  ): Promise<string[]> {
    if (!Number.isSafeInteger(steps) || steps < 1)
      throw new Error('Invalid rollback count');
    return this.locked(async () => {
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
      for (const migration of selected) {
        await migration.down!(this.db);
        await this.db.execute('DELETE FROM _lenjs_migrations WHERE id=?', [
          migration.id,
        ]);
      }
      return selected.map((migration) => migration.id);
    });
  }
}
