import '../runtime.js';
import { relationPlans } from './related.js';
import { Decimal as DecimalBase } from 'decimal.js';
const Decimal = DecimalBase.clone({ precision: 100 });
import { EntityBinder, namespaceSQL, sourceEntity } from './namespace.js';
import { Worker } from 'node:worker_threads';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool } from 'pg';
import { createPool } from 'mysql2/promise';
import { resolve } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import {
  Entity,
  Repository,
  QuerySet,
  SQLiteDatabase,
  encode,
  quote,
} from './index.js';
import type { Row, Insert, Definition, Page } from './index.js';
import * as signals from '../signals.js';
import { HttpError } from '../errors.js';
export type Dialect = 'sqlite' | 'postgresql' | 'mysql';
export interface SQLResult {
  rows: Record<string, unknown>[];
  rowCount: number;
  insertId?: number;
}
interface Connection {
  execute(sql: string, parameters?: unknown[]): Promise<SQLResult>;
  release(): void;
}
export interface Driver {
  acquire(): Promise<Connection>;
  close(): Promise<void>;
}
class Mutex {
  private tail = Promise.resolve();
  async lock(): Promise<() => void> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = this.tail;
    this.tail = previous.then(() => next);
    await previous;
    return release;
  }
}
class WorkerDriver implements Driver {
  private readonly worker: Worker;
  private next = 1;
  private readonly pending = new Map<
    number,
    { resolve: (result: SQLResult) => void; reject: (error: unknown) => void }
  >();
  private readonly mutex = new Mutex();
  private closed = false;
  constructor(path: string) {
    this.worker = new Worker(new URL('./sqlite-worker.mjs', import.meta.url), {
      workerData: { path },
    });
    this.worker.on('message', ({ id, result, error }) => {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (error) entry.reject(Object.assign(new Error(error.message), error));
      else entry.resolve(result);
    });
    this.worker.on('error', (error) => {
      this.closed = true;
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
    });
    this.worker.on('exit', () => {
      this.closed = true;
      for (const entry of this.pending.values())
        entry.reject(new Error('SQLite worker exited'));
      this.pending.clear();
    });
  }
  private query(
    sql: string,
    parameters: unknown[] = [],
    mode?: string,
  ): Promise<SQLResult> {
    if (this.closed) return Promise.reject(new Error('Database is closed'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, sql, parameters, mode });
    });
  }
  async acquire(): Promise<Connection> {
    const release = await this.mutex.lock();
    if (this.closed) {
      release();
      throw new Error('Database is closed');
    }
    return {
      execute: (sql, parameters) => this.query(sql, parameters),
      release,
    };
  }
  async close(): Promise<void> {
    const release = await this.mutex.lock();
    try {
      if (!this.closed) {
        await this.query('', [], 'close');
        this.closed = true;
        await this.worker.terminate();
      }
    } finally {
      release();
    }
  }
}
function driverFor(url: string, dialect: Dialect): Driver {
  if (dialect === 'sqlite') {
    const path =
      url === ':memory:'
        ? url
        : url.startsWith('sqlite:///')
          ? resolve(url.slice('sqlite:///'.length))
          : resolve(url);
    return new WorkerDriver(path);
  }
  if (dialect === 'postgresql') {
    const pool = new Pool({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    });
    return {
      acquire: async () => {
        const client = await pool.connect();
        return {
          execute: async (sql, parameters) => {
            const result = await client.query(sql, parameters);
            return {
              rows: result.rows as Record<string, unknown>[],
              rowCount: result.rowCount ?? 0,
            };
          },
          release: () => client.release(),
        };
      },
      close: () => pool.end(),
    };
  }
  const pool = createPool({
    uri: url,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectTimeout: 5000,
  });
  return {
    acquire: async () => {
      const connection = await pool.getConnection();
      return {
        execute: async (sql, parameters) => {
          const [result] = await connection.query(sql, parameters ?? []);
          if (Array.isArray(result))
            return {
              rows: result as Record<string, unknown>[],
              rowCount: result.length,
            };
          const value = result as { affectedRows: number; insertId: number };
          return {
            rows: [],
            rowCount: value.affectedRows,
            insertId: value.insertId,
          };
        },
        release: () => connection.release(),
      };
    },
    close: () => pool.end(),
  };
}
/** Translates only LenJS-generated parameterized SQL, never user input. */
export function dialectSQL(sql: string, dialect: Dialect): string {
  if (dialect === 'sqlite') return sql;
  let index = 0;
  return sql
    .split(/('(?:[^']|'')*')/g)
    .map((part, position) => {
      if (position % 2) return part;
      if (dialect === 'postgresql')
        return part
          .replace(
            /lenjs_decimal_compare\(([^,]+), \?\) ([<>=!]+) 0/g,
            '$1 $2 ?',
          )
          .replace(/lenjs_decimal_sort\(([^,]+), \d+, \d+\)/g, '$1')
          .replace(/ IS NOT \?/g, ' IS DISTINCT FROM ?')
          .replace(/ IS \?/g, ' IS NOT DISTINCT FROM ?')
          .replace(/\binstr\(/gi, 'strpos(')
          .replace(/\?/g, () => `$${++index}`);
      return part
        .replace(/lenjs_decimal_compare\(([^,]+), \?\) ([<>=!]+) 0/g, '$1 $2 ?')
        .replace(/lenjs_decimal_sort\(([^,]+), \d+, \d+\)/g, '$1')
        .replace(/("[A-Za-z_][A-Za-z0-9_]*") IS NOT \?/g, 'NOT ($1 <=> ?)')
        .replace(/ IS \?/g, ' <=> ?')
        .replace(/"([A-Za-z_][A-Za-z0-9_]*)"/g, '`$1`');
    })
    .join('');
}

interface TransactionState {
  atomic: boolean;
  connection: Connection;
  callbacks: (() => unknown | Promise<unknown>)[];
}
export class AsyncDatabase {
  readonly dialect: Dialect;
  readonly namespace: string;
  private readonly binder: EntityBinder;
  private readonly driver: Driver;
  private readonly context = new AsyncLocalStorage<TransactionState>();
  private savepoint = 0;
  constructor(
    readonly url = ':memory:',
    options: { driver?: Driver; namespace?: string } = {},
  ) {
    this.binder = new EntityBinder(options.namespace);
    this.namespace = this.binder.namespace;
    this.dialect = /^postgres(?:ql)?:/.test(url)
      ? 'postgresql'
      : /^mysql:/.test(url)
        ? 'mysql'
        : 'sqlite';
    if (
      /^[a-z]+:\/\//i.test(url) &&
      !['postgres:', 'postgresql:', 'mysql:', 'sqlite:'].some((prefix) =>
        url.startsWith(prefix),
      )
    )
      throw new Error('Unsupported database URL');
    this.driver = options.driver ?? driverFor(url, this.dialect);
  }
  async execute(sql: string, parameters: unknown[] = []): Promise<SQLResult> {
    sql = namespaceSQL(sql, this.namespace);
    const state = this.context.getStore();
    if (state)
      return state.connection.execute(
        dialectSQL(sql, this.dialect),
        parameters,
      );
    const connection = await this.driver.acquire();
    try {
      return await connection.execute(
        dialectSQL(sql, this.dialect),
        parameters,
      );
    } finally {
      connection.release();
    }
  }
  repository<E extends typeof Entity>(entity: E): AsyncRepository<E> {
    return new AsyncRepository(this, this.binder.bind(entity));
  }
  async transaction<T>(callback: () => T | Promise<T>): Promise<T> {
    const parent = this.context.getStore(),
      nested = parent?.atomic === true;
    const connection = parent?.connection ?? (await this.driver.acquire());
    const name = `lenjs_${this.savepoint++}`;
    const callbacks: (() => unknown | Promise<unknown>)[] = [];
    try {
      await connection.execute(
        nested
          ? `SAVEPOINT ${name}`
          : this.dialect === 'sqlite'
            ? 'BEGIN IMMEDIATE'
            : 'BEGIN',
      );
    } catch (error) {
      if (!parent) connection.release();
      throw error;
    }
    let result: T;
    try {
      result = await this.context.run(
        { connection, callbacks, atomic: true },
        callback,
      );
      await connection.execute(nested ? `RELEASE SAVEPOINT ${name}` : 'COMMIT');
    } catch (error) {
      await connection.execute(
        nested ? `ROLLBACK TO SAVEPOINT ${name}` : 'ROLLBACK',
      );
      if (nested) await connection.execute(`RELEASE SAVEPOINT ${name}`);
      throw error;
    } finally {
      if (!parent) connection.release();
    }
    if (nested) parent!.callbacks.push(...callbacks);
    else for (const callback of callbacks) await callback();
    return result;
  }
  async withConnection<T>(callback: () => T | Promise<T>): Promise<T> {
    if (this.context.getStore()) return callback();
    const connection = await this.driver.acquire();
    try {
      return await this.context.run(
        { connection, callbacks: [], atomic: false },
        callback,
      );
    } finally {
      connection.release();
    }
  }
  async onCommit(callback: () => unknown | Promise<unknown>): Promise<void> {
    const state = this.context.getStore();
    if (state?.atomic) state.callbacks.push(callback);
    else await callback();
  }
  async close(): Promise<void> {
    await this.driver.close();
  }
  entity<E extends typeof Entity>(entity: E): E {
    return this.binder.bind(entity);
  }
  async createTables(entities: readonly (typeof Entity)[]): Promise<void> {
    entities = entities.map((entity) => this.binder.bind(entity));
    const temporary = new SQLiteDatabase();
    try {
      temporary.createTables(entities);
      const rows = temporary
        .statement(
          "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' AND sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END,name",
        )
        .all();
      const sorted: typeof rows = [];
      const pending = [...rows];
      while (pending.length) {
        const index = pending.findIndex(
          (row) =>
            row.type !== 'table' ||
            temporary
              .statement(`PRAGMA foreign_key_list(${quote(String(row.name))})`)
              .all()
              .every(
                (fk) =>
                  fk.table === row.name ||
                  !pending.some(
                    (other) =>
                      other.type === 'table' && other.name === fk.table,
                  ),
              ),
        );
        if (index < 0)
          throw new Error(
            'Cyclic SQL foreign keys require explicit migrations',
          );
        sorted.push(...pending.splice(index, 1));
      }
      for (const row of sorted) {
        const sql = this.schemaSQL(
          String(row.sql),
          entities.find((entity) => entity.table === row.tbl_name),
        );
        await this.execute(sql);
      }
    } finally {
      temporary.close();
    }
  }
  schemaSQL(sql: string, entity?: typeof Entity): string {
    if (this.dialect === 'sqlite') return sql;
    if (this.dialect === 'postgresql') {
      let converted = sql
        .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'BIGSERIAL PRIMARY KEY')
        .replace(/\bINTEGER\b/g, 'BIGINT')
        .replace(/\bREAL\b/g, 'DOUBLE PRECISION');
      if (entity)
        for (const [name, column] of Object.entries(entity.columns)) {
          const def = column.definition;
          if (['DECIMAL', 'JSON', 'UUID', 'TIME', 'DATE'].includes(def.kind)) {
            const type =
              def.kind === 'DECIMAL'
                ? `NUMERIC(${def.maxDigits ?? 10},${def.decimalPlaces ?? 2})`
                : def.kind === 'JSON'
                  ? 'JSONB'
                  : def.kind === 'UUID'
                    ? 'UUID'
                    : def.kind === 'TIME'
                      ? 'TIME(6)'
                      : 'DATE';
            converted = converted.replace(
              new RegExp(`"${name}" TEXT`, 'g'),
              `"${name}" ${type}`,
            );
          }
        }
      return converted;
    }
    let converted = sql
      .replace(
        /INTEGER PRIMARY KEY AUTOINCREMENT/g,
        'BIGINT PRIMARY KEY AUTO_INCREMENT',
      )
      .replace(/\bINTEGER\b/g, 'BIGINT')
      .replace(/\bREAL\b/g, 'DOUBLE');
    if (entity)
      for (const [name, column] of Object.entries(entity.columns))
        if (
          [
            'TEXT',
            'JSON',
            'DATETIME',
            'DATE',
            'UUID',
            'DECIMAL',
            'TIME',
            'BIGINT',
          ].includes(column.definition.kind)
        ) {
          const type =
            column.definition.kind === 'BIGINT'
              ? 'BIGINT'
              : column.definition.kind === 'DECIMAL'
                ? `DECIMAL(${column.definition.maxDigits ?? 10},${column.definition.decimalPlaces ?? 2})`
                : column.definition.kind === 'TIME'
                  ? 'TIME(6)'
                  : column.definition.kind === 'JSON'
                    ? 'JSON'
                    : column.definition.kind === 'DATETIME'
                      ? 'VARCHAR(32)'
                      : column.definition.kind === 'DATE'
                        ? 'DATE'
                        : column.definition.kind === 'UUID'
                          ? 'CHAR(36)'
                          : 'VARCHAR(255)';
          converted = converted.replace(
            new RegExp(
              `"${name}" ${column.definition.kind === 'BIGINT' ? 'BIGINT' : 'TEXT'}`,
              'g',
            ),
            `"${name}" ${type}`,
          );
        }
    return converted.replace(
      /(JSON(?: NOT NULL)? DEFAULT )('(?:[^']|'')*')/g,
      '$1($2)',
    );
  }
}
function encoded(
  entity: typeof Entity,
  data: unknown,
): [string, SQLInputValue][] {
  if (!data || typeof data !== 'object' || Array.isArray(data))
    throw new TypeError('Expected a record');
  return Object.entries(data).map(([key, value]) => {
    if (!Object.hasOwn(entity.columns, key))
      throw new Error(`Unknown column ${key}`);
    return [key, encode(value, entity.columns[key]!.definition, key)];
  });
}
function decoded<E extends typeof Entity>(
  entity: E,
  row: Record<string, unknown>,
): Row<E> {
  return Repository.prototype.decode.call({ entity }, row) as Row<E>;
}
function safeId(id: unknown): number {
  if (typeof id !== 'number' || !Number.isSafeInteger(id))
    throw new Error('IDs must be safe integers');
  return id;
}
export class AsyncRepository<E extends typeof Entity> {
  constructor(
    readonly db: AsyncDatabase,
    readonly entity: E,
  ) {}
  filter(where: Record<string, unknown> = {}): AsyncQuerySet<E> {
    return new AsyncQuerySet(
      this,
      new QuerySet({} as SQLiteDatabase, this.entity, where),
    );
  }
  query(): AsyncQuerySet<E> {
    return this.filter();
  }
  async create(data: Insert<E>): Promise<Row<E>> {
    return this.db.transaction(async () => {
      const input: Record<string, unknown> = { ...data };
      for (const [key, column] of Object.entries(this.entity.columns))
        if (!Object.hasOwn(input, key)) {
          if (column.definition.defaultFactory)
            input[key] = column.definition.defaultFactory();
          else if (Object.hasOwn(column.definition, 'defaultValue'))
            input[key] = structuredClone(column.definition.defaultValue);
        }
      await signals.preSave.sendAsync({
        sender: sourceEntity(this.entity),
        instance: input,
        created: true,
        using: this.db,
      });
      const entries = encoded(this.entity, input);
      const values = entries.length
        ? `(${entries.map(([key]) => quote(key)).join(',')}) VALUES (${entries.map(() => '?').join(',')})`
        : this.db.dialect === 'mysql'
          ? '() VALUES ()'
          : 'DEFAULT VALUES';
      const result = await this.db.execute(
        `INSERT INTO ${quote(this.entity.table)} ${values}${this.db.dialect === 'mysql' ? '' : ' RETURNING *'}`,
        entries.map(([, value]) => value),
      );
      const row =
        this.db.dialect === 'mysql'
          ? (await this.findById(Number(input.id ?? result.insertId)))!
          : decoded(this.entity, result.rows[0]!);
      await signals.postSave.sendAsync({
        sender: sourceEntity(this.entity),
        instance: row as Record<string, unknown>,
        created: true,
        using: this.db,
      });
      return row;
    });
  }
  async findById(id: number): Promise<Row<E> | undefined> {
    const result = await this.db.execute(
      `SELECT * FROM ${quote(this.entity.table)} WHERE id = ?`,
      [safeId(id)],
    );
    return result.rows[0] ? decoded(this.entity, result.rows[0]) : undefined;
  }
  async getOr404(id: number): Promise<Row<E>> {
    const row = await this.findById(id);
    if (!row) throw new HttpError(404, 'Record not found');
    return row;
  }
  all(
    where: Record<string, unknown> = {},
    options: { limit?: number; offset?: number } = {},
  ): Promise<Row<E>[]> {
    let query = this.filter(where);
    if (options.limit !== undefined) query = query.limit(options.limit);
    if (options.offset !== undefined) query = query.offset(options.offset);
    return query.all();
  }
  count(where: Record<string, unknown> = {}): Promise<number> {
    return this.filter(where).count();
  }
  exists(where: Record<string, unknown> = {}): Promise<boolean> {
    return this.filter(where).exists();
  }
  search(
    text: string,
    fields: (keyof E['columns'] & string)[],
  ): AsyncQuerySet<E> {
    return this.filter().search(text, fields);
  }
  async update(
    id: number,
    data: Partial<Omit<Row<E>, 'id'>>,
  ): Promise<Row<E> | undefined> {
    return this.db.transaction(async () => {
      const entries = encoded(this.entity, data);
      if (!entries.length || entries.some(([key]) => key === 'id'))
        throw new Error('Update requires fields and cannot change id');
      const existing = await this.findById(id);
      if (!existing) return undefined;
      await signals.preSave.sendAsync({
        sender: sourceEntity(this.entity),
        instance: { ...existing, ...data },
        created: false,
        using: this.db,
        updateFields: entries.map(([key]) => key),
      });
      const result = await this.db.execute(
        `UPDATE ${quote(this.entity.table)} SET ${entries.map(([key]) => `${quote(key)}=?`).join(',')} WHERE id=?${this.db.dialect === 'mysql' ? '' : ' RETURNING *'}`,
        [...entries.map(([, value]) => value), safeId(id)],
      );
      const row =
        this.db.dialect === 'mysql'
          ? (await this.findById(id))!
          : decoded(this.entity, result.rows[0]!);
      await signals.postSave.sendAsync({
        sender: sourceEntity(this.entity),
        instance: row as Record<string, unknown>,
        created: false,
        using: this.db,
      });
      return row;
    });
  }
  async delete(id: number): Promise<boolean> {
    return this.db.transaction(async () => {
      const row = await this.findById(id);
      if (!row) return false;
      await signals.preDelete.sendAsync({
        sender: sourceEntity(this.entity),
        instance: row as Record<string, unknown>,
        using: this.db,
      });
      await this.db.execute(
        `DELETE FROM ${quote(this.entity.table)} WHERE id=?`,
        [safeId(id)],
      );
      await signals.postDelete.sendAsync({
        sender: sourceEntity(this.entity),
        instance: row as Record<string, unknown>,
        using: this.db,
      });
      return true;
    });
  }
  bulkCreate(records: readonly Insert<E>[]): Promise<Row<E>[]> {
    return this.db.transaction(async () => {
      const result: Row<E>[] = [];
      for (const record of records) result.push(await this.create(record));
      return result;
    });
  }
  async bulkUpdate(
    records: readonly ({ id: number } & Partial<Omit<Row<E>, 'id'>>)[],
  ): Promise<Row<E>[]> {
    if (new Set(records.map((row) => row.id)).size !== records.length)
      throw new Error('Duplicate update ids');
    return this.db.transaction(async () => {
      const result: Row<E>[] = [];
      for (const record of records) {
        const { id, ...values } = record;
        const row = await this.update(
          id,
          values as unknown as Partial<Omit<Row<E>, 'id'>>,
        );
        if (!row) throw new HttpError(404, 'Record not found');
        result.push(row);
      }
      return result;
    });
  }
  async bulkDelete(ids: readonly number[]): Promise<number> {
    if (new Set(ids).size !== ids.length)
      throw new Error('Duplicate delete ids');
    return this.db.transaction(async () => {
      for (const id of ids)
        if (!(await this.delete(id)))
          throw new HttpError(404, 'Record not found');
      return ids.length;
    });
  }
  async belongsTo(
    name: keyof E['relations'] & string,
    id: number,
  ): Promise<Record<string, unknown> | undefined> {
    const relation = this.entity.relations[name];
    if (!relation || relation.kind !== 'belongsTo')
      throw new Error('Unknown belongsTo relationship');
    const row = (await this.findById(id)) as
      Record<string, unknown> | undefined;
    const key = row?.[relation.foreignKey];
    return key == null
      ? undefined
      : await this.db.repository(relation.target()).findById(Number(key));
  }
  async hasMany(
    name: keyof E['relations'] & string,
    id: number,
  ): Promise<Record<string, unknown>[]> {
    const relation = this.entity.relations[name];
    if (!relation || relation.kind !== 'hasMany')
      throw new Error('Unknown hasMany relationship');
    return this.db
      .repository(relation.target())
      .all({ [relation.foreignKey]: id });
  }
  manyToMany(
    name: keyof E['relations'] & string,
    id: number,
  ): AsyncRelatedCollection {
    const relation = this.entity.relations[name];
    if (!relation || relation.kind !== 'manyToMany')
      throw new Error('Unknown manyToMany relationship');
    return new AsyncRelatedCollection(
      this.db,
      this.entity,
      relation,
      safeId(id),
    );
  }
}
export class AsyncQuerySet<E extends typeof Entity, Result = Row<E>> {
  constructor(
    private readonly repository: AsyncRepository<E>,
    private readonly compiler: QuerySet<E, Result>,
  ) {}
  withRelated(
    ...names: (keyof E['relations'] & string)[]
  ): AsyncQuerySet<E, Result> {
    return new AsyncQuerySet(
      this.repository,
      this.compiler.withRelated(...names),
    );
  }
  filter(where: Record<string, unknown>): AsyncQuerySet<E, Result> {
    return new AsyncQuerySet(this.repository, this.compiler.filter(where));
  }
  orderBy(...fields: string[]): AsyncQuerySet<E, Result> {
    return new AsyncQuerySet(this.repository, this.compiler.orderBy(...fields));
  }
  order(...fields: string[]) {
    return this.orderBy(...fields);
  }
  limit(value: number): AsyncQuerySet<E, Result> {
    return new AsyncQuerySet(this.repository, this.compiler.limit(value));
  }
  offset(value: number): AsyncQuerySet<E, Result> {
    return new AsyncQuerySet(this.repository, this.compiler.offset(value));
  }
  values<K extends keyof E['columns'] & string>(
    ...fields: K[]
  ): AsyncQuerySet<E, Pick<Row<E>, K>> {
    return new AsyncQuerySet(this.repository, this.compiler.values(...fields));
  }
  search(
    text: string,
    fields: (keyof E['columns'] & string)[],
  ): AsyncQuerySet<E, Result> {
    return new AsyncQuerySet(
      this.repository,
      this.compiler.search(text, fields),
    );
  }
  async all(): Promise<Result[]> {
    const { sql, parameters } = this.compiler.toSQL();
    const result = await this.repository.db.execute(sql, parameters);
    const rows = result.rows.map((row) =>
      decoded(this.repository.entity, row),
    ) as Record<string, unknown>[];
    for (const plan of relationPlans(
      this.repository.entity,
      rows,
      this.compiler.relationshipNames(),
    )) {
      const result = await this.repository.db.execute(
        plan.sql,
        plan.parameters,
      );
      plan.apply(
        result.rows.map((row) => {
          const parent = row.__lenjs_parent;
          delete row.__lenjs_parent;
          return {
            ...decoded(plan.target, row),
            ...(parent !== undefined ? { __lenjs_parent: parent } : {}),
          };
        }),
      );
    }
    return rows as Result[];
  }
  async first(): Promise<Result | undefined> {
    return (await this.limit(1).all())[0];
  }
  async get(): Promise<Result> {
    const rows = await this.limit(2).all();
    if (rows.length !== 1)
      throw new Error(
        rows.length ? 'Multiple records found' : 'Record not found',
      );
    return rows[0]!;
  }
  async count(): Promise<number> {
    const { sql, parameters } = this.compiler.toSQL('count');
    return Number(
      (await this.repository.db.execute(sql, parameters)).rows[0]!.total,
    );
  }
  async exists(): Promise<boolean> {
    return !!(await this.first());
  }
  async paginate(page = 1, pageSize = 20): Promise<Page<Result>> {
    if (!Number.isSafeInteger(page) || page < 1)
      throw new Error('Invalid page');
    const total = await this.count();
    return {
      items: await this.limit(pageSize)
        .offset((page - 1) * pageSize)
        .all(),
      total,
      page,
      pageSize,
      pages: Math.ceil(total / pageSize),
    };
  }
  async aggregate(
    fn: 'sum' | 'avg' | 'min' | 'max',
    field: keyof E['columns'] & string,
  ): Promise<number | bigint | string | null> {
    const definition = this.repository.entity.columns[field]?.definition;
    if (!definition) throw new Error('Unknown aggregate field');
    this.compiler.toSQL(fn, field);
    if (
      definition.kind === 'DECIMAL' &&
      this.repository.db.dialect === 'sqlite'
    ) {
      const { sql, parameters } = this.compiler.toSQL('unbounded');
      const values = (await this.repository.db.execute(sql, parameters)).rows
        .map((row) => row[field])
        .filter((value) => value !== null)
        .map((value) => new Decimal(String(value)));
      if (!values.length) return null;
      let value = values[0]!;
      if (fn === 'sum' || fn === 'avg') {
        value = values.reduce(
          (total, item) => total.plus(item),
          new Decimal(0),
        );
        if (fn === 'avg') value = value.div(values.length);
      } else
        for (const item of values)
          value =
            fn === 'min' ? Decimal.min(value, item) : Decimal.max(value, item);
      return value.toFixed(definition.decimalPlaces ?? 2);
    }
    const { sql, parameters } = this.compiler.toSQL(fn, field);
    const result = (await this.repository.db.execute(sql, parameters)).rows[0]!
      .value;
    return result === null
      ? null
      : this.repository.entity.columns[field]!.definition.kind === 'DECIMAL'
        ? String(result)
        : this.repository.entity.columns[field]!.definition.kind === 'BIGINT' &&
            fn !== 'avg'
          ? BigInt(String(result))
          : Number(result);
  }
  async update(data: Partial<Omit<Row<E>, 'id'>>): Promise<number> {
    return this.repository.db.transaction(async () => {
      const { sql, parameters } = this.compiler.toSQL('unbounded');
      const rows = (await this.repository.db.execute(sql, parameters)).rows;
      for (const row of rows)
        await this.repository.update(Number(row.id), data);
      return rows.length;
    });
  }
  async delete(): Promise<number> {
    const { sql, parameters } = this.compiler.toSQL('unbounded');
    return this.repository.bulkDelete(
      (await this.repository.db.execute(sql, parameters)).rows.map((row) =>
        Number(row.id),
      ),
    );
  }
}
type ManyRelation = Extract<
  (typeof Entity.relations)[string],
  { kind: 'manyToMany' }
