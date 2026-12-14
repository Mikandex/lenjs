import assert from 'node:assert/strict';
import test from 'node:test';
import { LenJS, Model, fields } from '../src/index.js';

const request = (path: string, method = 'GET') =>
  new Request(`http://localhost${path}`, { method });
class CreateStudent extends Model {
  static override fields = {
    name: fields.string().minLength(2),
    email: fields.email(),
    active: fields.boolean().default(true),
  };
}
class Student extends Model {
  static override fields = {
    id: fields.integer(),
    name: fields.string(),
    email: fields.email(),
    active: fields.boolean(),
  };
}
class Query extends Model {
  static override fields = {
    limit: fields.coerce.number().default(20),
    course: fields.string().optional(),
  };
}
class Params extends Model {
  static override fields = { id: fields.coerce.number() };
}

test('default /docs and /docs/ serve Swagger UI and /openapi.json serves the specification', async () => {
  const app = new LenJS({
    title: 'Student API',
    version: '1.0.0',
    description: 'Student records',
  });
  app.get('/students', () => []);
  for (const path of ['/docs', '/docs/']) {
    const response = await app.handle(request(path));
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/html/);
    assert.match(await response.text(), /Student API — Swagger UI/);
  }
  const response = await app.handle(request('/openapi.json'));
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type')!, /application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const document = await response.json();
  assert.equal(document.openapi, '3.1.0');
  assert.deepEqual(document.info, {
    title: 'Student API',
    version: '1.0.0',
    description: 'Student records',
  });
  assert.ok(document.paths['/students'].get);
  assert.equal(document.paths['/docs'], undefined);
  assert.equal(document.paths['/openapi.json'], undefined);
  assert.equal((await app.handle(request('/docs', 'POST'))).status, 405);
  assert.equal(await (await app.handle(request('/docs', 'HEAD'))).text(), '');
  assert.equal(
    await (await app.handle(request('/openapi.json', 'HEAD'))).text(),
    '',
  );
});

test('registered models generate reusable request/response schemas and parameters', () => {
  const app = new LenJS();
  app.post(
    '/students/{id}',
    {
      body: CreateStudent,
      params: Params,
      query: Query,
      response: Student,
      status: 201,
      summary: 'Create a student',
      description: 'Add a validated student',
      tags: ['Students'],
      operationId: 'createStudent',
    },
    ({ body, params }) => ({ ...body, id: params.id }),
  );
  const document = app.openapi();
  const operation = document.paths['/students/{id}']!.post!;
  assert.equal(operation.operationId, 'createStudent');
  assert.equal(operation.summary, 'Create a student');
  assert.deepEqual(operation.tags, ['Students']);
  assert.deepEqual(operation.parameters, [
    { name: 'id', in: 'path', required: true, schema: { type: 'number' } },
    { name: 'limit', in: 'query', required: false, schema: { type: 'number' } },
    {
      name: 'course',
      in: 'query',
      required: false,
      schema: { type: 'string' },
    },
  ]);
  assert.deepEqual(operation.requestBody, {
    required: true,
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/CreateStudent' },
      },
    },
  });
  assert.deepEqual(
    operation.responses['201']!.content!['application/json']!.schema,
    { $ref: '#/components/schemas/Student' },
  );
  assert.deepEqual(document.components.schemas.CreateStudent!.required, [
    'name',
    'email',
  ]);
  assert.ok(operation.responses['422']);
  assert.ok(operation.responses['400']);
  assert.ok(operation.responses['413']);
  assert.ok(operation.responses['415']);
  assert.ok(operation.responses['500']);
});

