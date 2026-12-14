import { isIP } from 'node:net';
import { Decimal } from 'decimal.js';
export type Path = (string | number)[];
export interface ValidationIssue {
  path: Path;
  code: string;
  message: string;
}
export type JSONSchema = Record<string, unknown>;
export class ValidationError extends Error {
  constructor(public readonly issues: ValidationIssue[]) {
    super('Model validation failed');
    this.name = 'ValidationError';
  }
}
export type ParseResult<T> =
  { success: true; data: T } | { success: false; error: ValidationError };
type Parser<T> = (value: unknown, path: Path) => T;
function fail(path: Path, code: string, message: string): never {
  throw new ValidationError([{ path, code, message }]);
}
function safely<T>(callback: () => T): ParseResult<T> {
  try {
    return { success: true, data: callback() };
  } catch (error) {
    if (error instanceof ValidationError) return { success: false, error };
    throw error;
  }
}
export const serialize = (value: unknown): string =>
  JSON.stringify(value, (_key, item) =>
    typeof item === 'bigint' ? item.toString() : item,
  );
/** Immutable runtime fields; TypeScript output types are inferred from these definitions. */
export class Field<T> {
  declare readonly output: T;
  constructor(
    private readonly parser: Parser<T>,
    private readonly schema: JSONSchema | (() => JSONSchema),
    public readonly acceptsMissing = false,
    private readonly asyncParser?: (value: unknown, path: Path) => Promise<T>,
    public readonly isAsync = false,
  ) {}
  parse(value: unknown): T {
    return this.read(value, []);
  }
  safeParse(value: unknown): ParseResult<T> {
    return safely(() => this.parse(value));
  }
  async parseAsync(value: unknown): Promise<T> {
    return this.readAsync(value, []);
  }
  async safeParseAsync(value: unknown): Promise<ParseResult<T>> {
    try {
      return { success: true, data: await this.parseAsync(value) };
    } catch (error) {
      if (error instanceof ValidationError) return { success: false, error };
      throw error;
    }
  }
  read(value: unknown, path: Path): T {
    if (path.length > 100)
      fail(path, 'recursion', 'Maximum model nesting exceeded');
    if (this.isAsync)
      throw new TypeError('Use parseAsync for asynchronous validators');
    return this.parser(value, path);
  }
  readAsync(value: unknown, path: Path): Promise<T> {
    if (path.length > 100)
      return Promise.reject(
        new ValidationError([
          {
            path,
            code: 'recursion',
            message: 'Maximum model nesting exceeded',
          },
        ]),
      );
    return this.asyncParser
      ? this.asyncParser(value, path)
      : Promise.resolve().then(() => this.parser(value, path));
  }
  jsonSchema(): JSONSchema {
    return structuredClone(
      typeof this.schema === 'function' ? this.schema() : this.schema,
    );
  }
  optional(): Field<T | undefined> {
    return new Field(
      (value, path) =>
        value === undefined ? undefined : this.read(value, path),
      () => this.jsonSchema(),
      true,
      async (value, path) =>
        value === undefined ? undefined : this.readAsync(value, path),
      this.isAsync,
    );
  }
  nullable(): Field<T | null> {
    return new Field(
      (value, path) => (value === null ? null : this.read(value, path)),
      () => ({ anyOf: [this.jsonSchema(), { type: 'null' }] }),
      this.acceptsMissing,
      async (value, path) =>
        value === null ? null : this.readAsync(value, path),
      this.isAsync,
    );
  }
  default(
    value:
      NoInfer<Exclude<T, undefined>> | (() => NoInfer<Exclude<T, undefined>>),
  ): Field<Exclude<T, undefined>> {
    const input = (candidate: unknown) =>
      candidate === undefined
        ? typeof value === 'function'
          ? (value as () => T)()
          : structuredClone(value)
        : candidate;
    const present = (result: T, path: Path): Exclude<T, undefined> =>
      result === undefined
        ? fail(path, 'required', 'Default must produce a value')
        : (result as Exclude<T, undefined>);
    return new Field(
      (candidate, path) => present(this.read(input(candidate), path), path),
      () => this.jsonSchema(),
      true,
      async (candidate, path) =>
        present(await this.readAsync(input(candidate), path), path),
      this.isAsync,
    );
  }
  refine(predicate: (value: T) => boolean, message: string): Field<T> {
    return this.check(predicate, message, {});
  }
  refineAsync(
    predicate: (value: T) => boolean | Promise<boolean>,
    message: string,
  ): Field<T> {
    return new Field(
      (value, path) => this.read(value, path),
      () => this.jsonSchema(),
      this.acceptsMissing,
      async (value, path) => {
        const parsed = await this.readAsync(value, path);
        if (!(await predicate(parsed))) fail(path, 'constraint', message);
        return parsed;
      },
      true,
    );
  }
  private check(
    predicate: (value: T) => boolean,
    message: string,
    schema: JSONSchema,
  ): Field<T> {
    const verify = (value: T, path: Path) => {
      const result = predicate(value);
      if (typeof result !== 'boolean')
        throw new TypeError('Use refineAsync for asynchronous validators');
      if (!result) fail(path, 'constraint', message);
      return value;
    };
    return new Field(
      (value, path) => verify(this.read(value, path), path),
      () => ({ ...this.jsonSchema(), ...schema }),
      this.acceptsMissing,
      async (value, path) => verify(await this.readAsync(value, path), path),
      this.isAsync,
    );
  }
  min(this: Field<number>, minimum: number): Field<number> {
    return this.check(
      (value) => value >= minimum,
      `Must be at least ${minimum}`,
      { minimum },
    );
  }
  max(this: Field<number>, maximum: number): Field<number> {
    return this.check(
      (value) => value <= maximum,
      `Must be at most ${maximum}`,
      { maximum },
    );
  }
  minLength(this: Field<string>, minLength: number): Field<string> {
    return this.check(
      (value) => [...value].length >= minLength,
      `Must contain at least ${minLength} characters`,
      { minLength },
    );
  }
  maxLength(this: Field<string>, maxLength: number): Field<string> {
    return this.check(
      (value) => [...value].length <= maxLength,
      `Must contain at most ${maxLength} characters`,
      { maxLength },
    );
  }
}
export type Shape = Record<
  string,
  {
    readonly output: unknown;
    readonly acceptsMissing: boolean;
    readonly isAsync: boolean;
    read(value: unknown, path: Path): unknown;
    readAsync(value: unknown, path: Path): Promise<unknown>;
    jsonSchema(): JSONSchema;
  }
