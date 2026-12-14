import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Script } from 'node:vm';
import {
  LenJS,
  Depends,
  Cache,
  UploadFile,
  fileResponse,
  Faker,
} from '../src/index.js';
import { dependencyResolver } from '../src/context.js';
import { AdminSite } from '../src/admin.js';
import { AsyncDatabase } from '../src/db/async.js';
import { AsyncBackgroundQueue } from '../src/async-jobs.js';
import { AsyncMigrationRunner } from '../src/db/async-migrations.js';
import { postSave } from '../src/signals.js';
import { Entity, column } from '../src/db/index.js';
const app = () => new LenJS({ loadSettings: false, securityStorage: 'memory' });
test(
  'native listener streams a response before its final chunk',
  { timeout: 5000 },
  async () => {
    const api = app();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    api.get(
      '/events',
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(value) {
              controller = value;
              value.enqueue(new TextEncoder().encode('first'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const server = api.listen(0);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/events`);
      const reader = response.body!.getReader();
      assert.equal(
        new TextDecoder().decode((await reader.read()).value),
        'first',
      );
      controller.close();
      assert.equal((await reader.read()).done, true);
    } finally {
      try {
        controller.close();
      } catch {}
      await api.close();
    }
  },
);
test('mounts retain child documentation URLs and lifecycle runs once', async () => {
  const parent = app(),
    child = app();
  const events: string[] = [];
  child.onStartup(() => {
    events.push('start');
  });
  child.onShutdown(() => {
    events.push('stop');
  });
  child.get('/students', () => []);
  parent.mount('/school', child);
  const get = (path: string) =>
    parent.handle(new Request('http://localhost' + path));
  assert.equal((await get('/school/students')).status, 200);
  const docs = await (await get('/school/docs')).text();
  assert.match(docs, /\/school\/docs\/assets/);
  const spec = await (await get('/school/openapi.json')).json();
  assert.deepEqual(spec.servers, [{ url: '/school' }]);
  await parent.close();
  await parent.close();
  assert.deepEqual(events, ['start', 'stop']);
});
test('quota and body timeouts fail predictably', async () => {
  const api = new LenJS({
    loadSettings: false,
    securityStorage: 'memory',
    throttle: { ip: '1/minute' },
    bodyTimeout: 10,
  });
  api.post('/', (req) => req.body);
  assert.equal(
    (
      await api.handle(new Request('http://localhost/', { method: 'POST' }), {
        clientIP: 'client',
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await api.handle(new Request('http://localhost/', { method: 'POST' }), {
        clientIP: 'client',
      })
    ).status,
    429,
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{'));
    },
  });
  const init: RequestInit & { duplex: 'half' } = {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
    duplex: 'half',
  };
  assert.equal(
    (
      await api.handle(new Request('http://localhost/', init), {
        clientIP: 'other',
      })
    ).status,
    408,
  );
  await api.close();
});
test('uploads confine paths, use generated filenames and verify image signatures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lenjs-files-'));
  try {
    const file = new UploadFile(new File(['hello'], '../../unsafe.txt'));
    const path = await file.save('documents', { root });
    assert.match(path, /^documents\/[0-9a-f-]+\.txt$/);
    assert.equal(
      await (await fileResponse(root, path, { private: true })).text(),
      'hello',
    );
    await assert.rejects(file.save('../escape', { root }));
    await assert.rejects(fileResponse(root, '../escape'));
    await assert.rejects(
      new UploadFile(new File(['<svg/>'], 'fake.png')).saveImage('images', {
        root,
      }),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
test('async signals, commit callbacks, migrations and durable worker jobs share transactions', async () => {
  class Record extends Entity {
    static override table = 'records';
    static override columns = { id: column.id(), name: column.string() };
  }
  const db = new AsyncDatabase(':memory:');
  const events: string[] = [];
  const disconnect = postSave.connect(
    async (event) => {
      await (event.using as AsyncDatabase).onCommit(() => {
        events.push(String(event.instance.name));
      });
    },
    { sender: Record },
  );
  try {
    await db.createTables([Record]);
    await assert.rejects(
      db.transaction(async () => {
        await db.repository(Record).create({ name: 'rollback' });
        throw new Error('rollback');
      }),
    );
    assert.deepEqual(events, []);
    await db.repository(Record).create({ name: 'committed' });
    assert.deepEqual(events, ['committed']);
    const queue = new AsyncBackgroundQueue(db);
    queue.register('double', (value: unknown) => Number(value) * 2);
    const id = await queue.enqueue('double', [3]);
    await queue.runNext();
    assert.equal((await queue.get(id))?.result, 6);
    const migrations = [
      {
        id: '001',
        up: async (db: AsyncDatabase) => {
          await db.execute('CREATE TABLE extra(id INTEGER PRIMARY KEY)');
        },
        down: async (db: AsyncDatabase) => {
          await db.execute('DROP TABLE extra');
        },
      },
    ];
    const runner = new AsyncMigrationRunner(db);
    assert.deepEqual(await runner.apply(migrations), ['001']);
    assert.deepEqual(await runner.rollback(migrations), ['001']);
  } finally {
    disconnect();
    await db.close();
  }
});
test('admin browser script parses and Faker is reproducible', async () => {
  const api = app();
  new AdminSite({
    auth: () => ({ isSuperuser: true }),
    monitoring: true,
  }).install(api);
  const html = await (
    await api.handle(new Request('http://localhost/admin'))
  ).text();
  const code = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(code);
  new Script(code);
  const first = new Faker('en', 42),
    second = new Faker('en', 42);
  assert.equal(first.name(), second.name());
  await api.close();
});
