import assert from 'node:assert/strict';
import test from 'node:test';
import { LenJS, Model, fields, HttpError } from '../src/index.js';

class Input extends Model {
  static override fields = { name: fields.string().minLength(2) };
}
class Params extends Model {
  static override fields = {
    id: fields.coerce
      .number()
      .refine(Number.isSafeInteger, 'Expected an integer')
      .min(1),
  };
}
class Query extends Model {
  static override fields = { limit: fields.coerce.number().default(20) };
}
function request(path: string, method = 'GET', body?: unknown) {
  return new Request(`http://localhost${path}`, {
    method,
    ...(body !== undefined
      ? {
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }
      : {}),
  });
}

test('simple handlers return JSON, support async and match each HTTP method', async () => {
  const app = new LenJS();
  app.get('/students', () => [{ name: 'Ada' }]);
  app.post('/students', { body: Input, status: 201 }, async ({ body }) => body);
  app.put('/students/{id}', ({ params }) => ({ updated: params.id }));
  app.patch('/students/{id}', () => ({ patched: true }));
  app.delete('/students/{id}', () => new Response(null, { status: 204 }));
  assert.deepEqual(await (await app.handle(request('/students'))).json(), [
    { name: 'Ada' },
  ]);
  const created = await app.handle(
    request('/students', 'POST', { name: 'Ada' }),
  );
  assert.equal(created.status, 201);
  assert.deepEqual(await created.json(), { name: 'Ada' });
  assert.deepEqual(
    await (await app.handle(request('/students/2', 'PUT'))).json(),
    { updated: '2' },
  );
  assert.equal((await app.handle(request('/students/2', 'PATCH'))).status, 200);
  assert.equal(
    (await app.handle(request('/students/2', 'DELETE'))).status,
    204,
  );
});

test('route models validate body, query and path values with inferred types', async () => {
  const app = new LenJS();
  app.post(
    '/students/{id}',
    { body: Input, params: Params, query: Query },
    ({ body, params, query }) => {
      const name: string = body.name;
      const id: number = params.id;
      const limit: number = query.limit;
      // @ts-expect-error validated age is not a property on Input
      void body.age;
      // @ts-expect-error parsed id is numeric
      const wrong: string = params.id;
      void wrong;
      return { name, id, limit };
    },
  );
  const response = await app.handle(
    request('/students/3?limit=5', 'POST', { name: 'Ada' }),
  );
  assert.deepEqual(await response.json(), { name: 'Ada', id: 3, limit: 5 });
  for (const [path, data] of [
    ['/students/invalid', { name: 'Ada' }],
    ['/students/1', { name: 'X' }],
    ['/students/1?extra=1', { name: 'Ada' }],
  ] as const)
    assert.equal((await app.handle(request(path, 'POST', data))).status, 422);
  assert.equal(
    (
      await app.handle(
        request('/students/1?limit=1&limit=2', 'POST', { name: 'Ada' }),
      )
    ).status,
    400,
  );
});

test('matching handles literal characters, decoding, static paths and trailing slash', async () => {
  const app = new LenJS();
  app.get('/students/{id}', ({ params }) => params);
  app.get('/students/search', () => ({ search: true }));
  app.get('/v1.0', () => true);
  app.post('/only-post', () => true);
  assert.deepEqual(
    await (await app.handle(request('/students/search'))).json(),
    { search: true },
  );
  assert.deepEqual(
    await (await app.handle(request('/students/Ada%20Okafor/'))).json(),
    { id: 'Ada Okafor' },
  );
  assert.equal((await app.handle(request('/students/%FF'))).status, 400);
  assert.equal((await app.handle(request('/v1x0'))).status, 404);
  assert.equal((await app.handle(request('/missing'))).status, 404);
  const method = await app.handle(request('/v1.0', 'POST'));
  assert.equal(method.status, 405);
  assert.equal(method.headers.get('allow'), 'GET, HEAD');
  const head = await app.handle(request('/v1.0', 'HEAD'));
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const methodHead = await app.handle(request('/only-post', 'HEAD'));
  assert.equal(methodHead.status, 405);
  assert.equal(await methodHead.text(), '');
});

