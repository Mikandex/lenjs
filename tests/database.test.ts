import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SQLiteDatabase, Entity, column, relation } from '../src/db/index.js';
import type { Insert, Row } from '../src/db/index.js';

class User extends Entity {
  static override table = 'users';
  static override columns = {
    id: column.id(),
    name: column.string(),
    email: column.string().unique(),
    active: column.boolean(),
  };
  static override relations = {
    posts: relation.hasMany((): typeof Post => Post, {
      foreignKey: 'authorId',
    }),
  };
}
class Tag extends Entity {
  static override table = 'tags';
  static override columns = { id: column.id(), name: column.string().unique() };
  static override relations = {
    posts: relation.manyToMany((): typeof Post => Post, {
      through: 'post_tags',
      sourceColumn: 'tag_id',
      targetColumn: 'post_id',
    }),
  };
}
class Post extends Entity {
  static override table = 'posts';
  static override columns = {
    id: column.id(),
    title: column.string(),
    authorId: column.foreignKey(() => User),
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
function setup() {
  const db = new SQLiteDatabase();
  db.createTables([User, Post, Tag]);
  const users = db.repository(User),
    posts = db.repository(Post),
    tags = db.repository(Tag);
  const user = users.create({
    name: 'Ada',
    email: 'ada@example.com',
    active: true,
  });
  const post = posts.create({ title: 'Hello', authorId: user.id });
  return { db, users, posts, tags, user, post };
}

test('CRUD preserves types, filters safely, paginates and isolates databases', () => {
  const { db, users, user } = setup();
  try {
    assert.equal(user.active, true);
    assert.equal(users.findById(user.id)?.name, 'Ada');
    assert.equal(
      users.update(user.id, { name: "O'Brien", active: false })?.active,
      false,
    );
    assert.equal(users.all({ name: "O'Brien" }).length, 1);
    assert.equal(users.all({ name: "' OR 1=1 --" }).length, 0);
    assert.equal(users.all({}, { offset: 1 }).length, 0);
    assert.throws(() => users.all({}, { limit: 0 }), /pagination/);
    const other = new SQLiteDatabase();
    try {
      other.createTables([User, Post, Tag]);
      assert.equal(other.repository(User).all().length, 0);
    } finally {
      other.close();
    }
    assert.equal(users.findById(99), undefined);
    assert.equal(users.update(99, { name: 'No' }), undefined);
    assert.equal(users.delete(99), false);
  } finally {
    db.close();
  }
});

test('foreign keys enforce references, restrict deletes, and load both directions', () => {
  const { db, users, posts, user, post } = setup();
  try {
    assert.throws(
      () => posts.create({ title: 'Invalid', authorId: 999 }),
      /FOREIGN KEY/,
    );
    assert.throws(() => users.delete(user.id), /FOREIGN KEY/);
    assert.equal(posts.belongsTo('author', post.id)?.email, user.email);
    assert.equal(users.hasMany('posts', user.id)[0]?.title, post.title);
    assert.equal(posts.belongsTo('author', 999), undefined);
    assert.equal(posts.delete(post.id), true);
    assert.equal(users.delete(user.id), true);
  } finally {
    db.close();
  }
});

test('many-to-many supports attach/detach/sync, reverse loading and cascades', () => {
  const { db, posts, tags, post } = setup();
  try {
    const one = tags.create({ name: 'javascript' }),
      two = tags.create({ name: 'backend' });
    const links = posts.manyToMany('tags', post.id);
    links.attach(one.id);
    links.attach(one.id);
    assert.equal(links.all().length, 1);
    tags.manyToMany('posts', one.id).attach(post.id);
    assert.equal(links.all().length, 1);
    assert.equal(tags.manyToMany('posts', one.id).all()[0]?.title, 'Hello');
    links.sync([one.id, two.id, two.id]);
    assert.equal(links.all().length, 2);
    links.detach(one.id);
    assert.deepEqual(
      links.all().map((row) => row.id),
      [two.id],
    );
    tags.delete(two.id);
    assert.equal(links.all().length, 0);
    links.attach(one.id);
    posts.delete(post.id);
    assert.equal(tags.manyToMany('posts', one.id).all().length, 0);
    assert.throws(() => links.attach(one.id), /source does not exist/);
  } finally {
    db.close();
  }
});

test('failed sync restores original links, including within nested transactions', () => {
  const { db, posts, tags, post } = setup();
  try {
    const tag = tags.create({ name: 'keep' });
    const links = posts.manyToMany('tags', post.id);
    links.attach(tag.id);
    const replacement = tags.create({ name: 'replacement' });
    assert.throws(
      () => db.transaction(() => links.sync([replacement.id, 999])),
      /FOREIGN KEY/,
    );
    assert.deepEqual(
      links.all().map((row) => row.id),
      [tag.id],
    );
    db.transaction(() => {
      tags.create({ name: 'outer' });
      assert.throws(
        () =>
          db.transaction(() => {
            tags.create({ name: 'inner' });
            throw new Error('abort');
          }),
        /abort/,
      );
    });
    assert.deepEqual(
      tags.all().map((row) => row.name),
      ['keep', 'replacement', 'outer'],
    );
    links.sync([]);
    assert.deepEqual(links.all(), []);
  } finally {
    db.close();
  }
});

test('nullable references support SET NULL and explicit cascades remove children', () => {
  class Parent extends Entity {
    static override table = 'parents';
    static override columns = { id: column.id() };
  }
  class Child extends Entity {
    static override table = 'children';
    static override columns = {
      id: column.id(),
      parentId: column
        .foreignKey(() => Parent, { onDelete: 'set null' })
        .nullable(),
    };
  }
  class Owned extends Entity {
    static override table = 'owned';
    static override columns = {
      id: column.id(),
      parentId: column.foreignKey(() => Parent, { onDelete: 'cascade' }),
    };
  }
  const db = new SQLiteDatabase();
  try {
    db.createTables([Parent, Child, Owned]);
    const parent = db.repository(Parent).create({});
    const child = db.repository(Child).create({ parentId: parent.id });
    db.repository(Owned).create({ parentId: parent.id });
    db.repository(Parent).delete(parent.id);
    assert.equal(db.repository(Child).findById(child.id)?.parentId, null);
    assert.equal(db.repository(Owned).all().length, 0);
    assert.equal(db.repository(Child).all({ parentId: null }).length, 1);
  } finally {
    db.close();
  }
});

test('write validation rejects invalid types, missing fields and unknown columns', () => {
  const { db, users } = setup();
  try {
    assert.throws(
      () =>
        users.create({ name: 'Other', email: 'ada@example.com', active: true }),
      /UNIQUE/,
    );
    // @ts-expect-error required fields are checked both by TypeScript and SQLite
    assert.throws(() => users.create({ name: 'Missing' }), /NOT NULL/);
    assert.throws(
      // @ts-expect-error boolean fields do not accept strings
      () => users.create({ name: 'Bad', email: 'bad', active: 'true' }),
      /Invalid value/,
    );
    // @ts-expect-error unknown input fields are rejected
    assert.throws(() => users.update(1, { injected: 'bad' }), /Unknown column/);
    assert.throws(() => users.update(1, {}), /Update requires/);
    assert.throws(() => users.findById(NaN), /safe integers/);
    // @ts-expect-error primary keys cannot be updated
    assert.throws(() => users.update(1, { id: 2 }), /cannot change id/);
  } finally {
    db.close();
  }
});

test('schema creation is atomic and validates definitions', () => {
  const db = new SQLiteDatabase();
  try {
    class Bad extends Entity {
      static override table = 'bad';
      static override columns = {
        id: column.id(),
        parentId: column.foreignKey(() => User, { onDelete: 'set null' }),
      };
    }
    assert.throws(() => db.createTables([Bad, User]), /nullable foreign key/);
    assert.throws(() => db.createTables([Post]), /Unregistered entity/);
    class Invalid extends Entity {
      static override table = 'unsafe; DROP TABLE users';
      static override columns = { id: column.id() };
    }
    assert.throws(() => db.createTables([Invalid]), /Invalid SQL identifier/);
    class Reserved extends Entity {
      static override table = 'sqlite_reserved';
      static override columns = { id: column.id() };
    }
    class Good extends Entity {
      static override table = 'good';
      static override columns = { id: column.id() };
    }
    assert.throws(() => db.createTables([Good, Reserved]));
    db.createTables([Good]); // first CREATE was rolled back
    assert.throws(() => db.createTables([Good]), /already exists/);
  } finally {
    db.close();
  }
});

test('file-backed data survives closing and reopening the database', () => {
  const folder = mkdtempSync(join(tmpdir(), 'lenjs-db-'));
  const path = join(folder, 'test.sqlite');
  try {
    const first = new SQLiteDatabase(path);
    try {
      first.createTables([User, Post, Tag]);
      first
        .repository(User)
        .create({ name: 'Ada', email: 'persist@example.com', active: true });
    } finally {
      first.close();
    }
    const second = new SQLiteDatabase(path);
    try {
      assert.equal(
        second.repository(User).all()[0]?.email,
        'persist@example.com',
      );
    } finally {
      second.close();
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

function typeAssertions(db: SQLiteDatabase) {
  const row: Row<typeof Post> = { id: 1, title: 'Typed', authorId: 2 };
  const insert: Insert<typeof Post> = { title: 'Typed', authorId: 2 };
  // @ts-expect-error title is required
  const invalid: Insert<typeof Post> = { authorId: 1 };
  const name: string | undefined = db
    .repository(Post)
    .belongsTo('author', 1)?.name;
  const tag: string | undefined = db
    .repository(Post)
    .manyToMany('tags', 1)
    .all()[0]?.name;
  // @ts-expect-error tags is not a belongsTo relation
  db.repository(Post).belongsTo('tags', 1);
  // @ts-expect-error transactions are synchronous
  db.transaction(async () => 1);
  return [row, insert, invalid, name, tag];
}
void typeAssertions;

test('self-referential many-to-many uses distinct junction columns', () => {
  class Person extends Entity {
    static override table = 'people';
    static override columns = { id: column.id(), name: column.string() };
    static override relations = {
      following: relation.manyToMany(
        (): { table: string; columns: typeof Person.columns } => Person,
        {
          through: 'follows',
          sourceColumn: 'follower_id',
          targetColumn: 'followed_id',
        },
      ),
    };
  }
  const db = new SQLiteDatabase();
  try {
    db.createTables([Person]);
    const people = db.repository(Person);
    const ada = people.create({ name: 'Ada' });
    const grace = people.create({ name: 'Grace' });
    people.manyToMany('following', ada.id).attach(grace.id);
    assert.equal(
      people.manyToMany('following', ada.id).all()[0]?.name,
      'Grace',
    );
    assert.deepEqual(people.manyToMany('following', grace.id).all(), []);
  } finally {
    db.close();
  }
});

test('transactions reject async functions before executing their bodies', () => {
  const db = new SQLiteDatabase();
  let called = false;
  try {
    const callback = async () => {
      called = true;
      return 1;
    };
    // @ts-expect-error also reject async callbacks from untyped JavaScript callers
    assert.throws(() => db.transaction(callback), /synchronous callback/);
    assert.equal(called, false);
  } finally {
    db.close();
  }
});
