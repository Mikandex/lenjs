import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { LenJS, MemorySecurityStore, OIDCAuth } from '../src/index.js';
import { SocialAuth } from '../src/social.js';
import { AsyncDatabase, dialectSQL } from '../src/db/async.js';
import {
  UserService,
  User,
  AdminUser,
  frameworkEntities,
} from '../src/auth.js';
import { AdminSite } from '../src/admin.js';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { WebSocket } from 'ws';
const request = (path: string, options: RequestInit = {}) =>
  new Request(`http://localhost${path}`, options);
const app = () => new LenJS({ loadSettings: false, securityStorage: 'memory' });

test('OIDC verifies asymmetric signatures against the configured issuer and audience', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256'),
    jwk = await exportJWK(publicKey);
  jwk.kid = 'school';
  const api = app();
  api.get(
    '/private',
    {
      auth: OIDCAuth({
        issuer: 'https://identity.test',
        audience: 'school',
        jwks: { keys: [jwk] },
      }),
    },
    (req) => req.user,
  );
  const token = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'school' })
    .setIssuer('https://identity.test')
    .setAudience('school')
    .setSubject('student')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(privateKey);
  assert.equal(
    (
      await api.handle(
        request('/private', { headers: { authorization: `Bearer ${token}` } }),
      )
    ).status,
    200,
  );
  assert.equal(
    (
      await api.handle(
        request('/private', {
          headers: { authorization: `Bearer ${token.slice(0, -5)}wrong` },
        }),
      )
    ).status,
    401,
  );
  await api.close();
});

