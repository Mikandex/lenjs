# Python LenAPI parity and verification

Baseline: Python LenAPI **0.1.4.10**, December 4, 2026, commit `0427e2d7c4428765785ac11a61c8148339e2531b`. Implementation uses the local current Python checkout as its reference. LenJS is a JavaScript API with matching feature categories, not a source-compatible Python port or an implementation of every Pydantic/SQLAlchemy/Alembic API.

| Python feature category                | LenJS implementation                                                                                                        | Verification in this workspace                                                       |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Simple typed routes and JSON responses | `LenJS`, runtime `Model` and inferred types                                                                                 | Behavioral tests                                                                     |
| Swagger, ReDoc, OpenAPI                | Bundled local assets, configurable paths                                                                                    | Docs/asset tests; generated projects                                                 |
| Routers and independent project mounts | Prefixes, tags, inheritance, child docs and namespaces                                                                      | Router/mount/lifecycle/namespace tests                                               |
| Validation                             | Nested/lazy models, unions, constraints, async checks, model derivation                                                     | Runtime and strict type checks                                                       |
| Dependencies                           | Per-request resolution/cache and cycle detection                                                                            | Route dependency tests                                                               |
| Middleware                             | Request ID, timing, CORS, streaming gzip, docs auth                                                                         | HTTP/middleware tests                                                                |
| Limits and throttles                   | Bounded body reader, timeout, named quota scopes                                                                            | Timeout/size/quota tests                                                             |
| Files and cookies                      | Forms, multipart files, path confinement, private responses                                                                 | File validation/confinement tests                                                    |
| SQL fields, queries and relationships  | Sync SQLite and async repositories; foreign keys, one-to-one, many-to-many, batch eager loading                             | SQLite CRUD, relationship and transaction tests                                      |
| Async databases                        | SQLite worker, `pg`, `mysql2`                                                                                               | Worker tested; PostgreSQL/MySQL live runs pending                                    |
| Mongo documents                        | Native driver, runtime models, indexes, CRUD, paging, numeric account repositories                                          | Compiles; opt-in live suite supplied, not run locally                                |
| Migrations                             | Snapshots, additive generation, checked history, migrate/status/rollback; SQLite repair and confirmed resets; backend locks | Sync/async SQLite and JS/TS CLI tests; external backend runs pending                 |
| Signals/commit callbacks               | Sync/async save/delete signals and commit hooks                                                                             | Commit/rollback tests                                                                |
| JWT/API key/Basic                      | Stateless primitives and database account services                                                                          | Auth/account tests                                                                   |
| Sessions/opaque tokens/HMAC/OIDC/CSRF  | Revocation, replay protection, local/remote JWKS and signed double-submit                                                   | Session/HMAC/CSRF and local-JWKS OIDC tests                                          |
| Social login                           | Google, GitHub, LinkedIn; browser state, PKCE, provider subject mapping                                                     | Google provider mocked end-to-end; live providers not exercised                      |
| Model admin                            | Explicit fields, readonly edits, deletion, staff permissions, superuser accounts                                            | Permission/redaction/account tests; browser script syntax checked                    |
| Resource monitor                       | Superuser-only CPU/RAM API and rolling browser chart                                                                        | API permission checks; visual UI not browser-verified                                |
| Cache/shared security                  | Memory, SQLite/SQL, MongoDB, Redis                                                                                          | SQLite and live disposable Redis tests                                               |
| Background work                        | In-process task queues and durable leased/retry jobs                                                                        | Sync/async SQLite queue and generated worker tests                                   |
| WebSockets                             | Native handlers, room relay services, Origin/auth/payload limits                                                            | Live ephemeral text socket/origin test; room service remains less extensively tested |
| GraphQL                                | Official GraphQL engine, HTTP query/mutation adapter and bounds                                                             | Query/GET-mutation tests                                                             |
| SOAP                                   | Scalar document/literal SOAP 1.1 and generated WSDL                                                                         | Requests, WSDL and entity rejection tests                                            |
| OpenAI/Ollama/Faker/logger             | Async JSON provider clients; seeded Faker                                                                                   | Faker reproducibility; paid/local AI services not called                             |
| Project CLI and test reports           | JS/TS scaffold/run/reload, migrations/workers/admin/settings, explicit test fixtures and CSV                                | Generated JS/TS projects tested end-to-end                                           |

## Deliberate API and workflow differences

- Define runtime model fields explicitly in JavaScript/TypeScript. Python annotations, arbitrary Pydantic decorators/plugins and SQLAlchemy expressions are not executable JavaScript APIs.
- SQL IDs use safe JavaScript integers; dedicated BigInt fields preserve signed 64-bit values. Decimal fields use strings and exact decimal arithmetic. SQL eager relations use `withRelated('relationName')`, rather than replacing foreign-key scalar values in place.
- Automatic migration generation is additive. Drops, renames and constraint changes require explicit migration code. SQLite history repair/adoption, empty-project history clearing, and confirmed project data resets are implemented. PostgreSQL/MySQL history repair and interactive orphan deletion during ordinary generation are still pending; current migration files/history should be reviewed and preserved. Full command-for-command parity is therefore not yet complete.
- SQL backends use native Node drivers; MongoDB uses document semantics and does not pretend to enforce SQL foreign keys. MongoDB transactions need a replica set.
- WebSocket rooms are local to a Node process. GraphQL subscriptions and arbitrary complex SOAP contracts are not provided by these adapters.
- Admin model screens currently support listing, detail, editing and deletion; create ordinary model records through application APIs. Account creation is built into admin. Visual browser acceptance and broader room-service tests remain outstanding.

## Reproduce checks

```bash
npm ci
npm run check
```

The standard test run skips four external-service cases when `LENJS_TEST_*_URL` values are absent. Run the adapter suite only against disposable test services:

```bash
node --import tsx --test tests/adapters.integration.test.ts
```

Set `LENJS_TEST_POSTGRES_URL`, `LENJS_TEST_MYSQL_URL`, `LENJS_TEST_REDIS_URL` and/or `LENJS_TEST_MONGO_URL`. Tests use unique table/collection namespaces and clean up their own resources. Redis uses short-lived prefixed keys. `.github/workflows/adapters.yml` configures separate CI services; that workflow has been authored but has not been executed from this workspace.

The local Redis test launched an isolated server on a random loopback port, verified atomic one-time state consumption and quota counters, then stopped it and removed its temporary directory. HTTP/WebSocket tests use temporary ports and stop their listeners. No application server is left running on port 3000.

This update provides broad implementation coverage of the selected full-parity scope. It is not yet a claim of complete command compatibility or production certification for PostgreSQL, MySQL, MongoDB, OAuth providers or the admin browser UI.