>;
type Output<S extends Shape> = { [K in keyof S]: S[K]['output'] };
type OptionalKeys<S extends Shape> = {
  [K in keyof S]: undefined extends Output<S>[K] ? K : never;
}[keyof S];
export type InferFields<S extends Shape> = {
  [K in Exclude<keyof S, OptionalKeys<S>>]: Output<S>[K];
} & { [K in OptionalKeys<S>]?: Output<S>[K] };
export type Infer<M extends typeof Model> = InferFields<M['fields']>;
function plain(input: unknown, path: Path): Record<string, unknown> {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(input))
  )
    return fail(path, 'type', 'Expected an object');
  return input as Record<string, unknown>;
}
function appendError(issues: ValidationIssue[], error: unknown): void {
  if (!(error instanceof ValidationError)) throw error;
  issues.push(...error.issues);
}
function unknownKeys(
  shape: Shape,
  source: Record<string, unknown>,
  path: Path,
  mode: 'forbid' | 'strip',
): ValidationIssue[] {
  return mode === 'strip'
    ? []
    : Object.keys(source)
        .filter((key) => !Object.hasOwn(shape, key))
        .map((key) => ({
          path: [...path, key],
          code: 'unknown_field',
          message: 'Unknown field',
        }));
}
function objectField<S extends Shape>(
  shape: S,
  mode: 'forbid' | 'strip',
): Field<InferFields<S>> {
  const schema = () => ({
    type: 'object',
    properties: Object.fromEntries(
      Object.entries(shape).map(([key, field]) => [key, field.jsonSchema()]),
    ),
    required: Object.entries(shape)
      .filter(([, field]) => !field.acceptsMissing)
      .map(([key]) => key),
    additionalProperties: false,
  });
  return new Field(
    (input, path) => {
      const source = plain(input, path),
        output: Record<string, unknown> = {},
        issues: ValidationIssue[] = [];
      for (const [key, field] of Object.entries(shape)) {
        try {
          const value = field.read(
            Object.hasOwn(source, key) ? source[key] : undefined,
            [...path, key],
          );
          if (value !== undefined)
            Object.defineProperty(output, key, {
              value,
              enumerable: true,
              writable: true,
              configurable: true,
            });
        } catch (error) {
          appendError(issues, error);
        }
      }
      issues.push(...unknownKeys(shape, source, path, mode));
      if (issues.length) throw new ValidationError(issues);
      return output as InferFields<S>;
    },
    schema,
    false,
    async (input, path) => {
      const source = plain(input, path),
        output: Record<string, unknown> = {},
        issues: ValidationIssue[] = [];
      for (const [key, field] of Object.entries(shape)) {
        try {
          const value = await field.readAsync(
            Object.hasOwn(source, key) ? source[key] : undefined,
            [...path, key],
          );
          if (value !== undefined)
            Object.defineProperty(output, key, {
              value,
              enumerable: true,
              writable: true,
              configurable: true,
            });
        } catch (error) {
          appendError(issues, error);
        }
      }
      issues.push(...unknownKeys(shape, source, path, mode));
      if (issues.length) throw new ValidationError(issues);
      return output as InferFields<S>;
    },
    Object.values(shape).some((field) => field.isAsync),
  );
}
interface SchemaContext {
  names: Map<typeof Model, string>;
  definitions: Record<string, JSONSchema>;
}
let currentSchema: SchemaContext | undefined;
function schemaRef(model: typeof Model): JSONSchema {
  if (!currentSchema) return model.jsonSchema();
  const context = currentSchema,
    existing = context.names.get(model);
  if (existing) return { $ref: `#/$defs/${existing}` };
  const base = model.name.replace(/[^A-Za-z0-9._-]/g, '_') || 'Model';
  let name = base,
    index = 2;
  while (Object.hasOwn(context.definitions, name)) name = `${base}_${index++}`;
  context.names.set(model, name);
  Object.defineProperty(context.definitions, name, {
    value: {},
    enumerable: true,
    writable: true,
    configurable: true,
  });
  context.definitions[name] = {
    title: model.name,
    ...objectField(model.fields, model.unknownFields).jsonSchema(),
  };
  return { $ref: `#/$defs/${name}` };
}
type ModelClass<S extends Shape> = Omit<typeof Model, 'fields'> & {
  fields: S;
  new (): Model;
};
function derived<S extends Shape>(
  name: string,
  shape: S,
  mode: 'forbid' | 'strip',
): ModelClass<S> {
  class Derived extends Model {
    static override fields = shape;
    static override unknownFields = mode;
  }
  Object.defineProperty(Derived, 'name', { value: name });
  return Derived;
}
export class Model {
  static fields: Shape = {};
  static unknownFields: 'forbid' | 'strip' = 'forbid';
  static parse<M extends typeof Model>(this: M, input: unknown): Infer<M> {
    return objectField(this.fields, this.unknownFields).parse(
      input,
    ) as Infer<M>;
  }
  static safeParse<M extends typeof Model>(
    this: M,
    input: unknown,
  ): ParseResult<Infer<M>> {
    return safely(() => this.parse(input));
  }
  static async parseAsync<M extends typeof Model>(
    this: M,
    input: unknown,
  ): Promise<Infer<M>> {
    return objectField(this.fields, this.unknownFields).parseAsync(
      input,
    ) as Promise<Infer<M>>;
  }
  static async safeParseAsync<M extends typeof Model>(
    this: M,
    input: unknown,
  ): Promise<ParseResult<Infer<M>>> {
    try {
      return { success: true, data: await this.parseAsync(input) };
    } catch (error) {
      if (error instanceof ValidationError) return { success: false, error };
      throw error;
    }
  }
  static jsonSchema(): JSONSchema {
    if (currentSchema) return schemaRef(this);
    const context: SchemaContext = { names: new Map(), definitions: {} };
    currentSchema = context;
    try {
      schemaRef(this);
      const name = context.names.get(this)!;
      return { ...context.definitions[name], $defs: context.definitions };
    } finally {
      currentSchema = undefined;
    }
  }
  static stringify(input: unknown): string {
    return serialize(this.parse(input));
  }
  static async stringifyAsync(input: unknown): Promise<string> {
    return serialize(await this.parseAsync(input));
  }
  static partial<M extends typeof Model>(
    this: M,
  ): ModelClass<{
    [K in keyof M['fields']]: Field<M['fields'][K]['output'] | undefined>;
  }> {
    const shape = Object.fromEntries(
      Object.entries(this.fields).map(([key, field]) => [
        key,
        new Field(
          (value, path) =>
            value === undefined ? undefined : field.read(value, path),
          () => field.jsonSchema(),
          true,
          async (value, path) =>
            value === undefined ? undefined : field.readAsync(value, path),
          field.isAsync,
        ),
      ]),
    );
    return derived(
      this.name + 'Partial',
      shape,
      this.unknownFields,
    ) as ModelClass<{
      [K in keyof M['fields']]: Field<M['fields'][K]['output'] | undefined>;
    }>;
  }
  static pick<M extends typeof Model, K extends keyof M['fields'] & string>(
    this: M,
    ...keys: K[]
  ): ModelClass<Pick<M['fields'], K>> {
    for (const key of keys)
      if (!Object.hasOwn(this.fields, key))
        throw new Error(`Unknown field ${key}`);
    return derived(
      this.name + 'Pick',
      Object.fromEntries(keys.map((key) => [key, this.fields[key]!])) as Pick<
        M['fields'],
        K
      >,
      this.unknownFields,
    );
  }
  static omit<M extends typeof Model, K extends keyof M['fields'] & string>(
    this: M,
    ...keys: K[]
  ): ModelClass<Omit<M['fields'], K>> {
    return derived(
      this.name + 'Omit',
      Object.fromEntries(
        Object.entries(this.fields).filter(([key]) => !keys.includes(key as K)),
      ) as Omit<M['fields'], K>,
      this.unknownFields,
    );
  }
  static extend<M extends typeof Model, S extends Shape>(
    this: M,
    shape: S,
  ): ModelClass<Omit<M['fields'], keyof S> & S> {
    return derived(
      this.name + 'Extended',
      { ...this.fields, ...shape } as Omit<M['fields'], keyof S> & S,
      this.unknownFields,
    );
  }
}
function scalar<T>(
  type: string,
  predicate: (value: unknown) => value is T,
  schema: JSONSchema = { type },
): Field<T> {
  return new Field(
    (value, path) =>
      predicate(value)
        ? value
        : fail(
            path,
            value === undefined ? 'required' : 'type',
            `Expected ${type}`,
          ),
    schema,
  );
}
export function parseDecimal(
  value: unknown,
  maxDigits = 10,
  decimalPlaces = 2,
): string {
  if (
    !Number.isInteger(maxDigits) ||
    !Number.isInteger(decimalPlaces) ||
    maxDigits < 1 ||
    maxDigits > 65 ||
    decimalPlaces < 0 ||
    decimalPlaces > 30 ||
    decimalPlaces > maxDigits
  )
    throw new Error('Invalid decimal precision');
  if (typeof value !== 'string' || !/^[-+]?\d+(?:\.\d+)?$/.test(value))
    throw new Error('Expected a decimal string');
  const decimal = new Decimal(value);
  if (
    !decimal.isFinite() ||
    decimal.decimalPlaces() > decimalPlaces ||
    decimal.abs().gte(new Decimal(10).pow(maxDigits - decimalPlaces))
  )
    throw new Error('Decimal exceeds precision');
  return decimal.toFixed(decimalPlaces);
}
function nested<M extends typeof Model>(
  target: () => M,
  lazy = false,
): Field<Infer<M>> {
  return new Field(
    (value, path) =>
      objectField(target().fields, target().unknownFields).read(
        value,
        path,
      ) as Infer<M>,
    () => schemaRef(target()),
    false,
    async (value, path) =>
      objectField(target().fields, target().unknownFields).readAsync(
        value,
        path,
      ) as Promise<Infer<M>>,
    lazy
      ? false
      : Object.values(target().fields).some((field) => field.isAsync),
  );
}
export const fields = {
  string: () =>
    scalar('string', (value): value is string => typeof value === 'string'),
  text: () =>
    scalar('string', (value): value is string => typeof value === 'string'),
  number: () =>
    scalar(
      'number',
      (value): value is number =>
        typeof value === 'number' && Number.isFinite(value),
    ),
  integer: () =>
    scalar(
      'integer',
      (value): value is number =>
        typeof value === 'number' && Number.isSafeInteger(value),
    ),
  boolean: () =>
    scalar('boolean', (value): value is boolean => typeof value === 'boolean'),
  bigint: () =>
    scalar('bigint', (value): value is bigint => typeof value === 'bigint', {
      type: 'string',
      format: 'int64',
      pattern: '^-?[0-9]+$',
    }),
  email: () =>
    scalar(
      'email',
      (value): value is string =>
        typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
      { type: 'string', format: 'email' },
    ),
  ip: () =>
    scalar(
      'IP address',
      (value): value is string =>
        typeof value === 'string' && isIP(value) !== 0,
      { type: 'string', format: 'ip' },
    ),
  phone: () =>
    scalar(
      'phone number',
      (value): value is string =>
        typeof value === 'string' && /^\+?[1-9][0-9]{6,14}$/.test(value),
      { type: 'string', pattern: '^\\+?[1-9][0-9]{6,14}$' },
    ),
  url: () =>
    scalar(
      'URL',
      (value): value is string => {
        if (typeof value !== 'string') return false;
        try {
          return ['http:', 'https:'].includes(new URL(value).protocol);
        } catch {
          return false;
        }
      },
      { type: 'string', format: 'uri' },
    ),
  uuid: () =>
    scalar(
      'UUID',
      (value): value is string =>
        typeof value === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          value,
        ),
      { type: 'string', format: 'uuid' },
    ),
  date: (): Field<Date> =>
    new Field(
      (value, path) =>
        value instanceof Date && Number.isFinite(value.getTime())
          ? new Date(value.getTime())
          : fail(path, 'type', 'Expected a valid Date'),
      { type: 'string', format: 'date-time' },
    ),
  decimal: (
    options: { maxDigits?: number; decimalPlaces?: number } = {},
  ): Field<string> =>
    new Field(
      (value, path) => {
        try {
          return parseDecimal(value, options.maxDigits, options.decimalPlaces);
        } catch {
          return fail(
            path,
            'decimal',
            'Expected a decimal string within configured precision',
          );
        }
      },
      { type: 'string', format: 'decimal' },
    ),
  literal: <const T extends string | number | boolean | null>(
    expected: T,
  ): Field<T> =>
    new Field(
      (value, path) =>
        Object.is(value, expected)
          ? expected
          : fail(path, 'literal', 'Expected literal value'),
      { const: expected },
    ),
  enum: <const T extends readonly [string | number, ...(string | number)[]]>(
    values: T,
  ): Field<T[number]> => {
    const choices = [...values];
    return new Field(
      (value, path) =>
        (typeof value === 'string' || typeof value === 'number') &&
        choices.includes(value)
          ? value
          : fail(path, 'enum', 'Expected an allowed value'),
      {
        enum: choices,
        ...(choices.every((value) => typeof value === typeof choices[0])
          ? { type: typeof choices[0] }
          : {}),
      },
    );
  },
  array: <F extends Shape[string]>(item: F): Field<F['output'][]> =>
    new Field(
      (value, path) => {
        if (!Array.isArray(value))
          return fail(path, 'type', 'Expected an array');
        const result: F['output'][] = [],
          issues: ValidationIssue[] = [];
        for (let index = 0; index < value.length; index++)
          try {
            result.push(item.read(value[index], [...path, index]));
          } catch (error) {
            appendError(issues, error);
          }
        if (issues.length) throw new ValidationError(issues);
        return result;
      },
      () => ({ type: 'array', items: item.jsonSchema() }),
      false,
      async (value, path) => {
        if (!Array.isArray(value))
          return fail(path, 'type', 'Expected an array');
        const result: F['output'][] = [],
          issues: ValidationIssue[] = [];
        for (let index = 0; index < value.length; index++)
          try {
            result.push(await item.readAsync(value[index], [...path, index]));
          } catch (error) {
            appendError(issues, error);
          }
        if (issues.length) throw new ValidationError(issues);
        return result;
      },
      item.isAsync,
    ),
  union: <F extends readonly [Shape[string], ...Shape[string][]]>(
    alternatives: F,
  ): Field<F[number]['output']> =>
    new Field(
      (value, path) => {
        for (const field of alternatives) {
          try {
            return field.read(value, path);
          } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
          }
        }
        return fail(path, 'union', 'Value does not match any allowed type');
      },
      () => ({ anyOf: alternatives.map((field) => field.jsonSchema()) }),
      false,
      async (value, path) => {
        for (const field of alternatives) {
          try {
            return await field.readAsync(value, path);
          } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
          }
        }
        return fail(path, 'union', 'Value does not match any allowed type');
      },
      alternatives.some((field) => field.isAsync),
    ),
  model: <M extends typeof Model>(model: M): Field<Infer<M>> =>
    nested(() => model),
  lazy: <M extends typeof Model>(model: () => M): Field<Infer<M>> =>
    nested(model, true),
  object: <S extends Shape>(shape: S): Field<InferFields<S>> =>
    objectField(shape, 'forbid'),
  record: <F extends Shape[string]>(
    field: F,
  ): Field<Record<string, F['output']>> =>
    new Field(
      (input, path) => {
        const source = plain(input, path);
        return Object.fromEntries(
          Object.entries(source).map(([key, value]) => [
            key,
            field.read(value, [...path, key]),
          ]),
        );
      },
      () => ({ type: 'object', additionalProperties: field.jsonSchema() }),
      false,
      async (input, path) => {
        const source = plain(input, path),
          result: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(source))
          Object.defineProperty(result, key, {
            value: await field.readAsync(value, [...path, key]),
            enumerable: true,
          });
        return result as Record<string, F['output']>;
      },
      field.isAsync,
    ),
  json: (): Field<unknown> =>
    new Field((value, path) => {
      try {
        const encoded = JSON.stringify(value);
        if (encoded === undefined) throw new Error();
        return JSON.parse(encoded);
      } catch {
        return fail(path, 'json', 'Expected JSON-compatible data');
      }
    }, {}),
  coerce: {
    number: (): Field<number> =>
      new Field(
        (value, path) =>
          fields
            .number()
            .read(
              typeof value === 'string' && value.trim() !== ''
                ? Number(value)
                : value,
              path,
            ),
        { type: 'number' },
      ),
    integer: (): Field<number> =>
      new Field(
        (value, path) =>
          fields
            .integer()
            .read(
              typeof value === 'string' && value.trim() !== ''
                ? Number(value)
                : value,
              path,
            ),
        { type: 'integer' },
      ),
    boolean: (): Field<boolean> =>
      new Field(
        (value, path) =>
          value === true || value === 1 || value === 'true' || value === '1'
            ? true
            : value === false ||
                value === 0 ||
                value === 'false' ||
                value === '0'
              ? false
              : fail(path, 'type', 'Expected a boolean'),
        { type: 'boolean' },
      ),
    date: (): Field<Date> =>
      new Field(
        (value, path) => {
          const candidate =
            value instanceof Date
              ? value
              : typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(value)
                ? new Date(value)
                : value;
          return fields.date().read(candidate, path);
        },
        { type: 'string', format: 'date-time' },
      ),
    bigint: (): Field<bigint> =>
      new Field(
        (value, path) => {
          if (typeof value === 'bigint') return value;
          if (typeof value === 'string' && /^-?\d+$/.test(value))
            return BigInt(value);
          return fail(path, 'type', 'Expected an integer string');
        },
        { type: 'string', format: 'int64' },
      ),
  },
};
