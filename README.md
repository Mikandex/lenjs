# LenJS

JavaScript and TypeScript backend services with runtime models, SQL relationships, migrations, authentication and built-in API documentation. The API stays small:

```js
import { LenJS } from 'lenapijs';

const app = new LenJS();

app.get('/', function () {
  return { message: 'Hello from LenJS!' };
});

app.get('/users/:id', function (req) {
  return { id: req.params.id };
});

app.listen(3009);
```

Open `/docs` for Swagger UI, `/redoc` for ReDoc, or `/openapi.json` for OpenAPI 3.1. Documentation assets are bundled locally. Supported runtimes: Node.js 22.13+ within 22.x, 24.x, and 26.15.1+ within 26.x. Prereleases and other major versions are rejected. Installation fails with an upgrade message on unsupported versions, including Node.js 26.0.0–26.15.0 affected by CVE-2026-143945. The CLI and library imports enforce the same policy when installation scripts are skipped. This guard does not guarantee that every supported release is free of other vulnerabilities; keep Node.js patched.

The npm package is **lenapijs**. This source prepares version 0.1.3; the published release remains 0.1.2 until the next publication. Import the `LenJS` application from `lenapijs`. This is a development release. The current feature expansion targets Python LenAPI **0.1.4.10**, commit `0427e2d7c4428765785ac11a61c8148339e2531b`. See [the parity and verification report](docs/PARITY.md) for coverage and remaining differences; feature coverage does not certify untested external deployments.

## Develop or create a project

```bash
npx lenapijs startproject school
cd school
npm install
npm start
```

Add `--typescript` to `startproject school` for TypeScript. Generated projects include `main.js` / `main.ts`, empty models, jobs and admin files, a minimal app export, settings, tests and a private `.env` secret. No demo routes, database setup or migrations are required to start. Generated projects install lenapijs from npm. The registry package includes compiled JavaScript and documentation assets; no framework build is required. Use --local when developing against your own framework checkout. `npm run dev` reloads changes; `npm start` does not reload. The default scaffold port is 3009.

## Install into an existing project

```bash
npm install lenapijs
```

Use Node.js 24. Commit package-lock.json to pin the installed version. GitHub installation remains available with npm install github:Mikandex/lenjs; its prepare hook builds the package automatically. The unrelated npm package named lenjs is not this framework.

For framework contributors, use `npm ci` and `npm run check` in this source checkout. `node dist/cli.js startproject school --local` links a project to the local framework instead of GitHub.

## Generated project files and settings

`startproject school` generates:

```text
school/
  main.js
  app/
    models.js
    admin.js
    jobs.js
  tests/
    app.test.js
  migrations/
  lenjs.config.json
  package.json
  .env
  .env.example
  .gitignore
  README.md
```

TypeScript projects use `.ts` instead of `.js` and also include `tsconfig.json`. The generated settings file is `lenjs.config.json`; it contains the host, port, project namespace, database URL, authentication, cache/security storage, admin settings and body limits. Secrets belong in `.env`.

```json
{
  "host": "127.0.0.1",
  "port": 3009,
  "databaseUrl": "./data/app.sqlite"
}
```

This is an excerpt: retain the other generated settings. Override the port with `LENJS_PORT` or `npx lenapijs run --port 4000`.

`node_modules/` and `package-lock.json` are added by `npm install`. Database and revision files are created later by database/migration commands. LenJS uses port 3009 by default. This correction is included in the pending 0.1.3 release; existing projects should set "port": 3009 in lenjs.config.json.

## Pydantic-style runtime models

JavaScript needs runtime schemas because TypeScript types disappear during compilation. Define a model once to validate inputs, infer TypeScript types, and produce OpenAPI schemas:

```ts
import { LenJS, Model, fields } from 'lenapijs';
import type { Infer } from 'lenapijs';

class StudentInput extends Model {
  static override fields = {
    name: fields.string().minLength(1).maxLength(120),
    email: fields.email(),
    age: fields.integer().min(0),
    active: fields.boolean().default(true),
  };
}

type Student = Infer<typeof StudentInput>;
const app = new LenJS();
app.post(
  '/students',
  { body: StudentInput, response: StudentInput, status: 201 },
  (req) => req.body,
);
app.listen(3009);
```

In JavaScript, omit `override` and the type-only declarations. Models support nested models, lazy references, arrays, objects, records, enums, literals, unions, nullable/optional values, defaults, refinements and async refinements. `parse`, `safeParse`, `parseAsync`, `safeParseAsync`, `partial`, `pick`, `omit` and `extend` are available. Unknown fields are rejected by default; `static unknownFields = 'strip'` opts into stripping.

