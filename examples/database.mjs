import { SQLiteDatabase, Entity, column, relation } from 'lenapijs/db';

class User extends Entity {
  static table = 'users';
  static columns = { id: column.id(), name: column.string() };
}
class Tag extends Entity {
  static table = 'tags';
  static columns = { id: column.id(), name: column.string().unique() };
}
class Post extends Entity {
  static table = 'posts';
  static columns = {
    id: column.id(),
    title: column.string(),
    authorId: column.foreignKey(() => User, { onDelete: 'restrict' }),
  };
  static relations = {
    author: relation.belongsTo(() => User, { foreignKey: 'authorId' }),
    tags: relation.manyToMany(() => Tag, {
      through: 'post_tags',
      sourceColumn: 'post_id',
      targetColumn: 'tag_id',
    }),
  };
}
const db = new SQLiteDatabase();
try {
  db.createTables([User, Tag, Post]);
  const user = db.repository(User).create({ name: 'Ada' });
  const post = db
    .repository(Post)
    .create({ title: 'Building with LenJS', authorId: user.id });
  const tag = db.repository(Tag).create({ name: 'javascript' });
  const tags = db.repository(Post).manyToMany('tags', post.id);
  tags.attach(tag.id);
  console.log('Post:', post);
  console.log('Author:', db.repository(Post).belongsTo('author', post.id));
  console.log('Tags:', tags.all());
  try {
    tags.sync([999]);
  } catch {
    console.log('Invalid tag rejected; original links preserved:', tags.all());
  }
} finally {
  db.close();
}
