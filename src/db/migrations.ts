import '../runtime.js';
import { createHash } from 'node:crypto';
import { SQLiteDatabase, Entity } from './index.js';
export interface Migration {
  id: string;
  up: (db: SQLiteDatabase) => void;
  down?: (db: SQLiteDatabase) => void;
  checksum?: string;
}
export interface MigrationStatus {
  id: string;
  applied: boolean;
  checksum: string;
}
function checksum(migration: Migration): string {
  return (
    migration.checksum ??
    createHash('sha256')
      .update(migration.up.toString())
      .update(migration.down?.toString() ?? '')
      .digest('hex')
  );
}
export class MigrationRunner {
  constructor(private readonly db: SQLiteDatabase) {
    db.execute('PRAGMA busy_timeout = 5000');
    db.execute(
      'CREATE TABLE IF NOT EXISTS _lenjs_migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL)',
    );
  }
  private ordered(migrations: readonly Migration[]): Migration[] {
    const ids = new Set<string>();
    for (const migration of migrations) {
      if (!/^[A-Za-z0-9_-]+$/.test(migration.id) || ids.has(migration.id))
        throw new Error('Invalid or duplicate migration id');
      ids.add(migration.id);
      for (const callback of [migration.up, migration.down].filter(Boolean))
        if (callback!.constructor.name === 'AsyncFunction')
          throw new Error('SQLite migrations must be synchronous');
    }
    return [...migrations].sort((a, b) => a.id.localeCompare(b.id));
  }
  status(migrations: readonly Migration[]): MigrationStatus[] {
    const ordered = this.ordered(migrations),
      applied = new Map(
        this.db
          .statement('SELECT id, checksum FROM _lenjs_migrations ORDER BY id')
          .all()
          .map((row) => [String(row.id), String(row.checksum)]),
      );
    for (const key of applied.keys())
      if (!ordered.some((migration) => migration.id === key))
        throw new Error(`Applied migration is missing: ${key}`);
    return ordered.map((migration) => {
      const digest = checksum(migration);
      if (applied.has(migration.id) && applied.get(migration.id) !== digest)
        throw new Error(`Migration checksum changed: ${migration.id}`);
      return {
        id: migration.id,
        applied: applied.has(migration.id),
        checksum: digest,
      };
    });
  }
  apply(migrations: readonly Migration[]): string[] {
    return this.db.transaction(() => {
      this.db
        .statement('UPDATE _lenjs_migrations SET checksum=checksum WHERE 0')
        .run();
      const ordered = this.ordered(migrations),
        status = this.status(ordered);
      const appliedIds = status
        .filter((row) => row.applied)
        .map((row) => row.id);
      if (
        status.some(
          (row) => !row.applied && appliedIds.some((id) => id > row.id),
        )
      )
        throw new Error('A new migration sorts before an applied migration');
      const applied: string[] = [];
      for (const migration of ordered.filter(
        (migration) => !appliedIds.includes(migration.id),
      )) {
        const result: unknown = migration.up(this.db);
        if (result && typeof result === 'object' && 'then' in result)
          throw new Error('Migration returned a promise');
        this.db
          .statement('INSERT INTO _lenjs_migrations VALUES (?, ?, ?)')
          .run(migration.id, checksum(migration), new Date().toISOString());
        applied.push(migration.id);
      }
      return applied;
    });
  }
  rollback(migrations: readonly Migration[], steps = 1): string[] {
    if (!Number.isSafeInteger(steps) || steps < 1)
      throw new RangeError('steps must be positive');
    return this.db.transaction(() => {
      this.db
        .statement('UPDATE _lenjs_migrations SET checksum=checksum WHERE 0')
        .run();
      const applied = new Set(
        this.status(migrations)
          .filter((row) => row.applied)
          .map((row) => row.id),
      );
      const selected = this.ordered(migrations)
        .filter((migration) => applied.has(migration.id))
        .reverse()
        .slice(0, steps);
      for (const migration of selected)
        if (!migration.down)
          throw new Error(`Migration cannot be reversed: ${migration.id}`);
      for (const migration of selected) {
        const result: unknown = migration.down!(this.db);
        if (result && typeof result === 'object' && 'then' in result)
          throw new Error('Migration returned a promise');
        this.db
          .statement('DELETE FROM _lenjs_migrations WHERE id = ?')
          .run(migration.id);
      }
      return selected.map((migration) => migration.id);
    });
  }
}
export interface SchemaTable {
  sql: string;
  columns: {
    name: string;
    type: string;
    notnull: number;
    dflt_value: string | null;
    pk: number;
  }[];
  foreignKeys: unknown[];
}
export interface SchemaSnapshot {
  tables: Record<string, SchemaTable>;
  indexes: Record<string, string>;
}
export function databaseSnapshot(db: SQLiteDatabase): SchemaSnapshot {
  const tables: Record<string, SchemaTable> = {},
    indexes: Record<string, string> = {};
  for (const row of db
    .statement(
      "SELECT type,name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_lenjs_*' AND sql IS NOT NULL ORDER BY name",
    )
    .all()) {
    const name = String(row.name);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new Error('Unsupported schema identifier');
    if (row.type === 'table')
      Object.defineProperty(tables, name, {
        value: {
          sql: String(row.sql),
          columns: db
            .statement(`PRAGMA table_info("${name}")`)
            .all()
            .map(({ name, type, notnull, dflt_value, pk }) => ({
              name,
              type,
              notnull,
              dflt_value,
              pk,
            })),
          foreignKeys: db.statement(`PRAGMA foreign_key_list("${name}")`).all(),
        },
        enumerable: true,
      });
    if (row.type === 'index')
      Object.defineProperty(indexes, name, {
        value: String(row.sql),
        enumerable: true,
      });
  }
  return { tables, indexes };
}
export function modelSnapshot(
  entities: readonly (typeof Entity)[],
  namespace = '',
): SchemaSnapshot {
  const db = new SQLiteDatabase(':memory:', { namespace });
  try {
    db.createTables(entities);
    return databaseSnapshot(db);
  } finally {
    db.close();
  }
}
/** Automatic generation is deliberately additive. Renames, drops and constraint changes need an explicit migration. */
export function diffSchema(
  previous: SchemaSnapshot,
  next: SchemaSnapshot,
): { up: string[]; down: string[] } {
  const up: string[] = [],
    down: string[] = [];
  for (const name of Object.keys(previous.tables))
    if (!Object.hasOwn(next.tables, name))
      throw new Error(`Table removal requires an explicit migration: ${name}`);
  const pending = Object.entries(next.tables),
    ordered: typeof pending = [];
  while (pending.length) {
    const index = pending.findIndex(([name, table]) =>
      table.foreignKeys.every((fk) => {
        const target = String((fk as { table: string }).table);
        return target === name || !pending.some(([other]) => other === target);
      }),
    );
    if (index < 0)
      throw new Error('Cyclic foreign keys require an explicit migration');
    ordered.push(...pending.splice(index, 1));
  }
  for (const [name, table] of ordered) {
    const old = previous.tables[name];
    if (!old) {
      up.push(table.sql);
      down.unshift(`DROP TABLE "${name}"`);
      continue;
    }
    if (JSON.stringify(old.foreignKeys) !== JSON.stringify(table.foreignKeys))
      throw new Error(
        `Foreign-key changes require an explicit migration: ${name}`,
      );
    for (const oldColumn of old.columns) {
      const desired = table.columns.find(
        (column) => column.name === oldColumn.name,
      );
      if (!desired || JSON.stringify(desired) !== JSON.stringify(oldColumn))
        throw new Error(
          `Column changes require an explicit migration: ${name}.${oldColumn.name}`,
        );
    }
    for (const column of table.columns.filter(
      (column) =>
        !old.columns.some((oldColumn) => oldColumn.name === column.name),
    )) {
      if (column.notnull && column.dflt_value === null)
        throw new Error(
          `Required new column needs a default or explicit migration: ${name}.${column.name}`,
        );
      const declaration = table.sql.match(
        new RegExp(`"${column.name}"[^,)]*`),
      )?.[0];
      if (
        !declaration ||
        /PRIMARY KEY|REFERENCES|UNIQUE|CHECK/i.test(declaration)
      )
        throw new Error(
          'Complex column additions require an explicit migration',
        );
      up.push(`ALTER TABLE "${name}" ADD COLUMN ${declaration}`);
      down.unshift(`ALTER TABLE "${name}" DROP COLUMN "${column.name}"`);
    }
    // Rebuilding a table to change a constraint must never happen silently.
    if (old.columns.length === table.columns.length && old.sql !== table.sql)
      throw new Error(
        `Constraint changes require an explicit migration: ${name}`,
      );
  }
  for (const [name, sql] of Object.entries(next.indexes)) {
    if (Object.hasOwn(previous.indexes, name) && previous.indexes[name] !== sql)
      throw new Error(`Index changes require an explicit migration: ${name}`);
    if (!Object.hasOwn(previous.indexes, name)) {
      up.push(sql);
      down.unshift(`DROP INDEX "${name}"`);
    }
  }
  for (const name of Object.keys(previous.indexes))
    if (!Object.hasOwn(next.indexes, name))
      throw new Error(`Index removal requires an explicit migration: ${name}`);
  return { up, down };
}
