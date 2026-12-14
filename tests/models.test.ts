import assert from 'node:assert/strict';
import test from 'node:test';
import { Model, fields, ValidationError } from '../src/index.js';
import type { Infer } from '../src/index.js';

class Address extends Model {
  static override fields = { city: fields.string() };
}
class User extends Model {
  static override fields = {
    name: fields.string().minLength(2),
    age: fields.integer().min(18),
    email: fields.email(),
    address: fields.model(Address),
    tags: fields.array(fields.string()).default([]),
    bio: fields.string().optional(),
    active: fields.boolean().default(true),
  };
}
const valid = {
  name: 'Ada',
  age: 25,
  email: 'ada@example.com',
  address: { city: 'Lagos' },
};

test('parses nested data, defaults and optional fields without mutating input', () => {
  const parsed = User.parse(valid);
  assert.deepEqual(parsed, { ...valid, tags: [], active: true } as unknown);
  parsed.address.city = 'Abuja';
  assert.equal(valid.address.city, 'Lagos');
  parsed.tags.push('one');
  assert.deepEqual(User.parse(valid).tags, []);
});

test('collects field and array index errors with stable paths', () => {
  const result = User.safeParse({
    ...valid,
    age: '25',
    address: {},
    tags: [1, false],
    extra: true,
  });
  assert.equal(result.success, false);
  if (result.success) return;
  assert.deepEqual(
    result.error.issues.map((issue) => issue.path),
    [['age'], ['address', 'city'], ['tags', 0], ['tags', 1], ['extra']],
  );
  assert.throws(() => User.parse(null), ValidationError);
});

test('strict numeric validation and explicit coercion', () => {
  for (const value of ['2', NaN, Infinity, null, true])
    assert.equal(fields.number().safeParse(value).success, false);
  assert.equal(fields.integer().safeParse(1.5).success, false);
  assert.equal(fields.coerce.number().parse('25'), 25);
  for (const value of ['', ' ', null, false])
    assert.equal(fields.coerce.number().safeParse(value).success, false);
});

test('nullable, enums, constraints and custom validators', () => {
  assert.equal(fields.string().nullable().parse(null), null);
  assert.equal(fields.enum(['admin', 'member']).parse('member'), 'member');
  assert.equal(
    fields.enum(['admin', 'member']).safeParse('guest').success,
    false,
  );
  assert.equal(fields.string().maxLength(1).safeParse('ab').success, false);
  assert.equal(fields.number().max(4).safeParse(5).success, false);
  assert.equal(
    fields
      .integer()
      .refine((n) => n % 2 === 0, 'Must be even')
      .safeParse(3).success,
    false,
  );
  assert.equal(fields.string().minLength(1).maxLength(1).parse('😀'), '😀');
});

test('field modifiers do not change reusable fields and defaults are validated', () => {
  const field = fields.string();
  field.optional();
  assert.equal(field.safeParse(undefined).success, false);
  assert.equal(
    fields.integer().min(18).default(10).safeParse(undefined).success,
    false,
  );
  assert.deepEqual(
    fields
      .array(fields.string())
      .default(() => ['a'])
      .parse(undefined),
    ['a'],
  );
});

test('unknown keys can be stripped and inherited keys do not satisfy required fields', () => {
  class Input extends Model {
    static override unknownFields = 'strip' as const;
    static override fields = { name: fields.string() };
  }
  assert.deepEqual(Input.parse({ name: 'Ada', extra: 1 }), { name: 'Ada' });
  assert.equal(Input.safeParse(Object.create({ name: 'Ada' })).success, false);
  const data = JSON.parse(
    '{"__proto__":{"polluted":true},"name":"Ada"}',
  ) as unknown;
  assert.deepEqual(Input.parse(data), { name: 'Ada' });
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test('generates independent JSON Schema with required input fields', () => {
  const schema = User.jsonSchema();
  assert.deepEqual(schema.required, ['name', 'age', 'email', 'address']);
  assert.equal(schema.additionalProperties, false);
  (schema.required as string[]).push('tampered');
  assert.deepEqual(User.jsonSchema().required, [
    'name',
    'age',
    'email',
    'address',
  ]);
});

test('serializes validated values, including Date as ISO text', () => {
  class Event extends Model {
    static override fields = { date: fields.date() };
  }
  const date = new Date('2026-10-26T00:00:00Z');
  assert.equal(
    Event.stringify({ date }),
    '{"date":"2026-10-26T00:00:00.000Z"}',
  );
  assert.equal(fields.date().safeParse(new Date('bad')).success, false);
  assert.equal(fields.date().safeParse('2026-10-26').success, false);
});

// Compile-time assertions: regressions here must fail `npm run typecheck`.
function typeAssertions(user: Infer<typeof User>) {
  const age: number = user.age;
  const city: string = user.address.city;
  const bio: string | undefined = user.bio;
  const tags: string[] = user.tags;
  // @ts-expect-error age is numeric
  const wrong: string = user.age;
  // @ts-expect-error defaulted fields are present after parsing
  const missing: Infer<typeof User> = { ...valid, tags: [] };
  // @ts-expect-error numeric constraints cannot be applied to strings
  fields.string().min(2);
  return [age, city, bio, tags, wrong, missing];
}
void typeAssertions;
