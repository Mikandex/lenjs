import assert from 'node:assert/strict';
import test from 'node:test';
import {
  LenJS,
  Router,
  Depends,
  Model,
  fields,
  RequestIDMiddleware,
  TimingMiddleware,
  CORSMiddleware,
  GZipMiddleware,
  HMACAuth,
  hmacRequestSignature,
  MemorySecurityStore,
  JWTAuth,
  createToken,
  OpaqueTokens,
  SessionAuth,
  CSRFProtect,
  hashPassword,
  verifyPassword,
} from '../src/index.js';
import { Entity, column, SQLiteDatabase } from '../src/db/index.js';
import { AsyncDatabase } from '../src/db/async.js';
import { AsyncSQLStore } from '../src/db/async-stores.js';
import { MigrationRunner } from '../src/db/migrations.js';
import { BackgroundQueue } from '../src/jobs.js';
import {
  GraphQLRouter,
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLString,
} from '../src/graphql.js';
import { SOAPService } from '../src/soap.js';
import { gunzipSync } from 'node:zlib';
const app = (options: ConstructorParameters<typeof LenJS>[0] = {}) =>
  new LenJS({ loadSettings: false, securityStorage: 'memory', ...options });
const request = (path: string, options: RequestInit = {}) =>
  new Request(`http://localhost${path}`, options);

test('router dependencies are cached per request and middleware handles immutable responses', async () => {
  const api = app();
  let calls = 0;
  const common = Depends(() => ++calls);
  const router = new Router({ prefix: '/v1', tagName: 'Students' });
  router.get(
    '/students/:id',
    { dependencies: { one: common, two: common } },
    (req) => ({
      id: req.params.id,
      one: req.dependencies.one,
      two: req.dependencies.two,
    }),
  );
  api.includeRouter(router);
  api.use(RequestIDMiddleware());
  api.use(TimingMiddleware());
  api.get('/redirect', () =>
    Response.redirect('http://localhost/v1/students/1'),
  );
  let response = await api.handle(request('/v1/students/7'));
  assert.deepEqual(await response.json(), { id: '7', one: 1, two: 1 });
  assert.ok(response.headers.get('x-request-id'));
  assert.ok(response.headers.has('x-process-time-ms'));
  response = await api.handle(request('/redirect'));
  assert.equal(response.status, 302);
  assert.ok(response.headers.has('x-request-id'));
  assert.equal(calls, 1);
  const spec = await (await api.handle(request('/openapi.json'))).json();
  assert.deepEqual(spec.paths['/v1/students/{id}'].get.tags, ['Students']);
  await api.close();
});

test('CORS validates preflights and gzip round-trips response data', async () => {
  const api = app();
  api.use(RequestIDMiddleware());
  api.use(CORSMiddleware({ allowOrigins: ['https://student.test'] }));
  api.use(GZipMiddleware({ minimumSize: 10 }));
  api.get('/', () => ({ message: 'a'.repeat(200) }));
  let response = await api.handle(
    request('/', { headers: { 'accept-encoding': 'gzip' } }),
  );
  assert.equal(response.headers.get('content-encoding'), 'gzip');
  assert.equal(
    JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString())
      .message.length,
    200,
  );
  response = await api.handle(
    request('/', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://evil.test',
        'access-control-request-method': 'POST',
      },
    }),
  );
  assert.equal(response.status, 403);
  assert.ok(response.headers.has('x-request-id'));
  response = await api.handle(
    request('/', {
      method: 'OPTIONS',
      headers: {
        origin: 'https://student.test',
        'access-control-request-method': 'POST',
      },
    }),
  );
  assert.equal(response.status, 204);
  assert.equal(
    response.headers.get('access-control-allow-origin'),
    'https://student.test',
  );
  await api.close();
});

