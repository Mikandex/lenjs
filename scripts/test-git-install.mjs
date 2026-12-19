import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  mkdtemp,
  mkdir,
  copyFile,
  readFile,
  writeFile,
  rm,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const directory = await mkdtemp(join(tmpdir(), 'lenjs-git-install-'));
const source = join(directory, 'source'),
  consumer = join(directory, 'consumer');
const run = (file, args, cwd) =>
  exec(file, args, {
    cwd,
    timeout: 180000,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
try {
  await mkdir(source);
  await mkdir(consumer);
  const { stdout } = await run('git', ['ls-files', '-z'], root);
  for (const path of stdout.split('\0').filter(Boolean)) {
    await mkdir(dirname(join(source, path)), { recursive: true });
    await copyFile(join(root, path), join(source, path));
  }
  await run('git', ['init', '--quiet'], source);
  await run('git', ['add', '.'], source);
  await run(
    'git',
    [
      '-c',
      'user.name=LenJS installation test',
      '-c',
      'user.email=test@localhost',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'Git installation fixture',
    ],
    source,
  );
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({
      name: 'lenjs-install-test',
      private: true,
      type: 'module',
    }),
  );
  // The fixture contains no dist/. npm must execute prepare from this Git source.
  await run(
    'npm',
    [
      'install',
      '--no-audit',
      '--no-fund',
      '--ignore-scripts=false',
      'git+' + pathToFileURL(source).href,
    ],
    consumer,
  );
  const installed = JSON.parse(
    await readFile(
      join(consumer, 'node_modules/lenapijs/package.json'),
      'utf8',
    ),
  );
  assert.ok(installed.scripts.prepare.includes('scripts/check-node.cjs'));
  await writeFile(
    join(consumer, 'verify.mjs'),
    `
 import assert from 'node:assert/strict';
 import {LenJS} from 'lenapijs';
 import {Entity,column} from 'lenapijs/db';
 import {AsyncDatabase} from 'lenapijs/async-db';
 const app=new LenJS({loadSettings:false,securityStorage:'memory'});
 app.get('/users/:id',req=>({id:req.params.id}));
 assert.deepEqual(await(await app.handle(new Request('http://localhost/users/7'))).json(),{id:'7'});
 assert.equal((await app.handle(new Request('http://localhost/docs'))).status,200);
 assert.equal((await app.handle(new Request('http://localhost/redoc'))).status,200);
 await app.close();
 class Item extends Entity {static table='items';static columns={id:column.id(),name:column.string()};}
 const db=new AsyncDatabase(':memory:');try{await db.createTables([Item]);const row=await db.repository(Item).create({name:'Git install'});assert.equal(row.name,'Git install');}finally{await db.close();}
 `,
  );
  await run(process.execPath, ['verify.mjs'], consumer);
  await run(
    process.execPath,
    ['node_modules/lenapijs/dist/cli.js', 'startproject', 'school'],
    consumer,
  );
  const project = JSON.parse(
    await readFile(join(consumer, 'school/package.json'), 'utf8'),
  );
  assert.equal(project.dependencies.lenapijs, '^' + installed.version);
  await run(
    process.execPath,
    [
      'node_modules/lenapijs/dist/cli.js',
      'startproject',
      'local-school',
      '--local',
    ],
    consumer,
  );
  const local = JSON.parse(
    await readFile(join(consumer, 'local-school/package.json'), 'utf8'),
  );
  assert.ok(local.dependencies.lenapijs.startsWith('file:'));
  console.log(
    'Git-source installation built automatically; installed routes, docs, SQLite worker and portable scaffolds passed.',
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