Use `fields.coerce.integer()` explicitly for numeric query/path strings. Decimal values use strings for precision, and BigInt values serialize as strings. Validation errors return 422 with field paths. Response validation failures return 500 without exposing server data.

## Routers and dependencies

```js
import { LenJS, Router, Depends } from 'lenapijs';
const app = new LenJS();
const students = new Router({ prefix: '/students', tagName: 'Students' });
const currentSchool = Depends(() => ({ id: 1 }));

students.get('/:id', { dependencies: { school: currentSchool } }, (req) => ({
  id: req.params.id,
  school: req.dependencies.school,
}));
app.includeRouter(students);
```

`app.addRouter('/v1', router)` adds another prefix. Dependencies resolve once per request, support dependent dependencies and reject cycles. Routes support `auth`, `throttle`, `middleware`, `body`, `query`, `params`, `response`, `status`, `summary`, `description`, `tags` and `includeInSchema`.

`req` exposes the original `request`, parsed `params`, `query`, `body`, `rawBody`, `cookies`, `files`, `user`, `dependencies`, `state`, `clientIP` and `background`. JSON, URL-encoded forms and multipart uploads are supported. Reading `req.request.json()` remains possible. Incoming bodies default to 10 MiB with a 30-second read timeout; configure `maxBodySize` and `bodyTimeout`, or explicitly use `null` to disable a limit.

## Databases and migrations

- `lenapijs/db`: synchronous native SQLite entities, repositories and relationships.
- `lenapijs/async-db`: worker-thread SQLite, PostgreSQL (`pg`) and MySQL (`mysql2`).
- `lenapijs/mongodb`: MongoDB documents and repositories.

```js
import { Entity, column, relation } from 'lenapijs/db';
import { AsyncDatabase } from 'lenapijs/async-db';

class Department extends Entity {
  static table = 'departments';
  static columns = { id: column.id(), name: column.string() };
}
class Student extends Entity {
  static table = 'students';
  static columns = {
    id: column.id(),
    name: column.string(),
    departmentId: column.foreignKey(() => Department, { onDelete: 'restrict' }),
  };
  static relations = {
    department: relation.belongsTo(() => Department, {
      foreignKey: 'departmentId',
    }),
  };
}
const db = new AsyncDatabase(':memory:');
await db.createTables([Department, Student]);
const science = await db.repository(Department).create({ name: 'Science' });
await db.repository(Student).create({ name: 'Ada', departmentId: science.id });
const students = await db
  .repository(Student)
  .query()
  .withRelated('department')
  .all();
await db.close();
```

The synchronous SQLite API uses the same repository operations without `await`. Define `hasMany`, `oneToOne` (requires a unique foreign key) and `manyToMany` relations. Many-to-many collections provide `all`, `attach`, `detach` and `sync`. [Database documentation](docs/DATABASE.md) includes the original student/department/course example.

Repositories support bulk writes, query filters, sorting, search, typed projections, pagination, aggregates, explicit transactions, savepoints, signals and commit callbacks. `withRelated()` batches related SQL rows. Optional `namespace` separates project tables in a shared database. Use exact string decimals and signed 64-bit BigInt columns when JavaScript numbers are insufficient.

```bash
npx lenapijs migration
lenapijs migration --dry-run
npx lenapijs migrate
lenapijs migration status
lenapijs migration rollback --steps 1
```

Bare `npx lenapijs migration` detects model changes and creates an additive revision when needed. It does not apply changes; run `npx lenapijs migrate` to apply pending migrations. `migrate` applies existing revisions; `showmigrations` reports their status. Files include checksums; modifying an applied migration or losing a history file fails validation. Automatic SQL generation refuses drops, renames and constraint changes. Write those operations explicitly in a reviewed migration. MySQL DDL and MongoDB index/schema migrations are not atomic; inspect a partially failed migration before retrying. MongoDB transactions require a replica set.

## Repair and reset migrations

```bash
npx lenapijs migration              # Detect model changes and generate revisions
npx lenapijs migrate                # Apply pending revisions
npx lenapijs repair-migrations      # Rebuild SQLite history while preserving data
npx lenapijs clear_migrations       # Clear history only when application tables are absent
npx lenapijs delete_migrations      # Confirm deletion of this project's migrations and data
```

`repair` is an alias for `repair-migrations`. Repair preserves existing rows, extra columns and orphan tables. It can add compatible missing tables/columns/indexes; incompatible column or constraint changes require an explicit migration. `repair-migrations --dry-run` previews changes. History repair currently supports SQLite; PostgreSQL/MySQL repair is not implemented, and MongoDB has no SQL history to repair.

