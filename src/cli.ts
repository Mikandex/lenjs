#!/usr/bin/env node
import './runtime.js';
import { mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { loadSettings, DEFAULT_PORT } from './settings.js';
import { SQLiteDatabase } from './db/index.js';
import { AsyncDatabase } from './db/async.js';
import { AsyncMigrationRunner } from './db/async-migrations.js';
import type { AsyncMigration } from './db/async-migrations.js';
import {
  MigrationRunner,
  databaseSnapshot,
  modelSnapshot,
  diffSchema,
} from './db/migrations.js';
import type { Migration, SchemaSnapshot } from './db/migrations.js';
const frameworkRoot = fileURLToPath(new URL('../', import.meta.url));
const frameworkPackage = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { name: string; version: string; engines: { node: string } };
function help() {
  console.log(
    'LenJS\n  lenapijs startproject NAME [--typescript] [--local]\n  lenapijs run [--app main.js] [--port 3009] [--host 127.0.0.1] [--no-reload]\n  lenapijs migration [--message NAME] [--dry-run]\n  lenapijs migrate\n  lenapijs repair-migrations [--dry-run]\n  lenapijs clear_migrations\n  lenapijs delete_migrations [--yes]\n  lenapijs migration status|rollback [--steps 1]\n  lenapijs worker [--once]\n  lenapijs createsuperuser --username NAME --password-stdin\n  lenapijs apikey --username NAME\n  lenapijs repair-settings\n  lenapijs generate_test\n  lenapijs run_test --cases cases.json [--output results.csv]',
  );
}
function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--'))
    throw new Error(`Missing value for ${name}`);
  return value;
}
async function imported(path: string) {
  return import(pathToFileURL(resolve(path)).href);
}
function databasePath(): string {
  const value = loadSettings().databaseUrl ?? './data/app.sqlite';
  if (value === ':memory:')
    throw new Error('CLI commands require a persistent database');
  if (/^[a-z]+:\/\//i.test(value)) {
    if (!value.startsWith('sqlite:///'))
      throw new Error('This adapter currently supports SQLite only');
    return resolve(value.slice('sqlite:///'.length));
  }
  return resolve(value);
}
async function database(): Promise<SQLiteDatabase | AsyncDatabase> {
  const settings = loadSettings();
  if (/^(postgres(?:ql)?|mysql):/.test(settings.databaseUrl ?? ''))
    return new AsyncDatabase(settings.databaseUrl!, {
      namespace: settings.projectName ?? '',
    });
  const path = databasePath();
  await mkdir(dirname(path), { recursive: true });
  return new SQLiteDatabase(path, {
    namespace: loadSettings().projectName ?? '',
  });
}
async function migrations(): Promise<Migration[]> {
  if (!existsSync('migrations')) return [];
  const names = (await readdir('migrations'))
    .filter((name) => /^\d.*\.(mjs|js|ts)$/.test(name))
    .sort();
  return Promise.all(
    names.map(async (name) => {
      const path = resolve('migrations', name),
        module = await imported(path);
      if (typeof module.up !== 'function')
        throw new Error(`Missing up() in ${name}`);
      return {
        id: module.id ?? name.replace(/\.(mjs|js|ts)$/, ''),
        up: module.up,
        ...(module.down ? { down: module.down } : {}),
        checksum: createHash('sha256')
          .update(await readFile(path))
          .digest('hex'),
      };
    }),
  );
}
async function scaffold(
  name: string,
  typescript: boolean,
  local = false,
): Promise<void> {
  if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(name))
    throw new Error('Project name must be a simple directory name');
  const root = resolve(name);
  if (existsSync(root)) throw new Error('Project directory already exists');
  await mkdir(resolve(root, 'app'), { recursive: true });
  await mkdir(resolve(root, 'migrations'));
  await mkdir(resolve(root, 'tests'));
  const extension = typescript ? 'ts' : 'js';
  const files: Record<string, string> = {
    '.env': `LENJS_SECRET_KEY=${randomBytes(48).toString('base64url')}\n`,
    '.env.example': 'LENJS_SECRET_KEY=replace-with-at-least-32-random-bytes\n',
    [`app/admin.${extension}`]: `import { Student } from './models.${extension}';\nexport function registerAdmin(admin${typescript ? ": import('lenapijs/admin').AdminSite" : ''}, database${typescript ? ": import('lenapijs/async-db').AsyncDatabase | import('lenapijs/mongodb').MongoDatabase" : ''}) {\n  admin.register(Student, database, { fields: ['name', 'age'] });\n}\n`,
    'package.json':
      JSON.stringify(
        {
          name: name.toLowerCase(),
          version: '0.1.0',
          private: true,
          type: 'module',
          engines: { node: frameworkPackage.engines.node },
          scripts: {
            start: `lenapijs run --app main.${extension} --no-reload`,
            dev: `lenapijs run --app main.${extension}`,
            test: `node ${typescript ? '--import tsx ' : ''}--test tests/*.test.${extension}`,
            migration: 'lenapijs migration',
          },
          dependencies: {
            [frameworkPackage.name]: local
              ? `file:${frameworkRoot}`
              : `^${frameworkPackage.version}`,
          },
          ...(typescript
            ? {
                devDependencies: {
                  tsx: '^4.23.15',
                  typescript: '^7.0.2',
                  '@types/node': '^24.0.0',
                },
              }
            : {}),
        },
        null,
        2,
      ) + '\n',
    'lenjs.config.json':
      JSON.stringify(
        {
          projectName: name.replace(/-/g, '_').slice(0, 24),
          authentication: 'jwt',
          securityStorage: 'database',
          cacheBackend: 'memory',
          adminEnabled: false,
          adminMonitoringEnabled: false,
          title: name,
          version: '1.0.0',
          host: '127.0.0.1',
          port: DEFAULT_PORT,
          databaseUrl: './data/app.sqlite',
          maxBodySize: 10485760,
          bodyTimeout: 30000,
        },
        null,
        2,
      ) + '\n',
    [`main.${extension}`]: `import { LenJS } from 'lenapijs';\n\nexport const app = new LenJS();\n\napp.get('/', function () {\n  return { message: 'Hello from LenJS!' };\n});\n\napp.get('/users/:id', function (req) {\n  return { id: req.params.id };\n});\n`,
    [`app/models.${extension}`]: `import { Entity, column } from 'lenapijs/db';\nimport { frameworkEntities } from 'lenapijs/auth';\n\nexport class Student extends Entity {\n  static ${typescript ? 'override ' : ''}table = 'students';\n  static ${typescript ? 'override ' : ''}columns = { id: column.id(), name: column.string(), age: column.integer() };\n}\n\nexport const entities = [Student, ...frameworkEntities];\n`,
    [`app/jobs.${extension}`]: `export function registerJobs(queue${typescript ? ": import('lenapijs/jobs').BackgroundQueue" : ''}) {\n  queue.register('example', async (message${typescript ? ': unknown' : ''}) => { console.log(message); });\n}\n`,
    [`tests/app.test.${extension}`]: `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { app } from '../main.${extension}';\n\ntest('home', async () => {\n  const response = await app.handle(new Request('http://localhost/'));\n  assert.equal(response.status, 200);\n  await app.close();\n});\n`,
    '.gitignore':
      'node_modules/\ndata/\nmedia/\nprivate_media/\n.env\n.lenjs-backups/\n*.log\n',
    'README.md': `# ${name}\n\nRun npm install, npx lenapijs migration, npx lenapijs migrate, then npm start. Use npm run dev for reload. Swagger: /docs, ReDoc: /redoc.\n\n${local ? 'This scaffold links to the local LenJS checkout.' : 'This scaffold installs the lenapijs package from npm.'} Set up route auth explicitly before exposing private data. SQLite migrations are synchronous and additive generation refuses destructive changes. Edit generated migration files before applying them.\n`,
  };
  if (typescript)
    files['tsconfig.json'] =
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            noEmit: true,
            allowImportingTsExtensions: true,
          },
          include: ['**/*.ts'],
        },
        null,
        2,
      ) + '\n';
  for (const [path, content] of Object.entries(files))
    await writeFile(resolve(root, path), content, {
      flag: 'wx',
      ...(path === '.env' ? { mode: 0o600 } : {}),
    });
  console.log(
    `Created ${name}.\ncd ${name}\nnpm install\nnpx lenapijs migration\nnpx lenapijs migrate\nnpm start`,
  );
}
async function migrationCommand(args: string[]): Promise<void> {
  if (!args.length || args[0] === '--message') {
    await migrationCommand(['create', option(args, '--message') ?? 'auto']);
    return;
  }
  if (args[0] === 'apply')
    throw new Error('Use npx lenapijs migrate to apply pending migrations');
  if (args.includes('--dry-run')) {
    const module = await imported(
      existsSync('app/models.ts') ? 'app/models.ts' : 'app/models.js',
    );
    const snapshot = modelSnapshot(
      module.entities,
      loadSettings().projectName ?? '',
    );
    const previous = existsSync('migrations/schema.snapshot.json')
      ? JSON.parse(await readFile('migrations/schema.snapshot.json', 'utf8'))
      : { tables: {}, indexes: {} };
    console.log(JSON.stringify(diffSchema(previous, snapshot), null, 2));
    return;
  }
  const action = args[0] ?? 'status';
  if (
    loadSettings().databaseType === 'mongodb' ||
    /^mongodb/.test(loadSettings().databaseUrl ?? '')
  ) {
    await mongoMigrations(args);
    return;
  }
  if (action === 'create') {
    const name = args[1];
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name))
      throw new Error('Provide a migration name');
    await mkdir('migrations', { recursive: true });
    const id = `${new Date().toISOString().replace(/\D/g, '')}_${name}`;
    let changes = { up: [] as string[], down: [] as string[] },
      snapshot: SchemaSnapshot | undefined;
    if (!args.includes('--empty')) {
      const modulePath = existsSync('app/models.ts')
        ? 'app/models.ts'
        : 'app/models.js';
      const module = await imported(modulePath);
      if (!Array.isArray(module.entities))
        throw new Error('Export entities from app/models.js or app/models.ts');
      snapshot = modelSnapshot(
        module.entities,
        loadSettings().projectName ?? '',
      );
      const path = resolve('migrations/schema.snapshot.json');
      const previous: SchemaSnapshot = existsSync(path)
        ? JSON.parse(await readFile(path, 'utf8'))
        : { tables: {}, indexes: {} };
      changes = diffSchema(previous, snapshot);
      const settings = loadSettings();
      if (/^(postgres(?:ql)?|mysql):/.test(settings.databaseUrl ?? '')) {
        const compiler = new AsyncDatabase(settings.databaseUrl!, {
          namespace: settings.projectName ?? '',
        });
        try {
          const entities = module.entities.map(
            (entity: import('./db/index.js').Entity) =>
              compiler.entity(
                entity as unknown as typeof import('./db/index.js').Entity,
              ),
          );
          const convert = (sql: string) => {
            if (compiler.dialect === 'mysql' && sql.startsWith('DROP INDEX ')) {
              const name = sql.slice('DROP INDEX '.length).replaceAll('"', '');
              const create = snapshot!.indexes[name] ?? previous.indexes[name];
              const table = create?.match(/ ON ("[^"]+")/i)?.[1];
              if (!table) throw new Error('Cannot resolve index table');
              return sql + ' ON ' + table;
            }
            return compiler.schemaSQL(
              sql,
              entities.find((entity: typeof import('./db/index.js').Entity) =>
                sql.includes('TABLE ' + JSON.stringify(entity.table)),
              ),
            );
          };
          changes = {
            up: changes.up.map(convert),
            down: changes.down.map(convert),
          };
        } finally {
          await compiler.close();
        }
      }

      if (!changes.up.length) {
        console.log('No model changes detected');
        return;
      }
    }
    const asyncSQL = /^(postgres(?:ql)?|mysql):/.test(
      loadSettings().databaseUrl ?? '',
    );
    const source = `export const id = ${JSON.stringify(id)};\n\nexport ${asyncSQL ? 'async ' : ''}function up(db) {\n${changes.up.length ? changes.up.map((sql) => `  ${asyncSQL ? 'await ' : ''}db.execute(${JSON.stringify(sql)});`).join('\n') : '  // Write a synchronous schema or data change here.'}\n}\n\nexport ${asyncSQL ? 'async ' : ''}function down(db) {\n${changes.down.length ? changes.down.map((sql) => `  ${asyncSQL ? 'await ' : ''}db.execute(${JSON.stringify(sql)});`).join('\n') : '  throw new Error("Add an explicit rollback before using this migration");'}\n}\n`;
    await writeFile(resolve('migrations', `${id}.mjs`), source, { flag: 'wx' });
    if (snapshot)
      await writeFile(
        resolve('migrations/schema.snapshot.json'),
        JSON.stringify(snapshot, null, 2) + '\n',
      );
    console.log(`Created migrations/${id}.mjs — review before applying`);
    return;
  }
  const db = await database();
  try {
    const all = await migrations();
    if (db instanceof AsyncDatabase) {
      const runner = new AsyncMigrationRunner(db),
        asyncMigrations = all as unknown as AsyncMigration[];
      if (action === 'migrate')
        console.log(
          JSON.stringify({ applied: await runner.apply(asyncMigrations) }),
        );
      else if (action === 'status')
        console.log(
          JSON.stringify(await runner.status(asyncMigrations), null, 2),
        );
      else if (action === 'rollback')
        console.log(
          JSON.stringify({
            rolledBack: await runner.rollback(
              asyncMigrations,
              Number(option(args, '--steps') ?? 1),
            ),
          }),
        );
      else throw new Error('Unknown migration command');
      return;
    }
    const runner = new MigrationRunner(db);
    if (action === 'migrate')
      console.log(JSON.stringify({ applied: runner.apply(all) }));
    else if (action === 'status')
      console.log(JSON.stringify(runner.status(all), null, 2));
    else if (action === 'rollback')
      console.log(
        JSON.stringify({
          rolledBack: runner.rollback(
            all,
            Number(option(args, '--steps') ?? 1),
          ),
        }),
      );
    else throw new Error('Unknown migration command');
  } finally {
    await db.close();
  }
}
async function mongoMigrations(args: string[]) {
  const settings = loadSettings(),
    { MongoDatabase } = await import('./mongodb.js'),
    { MongoMigrationRunner } = await import('./mongo-migrations.js');
  const action = args[0] ?? 'status';
  if (action === 'create') {
    const name = args[1];
    if (!name || !/^[A-Za-z0-9_-]+$/.test(name))
      throw new Error('Provide a migration name');
    await mkdir('migrations', { recursive: true });
    const id = new Date().toISOString().replace(/\D/g, '') + '_' + name;
    const models = existsSync('app/models.ts')
      ? '../app/models.ts'
      : '../app/models.js';
    await writeFile(
      resolve('migrations', id + '.mjs'),
      `import * as models from ${JSON.stringify(models)};\nexport const id=${JSON.stringify(id)};\nexport async function up(db){\n await db.createTables(models.entities??[]);\n for(const model of models.documents??[])await model.initialize(db);\n}\nexport async function down(db){throw new Error('Write an explicit Mongo rollback');}\n`,
      { flag: 'wx' },
    );
    console.log('Created Mongo migration ' + id);
    return;
  }
  const db = new MongoDatabase(
    settings.databaseUrl ?? 'mongodb://127.0.0.1:27017',
    settings.mongoDatabase ?? 'lenjs',
    settings.projectName ?? '',
  );
  try {
    const runner = new MongoMigrationRunner(db),
      all =
        (await migrations()) as unknown as import('./mongo-migrations.js').MongoMigration[];
    if (action === 'migrate')
      console.log(JSON.stringify({ applied: await runner.apply(all) }));
    else if (action === 'status')
      console.log(JSON.stringify(await runner.status(all), null, 2));
    else if (action === 'rollback')
      console.log(
        JSON.stringify({
          rolledBack: await runner.rollback(
            all,
            Number(option(args, '--steps') ?? 1),
          ),
        }),
      );
    else throw new Error('Unknown migration command');
  } finally {
    await db.close();
  }
}
async function main(args: string[]) {
  process.loadEnvFile && existsSync('.env') && process.loadEnvFile('.env');
  const command = args[0];
  if (!command || ['--help', 'help', '-h'].includes(command)) {
    help();
    return;
  }
  if (command === 'startproject') {
    if (!args[1]) throw new Error('Provide a project name');
    await scaffold(
      args[1],
      args.includes('--typescript'),
      args.includes('--local'),
    );
    return;
  }
  // TypeScript applications and models run through the application's installed tsx loader.
  if (
    !process.env.LENJS_TS_LOADER &&
    (args.includes('--typescript') || existsSync('main.ts')) &&
    command !== 'startproject'
  ) {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', fileURLToPath(import.meta.url), ...args],
      { stdio: 'inherit', env: { ...process.env, LENJS_TS_LOADER: '1' } },
    );
    child.once('exit', (code) => {
      process.exitCode = code ?? 1;
    });
    return;
  }
  if (command === 'run' || command === 'runserver') {
    const file =
      option(args, '--app') ?? (existsSync('main.ts') ? 'main.ts' : 'main.js');
    const port = option(args, '--port');
    if (port) process.env.LENJS_PORT = port;
    const host = option(args, '--host');
    if (host) process.env.LENJS_HOST = host;
    if (!args.includes('--no-reload') && !process.env.LENJS_RELOADER) {
      const child = spawn(
        process.execPath,
        [
          ...(process.env.LENJS_TS_LOADER ? ['--import', 'tsx'] : []),
          '--watch',
          fileURLToPath(import.meta.url),
          ...args,
          '--no-reload',
        ],
        { stdio: 'inherit', env: { ...process.env, LENJS_RELOADER: '1' } },
      );
      child.once('exit', (code) => {
        process.exitCode = code ?? 1;
      });
      return;
    }
    const module = await imported(file);
    const app = module.app ?? module.default;
    if (!app || typeof app.listen !== 'function')
      throw new Error('Application must export app or default LenJS instance');
    const settings = loadSettings(),
      server = app.listen(
        settings.port ?? DEFAULT_PORT,
        settings.host || '127.0.0.1',
        () =>
          console.log(
            `LenJS running at http://${settings.host || '127.0.0.1'}:${settings.port ?? DEFAULT_PORT} — /docs`,
          ),
      );
    server.on('error', (error: Error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        void app.close().catch(console.error);
      });
    return;
  }
  const { maintenanceCommand } = await import('./cli-maintenance.js');
  if (await maintenanceCommand(command, args.slice(1))) return;
  if (command === 'migrate' || command === 'showmigrations') {
    await migrationCommand([command === 'migrate' ? 'migrate' : 'status']);
    return;
  }
  if (command === 'migration') {
    await migrationCommand(args.slice(1));
    return;
  }
  if (command === 'worker') {
    const { BackgroundQueue } = await import('./jobs.js');
    const settings = loadSettings();
    const db =
      settings.databaseType === 'mongodb' ||
      /^mongodb/.test(settings.databaseUrl ?? '')
        ? new (await import('./mongodb.js')).MongoDatabase(
            settings.databaseUrl ?? 'mongodb://127.0.0.1:27017',
            settings.mongoDatabase ?? 'lenjs',
            settings.projectName ?? '',
          )
        : await database();
    let stop = false;
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        stop = true;
      });
    try {
      const queue =
        db instanceof SQLiteDatabase
          ? new BackgroundQueue(db)
          : db instanceof AsyncDatabase
            ? new (await import('./async-jobs.js')).AsyncBackgroundQueue(db)
            : new (await import('./mongo-services.js')).MongoBackgroundQueue(
                db,
              );
      const module = await imported(
        existsSync('app/jobs.ts') ? 'app/jobs.ts' : 'app/jobs.js',
      );
      if (typeof module.registerJobs !== 'function')
        throw new Error('Export registerJobs from app/jobs.js');
      module.registerJobs(queue);
      do {
        const ran = await queue.runNext();
        if (args.includes('--once')) break;
        if (!ran) await new Promise((resolve) => setTimeout(resolve, 1000));
      } while (!stop);
    } finally {
      await db.close();
    }
    return;
  }
  const { extraCommand } = await import('./cli-extra.js');
  if (await extraCommand(command, args.slice(1))) return;
  throw new Error(`Unknown command: ${command}`);
}
main(process.argv.slice(2)).catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
