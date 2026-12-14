# Advanced LenJS usage

All examples assume an ESM project and a built or installed LenJS package. Start with the minimal example in the root README.

## Durable jobs and cache

```js
const queue = await app.jobs();
queue.register('notify', async (studentId) => {
  // Make external side effects idempotent for this student/job.
  return { studentId, sent: true };
});
const id = await queue.enqueue('notify', [1], { maxAttempts: 3, backoff: 1 });
await queue.runNext();
console.log(await queue.get(id));

await app.cache.set('students:count', 42, 60);
console.log(await app.cache.get('students:count'));
```

The worker command loads `registerJobs(queue)` from `app/jobs.js` or `.ts`. Use the same registered handler names in producers and workers. Jobs persist arguments and results as JSON, support delays, retries and renewable leases, and provide at-least-once delivery. A process-local background task is lighter:

```js
app.post('/notify', (req) => {
  req.background.addTask(async () => console.log('Notification requested'));
  return { queued: true };
});
```

Memory cache values are isolated copies. Database/Redis cache and security storage are selected independently in settings. Shared backends are necessary for quotas, sessions and OAuth state across processes. Redis keys and database tables are namespaced by project.

## WebSockets

```js
app.websocket(
  '/ws/:room',
  {
    allowedOrigins: ['https://school.example'],
    maxMessageSize: 65536,
  },
  async (socket, req) => {
    await socket.sendJSON({ room: req.params.room });
    for await (const message of socket) {
      if (typeof message === 'string') await socket.sendText(message);
      else await socket.sendBytes(message);
    }
  },
);
```

Authorization runs before upgrade. Use `auth` as with HTTP routes. An explicit Origin allow-list is required, including for non-browser clients. `receiveText`, `receiveBytes`, `receiveJSON`, corresponding send helpers and `close` are available. Payloads, pending messages and outgoing buffering are bounded. Mounted applications retain WebSocket routes.

`WebSocketService` provides named rooms, protocol ping/pong heartbeats and room/connection limits. See its constructor types for `chat`, `video`, `chat_video`, `json`, `message` and `byte` modes. Video mode relays signaling; it does not transport video or provide TURN. Room membership is local to one Node process.

## GraphQL

```js
import {
  GraphQLRouter,
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLString,
} from 'lenapijs/graphql';
const schema = new GraphQLSchema({
  query: new GraphQLObjectType({
    name: 'Query',
    fields: {
      hello: { type: GraphQLString, resolve: () => 'Hello from LenJS' },
    },
  }),
});
app.includeRouter(
  new GraphQLRouter(schema, {
    path: '/graphql',
    introspection: false,
    maxDepth: 20,
    maxFields: 1000,
  }).router,
);
```

POST accepts GraphQL JSON; GET accepts query operations only. Variables and operation names are supported. Query length, tokens, depth and expanded field counts are bounded. Resolver authorization remains application logic. This HTTP adapter does not implement a GraphQL subscription transport.

## SOAP 1.1

```js
import { SOAPService } from 'lenapijs/soap';
const school = new SOAPService('School', 'urn:school');
school.operation('Add', { a: 'int', b: 'int' }, 'int', ({ a, b }) => a + b);
app.includeRouter(school.router({ path: '/soap' }));
```

GET `/soap?wsdl` returns the WSDL. POST accepts the SOAP 1.1 envelope namespace and the configured operation namespace. Operations use scalar `string`, `int`, `float` or `boolean` arguments/results. XML entities/DOCTYPEs are rejected and faults redact internal exceptions. Arbitrary complex WSDL contracts are outside this scalar adapter.

## Admin

```js
import { AdminSite } from 'lenapijs/admin';
import { UserService, AdminUser } from 'lenapijs/auth';
const database = await app.database();
const admins = new UserService(database, AdminUser);
const admin = new AdminSite({
  auth: admins.authenticator('basic_login'),
  users: admins,
  monitoring: true,
});
admin.register(Student, database, { fields: ['name', 'age'], readonly: [] });
admin.install(app);
```