test('HMAC verifies exact raw bytes and consumes nonces once', async () => {
  const secret = 's'.repeat(32),
    store = new MemorySecurityStore(),
    api = app();
  api.post('/signed', { auth: HMACAuth({ secret, store }) }, (req) => req.body);
  const timestamp = String(Math.floor(Date.now() / 1000)),
    nonce = 'unique_nonce_123456',
    body = '{"amount":2}';
  const headers = {
    'content-type': 'application/json',
    'x-lenjs-timestamp': timestamp,
    'x-lenjs-nonce': nonce,
    'x-lenjs-signature': hmacRequestSignature(secret, {
      timestamp,
      nonce,
      method: 'POST',
      path: '/signed',
      body,
    }),
  };
  assert.equal(
    (await api.handle(request('/signed', { method: 'POST', body, headers })))
      .status,
    200,
  );
  assert.equal(
    (await api.handle(request('/signed', { method: 'POST', body, headers })))
      .status,
    401,
  );
  await api.close();
});

test('JWT audience enforcement, opaque revocation, sessions and CSRF', async () => {
  const config = {
      secret: 'x'.repeat(32),
      issuer: 'lenjs',
      audience: 'students',
    },
    api = app();
  api.get('/jwt', { auth: JWTAuth(config) }, (req) => req.user);
  const token = await createToken('42', config);
  assert.equal(
    (
      await api.handle(
        request('/jwt', { headers: { authorization: `Bearer ${token}` } }),
      )
    ).status,
    200,
  );
  const wrong = await createToken('42', { ...config, audience: 'other' });
  assert.equal(
    (
      await api.handle(
        request('/jwt', { headers: { authorization: `Bearer ${wrong}` } }),
      )
    ).status,
    401,
  );
  const store = new MemorySecurityStore(),
    tokens = new OpaqueTokens(store, 'session'),
    session = await tokens.issue({ id: 42 });
  const csrf = CSRFProtect({ secret: config.secret });
  api.use(csrf);
  api.post('/session', { auth: SessionAuth({ store }) }, (req) => req.user);
  const csrfToken = csrf.issue(session),
    headers = {
      origin: 'http://localhost',
      cookie: `session_id=${session}; csrf_token=${csrfToken}`,
      'x-csrf-token': csrfToken,
    };
  assert.equal(
    (await api.handle(request('/session', { method: 'POST', headers }))).status,
    200,
  );
  assert.equal(
    (
      await api.handle(
        request('/session', {
          method: 'POST',
          headers: { ...headers, origin: 'http://evil.test' },
        }),
      )
    ).status,
    403,
  );
  await tokens.revoke(session);
  assert.equal(
    (await api.handle(request('/session', { method: 'POST', headers }))).status,
    401,
  );
  await api.close();
  const hash = await hashPassword('student-secret');
  assert.equal(await verifyPassword('student-secret', hash), true);
  assert.equal(await verifyPassword('other', hash), false);
});

test('async validators, exact decimals and partial models retain validation', async () => {
  class Student extends Model {
    static override fields = {
      email: fields
        .email()
        .refineAsync(
          async (email) => !email.startsWith('taken'),
          'Already registered',
        ),
      balance: fields.decimal({ maxDigits: 20, decimalPlaces: 2 }),
    };
  }
  assert.throws(
    () => Student.parse({ email: 'new@example.com', balance: '1.00' }),
    /parseAsync/,
  );
  assert.deepEqual(
    await Student.parseAsync({
      email: 'new@example.com',
      balance: '123456789012345678.01',
    }),
    { email: 'new@example.com', balance: '123456789012345678.01' },
  );
  assert.equal(
    (
      await Student.safeParseAsync({
        email: 'taken@example.com',
        balance: '1.00',
      })
    ).success,
    false,
  );
  assert.deepEqual(await Student.partial().parseAsync({}), {});
});

