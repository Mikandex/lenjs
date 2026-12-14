import assert from 'node:assert/strict';
import test from 'node:test';
import { Entity, column, relation, SQLiteDatabase } from '../src/db/index.js';
import { AsyncDatabase } from '../src/db/async.js';
class Department extends Entity {
  static override table = 'departments';
  static override columns = { id: column.id(), name: column.string() };
  static override relations = {
    students: relation.hasMany((): typeof Student => Student, {
      foreignKey: 'departmentId',
    }),
  };
}
class Student extends Entity {
  static override table = 'students';
  static override columns = {
    id: column.id(),
    name: column.string(),
    departmentId: column.foreignKey(() => Department),
  };
  static override relations = {
    department: relation.belongsTo(() => Department, {
      foreignKey: 'departmentId',
    }),
  };
}
for (const asynchronous of [false, true])
  test(`${asynchronous ? 'worker' : 'sync'} eager relationships load batches in a namespace`, async () => {
    const db = asynchronous
      ? new AsyncDatabase(':memory:', { namespace: 'school' })
      : new SQLiteDatabase(':memory:', { namespace: 'school' });
    try {
      await db.createTables([Department, Student]);
      const department = await db
        .repository(Department)
        .create({ name: 'Science' });
      await db
        .repository(Student)
        .create({ name: 'Ada', departmentId: department.id });
      const students = await db
        .repository(Student)
        .query()
        .withRelated('department')
        .all();
      assert.equal(
        (students[0] as unknown as { department: { name: string } }).department
          .name,
        'Science',
      );
      const departments = await db
        .repository(Department)
        .query()
        .withRelated('students')
        .all();
      assert.equal(
        (departments[0] as unknown as { students: unknown[] }).students.length,
        1,
      );
      assert.equal(
        (await db.repository(Student).filter({ name__startswith: 'Ad' }).all())
          .length,
        1,
      );
    } finally {
      await db.close();
    }
  });
