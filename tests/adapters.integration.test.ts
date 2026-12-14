import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Entity, column } from '../src/db/index.js';
import { AsyncDatabase } from '../src/db/async.js';
import { AsyncSQLStore } from '../src/db/async-stores.js';
import { AsyncBackgroundQueue } from '../src/async-jobs.js';
import { AsyncMigrationRunner } from '../src/db/async-migrations.js';
import { Model, fields } from '../src/models.js';
import { MongoDatabase, MongoDocument } from '../src/mongodb.js';
import { MongoStore } from '../src/mongo-services.js';
import { RedisStore } from '../src/redis.js';
class Entry extends Entity {
  static override table = 'entries';
  static override columns = {
    id: column.id(),
    name: column.string().unique(),
    amount: column.decimal(25, 2),
    metadata: column.json().default({}),
    large: column.bigInteger(),
    enabled: column.boolean().default(true),
  };
}
for (const backend of ['POSTGRES', 'MYSQL'] as const)
  test(
    `live ${backend} CRUD, rollback, shared quotas, migrations and jobs`,
    { skip: !process.env[`LENJS_TEST_${backend}_URL`] },
    async () => {
      const namespace = 'test_' + randomBytes(6).toString('hex'),
        db = new AsyncDatabase(process.env[`LENJS_TEST_${backend}_URL`]!, {
          namespace,
        });
      try {
        await db.createTables([Entry]);
        const repository = db.repository(Entry);
        const row = await repository.create({
          name: 'student',
          amount: '12345678901234567890123.01',
          large: 9223372036854775807n,
        });
        assert.equal(row.amount, '12345678901234567890123.01');
        assert.equal(row.enabled, true);
        assert.deepEqual(row.metadata, {});
        assert.equal(row.large, 9223372036854775807n);
        await assert.rejects(
          db.transaction(async () => {
            await repository.update(row.id, { name: 'rolled-back' });
            throw new Error('rollback');
          }),
        );
        assert.equal((await repository.getOr404(row.id)).name, 'student');
        const store = new AsyncSQLStore(db);
        await store.set('token', 'value', 60);
        assert.equal(await store.take('token'), 'value');
        assert.equal(await store.take('token'), undefined);
        const quotas = await Promise.all(
          Array.from({ length: 4 }, () => store.consume('quota', 2, 60)),
        );
        assert.equal(quotas.filter((row) => row.allowed).length, 2);
        const queue = new AsyncBackgroundQueue(db);
        queue.register('identity', (value: unknown) => value);
        const id = await queue.enqueue('identity', ['done']);
        assert.equal(await queue.runNext(), true);
        assert.equal((await queue.get(id))?.result, 'done');
        const runner = new AsyncMigrationRunner(db),
          migrations = [
            {
              id: '001',
              up: async (db: AsyncDatabase) => {
                await db.execute(
                  'CREATE TABLE "' +
                    namespace +
                    '_extra" (id INTEGER PRIMARY KEY)',
                );
              },
              down: async (db: AsyncDatabase) => {
                await db.execute('DROP TABLE "' + namespace + '_extra"');
              },
            },
          ];
        assert.deepEqual(await runner.apply(migrations), ['001']);
        assert.deepEqual(await runner.rollback(migrations), ['001']);
      } finally {
        for (const table of [
          namespace + '_entries',
          '_lenjs_' + namespace + '_store',
          '_lenjs_' + namespace + '_jobs',
          '_lenjs_' + namespace + '_migrations',
          namespace + '_extra',
        ])
          await db.execute(`DROP TABLE IF EXISTS "${table}"`).catch(() => {});
        await db.close();
      }
    },
  );

test(
  'live Redis atomic state consumption and quota counters',
  { skip: !process.env.LENJS_TEST_REDIS_URL },
  async () => {
    const store = await RedisStore.connect(process.env.LENJS_TEST_REDIS_URL!, {
      prefix: 'lenjs-test-' + randomBytes(8).toString('hex'),
    });
    try {
      await store.set('state', 'one', 1);
      assert.deepEqual(
        await Promise.all([store.take('state'), store.take('state')]),
        ['one', undefined],
      );
      const results = await Promise.all(
        Array.from({ length: 4 }, () => store.consume('quota', 2, 1)),
      );
      assert.equal(results.filter((result) => result.allowed).length, 2);
    } finally {
      await store.close();
    }
  },
);

test(
  'live Mongo documents, indexes and shared state',
  { skip: !process.env.LENJS_TEST_MONGO_URL },
  async () => {
    const namespace = 'test_' + randomBytes(6).toString('hex'),
      db = new MongoDatabase(
        process.env.LENJS_TEST_MONGO_URL!,
        'lenjs_tests',
        namespace,
      );
    class Student extends MongoDocument {
      static override collectionName = 'students';
      static override fields = { name: fields.string(), age: fields.integer() };
      static override indexes = [
        { fields: { name: 1 as const }, unique: true },
      ];
    }
    try {
      await Student.initialize(db);
      const student = await Student.create({ name: 'Ada', age: 20 });
      student.age = 21;
      await student.save();
      assert.equal((await Student.filter({ name: 'Ada' }).get()).age, 21);
      await assert.rejects(Student.create({ name: 'Ada', age: 22 }));
      const store = new MongoStore(db);
      await store.set('state', 'one', 60);
      assert.equal(await store.take('state'), 'one');
      assert.equal(await store.take('state'), undefined);
      const quotas = await Promise.all(
        Array.from({ length: 4 }, () => store.consume('quota', 2, 60)),
      );
      assert.equal(quotas.filter((result) => result.allowed).length, 2);
      assert.equal(await student.delete(), true);
    } finally {
      await (await db.collection('students')).drop().catch(() => {});
      await (
        await db.collection('_lenjs_security_store')
      )
        .drop()
        .catch(() => {});
      await db.close();
    }
  },
);