test('untyped route parameters are documented and snapshots update after registration', () => {
  const app = new LenJS();
  app.get('/students/{id}/', () => null);
  const initial = app.openapi();
  assert.deepEqual(initial.paths['/students/{id}']!.get!.parameters, [
    { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
  ]);
  app.delete('/students/{id}', { status: 204 }, () => undefined);
  assert.equal(initial.paths['/students/{id}']!.delete, undefined);
  assert.deepEqual(
    app.openapi().paths['/students/{id}']!.delete!.responses['204'],
    { description: 'Successful response' },
  );
  assert.deepEqual(new LenJS().openapi().paths, {});
});

test('component naming handles identical model names without corrupting references', () => {
  const First = class Shared extends Model {
    static override fields = { first: fields.string() };
  };
  const Second = class Shared extends Model {
    static override fields = { second: fields.integer() };
  };
  const app = new LenJS();
  app.post('/first', { body: First }, () => null);
  app.post('/second', { body: Second }, () => null);
  app.post('/again', { body: First }, () => null);
  const document = app.openapi();
  assert.deepEqual(Object.keys(document.components.schemas), [
    'Shared',
    'Shared_2',
  ]);
  assert.deepEqual(document.components.schemas.Shared!.required, ['first']);
  assert.deepEqual(document.components.schemas.Shared_2!.required, ['second']);
  assert.equal(
    document.paths['/again']!.post!.requestBody!.content['application/json']!
      .schema.$ref,
    '#/components/schemas/Shared',
  );
});

test('Swagger assets are local, functional distributions with no external initializer dependency', async () => {
  const app = new LenJS({ title: '<script>alert(1)</script>' });
  const html = await (await app.handle(request('/docs'))).text();
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  assert.doesNotMatch(html, /https?:\/\//);
  for (const [name, type] of [
    ['swagger-ui.css', 'text/css'],
    ['swagger-ui-bundle.js', 'application/javascript'],
  ] as const) {
    const response = await app.handle(request(`/docs/assets/${name}`));
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('content-type')!.startsWith(type));
    assert.ok((await response.arrayBuffer()).byteLength > 1000);
  }
  const initializer = await (
    await app.handle(request('/docs/assets/swagger-initializer.js'))
  ).text();
  assert.match(initializer, /SwaggerUIBundle/);
  assert.match(initializer, /url: ['"]\/openapi.json['"]/);
  assert.match(initializer, /validatorUrl: null/);
  assert.equal(
    (await app.handle(request('/docs/assets/unknown.js'))).status,
    404,
  );
});

test('documentation can be disabled; reserved paths and metadata are validated', async () => {
  const app = new LenJS({ docs: false });
  assert.equal((await app.handle(request('/docs'))).status, 404);
  assert.equal((await app.handle(request('/openapi.json'))).status, 404);
  assert.equal(
    (await app.handle(request('/docs/assets/swagger-ui.css'))).status,
    404,
  );
  app.get('/docs', () => ({ custom: true }));
  assert.deepEqual(await (await app.handle(request('/docs'))).json(), {
    custom: true,
  });
  const enabled = new LenJS();
  enabled.get('/records/{id}', () => null);
  assert.throws(
    () => enabled.post('/records/{name}', () => null),
    /consistent across methods/,
  );
  const generatedId =
    enabled.openapi().paths['/records/{id}']!.get!.operationId;
  assert.throws(
    () => enabled.get('/collision', { operationId: generatedId }, () => null),
    /Duplicate operationId/,
  );
  assert.throws(() => enabled.get('/docs', () => null), /reserved/);
  assert.throws(() => enabled.get('/openapi.json', () => null), /reserved/);
  assert.throws(
    () => enabled.get('/students/{other}', { params: Params }, () => null),
    /match route/,
  );
  enabled.get('/first', { operationId: 'same' }, () => null);
  assert.throws(
    () => enabled.get('/second', { operationId: 'same' }, () => null),
    /Duplicate operationId/,
  );
  assert.throws(
    () =>
      enabled.get('/invalid', { status: 204, response: Student }, () => null),
    /Bodyless/,
  );
});

test('response models validate actual output and invalid server data returns 500 rather than 422', async () => {
  const logged: unknown[] = [];
  const app = new LenJS({
    logger: (error) => {
      logged.push(error);
    },
  });
  app.get('/valid', { response: Student }, () => ({
    id: 1,
    name: 'Ada',
    email: 'ada@example.com',
    active: true,
  }));
  app.get('/invalid', { response: Student }, () => ({
    name: 'Missing fields',
  }));
  app.get('/explicit', { response: Student }, () =>
    Response.json({ error: 'No student' }, { status: 404 }),
  );
  app.delete('/delete', { status: 204 }, () => undefined);
  assert.equal((await app.handle(request('/valid'))).status, 200);
  const invalid = await app.handle(request('/invalid'));
  assert.equal(invalid.status, 500);
  assert.deepEqual(await invalid.json(), { error: 'Internal server error' });
  assert.equal(logged.length, 1);
  assert.equal((await app.handle(request('/explicit'))).status, 404);
  const deleted = await app.handle(request('/delete', 'DELETE'));
  assert.equal(deleted.status, 204);
  assert.equal(await deleted.text(), '');
});
