import '../runtime.js';
import { relationPlans } from './related.js';
import { parseDecimal } from '../models.js';
import { Decimal as DecimalBase } from 'decimal.js';
const Decimal = DecimalBase.clone({ precision: 100 });
import { decimalCompare, decimalSort } from '../numeric.js';
import { EntityBinder, namespaceSQL, sourceEntity } from './namespace.js';
import { randomUUID } from 'node:crypto';
import * as signals from '../signals.js';
import { HttpError } from '../errors.js';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';

type DeleteAction = 'restrict' | 'cascade' | 'set null';
type Kind =
  | 'TEXT'
  | 'INTEGER'
  | 'REAL'
  | 'BOOLEAN'
  | 'JSON'
  | 'DATETIME'
  | 'DATE'
  | 'UUID'
  | 'DECIMAL'
  | 'BIGINT'
  | 'TIME'
  | 'DURATION';
type Reference = { target: () => { table: string }; onDelete: DeleteAction };
export interface Definition {
  kind: Kind;
  primary: boolean;
  unique: boolean;
  nullable: boolean;
  reference?: Reference;
  indexed?: boolean;
  maxDigits?: number;
  decimalPlaces?: number;
  minimum?: number;
  defaultValue?: unknown;
  defaultFactory?: () => unknown;
}
export class Column<T, Generated extends boolean = false> {
  declare readonly output: T;
  declare readonly generated: Generated;
  constructor(public readonly definition: Readonly<Definition>) {}
  nullable(): Column<T | null, Generated> {
    return new Column({ ...this.definition, nullable: true });
  }
  index(): Column<T, Generated> {
    return new Column({ ...this.definition, indexed: true });
  }
  default(value: T | (() => T)): Column<T, true> {
    return new Column({
      ...this.definition,
      ...(typeof value === 'function'
        ? { defaultFactory: value as () => T }
        : { defaultValue: value }),
    });
  }
  unique(): Column<T, Generated> {
    return new Column({ ...this.definition, unique: true });
  }
}
const definition = (kind: Kind, primary = false): Definition => ({
  kind,
  primary,
  unique: false,
  nullable: false,
});
export const column = {
  id: (): Column<number, true> => new Column(definition('INTEGER', true)),
  string: (): Column<string> => new Column(definition('TEXT')),
  email: (): Column<string> => new Column(definition('TEXT')),
  url: (): Column<string> => new Column(definition('TEXT')),
  phone: (): Column<string> => new Column(definition('TEXT')),
  ip: (): Column<string> => new Column(definition('TEXT')),
  image: (): Column<string> => new Column(definition('TEXT')),
  file: (): Column<string> => new Column(definition('TEXT')),
  bigInteger: (): Column<bigint> => new Column(definition('BIGINT')),
  positiveBigInteger: (): Column<bigint> =>
    new Column({ ...definition('BIGINT'), minimum: 0 }),
  positiveInteger: (): Column<number> =>
    new Column({ ...definition('INTEGER'), minimum: 0 }),
  decimal: (maxDigits = 10, decimalPlaces = 2): Column<string> => {
    parseDecimal('0', maxDigits, decimalPlaces);
    return new Column({ ...definition('DECIMAL'), maxDigits, decimalPlaces });
  },
  time: (): Column<string> => new Column(definition('TIME')),
  duration: (): Column<number> => new Column(definition('DURATION')),
  text: (): Column<string> => new Column(definition('TEXT')),
  json: <T = unknown>(): Column<T> => new Column(definition('JSON')),
  dateTime: (): Column<Date> => new Column(definition('DATETIME')),
  date: (): Column<string> => new Column(definition('DATE')),
  uuid: (): Column<string, true> =>
    new Column({ ...definition('UUID'), defaultFactory: randomUUID }),
  integer: (): Column<number> => new Column(definition('INTEGER')),
  number: (): Column<number> => new Column(definition('REAL')),
  boolean: (): Column<boolean> => new Column(definition('BOOLEAN')),
  foreignKey: (
    target: () => { table: string },
    options: { onDelete?: DeleteAction } = {},
  ): Column<number> =>
    new Column({
      ...definition('INTEGER'),
      reference: { target, onDelete: options.onDelete ?? 'restrict' },
    }),
};
export type Columns = Record<
  string,
  {
    readonly output: unknown;
    readonly generated: boolean;
    readonly definition: Readonly<Definition>;
  }
