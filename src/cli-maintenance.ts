import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, rename, lstat, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { loadSettings } from './settings.js';
import { SQLiteDatabase, quote } from './db/index.js';
import type { Entity } from './db/index.js';
import { AsyncDatabase } from './db/async.js';
import {
  databaseSnapshot,
  modelSnapshot,
  diffSchema,
  MigrationRunner,
} from './db/migrations.js';
import type { SchemaSnapshot } from './db/migrations.js';

type ObjectInfo = { name: string; type: 'table' | 'view' };
function namespace() {
  const value = loadSettings().projectName;
  if (!value || !/^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(value))
    throw new Error(
      'Set projectName to a short project identifier before maintenance commands',
    );
  return value.replace(/-/g, '_');
}
function owned(name: string, ns: string) {
  return name.startsWith(ns + '_') || name.startsWith('_lenjs_' + ns + '_');
}
function history(name: string, ns: string) {
  return name === `_lenjs_${ns}_migrations`;
}
async function assertMigrationDirectory() {
  if (
    existsSync('migrations') &&
    (!(await lstat('migrations')).isDirectory() ||
      (await lstat('migrations')).isSymbolicLink())
  )
    throw new Error('migrations must be a real project directory');
}
async function archive() {
  await assertMigrationDirectory();
  if (
    existsSync('.lenjs-backups') &&
    (await lstat('.lenjs-backups')).isSymbolicLink()
  )
    throw new Error('.lenjs-backups must not be a symbolic link');
  const directory = resolve(
    '.lenjs-backups',
    new Date().toISOString().replace(/\D/g, '') +
      '_' +
      randomBytes(4).toString('hex'),
  );
  await mkdir(directory, { recursive: true });
  if (existsSync('migrations'))
    await rename('migrations', resolve(directory, 'migrations'));
  await mkdir('migrations');
  return directory;
}
async function confirm(args: string[], message: string) {
  if (args.includes('--yes')) return true;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^(y|yes)$/i.test(
      (await rl.question(message + '\nContinue? [y/N] ')).trim(),
    );
  } finally {
    rl.close();
  }
}
async function openSQL() {
  const settings = loadSettings(),
    ns = namespace(),
    url = settings.databaseUrl ?? './data/app.sqlite';
  if (url === ':memory:')
    throw new Error('Maintenance requires a persistent database');
  if (/^(postgres(?:ql)?|mysql):/.test(url))
    return new AsyncDatabase(url, { namespace: ns });
  if (/^[a-z]+:\/\//i.test(url) && !url.startsWith('sqlite:///'))
    throw new Error('Unsupported SQL database URL');
  const path = resolve(url.startsWith('sqlite:///') ? url.slice(10) : url);
  await mkdir(dirname(path), { recursive: true });
  return new SQLiteDatabase(path, { namespace: ns });
}
async function objects(
  db: SQLiteDatabase | AsyncDatabase,
  ns: string,
): Promise<ObjectInfo[]> {
  let rows: Record<string, unknown>[];
  if (db instanceof SQLiteDatabase)
    rows = db
      .statement(
        "SELECT name,type FROM sqlite_master WHERE type IN ('table','view') AND name NOT GLOB 'sqlite_*'",
      )
      .all();
  else if (db.dialect === 'postgresql')
    rows = (
      await db.execute(
        "SELECT table_name AS name,CASE WHEN table_type='VIEW' THEN 'view' ELSE 'table' END AS type FROM information_schema.tables WHERE table_schema=current_schema() AND table_type IN ('BASE TABLE','VIEW')",
      )
    ).rows;
  else
    rows = (
      await db.execute(
        "SELECT table_name AS name,CASE WHEN table_type='VIEW' THEN 'view' ELSE 'table' END AS type FROM information_schema.tables WHERE table_schema=DATABASE() AND table_type IN ('BASE TABLE','VIEW')",
      )
    ).rows;
  return rows
    .map((row) => ({
      name: String(row.name),
      type: row.type === 'view' ? ('view' as const) : ('table' as const),
    }))
    .filter((row) => owned(row.name, ns));
}
function scoped(snapshot: SchemaSnapshot, ns: string): SchemaSnapshot {
  const tables = Object.fromEntries(
      Object.entries(snapshot.tables).filter(([name]) => owned(name, ns)),
    ),
    indexes = Object.fromEntries(
      Object.entries(snapshot.indexes).filter(([, sql]) =>
        Object.keys(tables).some((name) => sql.includes(' ON ' + quote(name))),
      ),
    );
  return { tables, indexes };
}
/** Extract a column declaration without splitting defaults or CHECK expressions at their commas. */
function declaration(sql: string, name: string) {
  const body = sql.slice(sql.indexOf('(') + 1, sql.lastIndexOf(')'));
  let start = 0,
    depth = 0,
    quoted = '';
  const parts: string[] = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (quoted) {
      if (ch === quoted) {
        if (body[i + 1] === quoted) i++;
        else quoted = '';
      }
    } else if (ch === "'" || ch === '"') quoted = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth--;
    else if (ch === ',' && !depth) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  const value = parts.find((part) => part.startsWith(quote(name) + ' '));
  if (!value) throw new Error(`Cannot read schema declaration for ${name}`);
  return value;
}
function normalize(sql: string) {
  return sql
    .split(/('(?:[^']|'')*')/g)
    .map((part, index) => (index % 2 ? part : part.replace(/\s+/g, ' ')))
    .join('')
    .trim();
}
function repairPlan(
  current: SchemaSnapshot,
  desired: SchemaSnapshot,
): string[] {
  const full = diffSchema({ tables: {}, indexes: {} }, desired).up,
    up: string[] = [];
  for (const sql of full) {
    const table = Object.entries(desired.tables).find(
      ([, value]) => value.sql === sql,
    );
    if (table && !current.tables[table[0]]) up.push(sql);
  }
  for (const [name, table] of Object.entries(desired.tables)) {
    const old = current.tables[name];
    if (!old) continue;
    for (const column of table.columns) {
      const previous = old.columns.find((item) => item.name === column.name);
      if (previous) {
        if (
          normalize(declaration(old.sql, column.name)) !==
          normalize(declaration(table.sql, column.name))
        )
          throw new Error(
            `Repair preserves existing constraints; resolve incompatible column explicitly: ${name}.${column.name}`,
          );
      } else {
        const sql = declaration(table.sql, column.name);
        if (
          column.pk ||
          (column.notnull && column.dflt_value === null) ||
          /\bREFERENCES\b|\bUNIQUE\b|\bCHECK\b/i.test(sql)
        )
          throw new Error(
            `Column needs an explicit data-preserving migration: ${name}.${column.name}`,
          );
        up.push(`ALTER TABLE ${quote(name)} ADD COLUMN ${sql}`);
      }
    }
  }
  for (const [name, sql] of Object.entries(desired.indexes)) {
    if (
      current.indexes[name] &&
      normalize(current.indexes[name]!) !== normalize(sql)
    )
      throw new Error(`Repair cannot replace an existing index: ${name}`);
    if (!current.indexes[name]) up.push(sql);
  }
  return up;
}
async function repair(
  db: SQLiteDatabase | AsyncDatabase,
  args: string[],
  ns: string,
) {
  if (!(db instanceof SQLiteDatabase))
    throw new Error(
      'Data-preserving history repair currently supports SQLite; PostgreSQL/MySQL require an explicit reviewed migration',
    );
  await assertMigrationDirectory();
  const module = await import(
    pathToFileURL(
      resolve(existsSync('app/models.ts') ? 'app/models.ts' : 'app/models.js'),
    ).href
  );
  if (!Array.isArray(module.entities))
    throw new Error('Export entities from app/models.js or app/models.ts');
  const desired = modelSnapshot(module.entities as (typeof Entity)[], ns),
    current = scoped(databaseSnapshot(db), ns),
    plan = repairPlan(current, desired);
  if (args.includes('--dry-run')) {
    console.log(
      JSON.stringify({ changes: plan, preservesData: true }, null, 2),
    );
    return;
  }
  // Preflight the complete plan under a savepoint before replacing revision files.
  db.transaction(() => {
    for (const sql of plan) db.execute(sql);
    throw preview;
  });
}
const preview = new Error('repair preview');
export async function maintenanceCommand(
  command: string,
  args: string[],
): Promise<boolean> {
  if (
    ![
      'repair',
      'repair-migrations',
      'clear_migrations',
      'delete_migrations',
    ].includes(command)
  )
    return false;
  const settings = loadSettings(),
    ns = namespace();
  const mongo =
    settings.databaseType === 'mongodb' ||
    /^mongodb/.test(settings.databaseUrl ?? '');
  if (mongo) {
    if (command !== 'delete_migrations')
      throw new Error('repair-migrations and clear_migrations are SQL-only');
    const { MongoDatabase } = await import('./mongodb.js');
    const db = new MongoDatabase(
      settings.databaseUrl ?? 'mongodb://127.0.0.1:27017',
      settings.mongoDatabase ?? 'lenjs',
      ns,
    );
    try {
      const names = await db.collectionNames();
      if (
        !(await confirm(
          args,
          `Delete ALL ${names.length} collections and data owned by project ${ns}, and remove local migration files?\n${names.map((name) => '  - ' + ns + '_' + name).join('\n')}\nThis cannot be undone.`,
        ))
      ) {
        console.log('Cancelled; no data or migrations changed');
        return true;
      }
      await assertMigrationDirectory();
      for (const name of names) await db.dropCollection(name);
      await db.resetProjectCounters();
      const backup = await archive();
      console.log(
        JSON.stringify({ deletedCollections: names, revisionBackup: backup }),
      );
    } finally {
      await db.close();
    }
    return true;
  }
  const db = await openSQL();
  try {
    const list = await objects(db, ns);
    if (command === 'repair' || command === 'repair-migrations') {
      await repairSQLite(db, args, ns);
      return true;
    }
    if (command === 'clear_migrations') {
      if (list.some((item) => item.type === 'table' && !history(item.name, ns)))
        throw new Error(
          'Application tables exist; use repair-migrations to preserve data, or delete_migrations for a destructive reset',
        );
      await assertMigrationDirectory();
      if (db instanceof SQLiteDatabase)
        db.transaction(() =>
          db.execute('DROP TABLE IF EXISTS _lenjs_migrations'),
        );
      else await db.execute('DROP TABLE IF EXISTS _lenjs_migrations');
      const backup = await archive();
      console.log(JSON.stringify({ cleared: true, revisionBackup: backup }));
      return true;
    }
    if (
      !(await confirm(
        args,
        `Delete ALL ${list.length} tables/views and ALL DATA owned by project ${ns}, and remove local migration files?\n${list.map((item) => '  - ' + item.name).join('\n')}\nThis cannot be undone.`,
      ))
    ) {
      console.log('Cancelled; no data or migrations changed');
      return true;
    }
    await assertMigrationDirectory();
    if (db instanceof SQLiteDatabase) {
      const other = db
        .statement(
          "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'",
        )
        .all()
        .filter((row) => !owned(String(row.name), ns));
      for (const row of other) {
        const keys = db
          .statement(`PRAGMA foreign_key_list(${quote(String(row.name))})`)
          .all();
        if (keys.some((key) => owned(String(key.table), ns)))
          throw new Error(
            'Another project references this project; reset refused to protect its data',
          );
      }
      db.execute('PRAGMA foreign_keys=OFF');
      try {
        db.transaction(() => {
          for (const item of [...list].sort((a, b) =>
            a.type === 'view' ? -1 : b.type === 'view' ? 1 : 0,
          ))
            db.execute(
              `DROP ${item.type === 'view' ? 'VIEW' : 'TABLE'} ${quote(item.name)}`,
            );
        });
      } finally {
        db.execute('PRAGMA foreign_keys=ON');
      }
    } else {
      if (db.dialect === 'mysql') {
        const references = (
          await db.execute(
            'SELECT TABLE_NAME AS source, REFERENCED_TABLE_NAME AS target FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IS NOT NULL',
          )
        ).rows;
        if (
          references.some(
            (row) =>
              !owned(String(row.source), ns) && owned(String(row.target), ns),
          )
        )
          throw new Error(
            'Another project references this project; reset refused to protect its data',
          );
      }
      const drop = async () => {
        if (db.dialect === 'mysql')
          await db.execute('SET FOREIGN_KEY_CHECKS=0');
        try {
          for (const type of ['view', 'table'] as const) {
            const names = list
              .filter((item) => item.type === type)
              .map((item) => quote(item.name));
            if (names.length)
              await db.execute(
                `DROP ${type === 'view' ? 'VIEW' : 'TABLE'} ${names.join(',')}`,
              );
          }
        } finally {
          if (db.dialect === 'mysql')
            await db.execute('SET FOREIGN_KEY_CHECKS=1');
        }
      };
      if (db.dialect === 'mysql') await db.withConnection(drop);
      else await db.transaction(drop);
    }
    const backup = await archive();
    console.log(
      JSON.stringify({
        deleted: list.map((item) => item.name),
        revisionBackup: backup,
      }),
    );
    return true;
  } finally {
    await db.close();
  }
}
async function repairSQLite(
  db: SQLiteDatabase | AsyncDatabase,
  args: string[],
  ns: string,
) {
  // Full preflight happens before any revision files or database history change.
  try {
    await repair(db, args, ns);
  } catch (error) {
    if (error !== preview) throw error;
  }
  if (args.includes('--dry-run')) return;
  if (!(db instanceof SQLiteDatabase)) throw new Error('SQLite required');
  const module = await import(
      pathToFileURL(
        resolve(
          existsSync('app/models.ts') ? 'app/models.ts' : 'app/models.js',
        ),
      ).href
    ),
    desired = modelSnapshot(module.entities, ns),
    current = scoped(databaseSnapshot(db), ns),
    plan = repairPlan(current, desired),
    backup = await archive(),
    id = new Date().toISOString().replace(/\D/g, '') + '_repair';
  try {
    db.transaction(() => {
      for (const sql of plan) db.execute(sql);
      const live = scoped(databaseSnapshot(db), ns),
        create = diffSchema({ tables: {}, indexes: {} }, live).up.map((sql) =>
          sql
            .replace(/^CREATE TABLE /, 'CREATE TABLE IF NOT EXISTS ')
            .replace(
              /^CREATE (UNIQUE )?INDEX /,
              (_match, unique) => `CREATE ${unique ?? ''}INDEX IF NOT EXISTS `,
            ),
        );
      const source = `export const id=${JSON.stringify(id)};\nexport function up(db){\n${create.map((sql) => `db.execute(${JSON.stringify(sql)});`).join('\n')}\n}\nexport function down(){throw new Error('Repair baseline cannot be rolled back destructively');}\n`;
      db.execute('DROP TABLE IF EXISTS _lenjs_migrations');
      const runner = new MigrationRunner(db);
      runner.apply([
        {
          id,
          checksum: createHash('sha256').update(source).digest('hex'),
          up: () => {},
        },
      ]);
      writeFileSync(resolve('migrations', id + '.mjs'), source, { flag: 'wx' });
      writeFileSync(
        'migrations/schema.snapshot.json',
        JSON.stringify(desired, null, 2) + '\n',
        { flag: 'wx' },
      );
    });
    console.log(
      JSON.stringify({
        repaired: true,
        preservesData: true,
        revisionBackup: backup,
      }),
    );
  } catch (error) {
    await rm('migrations', { recursive: true, force: true });
    if (existsSync(resolve(backup, 'migrations')))
      await rename(resolve(backup, 'migrations'), 'migrations');
    else await mkdir('migrations');
    throw new Error(
      'Repair failed; original revisions and database history preserved',
      { cause: error },
    );
  }
}