`delete_migrations` asks `[y/N]` before dropping project-owned tables/views or MongoDB collections and clearing active revisions. Set `projectName` to identify the project's namespace. Other namespaces are excluded; SQL resets refuse known foreign-key references from other projects. The command does not delete the shared database file or database itself. `--yes` explicitly skips the interactive prompt for automation. MySQL/MongoDB deletion is not transactional and may be partial if a backend operation fails.

Old revision directories are archived under `.lenjs-backups/`; these archives contain migration files, **not a backup of application data**. No repair or reset command is run against your application database as part of framework development.

## Authentication and middleware

```js
import {
  LenJS,
  JWTAuth,
  RequestIDMiddleware,
  TimingMiddleware,
  CORSMiddleware,
} from 'lenapijs';
const app = new LenJS({ securityStorage: 'database' });
const auth = JWTAuth({
  secret: process.env.LENJS_SECRET_KEY,
  issuer: 'school',
  audience: 'school',
});
app.use(RequestIDMiddleware());
app.use(TimingMiddleware());
app.use(CORSMiddleware({ allowOrigins: ['https://school.example'] }));
app.get('/me', { auth }, (req) => req.user);
```

Authentication can be set globally, on a router or on a route. Explicit `auth: null` makes a route public. Available primitives include JWT, API keys, Basic, opaque bearer tokens, sessions, raw-body webhook HMAC, timestamped replay-protected HMAC, OIDC, role/permission checks, and signed CSRF double-submit protection. `lenapijs/auth` provides `User`, separate `AdminUser`, `SocialAccount`, password hashing and `UserService`. Built-in account authenticators recheck active user state. Registration does not expose password hashes or stored API-key digests.

`app.authenticator` selects the configured built-in mode; route protection is explicit. Supply a secret of at least 32 random bytes for JWT, HMAC and CSRF. Session/opaque tokens can be revoked. For browser sessions, configure cookies and CSRF middleware together. `lenapijs/social` supplies Google, GitHub and LinkedIn login/callback routers with browser-bound, one-time state and optional PKCE.

Middleware includes request IDs, timing, explicit CORS, streaming gzip and documentation authentication. Add custom middleware with `app.use(async (req, next) => { ...; return next(); })`. Set cookies with `setCookie` / `deleteCookie`. Use `HttpError` for public HTTP failures.

Configure quotas such as `{ throttle: { ip: '100/minute', authenticated: '1000/hour' } }`. Shared security storage defaults to the project database; memory is an explicit single-process option. Redis is also available. Basic authentication defaults to a 10/minute route quota unless a policy is supplied. Forwarded headers are not trusted for client identity.

## Services and protocols

See [advanced usage](docs/FEATURES.md) for complete examples:

| Need                     | API                                                                             |
| ------------------------ | ------------------------------------------------------------------------------- |
| Public/private uploads   | `UploadFile`, `app.file`, `app.privateFile`                                     |
| Cache                    | `app.cache`, `Cache`, memory/database/Redis backends                            |
| In-process tasks         | `req.background.addTask()`                                                      |
| Durable jobs             | `app.jobs()`, `lenapijs/jobs`, `lenapijs/async-jobs`, `lenapijs/mongo-services` |
| Lifecycle                | `onStartup`, `onShutdown`, `close`, `drainBackground`                           |
| WebSockets               | `app.websocket`, `WebSocketService` rooms                                       |
| GraphQL                  | `GraphQLRouter` from `lenapijs/graphql`                                         |
| SOAP 1.1                 | `SOAPService` from `lenapijs/soap`                                              |
| Admin                    | `AdminSite` from `lenapijs/admin`                                               |
| Mount projects           | `app.mount('/school', childApp)`                                                |
| AI clients and fake data | `OpenAI`, `Ollama`, `Faker`, `getLogger`                                        |

## Checks

```bash
npm run check
lenapijs check --deploy
lenapijs createsuperuser --username administrator --password-stdin
lenapijs worker --once
lenapijs generate_test
lenapijs run_test --cases cases.json --output results.csv
```

Pipe an admin password from a secret source into `createsuperuser`; passwords are not accepted as command arguments. Test cases explicitly specify `{ "method": "GET", "path": "/", "status": 200 }`, with optional request `body` and `headers`. These tests execute the app, including its startup hooks; run them against a test configuration. Existing report files are not overwritten.

Local checks cover core behavior, SQLite, protocols, OAuth mocks, OIDC local keys, admin permissions and WebSockets. Live adapter tests opt in through `LENJS_TEST_POSTGRES_URL`, `LENJS_TEST_MYSQL_URL`, `LENJS_TEST_REDIS_URL` and `LENJS_TEST_MONGO_URL`, pointing to disposable test services. CI includes separate adapter services. See [verification details](docs/PARITY.md).
