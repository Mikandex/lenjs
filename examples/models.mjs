import { Model, fields } from '../dist/index.js';

class CreateUser extends Model {
  static fields = {
    name: fields.string().minLength(2),
    email: fields.email(),
    age: fields.integer().min(18),
    active: fields.boolean().default(true),
  };
}

console.log(
  CreateUser.parse({ name: 'Ada', email: 'ada@example.com', age: 25 }),
);