Only registered model fields are exposed. Credentials and privileged account fields are always excluded from ordinary model views. Staff permissions are model-specific `view`, `read`, `write`, `delete`; superusers have full model access. Readonly fields cannot be patched. The API supports record listing, detail, editing and deletion. Superusers can create admin accounts, change model permissions and inspect process CPU/RAM metrics. The browser keeps credentials in memory and clears them on logout; use HTTPS for network deployments. The last active superuser cannot be disabled or demoted through account management.

Generated projects discover `registerAdmin(admin, database)` in `app/admin.js` or `.ts`. Enable it with `adminEnabled: true`, and run migrations plus `createsuperuser` first. `adminMonitoringEnabled` controls the resource monitor. Child registrations can appear in the parent registry under `projectName:modelName` even if the child UI is disabled.

## Social sign-in

```js
import { SocialAuth } from 'lenapijs/social';
const social = new SocialAuth({
  store: yourSharedSecurityStore,
  providers: {
    google: {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      redirectUri: 'https://school.example/auth/google/callback',
    },
  },
  onLogin: async (identity, user, req) => {
    // Issue your chosen session or token here.
    return Response.json({ identity });
  },
});
app.includeRouter(social.router());
```

Google uses PKCE by default; configure `pkce` for other providers when supported. State is browser-bound, expires and is consumed once. Provider subjects identify accounts; email matches do not silently link identities. Supply `users: new UserService(database), autoRegister: true` for explicit automatic registration. The callback does not issue application credentials unless your `onLogin` does so. Set `cookieSecure: false` only for localhost development.

## MongoDB

```js
import { MongoDatabase, MongoDocument } from 'lenapijs/mongodb';
import { fields } from 'lenapijs';
class Student extends MongoDocument {
  static collectionName = 'students';
  static fields = { name: fields.string(), age: fields.integer() };
  static indexes = [{ fields: { name: 1 }, unique: true }];
}
const database = new MongoDatabase(process.env.MONGO_URL, 'school', 'school');
await Student.initialize(database);
const student = await Student.create({ name: 'Ada', age: 20 });
student.age = 21;
await student.save();
const page = await Student.filter({ age__gte: 18 })
  .orderBy('name')
  .paginate(1, 20);
await database.close();
```

Document IDs are ObjectId strings. Numeric Entity repositories are also available for built-in users/admin accounts. MongoDB does not enforce SQL foreign keys or SQL cascade semantics. Use explicit document references and transactions for application relationships. Transactional operations require a replica set; schema/index migrations use a renewable lock and explicit migration functions.

## Files

Multipart values are available in `req.files[fieldName]` as arrays of `UploadFile` objects. `save` and `saveImage` return generated relative paths; `saveImage` accepts supported raster signatures. Private files require an authenticated route:

```js
app.post('/avatar', { auth }, async (req) => {
  const file = req.files.avatar?.[0];
  if (!file) throw new HttpError(422, 'Avatar required');
  return { path: await file.saveImage('avatars', { root: 'private_media' }) };
});
app.get('/avatar/:name', { auth }, (req) =>
  app.privateFile('avatars/' + req.params.name),
);
```

Paths are confined to the configured roots, writes use exclusive generated names, and private responses use `no-store`. Image signature checks are not malware scanning or full image decoding.

## AI, logging and fake data

```js
import { OpenAI, Ollama, Faker, getLogger } from 'lenapijs';
const openai = new OpenAI({ model: 'gpt-4.1-mini' });
const answer = await openai.responses('Explain an API in one sentence.');
const ollama = new Ollama({ model: 'qwen3:0.6b' });
const local = await ollama.chat([{ role: 'user', content: 'Hello' }]);
const fake = new Faker('en', 42);
getLogger('school').info(fake.name());
```

The AI clients return provider JSON, use request timeouts and support non-streaming responses/chat/embeddings (plus Ollama generation). OpenAI reads `OPENAI_API_KEY`. Configure `baseUrl` for an alternate endpoint. Faker exposes its full provider as `fake.provider`, with optional reproducible seeds. External services and model availability remain deployment configuration.