test('social login binds state to the browser, uses PKCE and rejects callback replay', async () => {
  let exchanges = 0;
  const mock: typeof fetch = async (input, init) => {
    if (String(input).includes('/token')) {
      exchanges++;
      assert.ok(new URLSearchParams(String(init?.body)).has('code_verifier'));
      return Response.json({ access_token: 'provider-token' });
    }
    return Response.json({
      sub: '123',
      email: 'student@example.test',
      email_verified: true,
      name: 'Student',
    });
  };
  const api = app();
  api.includeRouter(
    new SocialAuth({
      providers: {
        google: {
          clientId: 'test-id',
          clientSecret: 'test-secret',
          redirectUri: 'http://localhost/auth/google/callback',
          cookieSecure: false,
        },
      },
      store: new MemorySecurityStore(),
      fetch: mock,
      onLogin: () => Response.redirect('http://localhost/welcome'),
    }).router(),
  );
  const login = await api.handle(request('/auth/google/login'));
  assert.equal(login.status, 302);
  const authorization = new URL(login.headers.get('location')!);
  assert.ok(authorization.searchParams.has('code_challenge'));
  const state = authorization.searchParams.get('state')!,
    cookie = login.headers.getSetCookie()[0]!.split(';')[0]!;
  assert.equal(
    (
      await api.handle(
        request(`/auth/google/callback?state=${state}&code=test`),
      )
    ).status,
    400,
  );
  const response = await api.handle(
    request(`/auth/google/callback?state=${state}&code=test`, {
      headers: { cookie },
    }),
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(exchanges, 1);
  assert.equal(
    (
      await api.handle(
        request(`/auth/google/callback?state=${state}&code=test`, {
          headers: { cookie },
        }),
      )
    ).status,
    400,
  );
  await api.close();
});

test('user accounts redact credentials and protect the last active superuser', async () => {
  const db = new AsyncDatabase(':memory:');
  try {
    await db.createTables(frameworkEntities);
    const users = new UserService(db);
    const user = await users.register(
      { username: 'student', password: 'student-secret' },
      { apiKey: true },
    );
    assert.ok(user.apiKey);
    assert.equal('passwordHash' in user, false);
    assert.equal('apiKeyDigest' in user, false);
    assert.equal(
      (await users.verify('student', 'student-secret'))?.id,
      user.id,
    );
    assert.equal(await users.verify('student', 'wrong'), undefined);
    const admins = new UserService(db, AdminUser),
      admin = await admins.createAdmin({
        username: 'superadmin',
        password: 'admin-secret',
        superuser: true,
      });
    await assert.rejects(
      admins.updateAdmin(admin.id, { isActive: false }),
      /last active superuser/,
    );
    assert.ok(await admins.get(admin.id));
  } finally {
    await db.close();
  }
});

test('admin enforces registered fields, permissions, readonly values and monitor access', async () => {
  const db = new AsyncDatabase(':memory:');
  const api = app();
  try {
    await db.createTables([User]);
    const users = new UserService(db),
      user = await users.register({
        username: 'student',
        password: 'student-secret',
      });
    const auth = Object.assign(
      (context: import('../src/context.js').RequestContext) =>
        context.request.headers.get('authorization') === 'super'
          ? { isSuperuser: true }
          : { isStaff: true, permissions: { lenjs_users: ['view', 'read'] } },
      { schemeName: 'TestAdmin', scheme: { type: 'http', scheme: 'bearer' } },
    );
    const site = new AdminSite({ auth, monitoring: true });
    site.register(User, db, {
      fields: ['username', 'email', 'passwordHash'],
      readonly: ['username'],
    });
    site.install(api);
    let response = await api.handle(request('/admin/api/models/lenjs_users'));
    const data = await response.json();
    assert.equal(data.data[0].username, 'student');
    assert.equal('passwordHash' in data.data[0], false);
    const mutation = {
      method: 'PATCH',
      headers: {
        authorization: 'super',
        'content-type': 'application/json',
        'x-lenjs-admin': '1',
      },
      body: JSON.stringify({ username: 'changed' }),
    };
    assert.equal(
      (
        await api.handle(
          request(`/admin/api/models/lenjs_users/${user.id}`, mutation),
        )
      ).status,
      422,
    );
    assert.equal((await api.handle(request('/admin/api/monitor'))).status, 403);
    assert.equal(
      (
        await api.handle(
          request('/admin/api/monitor', {
            headers: { authorization: 'super' },
          }),
        )
      ).status,
      200,
    );
  } finally {
    await api.close();
    await db.close();
  }
});

test('native WebSockets enforce origins and echo text on an ephemeral listener', async () => {
  const api = app();
  api.websocket(
    '/ws/:room',
    { allowedOrigins: ['https://school.test'] },
    async (socket, context) => {
      await socket.sendJSON({ room: context.params.room });
      await socket.sendText(await socket.receiveText());
      socket.close();
    },
  );
  const server = api.listen(0);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  try {
    const client = new WebSocket(
      `ws://127.0.0.1:${address.port}/ws/classroom`,
      { origin: 'https://school.test' },
    );
    const welcome = once(client, 'message');
    await once(client, 'open');
    assert.deepEqual(JSON.parse(String((await welcome)[0])), {
      room: 'classroom',
    });
    const echoed = once(client, 'message');
    client.send('hello');
    assert.equal(String((await echoed)[0]), 'hello');
    await once(client, 'close');
    await new Promise<void>((resolve, reject) => {
      const rejected = new WebSocket(
        `ws://127.0.0.1:${address.port}/ws/classroom`,
        { origin: 'https://evil.test' },
      );
      rejected.on('unexpected-response', (_request, response) => {
        assert.equal(response.statusCode, 403);
        response.resume();
        resolve();
      });
      rejected.on('open', () => {
        rejected.close();
        reject(new Error('Origin was accepted'));
      });
      rejected.on('error', () => {});
    });
  } finally {
    await api.close();
  }
});

test('SQL dialect translation keeps literals intact and uses backend parameters', () => {
  assert.equal(
    dialectSQL(
      `SELECT '?' AS literal FROM "users" WHERE "id" IS ? AND "email" IS NOT ?`,
      'postgresql',
    ),
    `SELECT '?' AS literal FROM "users" WHERE "id" IS NOT DISTINCT FROM $1 AND "email" IS DISTINCT FROM $2`,
  );
  assert.equal(
    dialectSQL('SELECT "value" FROM _lenjs_store WHERE "key"=?', 'mysql'),
    'SELECT `value` FROM _lenjs_store WHERE `key`=?',
  );
});
