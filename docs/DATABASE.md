# SQLite database prototype

LenJS now provides an experimental synchronous SQLite adapter at `lenapijs/db`. It uses Node's built-in `node:sqlite` module, requires Node 22.13 or newer, and has been developed on Node 24.12. SQLite is experimental in that runtime and prints a warning. The core validation entry point does not import SQLite.

This adapter establishes entity and relationship behavior without an extra database driver dependency. It is a prototype, not the final multi-database backend: compare maintained query builders/ORMs before extending it to PostgreSQL or MySQL. Synchronous calls block the event loop; an async adapter is still needed for the intended service architecture.

## Run the example

```bash
npm run example:db
```

The example creates an in-memory database, adds a user, post and tag, loads their relationships, and demonstrates a failed link update being rolled back. It closes the connection afterward. Use `new SQLiteDatabase('./development.sqlite')` for file-backed persistence.

## Entity definitions

```typescript
import { SQLiteDatabase, Entity, column, relation } from 'lenapijs/db';
import type { Row, Insert } from 'lenapijs/db';

class User extends Entity {
  static override table = 'users';
  static override columns = {
    id: column.id(),
    name: column.string(),
    email: column.string().unique(),
  };
}

class Tag extends Entity {
  static override table = 'tags';
  static override columns = { id: column.id(), name: column.string() };
}

class Post extends Entity {
  static override table = 'posts';
  static override columns = {
    id: column.id(),
    title: column.string(),
    authorId: column.foreignKey(() => User, { onDelete: 'restrict' }),
  };
  static override relations = {
    author: relation.belongsTo(() => User, { foreignKey: 'authorId' }),
    tags: relation.manyToMany(() => Tag, {
      through: 'post_tags',
      sourceColumn: 'post_id',
      targetColumn: 'tag_id',
    }),
  };
}

type PostRow = Row<typeof Post>;
type NewPost = Insert<typeof Post>;
```

In JavaScript, omit `override` and type imports. Entity definitions belong to no particular connection. `db.repository(Post)` binds operations to one database. Rows are plain objects rather than active-record instances. The current schema requires one generated safe-integer primary key named `id` per entity.

Available columns: `id`, `string`, `integer`, `number`, `boolean`, `foreignKey`; modifiers: `nullable`, `unique`. Missing non-nullable columns are rejected by SQLite. Nullable columns may be omitted at runtime (SQLite stores null); their TypeScript insert fields are currently required and accept null. Numeric strings are rejected. Data values are bound parameters; table/column identifiers are validated. Entity fields remain separate from request validation models.

## Schema creation and CRUD

```typescript
const db = new SQLiteDatabase();
try {
  db.createTables([User, Post, Tag]);
  const users = db.repository(User);
  const posts = db.repository(Post);
  const user = users.create({ name: 'Ada', email: 'ada@example.com' });
  const post = posts.create({ title: 'Hello', authorId: user.id });
  posts.findById(post.id);
  posts.all({ authorId: user.id }, { limit: 20, offset: 0 });
  posts.update(post.id, { title: 'Updated' });
  posts.delete(post.id);
} finally {
  db.close();
}
```

`createTables` creates a fresh schema atomically, including automatic junctions and foreign-key indexes. Register every referenced entity in the same call. It rejects existing tables; it does not alter tables, infer schema changes, or run migrations. On reopening an existing database, obtain repositories without calling `createTables` again.

`all` performs equality filtering (including null), orders by `id`, and defaults to a limit of 100. Limits from 1 to 1000 and nonnegative offsets are supported. `findById` and `update` return undefined for missing rows. `delete` returns whether a row was removed. Updating an id is forbidden. Database constraint errors currently propagate as SQLite errors.

## Foreign keys and one-to-many

Foreign keys reference the target entity's `id`. The default delete action is `restrict`. Use `cascade` explicitly to delete dependent rows, or `set null` with a nullable column to clear the reference.

```typescript
column.foreignKey(() => User, { onDelete: 'set null' }).nullable();

const author = db.repository(Post).belongsTo('author', postId);
```

Define a reverse relation on User to load posts:

```typescript
static override relations = {
  posts: relation.hasMany((): typeof Post => Post, { foreignKey: 'authorId' }),
};
```

`db.repository(User).hasMany('posts', userId)` returns up to 100 children. Explicit callback return types help TypeScript resolve circular entity relationships. Forward references are resolved when schema/relationship operations run, after classes have been declared.

## Many-to-many

The example's `post_tags` table contains `post_id`, `tag_id`, a composite primary key, cascading foreign keys, and a reverse lookup index. Duplicate associations are prevented by the database. Both entities can define reverse relations with the same junction name and swapped source/target columns.

```typescript
const links = db.repository(Post).manyToMany('tags', postId);
links.attach(tagId); // Idempotent
links.detach(tagId); // Removes only the association
links.sync([1, 2, 3]); // Atomically replaces associations; duplicates removed
const tags = links.all(); // All related rows, ordered by id
```

A source must exist. Missing targets cause foreign-key failures. Failed `sync` restores the previous associations. Deleting an endpoint removes its junction rows, preserving the other endpoint. Unlike repository `all`, collection `all` currently returns all links without pagination.

## Transactions

```typescript
db.transaction(() => {
  const user = users.create({ name: 'Ada', email: 'ada@example.com' });
  posts.create({ title: 'Hello', authorId: user.id });
});
```

Callbacks must be synchronous; promises are rejected. Async functions are rejected before invocation. Nested calls use savepoints, so an inner failure can be caught without discarding successful outer work. Do not schedule asynchronous writes inside a callback: the adapter cannot cancel work queued by user code.

## Remaining database work

Versioned migrations and schema drift checks; PostgreSQL/MySQL adapters; async execution; eager/batched relationship loading; one-to-one helpers; explicit junction entities with extra fields; composite or UUID keys; relation pagination; column defaults and timestamps; schema introspection; and a stable database error abstraction. The model system, HTTP core, and release roadmap still have their previously recorded outstanding work.

## Implementation references

- [Node.js 24 SQLite API](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html)
- [SQLite foreign keys](https://www.sqlite.org/foreignkeys.html)