>;
type Target = () => typeof Entity;
interface ToOne {
  oneToOne?: boolean;
  kind: 'belongsTo';
  target: Target;
  foreignKey: string;
}
interface ToMany {
  kind: 'hasMany';
  target: Target;
  foreignKey: string;
}
interface ManyToMany {
  kind: 'manyToMany';
  target: Target;
  through: string;
  sourceColumn: string;
  targetColumn: string;
}
type Relation = ToOne | ToMany | ManyToMany;
function entityTarget<C extends Columns>(
  target: () => { table: string; columns: C },
): () => typeof Entity & { columns: C } {
  return target as () => typeof Entity & { columns: C };
}
export const relation = {
  oneToOne: <C extends Columns>(
    target: () => { table: string; columns: C },
    options: { foreignKey: string },
  ) => ({
    kind: 'belongsTo' as const,
    target: entityTarget(target),
    ...options,
    oneToOne: true,
  }),
  belongsTo: <C extends Columns>(
    target: () => { table: string; columns: C },
    options: { foreignKey: string },
  ) => ({
    kind: 'belongsTo' as const,
    target: entityTarget(target),
    ...options,
  }),
  hasMany: <C extends Columns>(
    target: () => { table: string; columns: C },
    options: { foreignKey: string },
  ) => ({ kind: 'hasMany' as const, target: entityTarget(target), ...options }),
  manyToMany: <C extends Columns>(
    target: () => { table: string; columns: C },
    options: { through: string; sourceColumn: string; targetColumn: string },
  ) => ({
    kind: 'manyToMany' as const,
    target: entityTarget(target),
    ...options,
  }),
};
export class Entity {
  static table = '';
  static columns: Columns = {};
  static relations: Record<string, Relation> = {};
  static indexes: { name?: string; fields: string[]; unique?: boolean }[] = [];
}
export type Row<E extends typeof Entity> = {
  [K in keyof E['columns']]: E['columns'][K]['output'];
};
type GeneratedKeys<E extends typeof Entity> = {
  [K in keyof E['columns']]: E['columns'][K]['generated'] extends true
    ? K
    : never;
}[keyof E['columns']];
export type Insert<E extends typeof Entity> = Omit<Row<E>, GeneratedKeys<E>> &
  Partial<Pick<Row<E>, GeneratedKeys<E>>>;
type RelationKeys<E extends typeof Entity, Kind extends Relation['kind']> = {
  [K in keyof E['relations']]: E['relations'][K]['kind'] extends Kind
    ? K
    : never;
}[keyof E['relations']] &
  string;
type Related<
  E extends typeof Entity,
  K extends keyof E['relations'],
> = ReturnType<E['relations'][K]['target']>;
export function quote(name: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))
    throw new Error(`Invalid SQL identifier: ${name}`);
  return `"${name}"`;
}
function id(value: number): number {
  if (!Number.isSafeInteger(value))
    throw new TypeError('IDs must be safe integers');
  return value;
}
export function encode(
  value: unknown,
  def: Readonly<Definition>,
  key: string,
): SQLInputValue {
  if (value === null && def.nullable) return null;
  if (
    def.kind === 'BIGINT' &&
    typeof value === 'bigint' &&
    value >= -(2n ** 63n) &&
    value <= 2n ** 63n - 1n &&
    (def.minimum === undefined || value >= BigInt(def.minimum))
  )
    return value;
  if (def.kind === 'DECIMAL')
    return parseDecimal(value, def.maxDigits, def.decimalPlaces);
  if (
    def.kind === 'TIME' &&
    typeof value === 'string' &&
    /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?$/.test(value)
  )
    return value;
  if (
    def.kind === 'DURATION' &&
    typeof value === 'number' &&
    Number.isSafeInteger(value)
  )
    return value;
  if (def.kind === 'JSON') {
    const result = JSON.stringify(value);
    if (result === undefined) throw new TypeError(`Invalid JSON for ${key}`);
    return result;
  }
  if (
    def.kind === 'DATETIME' &&
    value instanceof Date &&
    Number.isFinite(value.getTime())
  )
    return value.toISOString();
  if (
    def.kind === 'DATE' &&
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    new Date(value).toISOString().slice(0, 10) === value
  )
    return value;
  if (
    def.kind === 'UUID' &&
    typeof value === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value,
    )
  )
    return value;
  if (def.kind === 'TEXT' && typeof value === 'string') return value;
  if (
    def.kind === 'INTEGER' &&
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (def.minimum === undefined || value >= def.minimum)
  )
    return value;
  if (
    def.kind === 'REAL' &&
    typeof value === 'number' &&
    Number.isFinite(value)
  )
    return value;
  if (def.kind === 'BOOLEAN' && typeof value === 'boolean')
    return value ? 1 : 0;
  throw new TypeError(`Invalid value for ${key}`);
}
function record(value: unknown): asserts value is Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    throw new TypeError('Expected a plain object');
}