test('invalid JSON, media type and oversized body return clear HTTP errors', async () => {
  const app = new LenJS({ maxBodySize: 30 });
  app.post('/students', { body: Input }, ({ body }) => body);
  assert.equal(
    (
      await app.handle(
        new Request('http://localhost/students', {
          method: 'POST',
          body: '{}',
        }),
      )
    ).status,
    415,
  );
  assert.equal(
    (
      await app.handle(
        new Request('http://localhost/students', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{bad',
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (await app.handle(request('/students', 'POST', { name: 'a'.repeat(100) })))
      .status,
    413,
  );
  const invalid = await app.handle(request('/students', 'POST', { name: 'X' }));
  assert.deepEqual((await invalid.json()).issues[0].path, ['name']);
});

test('HttpError is public; unexpected errors are redacted and hooks customize responses', async () => {
  const errors: unknown[] = [];
  const app = new LenJS({
    logger: (error) => {
      errors.push(error);
    },
    onError: (error) =>
      error instanceof Error && error.message === 'conflict'
        ? Response.json({ error: 'Already exists' }, { status: 409 })
        : undefined,
  });
  app.get('/missing', () => {
    throw new HttpError(404, 'Student not found');
  });
  app.get('/failure', () => {
    throw new Error('private database credentials');
  });
  app.get('/conflict', () => {
    throw new Error('conflict');
  });
  assert.equal((await app.handle(request('/missing'))).status, 404);
  const response = await app.handle(request('/failure'));
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Internal server error' });
  assert.equal(errors.length, 1);
  assert.equal((await app.handle(request('/conflict'))).status, 409);
});

test('registration rejects duplicates and invalid path declarations', () => {
  const app = new LenJS();
  app.get('/students/{id}', () => null);
  assert.throws(
    () => app.get('/students/{name}', () => null),
    /Duplicate route/,
  );
  assert.throws(() => app.get('students', () => null), /start with/);
  assert.throws(
    () => app.get('/students/{id}/{id}', () => null),
    /Duplicate path parameter/,
  );
  assert.throws(() => app.get('/students?x=1', () => null), /query/);
  assert.throws(() => new LenJS({ maxBodySize: 0 }), /positive safe integer/);
});

test('the minimal function-handler example accepts colon parameters and returns JSON', async () => {
  const app = new LenJS();
  app.get('/', function () {
    return { message: 'Hello from LenJS!' };
  });
  app.get('/users/:id', function (req) {
    return { id: req.params.id };
  });
  assert.deepEqual(await (await app.handle(request('/'))).json(), {
    message: 'Hello from LenJS!',
  });
  assert.deepEqual(await (await app.handle(request('/users/42'))).json(), {
    id: '42',
  });
  assert.deepEqual(
    await (await app.handle(request('/users/Ada%20Okafor/'))).json(),
    { id: 'Ada Okafor' },
  );
  assert.equal((await app.handle(request('/users'))).status, 404);
  assert.ok(app.openapi().paths['/users/{id}']?.get);
  assert.equal(app.openapi().paths['/users/:id'], undefined);
});

test('both parameter syntaxes share validation, matching and duplicate detection', async () => {
  const app = new LenJS();
  app.get('/users/:id', { params: Params }, ({ params }) => ({
    id: params.id,
  }));
  app.post('/users/{id}', { params: Params }, ({ params }) => ({
    id: params.id,
  }));
  assert.deepEqual(await (await app.handle(request('/users/3'))).json(), {
    id: 3,
  });
  assert.equal((await app.handle(request('/users/invalid'))).status, 422);
  assert.throws(() => app.get('/users/{id}', () => null), /Duplicate route/);
  assert.throws(
    () => app.patch('/users/:name', () => null),
    /consistent across methods/,
  );
  assert.throws(
    () => app.get('/users/:id/:id', () => null),
    /Duplicate path parameter/,
  );
  for (const path of ['/users/:', '/users/:1bad', '/users/:id-suffix'])
    assert.throws(() => app.get(path, () => null), /path parameters/);
  const nested = new LenJS();
  nested.get('/users/:id/courses/:courseId', function (req) {
    return req.params;
  });
  assert.deepEqual(
    await (await nested.handle(request('/users/1/courses/2'))).json(),
    { id: '1', courseId: '2' },
  );
});
