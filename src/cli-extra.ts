import { existsSync } from 'node:fs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadSettings, DEFAULT_PORT } from './settings.js';
import { AsyncDatabase } from './db/async.js';
import { UserService, AdminUser } from './auth.js';
import { hashAPIKey, makeAPIKey } from './security.js';
function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return;
  const value = args[index + 1];
  if (!value || value.startsWith('--'))
    throw new Error(`Missing ${name} value`);
  return value;
}
async function database() {
  const settings = loadSettings();
  if (
    settings.databaseType === 'mongodb' ||
    /^mongodb/.test(settings.databaseUrl ?? '')
  ) {
    const { MongoDatabase } = await import('./mongodb.js');
    const url = settings.databaseUrl ?? 'mongodb://127.0.0.1:27017';
    return new MongoDatabase(
      url,
      settings.mongoDatabase ?? 'lenjs',
      settings.projectName ?? '',
    );
  }
  const url = settings.databaseUrl ?? './data/app.sqlite';
  if (!url.includes('://') && url !== ':memory:')
    await mkdir(dirname(resolve(url)), { recursive: true });
  return new AsyncDatabase(url, { namespace: settings.projectName ?? '' });
}
async function password(args: string[]): Promise<string> {
  if (!args.includes('--password-stdin'))
    throw new Error(
      'Use --password-stdin and pipe the password from a secret source',
    );
  let value = '';
  for await (const chunk of process.stdin) {
    value += chunk;
    if (Buffer.byteLength(value) > 4096)
      throw new Error('Password input too long');
  }
  return value.replace(/\r?\n$/, '');
}
export async function extraCommand(
  command: string,
  args: string[],
): Promise<boolean> {
  if (command === 'check') {
    const settings = loadSettings(),
      errors: string[] = [];
    if (args.includes('--deploy')) {
      if (!settings.secretKey || Buffer.byteLength(settings.secretKey) < 32)
        errors.push('secretKey requires at least 32 bytes');
      if (settings.securityStorage === 'memory')
        errors.push('Use shared security storage for deployment');
      if (settings.databaseUrl === ':memory:')
        errors.push('Use a persistent database');
    }
    const url = settings.databaseUrl ?? './data/app.sqlite',
      kind = settings.databaseType ?? 'sqlite';
    if (
      (kind === 'postgresql' && !/^postgres(?:ql)?:/.test(url)) ||
      (kind === 'mysql' && !/^mysql:/.test(url)) ||
      (kind === 'mongodb' && !/^mongodb(?:\+srv)?:/.test(url)) ||
      (kind === 'sqlite' && /^(postgres(?:ql)?|mysql|mongodb):/.test(url))
    )
      errors.push('Database type and URL do not match');
    if (errors.length) throw new Error(errors.join('; '));
    console.log('Configuration checks passed');
    return true;
  }
  if (command === 'createsuperuser' || command === 'admin') {
    const username = option(args, '--username');
    if (!username) throw new Error('Provide --username');
    const secret = await password(args),
      db = await database();
    try {
      const user = await new UserService(db, AdminUser).createAdmin({
        username,
        password: secret,
        superuser: true,
        ...(option(args, '--email') ? { email: option(args, '--email')! } : {}),
      });
      console.log(
        JSON.stringify({
          id: user.id,
          username: user.username,
          isSuperuser: user.isSuperuser,
        }),
      );
    } finally {
      await db.close();
    }
    return true;
  }
  if (command === 'apikey') {
    const username = option(args, '--username');
    if (!username) throw new Error('Provide --username');
    const db = await database();
    try {
      const { User } = await import('./auth.js');
      const users = db.repository(User),
        user = await users.filter({ username }).first();
      if (!user) throw new Error('User not found');
      const key = makeAPIKey();
      await users.update(user.id, { apiKeyDigest: hashAPIKey(key) });
      console.log(key);
    } finally {
      await db.close();
    }
    return true;
  }
  if (command === 'repair-settings') {
    if (existsSync('lenjs.config.json'))
      throw new Error(
        'lenjs.config.json already exists; repair refuses to overwrite it',
      );
    await writeFile(
      'lenjs.config.json',
      JSON.stringify(
        {
          projectName: 'app',
          title: 'LenJS',
          databaseUrl: './data/app.sqlite',
          authentication: 'jwt',
          securityStorage: 'database',
          adminEnabled: false,
          port: DEFAULT_PORT,
        },
        null,
        2,
      ) + '\n',
      { flag: 'wx' },
    );
    if (!existsSync('.env'))
      await writeFile(
        '.env',
        `LENJS_SECRET_KEY=${randomBytes(48).toString('base64url')}\n`,
        { flag: 'wx', mode: 0o600 },
      );
    console.log('Created settings; existing environment files preserved');
    return true;
  }
  if (command === 'generate_test') {
    const file =
      option(args, '--app') ?? (existsSync('main.ts') ? 'main.ts' : 'main.js');
    const content = `import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { app } from '../${file}';\ntest('home returns a successful response', async () => {\n try { const response = await app.handle(new Request('http://localhost/')); assert.equal(response.status,200); } finally { await app.close(); }\n});\n`;
    await mkdir('tests', { recursive: true });
    await writeFile('tests/generated.test.mjs', content, { flag: 'wx' });
    console.log('Created tests/generated.test.mjs');
    return true;
  }
  if (['test', 'run_test', 'run_test_output'].includes(command)) {
    // Explicit cases allow mutations only when the developer supplies fixtures.
    const casesFile = option(args, '--cases');
    if (!casesFile)
      throw new Error(
        'Provide --cases path.json with [{method,path,status,body?,headers?}]',
      );
    const cases: unknown = JSON.parse(await readFile(casesFile, 'utf8'));
    if (!Array.isArray(cases)) throw new Error('Test cases must be an array');
    const file =
        option(args, '--app') ??
        (existsSync('main.ts') ? 'main.ts' : 'main.js'),
      module = await import(pathToFileURL(resolve(file)).href),
      app = module.app ?? module.default;
    const rows = [
      ['method', 'path', 'expected', 'actual', 'passed', 'duration_ms'],
    ];
    let failed = false;
    try {
      for (const item of cases) {
        if (
          !item ||
          typeof item.path !== 'string' ||
          !item.path.startsWith('/') ||
          item.path.startsWith('//') ||
          !Number.isInteger(item.status)
        )
          throw new Error('Invalid test case');
        const method = String(item.method ?? 'GET').toUpperCase(),
          start = performance.now();
        const response = await app.handle(
          new Request('http://localhost' + item.path, {
            method,
            headers: {
              ...(item.body !== undefined
                ? { 'content-type': 'application/json' }
                : {}),
              ...item.headers,
            },
            ...(item.body !== undefined
              ? { body: JSON.stringify(item.body) }
              : {}),
          }),
        );
        await response.body?.cancel();
        const passed = response.status === item.status;
        failed ||= !passed;
        rows.push([
          method,
          item.path,
          String(item.status),
          String(response.status),
          String(passed),
          (performance.now() - start).toFixed(3),
        ]);
      }
    } finally {
      await app.close();
    }
    const output = option(args, '--output') ?? 'test-results.csv';
    await writeFile(
      output,
      rows
        .map((row) =>
          row.map((value) => '"' + value.replaceAll('"', '""') + '"').join(','),
        )
        .join('\n') + '\n',
      { flag: 'wx' },
    );
    console.log(`Saved ${output}`);
    if (failed) process.exitCode = 1;
    return true;
  }
  return false;
}