/** Synchronous SQLite prototype. Each database owns its repositories. */
export class SQLiteDatabase {
  private readonly connection: DatabaseSync;
  private depth = 0;
  private readonly commitCallbacks: (() => void)[][] = [];
  private readonly binder: EntityBinder;
  readonly namespace: string;
  constructor(path = ':memory:', options: { namespace?: string } = {}) {
    this.binder = new EntityBinder(options.namespace);
    this.namespace = this.binder.namespace;
    this.connection = new DatabaseSync(path, {
      enableForeignKeyConstraints: true,
    });
    this.connection.function(
      'lenjs_decimal_compare',
      { deterministic: true },
      decimalCompare,
    );
    this.connection.function(
      'lenjs_decimal_sort',
      { deterministic: true },
      decimalSort,
    );
  }
  close(): void {
    this.connection.close();
  }
  repository<E extends typeof Entity>(entity: E): Repository<E> {
    entity = this.binder.bind(entity);
    validateEntity(entity);
    return new Repository(this, entity);
  }
  /** Internal SQL execution; callers should use repositories for data access. */
  execute(sql: string): void {
    this.connection.exec(namespaceSQL(sql, this.namespace));
  }
  statement(sql: string) {
    return this.connection.prepare(namespaceSQL(sql, this.namespace));
  }
  onCommit(callback: () => void): void {
    if (this.commitCallbacks.length)
      this.commitCallbacks.at(-1)!.push(callback);
    else callback();
  }
  transaction<T>(
    callback: () => T extends PromiseLike<unknown> ? never : T,
  ): T {
    if (callback.constructor.name === 'AsyncFunction')
      throw new TypeError('Transactions require a synchronous callback');
    const savepoint = `lenjs_${this.depth}`;
    this.connection.exec(`SAVEPOINT ${savepoint}`);
    this.depth++;
    const callbacks: (() => void)[] = [];
    this.commitCallbacks.push(callbacks);
    let result: T;
    try {
      result = callback();
      if (
        result &&
        (typeof result === 'object' || typeof result === 'function') &&
        'then' in result
      )
        throw new TypeError('Transactions cannot return a promise');
      this.connection.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      this.connection.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
      this.connection.exec(`RELEASE SAVEPOINT ${savepoint}`);
      throw error;
    } finally {
      this.depth--;
      this.commitCallbacks.pop();
    }
    if (this.commitCallbacks.length)
      this.commitCallbacks.at(-1)!.push(...callbacks);
    else for (const callback of callbacks) callback();
    return result;
  }
  /** Creates a fresh schema only. Existing schemas must be handled by migrations. */
  createTables(entities: readonly (typeof Entity)[]): void {
    entities = entities.map((entity) => this.binder.bind(entity));
    const tables = new Map<string, typeof Entity>();
    for (const entity of entities) {
      validateEntity(entity);
      if (tables.has(entity.table))
        throw new Error(`Duplicate table ${entity.table}`);
      tables.set(entity.table, entity);
    }
    const registered = (target: { table: string }) => {
      if (tables.get(target.table) !== target)
        throw new Error(`Unregistered entity ${target.table}`);
    };
    const junctions = new Map<string, string>();
    for (const entity of entities) {
      for (const c of Object.values(entity.columns))
        if (c.definition.reference) registered(c.definition.reference.target());
      for (const rel of Object.values(entity.relations)) {
        const target = rel.target();
        registered(target);
        if (rel.kind !== 'manyToMany') {
          if (
            rel.kind === 'belongsTo' &&
            rel.oneToOne &&
            !entity.columns[rel.foreignKey]?.definition.unique
          )
            throw new Error('One-to-one requires a unique foreign key');
          const owner = rel.kind === 'belongsTo' ? entity : target;
          const referenced = rel.kind === 'belongsTo' ? target : entity;
          if (
            owner.columns[rel.foreignKey]?.definition.reference?.target() !==
            referenced
          )
            throw new Error(
              `Relationship requires foreign key ${owner.table}.${rel.foreignKey}`,
            );
        } else {
          if (rel.sourceColumn === rel.targetColumn)
            throw new Error('Junction column names must differ');
          if (tables.has(rel.through))
            throw new Error(
              'Automatic junction conflicts with an entity table',
            );
          const signature = [
            [rel.sourceColumn, entity.table],
            [rel.targetColumn, target.table],
          ].sort(([a], [b]) => a!.localeCompare(b!));
          const ddl = `CREATE TABLE ${quote(rel.through)} (${signature.map(([key, table]) => `${quote(key!)} INTEGER NOT NULL REFERENCES ${quote(table!)}("id") ON DELETE CASCADE`).join(', ')}, PRIMARY KEY (${signature.map(([key]) => quote(key!)).join(', ')}))`;
          if (junctions.has(rel.through) && junctions.get(rel.through) !== ddl)
            throw new Error(`Conflicting junction ${rel.through}`);
          junctions.set(rel.through, ddl);
        }
      }
    }
    this.transaction(() => {
      for (const entity of entities) {
        const columns = Object.entries(entity.columns).map(([key, c]) => {
          const def = c.definition;
          let sql = `${quote(key)} ${['BOOLEAN', 'BIGINT', 'DURATION'].includes(def.kind) ? 'INTEGER' : ['JSON', 'DATETIME', 'DATE', 'UUID', 'DECIMAL', 'TIME'].includes(def.kind) ? 'TEXT' : def.kind}`;
          if (def.primary) sql += ' PRIMARY KEY AUTOINCREMENT';
          else if (!def.nullable) sql += ' NOT NULL';
          if (def.unique) sql += ' UNIQUE';
          if (Object.hasOwn(def, 'defaultValue')) {
            const value = encode(def.defaultValue, def, key);
            sql += ` DEFAULT ${value === null ? 'NULL' : typeof value === 'string' ? "'" + value.replaceAll("'", "''") + "'" : String(value)}`;
          }
          if (def.minimum !== undefined)
            sql += ` CHECK (${quote(key)} >= ${def.minimum})`;
          if (def.kind === 'BOOLEAN') sql += ` CHECK (${quote(key)} IN (0, 1))`;
          if (def.reference)
            sql += ` REFERENCES ${quote(def.reference.target().table)}("id") ON DELETE ${def.reference.onDelete.toUpperCase()}`;
          return sql;
        });
        this.connection.exec(
          `CREATE TABLE ${quote(entity.table)} (${columns.join(', ')})`,
        );
        for (const [key, c] of Object.entries(entity.columns)) {
          if (c.definition.reference || c.definition.indexed)
            this.connection.exec(
              `CREATE INDEX ${quote(`${entity.table}_${key}_idx`)} ON ${quote(entity.table)} (${quote(key)})`,
            );
        }
      }
      for (const entity of entities)
        for (const index of entity.indexes) {
          if (
            !index.fields.length ||
            index.fields.some((field) => !Object.hasOwn(entity.columns, field))
          )
            throw new Error('Invalid index fields');
          const name = `${entity.table}_${index.name ?? index.fields.join('_')}_idx`;
          this.connection.exec(
            `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX ${quote(name)} ON ${quote(entity.table)} (${index.fields.map(quote).join(',')})`,
          );
        }
      for (const [name, ddl] of junctions) {
        this.connection.exec(ddl);
        // A reverse index supplements the composite primary-key index.
        const rel = entities
          .flatMap((entity) => Object.values(entity.relations))
          .find(
            (rel) => rel.kind === 'manyToMany' && rel.through === name,
          ) as ManyToMany;
        const keys = [rel.sourceColumn, rel.targetColumn].sort().reverse();
        this.connection.exec(
          `CREATE INDEX ${quote(`${name}_reverse_idx`)} ON ${quote(name)} (${keys.map(quote).join(', ')})`,
        );
      }
    });
  }
}
function validateEntity(entity: typeof Entity): void {
  quote(entity.table);
  const entries = Object.entries(entity.columns);
  if (
    entries.filter(([, c]) => c.definition.primary).length !== 1 ||
    !entity.columns.id?.definition.primary
  )
    throw new Error('Entities require exactly one column.id() named id');
  for (const [key, c] of entries) {
    quote(key);
    if (c.definition.primary && c.definition.nullable)
      throw new Error('Primary keys cannot be nullable');
    const reference = c.definition.reference;
    if (
      reference &&
      !['restrict', 'cascade', 'set null'].includes(reference.onDelete)
    )
      throw new Error('Invalid onDelete action');
    if (reference?.onDelete === 'set null' && !c.definition.nullable)
      throw new Error('SET NULL requires a nullable foreign key');
  }
}
export class Repository<E extends typeof Entity> {
  constructor(
    private readonly db: SQLiteDatabase,
    public readonly entity: E,
  ) {}
  private statement(sql: string) {
    const statement = this.db.statement(sql);
    if (
      Object.values(this.entity.columns).some(
        (column) => column.definition.kind === 'BIGINT',
      )
    )
      statement.setReadBigInts(true);
    return statement;
  }
  decode(row: Record<string, unknown>): Row<E> {
    return Object.fromEntries(
      Object.entries(row).map(([key, value]) => {
        const kind = this.entity.columns[key]?.definition.kind;
        if (value === null) return [key, null];
        if (kind === 'BOOLEAN')
          return [
            key,
            value === true || value === 1 || value === '1' || value === 1n,
          ];
        if (kind === 'INTEGER' || kind === 'DURATION') {
          const number = Number(value);
          if (!Number.isSafeInteger(number))
            throw new Error('Integer exceeds JavaScript safe range');
          return [key, number];
        }
        if (kind === 'BIGINT') return [key, BigInt(String(value))];
        if (kind === 'DECIMAL')
          return [
            key,
            parseDecimal(
              String(value),
              this.entity.columns[key]!.definition.maxDigits,
              this.entity.columns[key]!.definition.decimalPlaces,
            ),
          ];
        if (kind === 'JSON')
          return [key, typeof value === 'string' ? JSON.parse(value) : value];
        if (kind === 'DATE' && value instanceof Date)
          return [key, value.toISOString().slice(0, 10)];
        if (kind === 'DATETIME')
          return [
            key,
            value instanceof Date
              ? new Date(value.getTime())
              : new Date(String(value)),
          ];
        return [key, value];
      }),
    ) as Row<E>;
  }
  private entries(data: unknown): [string, SQLInputValue][] {
    record(data);
    return Object.entries(data).map(([key, value]) => {
      if (!Object.hasOwn(this.entity.columns, key))
        throw new Error(`Unknown column ${key}`);
      return [key, encode(value, this.entity.columns[key]!.definition, key)];
    });
  }
  create(data: Insert<E>): Row<E> {
    record(data);
    return this.db.transaction<Record<string, unknown>>(() => {
      const input: Record<string, unknown> = { ...data };
      for (const [key, c] of Object.entries(this.entity.columns))
        if (!Object.hasOwn(input, key)) {
          if (c.definition.defaultFactory)
            input[key] = c.definition.defaultFactory();
          else if (Object.hasOwn(c.definition, 'defaultValue'))
            input[key] = structuredClone(c.definition.defaultValue);
        }
      signals.preSave.send({
        sender: sourceEntity(this.entity),
        instance: input,
        created: true,
        using: this.db,
      });
      const entries = this.entries(input);
      const sql = entries.length
        ? `(${entries.map(([key]) => quote(key)).join(', ')}) VALUES (${entries.map(() => '?').join(', ')})`
        : 'DEFAULT VALUES';
      const result = this.decode(
        this.statement(
          `INSERT INTO ${quote(this.entity.table)} ${sql} RETURNING *`,
        ).get(...entries.map(([, value]) => value))!,
      );
      signals.postSave.send({
        sender: sourceEntity(this.entity),
        instance: result as Record<string, unknown>,
        created: true,
        using: this.db,
      });
      return result;
    }) as Row<E>;
  }
  findById(key: number): Row<E> | undefined {
    const row = this.statement(
      `SELECT * FROM ${quote(this.entity.table)} WHERE id = ?`,
    ).get(id(key));
    return row ? this.decode(row) : undefined;
  }
  all(
    where: Partial<Row<E>> = {},
    options: { limit?: number; offset?: number } = {},
  ): Row<E>[] {
    const entries = this.entries(where);
    const limit = options.limit ?? 100;
    const offset = options.offset ?? 0;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 1000 ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new TypeError('Invalid pagination (limit 1–1000, offset >= 0)');
    const clause = entries.length
      ? ` WHERE ${entries.map(([key]) => `${quote(key)} IS ?`).join(' AND ')}`
      : '';
    return this.statement(
      `SELECT * FROM ${quote(this.entity.table)}${clause} ORDER BY id LIMIT ? OFFSET ?`,
    )
      .all(...entries.map(([, value]) => value), limit, offset)
      .map((row) => this.decode(row));
  }
  update(key: number, data: Partial<Omit<Row<E>, 'id'>>): Row<E> | undefined {
    return this.db.transaction<Record<string, unknown> | undefined>(() => {
      const entries = this.entries(data);
      if (!entries.length || entries.some(([name]) => name === 'id'))
        throw new Error('Update requires fields and cannot change id');
      const existing = this.findById(key);
      if (!existing) return undefined;
      signals.preSave.send({
        sender: sourceEntity(this.entity),
        instance: { ...existing, ...data },
        created: false,
        using: this.db,
        updateFields: entries.map(([name]) => name),
      });
      const row = this.statement(
        `UPDATE ${quote(this.entity.table)} SET ${entries.map(([name]) => `${quote(name)} = ?`).join(', ')} WHERE id = ? RETURNING *`,
      ).get(...entries.map(([, value]) => value), id(key))!;
      const result = this.decode(row);
      signals.postSave.send({
        sender: sourceEntity(this.entity),
        instance: result as Record<string, unknown>,
        created: false,
        using: this.db,
        updateFields: entries.map(([name]) => name),
      });
      return result;
    }) as Row<E> | undefined;
  }
  delete(key: number): boolean {
    return this.db.transaction(() => {
      const row = this.findById(key);
      if (!row) return false;
      signals.preDelete.send({
        sender: sourceEntity(this.entity),
        instance: row as Record<string, unknown>,
        using: this.db,
      });
      this.statement(
        `DELETE FROM ${quote(this.entity.table)} WHERE id = ?`,
      ).run(id(key));
      signals.postDelete.send({
        sender: sourceEntity(this.entity),
        instance: row as Record<string, unknown>,
        using: this.db,
      });
      return true;
    });
  }
  filter(where: Record<string, unknown> = {}): QuerySet<E> {
    return new QuerySet(this.db, this.entity, where);
  }
  query(): QuerySet<E> {
    return this.filter();
  }
  count(where: Record<string, unknown> = {}): number {
    return this.filter(where).count();
  }
  exists(where: Record<string, unknown> = {}): boolean {
    return this.filter(where).exists();
  }
  getOr404(key: number): Row<E> {
    const row = this.findById(key);
    if (!row) throw new HttpError(404, 'Record not found');
    return row;
  }
  search(text: string, fields: (keyof E['columns'] & string)[]): QuerySet<E> {
    return this.filter().search(text, fields);
  }
  bulkCreate(records: readonly Insert<E>[]): Row<E>[] {
    return this.db.transaction(() =>
      records.map((record) => this.create(record)),
    );
  }
  bulkUpdate(
    records: readonly ({ id: number } & Partial<Omit<Row<E>, 'id'>>)[],
  ): Row<E>[] {
    if (new Set(records.map((row) => row.id)).size !== records.length)
      throw new Error('Duplicate update ids');
    return this.db.transaction(() =>
      records.map((record) => {
        const { id, ...values } = record;
        const row = this.update(
          id,
          values as unknown as Partial<Omit<Row<E>, 'id'>>,
        );
        if (!row) throw new HttpError(404, 'Record not found');
        return row;
      }),
    );
  }
  bulkDelete(keys: readonly number[]): number {
    if (new Set(keys).size !== keys.length)
      throw new Error('Duplicate delete ids');
    return this.db.transaction(() => {
      for (const key of keys)
        if (!this.delete(key)) throw new HttpError(404, 'Record not found');
      return keys.length;
    });
  }
  private getRelation(name: string, kind: Relation['kind']): Relation {
    const rel = Object.hasOwn(this.entity.relations, name)
      ? this.entity.relations[name]
      : undefined;
    if (!rel || rel.kind !== kind)
      throw new Error(`Unknown ${kind} relationship ${name}`);
    return rel;
  }
  belongsTo<K extends RelationKeys<E, 'belongsTo'>>(
    name: K,
    key: number,
  ): Row<Related<E, K>> | undefined {
    const rel = this.getRelation(name, 'belongsTo') as ToOne;
    const row = this.findById(key) as Record<string, unknown> | undefined;
    const targetId = row?.[rel.foreignKey];
    return targetId == null
      ? undefined
      : (this.db.repository(rel.target()).findById(targetId as number) as
          Row<Related<E, K>> | undefined);
  }
  hasMany<K extends RelationKeys<E, 'hasMany'>>(
    name: K,
    key: number,
  ): Row<Related<E, K>>[] {
    const rel = this.getRelation(name, 'hasMany') as ToMany;
    return this.db
      .repository(rel.target())
      .all({ [rel.foreignKey]: id(key) }) as Row<Related<E, K>>[];
  }
  manyToMany<K extends RelationKeys<E, 'manyToMany'>>(
    name: K,
    key: number,
  ): RelatedCollection<Related<E, K>> {
    const rel = this.getRelation(name, 'manyToMany') as ManyToMany;
    return new RelatedCollection(
      this.db,
      this.entity,
      rel,
      id(key),
    ) as RelatedCollection<Related<E, K>>;
  }
}
export class RelatedCollection<E extends typeof Entity> {
  constructor(
    private readonly db: SQLiteDatabase,
    private readonly source: typeof Entity,
    private readonly rel: ManyToMany,
    private readonly key: number,
  ) {}
  private assertSource(): void {
    if (!this.db.repository(this.source).findById(this.key))
      throw new Error('Relationship source does not exist');
  }
  all(): Row<E>[] {
    this.assertSource();
    const target = this.rel.target();
    const rows = this.db
      .statement(
        `SELECT t.* FROM ${quote(target.table)} t JOIN ${quote(this.rel.through)} j ON t.id = j.${quote(this.rel.targetColumn)} WHERE j.${quote(this.rel.sourceColumn)} = ? ORDER BY t.id`,
      )
      .all(this.key);
    return rows.map((row) => this.db.repository(target).decode(row) as Row<E>);
  }

