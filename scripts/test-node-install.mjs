import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const directory = await mkdtemp(join(tmpdir(), 'lenapijs-runtime-'));
const root = resolve(import.meta.dirname, '..');
function run(args, cwd, version) {
  return spawnSync(process.execPath, args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_OPTIONS: `--require=${join(directory, 'simulate.cjs')}`,
      LENAPIJS_TEST_NODE_VERSION: version,
    },
  });
}
try {
  await writeFile(
    join(directory, 'simulate.cjs'),
    `if (process.argv[1]?.endsWith('check-node.cjs') || process.argv[1]?.endsWith('verify.mjs')) Object.defineProperty(process.versions, 'node', { value: process.env.LENAPIJS_TEST_NODE_VERSION });`,
  );
  const npm = process.env.npm_execpath;
  assert.ok(npm, 'Run through npm run test:node-install');
  const packed = run(
    [
      npm,
      'pack',
      '--ignore-scripts',
      '--json',
      '--pack-destination',
      directory,
    ],
    root,
    '24.24.0',
  );
  assert.equal(packed.status, 0, packed.stderr);
  const archive = join(directory, JSON.parse(packed.stdout)[0].filename);
  for (const version of ['26.15.0', '26.15.1']) {
    const project = join(directory, version);
    await mkdir(project);
    await writeFile(join(project, 'package.json'), '{"private":true}');
    const installed = run(
      [
        npm,
        'install',
        archive,
        '--no-audit',
        '--no-fund',
        '--foreground-scripts',
      ],
      project,
      version,
    );
    if (version === '26.15.0') {
      assert.notEqual(installed.status, 0);
      assert.match(installed.stdout + installed.stderr, /CVE-2026-143945/);
      assert.match(installed.stdout + installed.stderr, /26\.15\.1/);
    } else {
      assert.equal(installed.status, 0, installed.stdout + installed.stderr);
      await writeFile(join(project, 'verify.mjs'), "await import('lenapijs');");
      const imported = run([join(project, 'verify.mjs')], project, '26.15.0');
      assert.notEqual(imported.status, 0);
      assert.match(imported.stderr, /ERR_LENAPIJS_NODE_VERSION/);
    }
  }
  console.log(
    'Packed install rejects Node 26.15.0, accepts 26.15.1, and runtime import rejects a downgrade.',
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