>;
export class AsyncRelatedCollection {
  constructor(
    private readonly db: AsyncDatabase,
    private readonly source: typeof Entity,
    private readonly relation: ManyRelation,
    private readonly id: number,
  ) {}
  private async sourceExists() {
    if (!(await this.db.repository(this.source).findById(this.id)))
      throw new Error('Relationship source does not exist');
  }
  async all(): Promise<Record<string, unknown>[]> {
    await this.sourceExists();
    const target = this.relation.target();
    const result = await this.db.execute(
      `SELECT t.* FROM ${quote(target.table)} t JOIN ${quote(this.relation.through)} j ON t.id=j.${quote(this.relation.targetColumn)} WHERE j.${quote(this.relation.sourceColumn)}=? ORDER BY t.id`,
      [this.id],
    );
    return result.rows.map((row) => decoded(target, row));
  }
  async attach(targetId: number): Promise<void> {
    await this.sourceExists();
    const conflict =
      this.db.dialect === 'mysql'
        ? ' ON DUPLICATE KEY UPDATE ' +
          quote(this.relation.sourceColumn) +
          '=' +
          quote(this.relation.sourceColumn)
        : ` ON CONFLICT (${quote(this.relation.sourceColumn)},${quote(this.relation.targetColumn)}) DO NOTHING`;
    await this.db.execute(
      `INSERT INTO ${quote(this.relation.through)} (${quote(this.relation.sourceColumn)},${quote(this.relation.targetColumn)}) VALUES (?,?)${conflict}`,
      [this.id, safeId(targetId)],
    );
  }
  async detach(targetId: number): Promise<void> {
    await this.sourceExists();
    await this.db.execute(
      `DELETE FROM ${quote(this.relation.through)} WHERE ${quote(this.relation.sourceColumn)}=? AND ${quote(this.relation.targetColumn)}=?`,
      [this.id, safeId(targetId)],
    );
  }
  async sync(targetIds: readonly number[]): Promise<void> {
    await this.db.transaction(async () => {
      await this.sourceExists();
      const unique = [...new Set(targetIds.map(safeId))];
      await this.db.execute(
        `DELETE FROM ${quote(this.relation.through)} WHERE ${quote(this.relation.sourceColumn)}=?`,
        [this.id],
      );
      for (const id of unique) await this.attach(id);
    });
  }
}