  attach(targetId: number): void {
    this.assertSource();
    this.db
      .statement(
        `INSERT INTO ${quote(this.rel.through)} (${quote(this.rel.sourceColumn)}, ${quote(this.rel.targetColumn)}) VALUES (?, ?) ON CONFLICT (${quote(this.rel.sourceColumn)}, ${quote(this.rel.targetColumn)}) DO NOTHING`,
      )
      .run(this.key, id(targetId));
  }
  detach(targetId: number): void {
    this.assertSource();
    this.db
      .statement(
        `DELETE FROM ${quote(this.rel.through)} WHERE ${quote(this.rel.sourceColumn)} = ? AND ${quote(this.rel.targetColumn)} = ?`,
      )
      .run(this.key, id(targetId));
  }
  sync(targetIds: readonly number[]): void {
    const unique = [...new Set(targetIds.map(id))];
    this.db.transaction(() => {
      this.assertSource();
      this.db
        .statement(
          `DELETE FROM ${quote(this.rel.through)} WHERE ${quote(this.rel.sourceColumn)} = ?`,
        )
        .run(this.key);
      for (const targetId of unique) this.attach(targetId);
    });
  }
}

export interface Page<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  pages: number;
}
export class QuerySet<E extends typeof Entity, Result = Row<E>> {
  private readonly conditions: string[] = [];
  private readonly parameters: SQLInputValue[] = [];
  private ordering: string[] = ['"id" ASC'];
  private rowLimit = 100;
  private selection: string[] | undefined;
  private relatedNames: string[] = [];
  private rowOffset = 0;
  constructor(
    private readonly db: SQLiteDatabase,
    private readonly entity: E,
    where: Record<string, unknown> = {},
  ) {
    this.add(where);
  }
  private copy(): QuerySet<E, Result> {
    const next = new QuerySet<E, Result>(this.db, this.entity);
    next.conditions.push(...this.conditions);
    next.parameters.push(...this.parameters);
    next.ordering = [...this.ordering];
    next.rowLimit = this.rowLimit;
    next.rowOffset = this.rowOffset;
    next.selection = this.selection ? [...this.selection] : undefined;
    next.relatedNames = [...this.relatedNames];
    return next;
  }
  private definition(key: string): Readonly<Definition> {
    if (!Object.hasOwn(this.entity.columns, key))
      throw new Error(`Unknown column ${key}`);
    return this.entity.columns[key]!.definition;
  }
  private add(where: Record<string, unknown>): void {
    record(where);
    for (const [expression, value] of Object.entries(where)) {
      const parts = expression.split('__');
      const op = Object.hasOwn(this.entity.columns, expression)
        ? 'eq'
        : parts.pop()!;
      const key = op === 'eq' ? expression : parts.join('__');
      const def = this.definition(key),
        field = quote(key);
      if (op === 'in') {
        if (!Array.isArray(value)) throw new TypeError('in requires an array');
        this.conditions.push(
          value.length
            ? `${field} IN (${value.map(() => '?').join(',')})`
            : '0',
        );
        this.parameters.push(...value.map((item) => encode(item, def, key)));
      } else if (op === 'isnull') {
        if (typeof value !== 'boolean')
          throw new TypeError('isnull requires boolean');
        this.conditions.push(`${field} IS ${value ? '' : 'NOT '}NULL`);
      } else if (op === 'range') {
        if (!Array.isArray(value) || value.length !== 2)
          throw new TypeError('range requires two bounds');
        if (def.kind === 'DECIMAL') {
          this.conditions.push(
            `lenjs_decimal_compare(${field}, ?) >= 0 AND lenjs_decimal_compare(${field}, ?) <= 0`,
          );
        } else this.conditions.push(`${field} BETWEEN ? AND ?`);
        this.parameters.push(...value.map((item) => encode(item, def, key)));
      } else if (['startswith', 'endswith', 'iexact'].includes(op)) {
        if (def.kind !== 'TEXT' || typeof value !== 'string')
          throw new TypeError('Text filter requires strings');
        if (op === 'iexact') {
          this.conditions.push(`lower(${field}) = lower(?)`);
          this.parameters.push(value);
        } else {
          this.conditions.push(
            op === 'startswith'
              ? `substr(${field}, 1, length(?)) = ?`
              : `substr(${field}, -length(?)) = ?`,
          );
          this.parameters.push(value, value);
        }
      } else if (['contains', 'icontains'].includes(op)) {
        if (def.kind !== 'TEXT' || typeof value !== 'string')
          throw new TypeError('Text search requires text columns and strings');
        this.conditions.push(
          op === 'contains'
            ? `instr(${field}, ?) > 0`
            : `instr(lower(${field}), lower(?)) > 0`,
        );
        this.parameters.push(value);
      } else {
        const comparator = (
          {
            eq: 'IS',
            ne: 'IS NOT',
            gt: '>',
            gte: '>=',
            lt: '<',
            lte: '<=',
          } as Record<string, string>
        )[op];
        if (!comparator) throw new Error(`Unsupported filter ${op}`);
        this.conditions.push(
          def.kind === 'DECIMAL'
            ? `lenjs_decimal_compare(${field}, ?) ${op === 'eq' ? '=' : op === 'ne' ? '!=' : comparator} 0`
            : `${field} ${comparator} ?`,
        );
        this.parameters.push(encode(value, def, key));
      }
    }
  }
  filter(where: Record<string, unknown>): QuerySet<E, Result> {
    const next = this.copy();
    next.add(where);
    return next;
  }
  search(
    text: string,
    fields: (keyof E['columns'] & string)[],
  ): QuerySet<E, Result> {
    if (typeof text !== 'string' || !fields.length)
      throw new TypeError('Search needs text and fields');
    const next = this.copy();
    next.conditions.push(
      `(${fields
        .map((key) => {
          if (this.definition(key).kind !== 'TEXT')
            throw new Error('Search needs text fields');
          next.parameters.push(text);
          return `instr(lower(${quote(key)}), lower(?)) > 0`;
        })
        .join(' OR ')})`,
    );
    return next;
  }
  orderBy(...fields: string[]): QuerySet<E, Result> {
    const next = this.copy();
    next.ordering = fields.map((field) => {
      const key = field.startsWith('-') ? field.slice(1) : field;
      this.definition(key);
      const def = this.definition(key);
      return `${def.kind === 'DECIMAL' ? `lenjs_decimal_sort(${quote(key)}, ${def.maxDigits ?? 10}, ${def.decimalPlaces ?? 2})` : quote(key)} ${field.startsWith('-') ? 'DESC' : 'ASC'}`;
    });
    return next;
  }
  limit(value: number): QuerySet<E, Result> {
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000)
      throw new RangeError('limit must be 1–1000');
    const next = this.copy();
    next.rowLimit = value;
    return next;
  }
  offset(value: number): QuerySet<E, Result> {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new RangeError('offset must be nonnegative');
    const next = this.copy();
    next.rowOffset = value;
    return next;
  }
  private statement(sql: string) {
    const statement = this.db.statement(sql);
    if (
      Object.values(this.entity.columns).some(
        (column) => column.definition.kind === 'BIGINT',
      )
    )
      statement.setReadBigInts(true);
    return statement;
  }
  private where(): string {
    return this.conditions.length
      ? ` WHERE ${this.conditions.join(' AND ')}`
      : '';
  }
  values<K extends keyof E['columns'] & string>(
    ...fields: K[]
  ): QuerySet<E, Pick<Row<E>, K>> {
    if (this.relatedNames.length)
      throw new Error('Projections cannot load relationships');
    if (!fields.length) throw new Error('Select at least one field');
    for (const field of fields) this.definition(field);
    const next = this.copy();
    next.selection = [...fields];
    return next as unknown as QuerySet<E, Pick<Row<E>, K>>;
  }
  order(...fields: string[]): QuerySet<E, Result> {
    return this.orderBy(...fields);
  }
  toSQL(
    mode:
      | 'select'
      | 'count'
      | 'unbounded'
      | 'sum'
      | 'avg'
      | 'min'
      | 'max' = 'select',
    key?: string,
  ): { sql: string; parameters: SQLInputValue[] } {
    if (
      ['sum', 'avg', 'min', 'max'].includes(mode) &&
      (!key ||
        !['INTEGER', 'REAL', 'BIGINT', 'DECIMAL', 'DURATION'].includes(
          this.definition(key).kind,
        ))
    )
      throw new Error('Aggregate requires a numeric column');
    const selected =
      mode === 'count'
        ? 'count(*) AS total'
        : ['sum', 'avg', 'min', 'max'].includes(mode)
          ? `${mode}(${quote(key!)}) AS value`
          : mode === 'unbounded'
            ? '*'
            : (this.selection?.map(quote).join(',') ?? '*');
    const select = mode === 'select';
    return {
      sql: `SELECT ${selected} FROM ${quote(this.entity.table)}${this.where()}${select && this.ordering.length ? ` ORDER BY ${this.ordering.join(',')}` : ''}${select ? ' LIMIT ? OFFSET ?' : ''}`,
      parameters: [
        ...this.parameters,
        ...(select ? [this.rowLimit, this.rowOffset] : []),
      ],
    };
  }
  withRelated(
    ...names: (keyof E['relations'] & string)[]
  ): QuerySet<E, Result> {
    if (this.selection)
      throw new Error('Relationship loading requires complete records');
    for (const name of names)
      if (!this.entity.relations[name]) throw new Error('Unknown relationship');
    const next = this.copy();
    next.relatedNames = [...new Set([...next.relatedNames, ...names])];
    return next;
  }
  relationshipNames(): readonly string[] {
    return this.relatedNames;
  }
  all(): Result[] {
    const { sql, parameters } = this.toSQL();
    const rows = this.statement(sql)
      .all(...parameters)
      .map((row) => this.db.repository(this.entity).decode(row)) as Record<
      string,
      unknown
    >[];
    for (const plan of relationPlans(this.entity, rows, this.relatedNames)) {
      const statement = this.db.statement(plan.sql);
      if (
        Object.values(plan.target.columns).some(
          (column) => column.definition.kind === 'BIGINT',
        )
      )
        statement.setReadBigInts(true);
      plan.apply(
        statement.all(...plan.parameters).map((row) => {
          const parent = row.__lenjs_parent;
          delete row.__lenjs_parent;
          return {
            ...this.db.repository(plan.target).decode(row),
            ...(parent !== undefined ? { __lenjs_parent: parent } : {}),
          };
        }),
      );
    }
    return rows as Result[];
  }
  first(): Result | undefined {
    return this.limit(1).all()[0];
  }
  get(): Result {
    const rows = this.limit(2).all();
    if (rows.length !== 1)
      throw new Error(
        rows.length ? 'Multiple records found' : 'Record not found',
      );
    return rows[0]!;
  }
  count(): number {
    const { sql, parameters } = this.toSQL('count');
    return Number(this.statement(sql).get(...parameters)!.total);
  }
  exists(): boolean {
    return !!this.first();
  }
  paginate(page = 1, pageSize = 20): Page<Result> {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new RangeError('page must be positive');
    const total = this.count();
    return {
      items: this.limit(pageSize)
        .offset((page - 1) * pageSize)
        .all(),
      total,
      page,
      pageSize,
      pages: Math.ceil(total / pageSize),
    };
  }
  aggregate(
    fn: 'sum' | 'avg' | 'min' | 'max',
    key: keyof E['columns'] & string,
  ): number | bigint | string | null {
    const def = this.definition(key);
    if (
      !['sum', 'avg', 'min', 'max'].includes(fn) ||
      !['INTEGER', 'REAL', 'BIGINT', 'DECIMAL', 'DURATION'].includes(def.kind)
    )
      throw new Error(
        'Aggregate requires a numeric column and supported function',
      );
    if (def.kind === 'DECIMAL') {
      const { sql, parameters } = this.toSQL('unbounded');
      const values = this.statement(sql)
        .all(...parameters)
        .map((row) => row[key])
        .filter((value) => value !== null)
        .map((value) => new Decimal(String(value)));
      if (!values.length) return null;
      let value = values[0]!;
      if (fn === 'sum' || fn === 'avg') {
        value = values.reduce(
          (total, value) => total.plus(value),
          new Decimal(0),
        );
        if (fn === 'avg') value = value.div(values.length);
      } else
        for (const item of values)
          value =
            fn === 'min' ? Decimal.min(value, item) : Decimal.max(value, item);
      return value.toFixed(def.decimalPlaces ?? 2);
    }
    const result = this.statement(
      `SELECT ${fn}(${quote(key)}) AS value FROM ${quote(this.entity.table)}${this.where()}`,
    ).get(...this.parameters)!.value;
    return result === null
      ? null
      : def.kind === 'BIGINT' && fn !== 'avg'
        ? BigInt(String(result))
        : Number(result);
  }
  update(data: Partial<Omit<Row<E>, 'id'>>): number {
    return this.db.transaction(() => {
      const ids = this.statement(
        `SELECT id FROM ${quote(this.entity.table)}${this.where()}`,
      ).all(...this.parameters);
      for (const row of ids)
        this.db.repository(this.entity).update(Number(row.id), data);
      return ids.length;
    });
  }
  delete(): number {
    const ids = this.statement(
      `SELECT id FROM ${quote(this.entity.table)}${this.where()}`,
    )
      .all(...this.parameters)
      .map((row) => Number(row.id));
    return this.db.repository(this.entity).bulkDelete(ids);
  }
}
