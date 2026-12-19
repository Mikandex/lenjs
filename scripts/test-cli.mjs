import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdtemp,
  mkdir,
  symlink,
  writeFile,
  appendFile,
  readFile,
  readdir,
  rm,
  stat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const exec = promisify(execFile),
  root = fileURLToPath(new URL('../', import.meta.url)),
  cli = join(root, 'dist/cli.js');
const framework = JSON.parse(
  await readFile(join(root, 'package.json'), 'utf8'),
);
const directory = await mkdtemp(join(tmpdir(), 'lenjs-cli-'));
const run = (args, cwd = directory, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), cli, ...args],
      { cwd, env: { ...process.env, LENJS_TS_LOADER: '1' }, timeout: 30000 },
      (error, stdout, stderr) =>
        error
          ? reject(Object.assign(error, { stdout, stderr }))
          : resolve({ stdout, stderr }),
    );
    if (input !== undefined) child.stdin.end(input);
  });
try {
  for (const ts of [false, true]) {
    const name = ts ? 'school-ts' : 'school-js';
    const created = await run([
      'startproject',
      name,
      ...(ts ? ['--typescript'] : []),
    ]);
    assert.doesNotMatch(created.stdout, /npx lenapijs migrat/);
    const cwd = join(directory, name);
    const manifest = JSON.parse(
      await readFile(join(cwd, 'package.json'), 'utf8'),
    );
    assert.equal(manifest.dependencies.lenapijs, '^' + framework.version);
    assert.equal(manifest.engines.node, framework.engines.node);
    const settings = JSON.parse(
      await readFile(join(cwd, 'lenjs.config.json'), 'utf8'),
    );
    assert.equal(settings.port, 3009);
    assert.equal(settings.host, '127.0.0.1');
    assert.deepEqual(
      (await readdir(cwd)).sort(),
      [
        '.env',
        '.env.example',
        '.gitignore',
        'README.md',
        'app',
        'lenjs.config.json',
        'main.' + (ts ? 'ts' : 'js'),
        'migrations',
        'package.json',
        'tests',
        ...(ts ? ['tsconfig.json'] : []),
      ].sort(),
    );
    await mkdir(join(cwd, 'node_modules'));
    await symlink(root, join(cwd, 'node_modules/lenapijs'), 'dir');
    assert.equal((await stat(join(cwd, '.env'))).mode & 0o777, 0o600);
    const extension = ts ? 'ts' : 'js';
    for (const module of ['models', 'admin', 'jobs']) {
      assert.equal(
        await readFile(join(cwd, 'app', `${module}.${extension}`), 'utf8'),
        '',
      );
    }
    assert.equal(
      await readFile(join(cwd, `main.${extension}`), 'utf8'),
      "import { LenJS } from 'lenapijs';\n\nexport const app = new LenJS();\n",
    );
    assert.doesNotMatch(
      await readFile(join(cwd, 'README.md'), 'utf8'),
      /npx lenapijs migrat/,
    );
    await writeFile(
      join(cwd, 'empty-cases.json'),
      JSON.stringify([
        { path: '/', status: 404 },
        { path: '/docs', status: 200 },
      ]),
    );
    await run(
      [
        'run_test',
        '--cases',
        'empty-cases.json',
        '--output',
        'empty-results.csv',
      ],
      cwd,
    );
    const emptyResults = await readFile(join(cwd, 'empty-results.csv'), 'utf8');
    assert.doesNotMatch(emptyResults, /"false"/);
    assert.match(emptyResults, /"true"/);
    assert.equal((await readdir(join(cwd, 'migrations'))).length, 0);
    await writeFile(
      join(cwd, 'empty-start.mjs'),
      `import assert from 'node:assert/strict';
import { once } from 'node:events';
import { app } from './main.${extension}';
const server = app.listen(0);
try {
  await once(server, 'listening');
  const port = server.address().port;
  assert.equal((await fetch('http://127.0.0.1:' + port + '/docs')).status, 200);
  assert.equal((await fetch('http://127.0.0.1:' + port + '/')).status, 404);
} finally { await app.close(); }
`,
    );
    await exec(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), join(cwd, 'empty-start.mjs')],
      { cwd, timeout: 30000 },
    );
    await assert.rejects(stat(join(cwd, 'data')), { code: 'ENOENT' });

    // Database/admin/job fixtures are opt-in, not scaffold defaults.
    await writeFile(
      join(cwd, 'app', `models.${extension}`),
      `import { Entity, column } from 'lenapijs/db';
import { frameworkEntities } from 'lenapijs/auth';
export class Student extends Entity {
  static ${ts ? 'override ' : ''}table = 'students';
  static ${ts ? 'override ' : ''}columns = { id: column.id(), name: column.string(), age: column.integer() };
}
export const entities = [Student, ...frameworkEntities];
`,
    );
    await writeFile(
      join(cwd, 'app', `jobs.${extension}`),
      'export function registerJobs() {}\n',
    );
    await appendFile(
      join(cwd, `main.${extension}`),
      "\napp.get('/', () => ({ message: 'Hello' }));\napp.get('/users/:id', req => ({ id: req.params.id }));\n",
    );
    await run(['migration'], cwd);
    let result = await run(['migration', 'status'], cwd);
    assert.equal(JSON.parse(result.stdout).length, 1);
    assert.ok(JSON.parse(result.stdout).every((row) => !row.applied));
    const revisionFiles = await readdir(join(cwd, 'migrations'));
    await run(['migration'], cwd);
    assert.deepEqual(await readdir(join(cwd, 'migrations')), revisionFiles);
    await assert.rejects(run(['migration', 'apply'], cwd), (error) => {
      assert.match(error.stderr, /npx lenapijs migrate/);
      return true;
    });
    result = await run(['migrate'], cwd);
    assert.equal(JSON.parse(result.stdout).applied.length, 1);
    result = await run(['migrate'], cwd);
    assert.deepEqual(JSON.parse(result.stdout).applied, []);
    result = await run(['migration', 'status'], cwd);
    assert.ok(JSON.parse(result.stdout).every((row) => row.applied));
    result = await run(
      ['createsuperuser', '--username', 'administrator', '--password-stdin'],
      cwd,
      'e2e-admin-secret\n',
    );
    assert.equal(JSON.parse(result.stdout).isSuperuser, true);
    await run(['worker', '--once'], cwd);
    await writeFile(
      join(cwd, 'cases.json'),
      JSON.stringify([
        { path: '/', status: 200 },
        { path: '/users/7', status: 200 },
        { path: '/docs', status: 200 },
        { path: '/redoc', status: 200 },
      ]),
    );
    await run(['run_test', '--cases', 'cases.json'], cwd);
    assert.match(
      await readFile(join(cwd, 'test-results.csv'), 'utf8'),
      /"true"/,
    );
    await run(['generate_test'], cwd);
    assert.match(
      await readFile(join(cwd, 'tests/generated.test.mjs'), 'utf8'),
      /app.close/,
    );
    await run(['migration', 'rollback'], cwd);
    result = await run(['migration', 'status'], cwd);
    assert.ok(JSON.parse(result.stdout).every((row) => !row.applied));
    await run(['migrate'], cwd);
    const probe = async (source) =>
      exec(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import {DatabaseSync} from 'node:sqlite';import {readFileSync} from 'node:fs';const config=JSON.parse(readFileSync('lenjs.config.json','utf8')),ns=config.projectName;const db=new DatabaseSync(config.databaseUrl);try{${source}}finally{db.close();}`,
        ],
        { cwd },
      );
    await probe(
      `db.exec('CREATE TABLE other_records (id INTEGER PRIMARY KEY, name TEXT)');db.exec("INSERT INTO other_records VALUES(1,'Other project')");db.exec('CREATE TABLE "'+ns+'_legacy" (id INTEGER PRIMARY KEY, note TEXT)');db.prepare('INSERT INTO "'+ns+'_legacy" VALUES(?,?)').run(1,'Preserve orphan');db.exec('ALTER TABLE "'+ns+'_students" ADD COLUMN "legacyNote" TEXT');db.prepare('INSERT INTO "'+ns+'_students" (name,age,"legacyNote") VALUES(?,?,?)').run('Kept',20,'Keep column');`,
    );
    const modelPath = join(cwd, 'app', `models.${ts ? 'ts' : 'js'}`);
    const modelSource = await readFile(modelPath, 'utf8');
    await writeFile(
      modelPath,
      modelSource.replace(
        'age: column.integer()',
        'age: column.integer(), nickname: column.string().nullable()',
      ),
    );
    const beforeRepair = await readdir(join(cwd, 'migrations'));
    const oldRevision = beforeRepair.find((name) => /^\d.*\.mjs$/.test(name));
    await appendFile(
      join(cwd, 'migrations', oldRevision),
      '\n// broken history checksum\n',
    );
    await assert.rejects(run(['migration', 'status'], cwd), (error) => {
      assert.match(error.stderr, /checksum/);
      return true;
    });
    await run(['repair-migrations', '--dry-run'], cwd);
    assert.deepEqual(await readdir(join(cwd, 'migrations')), beforeRepair);
    await run(['repair-migrations'], cwd);
    result = await probe(
      `console.log(JSON.stringify({row:db.prepare('SELECT * FROM "'+ns+'_students"').get(),orphan:db.prepare('SELECT note FROM "'+ns+'_legacy"').get()}));`,
    );
    const preserved = JSON.parse(result.stdout);
    assert.equal(preserved.row.name, 'Kept');
    assert.equal(preserved.row.legacyNote, 'Keep column');
    assert.equal(preserved.row.nickname, null);
    assert.equal(preserved.orphan.note, 'Preserve orphan');
    result = await run(['migrate'], cwd);
    assert.deepEqual(JSON.parse(result.stdout).applied, []);
    await assert.rejects(run(['clear_migrations'], cwd), (error) => {
      assert.match(error.stderr, /Application tables exist/);
      return true;
    });
    result = await run(['delete_migrations'], cwd, 'n\n');
    assert.match(result.stdout, /Cancelled/);
    result = await probe(
      `console.log(db.prepare('SELECT count(*) AS total FROM "'+ns+'_students"').get().total);`,
    );
    assert.equal(result.stdout.trim(), '1');
    await probe(
      `db.exec('PRAGMA foreign_keys=ON');db.exec('CREATE TABLE other_references (id INTEGER PRIMARY KEY, studentId INTEGER REFERENCES "'+ns+'_students"(id))');db.exec('INSERT INTO other_references VALUES(1,1)');`,
    );
    await assert.rejects(run(['delete_migrations', '--yes'], cwd), (error) => {
      assert.match(error.stderr, /Another project references/);
      return true;
    });
    await probe(`db.exec('DROP TABLE other_references');`);
    await run(['delete_migrations', '--yes'], cwd);
    assert.deepEqual(await readdir(join(cwd, 'migrations')), []);
    result = await probe(
      `console.log(JSON.stringify({owned:db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().filter(row=>row.name.startsWith(ns+'_')),other:db.prepare('SELECT name FROM other_records').get().name}));`,
    );
    assert.deepEqual(JSON.parse(result.stdout), {
      owned: [],
      other: 'Other project',
    });
    await run(['clear_migrations'], cwd);
    await run(['migration'], cwd);
    await run(['migrate'], cwd);
    console.log(
      `CLI ${ts ? 'TypeScript' : 'JavaScript'} scaffold, migration, repair, reset isolation, admin, worker, docs and CSV tests passed`,
    );
  }
} finally {
  await rm(directory, { recursive: true, force: true });
}
