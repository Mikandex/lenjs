import { Model, fields } from '../src/index.js';

class CreateUser extends Model {
  static override fields = {
    name: fields.string().minLength(2),
    email: fields.email(),
    age: fields.integer().min(18),
    active: fields.boolean().default(true),
  };
}

const user = CreateUser.parse({
  name: 'Ada',
  email: 'ada@example.com',
  age: 25,
});
console.log(user, CreateUser.jsonSchema());