class Item extends Entity {
  static override table = 'items';
  static override columns = {
    id: column.id(),
    name: column.string().unique(),
    active: column.boolean().default(true),
    amount: column.decimal(20, 2),
    large: column.bigInteger(),
  };
}
test('worker SQLite supports exact values, concurrent transactions and shared security storage', async () => {
  const db = new AsyncDatabase(':memory:', { namespace: 'school' });
  try {
    await db.createTables([Item]);
    const items = db.repository(Item);
    const first = await items.create({
      name: 'first',
      amount: '123456789012345678.01',
      large: 9223372036854775807n,
    });
    assert.equal(first.active, true);
    assert.equal(first.large, 9223372036854775807n);
    assert.equal(first.amount, '123456789012345678.01');
    await assert.rejects(
      db.transaction(async () => {
        await items.create({ name: 'rollback', amount: '1.00', large: 1n });
        throw new Error('rollback');
      }),
      /rollback/,
    );
    assert.equal(await items.count(), 1);
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        db.transaction(() =>
          items.create({
            name: `parallel${i}`,
            amount: '0.01',
            large: BigInt(i),
          }),
        ),
      ),
    );
    assert.equal(await items.count(), 6);
    assert.equal(
      await items.query().aggregate('sum', 'amount'),
      '123456789012345678.06',
    );
    const store = new AsyncSQLStore(db);
    await store.set('one', 'secret', 60);
    assert.deepEqual(
      await Promise.all([store.take('one'), store.take('one')]),
      ['secret', undefined],
    );
    const counts = await Promise.all(
      Array.from({ length: 4 }, () => store.consume('limit', 2, 60)),
    );
    assert.equal(counts.filter((x) => x.allowed).length, 2);
  } finally {
    await db.close();
  }
});

test('migration checksums, rollback and durable job retries are enforced', async () => {
  const db = new SQLiteDatabase();
  try {
    const runner = new MigrationRunner(db),
      migrations = [
        {
          id: '001',
          up: (db: SQLiteDatabase) =>
            db.execute('CREATE TABLE sample (id INTEGER PRIMARY KEY)'),
          down: (db: SQLiteDatabase) => db.execute('DROP TABLE sample'),
        },
      ];
    assert.deepEqual(runner.apply(migrations), ['001']);
    assert.deepEqual(runner.apply(migrations), []);
    assert.throws(
      () => runner.status([{ ...migrations[0]!, checksum: 'changed' }]),
      /checksum/,
    );
    assert.deepEqual(runner.rollback(migrations), ['001']);
    const queue = new BackgroundQueue(db);
    let calls = 0;
    queue.register('retry', () => {
      if (++calls === 1) throw new Error('temporary');
      return 'complete';
    });
    const id = queue.enqueue('retry', [], { backoff: 0, maxAttempts: 2 });
    await queue.runNext();
    assert.equal(queue.get(id)?.status, 'queued');
    await queue.runNext();
    assert.equal(queue.get(id)?.status, 'completed');
    assert.equal(queue.get(id)?.attempts, 2);
  } finally {
    db.close();
  }
});

test('GraphQL supports queries and rejects GET mutations; SOAP serves WSDL and rejects entities', async () => {
  const api = app();
  const schema = new GraphQLSchema({
    query: new GraphQLObjectType({
      name: 'Query',
      fields: { hello: { type: GraphQLString, resolve: () => 'student' } },
    }),
    mutation: new GraphQLObjectType({
      name: 'Mutation',
      fields: { change: { type: GraphQLString, resolve: () => 'changed' } },
    }),
  });
  api.includeRouter(new GraphQLRouter(schema).router);
  let response = await api.handle(request('/graphql?query=%7Bhello%7D'));
  assert.deepEqual(await response.json(), { data: { hello: 'student' } });
  assert.equal(
    (await api.handle(request('/graphql?query=mutation%7Bchange%7D'))).status,
    405,
  );
  const soap = new SOAPService('School', 'urn:school');
  soap.operation(
    'Add',
    { a: 'int', b: 'int' },
    'int',
    (args) => Number(args.a) + Number(args.b),
  );
  api.includeRouter(soap.router());
  assert.match(
    await (await api.handle(request('/soap?wsdl'))).text(),
    /SchoolBinding/,
  );
  const xml =
    '<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><Add xmlns="urn:school"><a>2</a><b>3</b></Add></soap:Body></soap:Envelope>';
  response = await api.handle(
    request('/soap', {
      method: 'POST',
      headers: { 'content-type': 'text/xml' },
      body: xml,
    }),
  );
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<result>5<\/result>/);
  response = await api.handle(
    request('/soap', {
      method: 'POST',
      headers: { 'content-type': 'text/xml' },
      body: '<!DOCTYPE foo [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + xml,
    }),
  );
  assert.equal(response.status, 500);
  assert.doesNotMatch(await response.text(), /root:/);
  await api.close();
});
