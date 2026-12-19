import './runtime.js';
import { MongoClient, ObjectId } from 'mongodb';
import type {
  ClientSession,
  Document,
  Filter,
  Sort,
  Collection,
} from 'mongodb';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Model } from './models.js';
import type { Infer } from './models.js';
import { Entity, encode } from './db/index.js';
import type { Row, Insert, Page } from './db/index.js';
import * as signals from './signals.js';
import { HttpError } from './errors.js';
type Stored = Document & { _id: ObjectId | number };
interface Transaction {
  session: ClientSession;
  callbacks: (() => unknown | Promise<unknown>)[];
  rollbackOnly: boolean;
}
export class MongoDatabase {
  private readonly client: MongoClient;
  private readonly context = new AsyncLocalStorage<Transaction>();
  private connected?: Promise<MongoClient>;
  constructor(
    readonly url: string,
    readonly databaseName: string,
    readonly namespace = '',
  ) {
    if (
      !/^mongodb(?:\+srv)?:\/\//.test(url) ||
      !databaseName ||
      (namespace && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(namespace))
    )
      throw new Error('Invalid MongoDB configuration');
    this.client = new MongoClient(url, {
      serverSelectionTimeoutMS: 5000,
      useBigInt64: true,
    });
  }
  async collection<T extends Document = Stored>(
    name: string,
  ): Promise<Collection<T>> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
      throw new Error('Invalid collection name');
    await (this.connected ??= this.client.connect());
    return this.client
      .db(this.databaseName)
      .collection<T>((this.namespace ? this.namespace + '_' : '') + name);
  }
  session(): { session?: ClientSession } {
    const transaction = this.context.getStore();
    return transaction ? { session: transaction.session } : {};
  }
  async ping(): Promise<void> {
    await (this.connected ??= this.client.connect());
    await this.client.db(this.databaseName).command({ ping: 1 });
  }
  async close(): Promise<void> {
    await this.client.close();
  }
  async onCommit(callback: () => unknown | Promise<unknown>): Promise<void> {
    const state = this.context.getStore();
    if (state) state.callbacks.push(callback);
    else await callback();
  }
  async transaction<T>(callback: () => T | Promise<T>): Promise<T> {
    const parent = this.context.getStore();
    if (parent) {
      try {
        return await callback();
      } catch (error) {
        parent.rollbackOnly = true;
        throw error;
      }
    }
    await (this.connected ??= this.client.connect());
    const session = this.client.startSession();
    const callbacks: (() => unknown | Promise<unknown>)[] = [];
    try {
      let result!: T;
      await session.withTransaction(async () => {
        callbacks.length = 0;
        const state: Transaction = { session, callbacks, rollbackOnly: false };
        result = await this.context.run(state, callback);
        if (state.rollbackOnly)
          throw new Error('MongoDB transaction is marked rollback-only');
      });
      for (const callback of callbacks) await callback();
      return result;
    } finally {
      await session.endSession();
    }
  }
  async nextId(collection: string): Promise<number> {
    await (this.connected ??= this.client.connect());
    const counters = this.client
      .db(this.databaseName)
      .collection<{ _id: string; value: number }>('_lenjs_counters');
    const row = await counters.findOneAndUpdate(
      { _id: (this.namespace ? this.namespace + '_' : '') + collection },
      { $inc: { value: 1 } },
      { upsert: true, returnDocument: 'after', ...this.session() },
    );
    const id = Number(row!.value);
    if (!Number.isSafeInteger(id))
      throw new Error('Mongo numeric id exceeds safe integer range');
    return id;
  }
  repository<E extends typeof Entity>(entity: E): MongoEntityRepository<E> {
    return new MongoEntityRepository(this, entity);
  }
  async collectionNames(): Promise<string[]> {
    await (this.connected ??= this.client.connect());
    const prefix = this.namespace ? this.namespace + '_' : '';
    if (!prefix)
      throw new Error('A namespace is required to list project collections');
    return (
      await this.client
        .db(this.databaseName)
        .listCollections({}, { nameOnly: true })
        .toArray()
    )
      .map((item) => item.name)
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length));
  }
  async resetProjectCounters(): Promise<void> {
    if (!this.namespace) throw new Error('Namespace required');
    await (this.connected ??= this.client.connect());
    await this.client
      .db(this.databaseName)
      .collection<{ _id: string; value: number }>('_lenjs_counters')
      .deleteMany({ _id: { $regex: '^' + this.namespace + '_' } });
  }
  async dropCollection(name: string): Promise<void> {
    await (await this.collection(name)).drop();
  }
  async createTables(entities: readonly (typeof Entity)[]): Promise<void> {
    for (const entity of entities) {
      const collection = await this.collection(entity.table);
      for (const [name, column] of Object.entries(entity.columns))
        if (column.definition.unique || column.definition.indexed)
          await collection.createIndex(
            { [name]: 1 },
            {
              unique: column.definition.unique,
              ...(column.definition.nullable
                ? { partialFilterExpression: { [name]: { $type: 'string' } } }
                : {}),
            },
          );
    }
  }
}
export class MultipleDocumentsFound extends Error {
  constructor() {
    super('Multiple documents found');
  }
}
interface DocumentModel {
  fields: Record<string, unknown>;
  collectionName?: string;
  name: string;
  parse(input: unknown): unknown;
  parseAsync?(input: unknown): Promise<unknown>;
}
const bindings = new WeakMap<object, MongoDatabase>();
export type MongoRecord<M extends typeof MongoDocument> = Infer<M> & {
  id: string;
  save(): Promise<MongoRecord<M>>;
  delete(): Promise<boolean>;
};
export class MongoDocument extends Model {
  static collectionName = '';
  static indexes: {
    fields: Record<string, 1 | -1>;
    unique?: boolean;
    name?: string;
  }[] = [];
  static async initialize(database: MongoDatabase): Promise<void> {
    this.bind(database);
    const collection = await database.collection(
      this.collectionName || this.name.toLowerCase(),
    );
    for (const index of this.indexes) {
      if (
        Object.keys(index.fields).some(
          (field) => !Object.hasOwn(this.fields, field),
        )
      )
        throw new Error('Unknown Mongo index field');
      await collection.createIndex(index.fields, {
        ...(index.unique !== undefined ? { unique: index.unique } : {}),
        ...(index.name ? { name: index.name } : {}),
      });
    }
  }
  static bind(database: MongoDatabase): void {
    bindings.set(this, database);
  }
  private static db(model: DocumentModel): MongoDatabase {
    const db = bindings.get(model);
    if (!db) throw new Error('Bind the document class to MongoDatabase first');
    return db;
  }
  static query<M extends typeof MongoDocument>(
    this: M,
  ): MongoQuerySet<MongoRecord<M>> {
    const model = this;
    const database = MongoDocument.db(model);
    const name = model.collectionName || model.name.toLowerCase();
    return new MongoQuerySet(
      database,
      name,
      new Set(Object.keys(model.fields)),
      async (input) =>
        model.parseAsync
          ? await model.parseAsync(input)
          : (model.parse(input) as Record<string, unknown>),
      model,
      false,
      (record) => makeRecord(model, database, name, record) as MongoRecord<M>,
    );
  }
  static filter<M extends typeof MongoDocument>(
    this: M,
    where: Record<string, unknown> = {},
  ): MongoQuerySet<MongoRecord<M>> {
    return this.query().filter(where) as MongoQuerySet<MongoRecord<M>>;
  }
  static async create<M extends typeof MongoDocument>(
    this: M,
    input: Infer<M>,
  ): Promise<MongoRecord<M>> {
    return this.query().create(input as Record<string, unknown>) as Promise<
      MongoRecord<M>
    >;
  }
  static all<M extends typeof MongoDocument>(
    this: M,
  ): Promise<MongoRecord<M>[]> {
    return this.query().all() as Promise<MongoRecord<M>[]>;
  }
  static async get<M extends typeof MongoDocument>(
    this: M,
    where: Record<string, unknown>,
  ): Promise<MongoRecord<M>> {
    return this.filter(where).get() as Promise<MongoRecord<M>>;
  }
}
function makeRecord(
  model: typeof MongoDocument,
  database: MongoDatabase,
  name: string,
  stored: Stored,
): Record<string, unknown> {
  const { _id, ...values } = stored;
  const row: Record<string, unknown> = { ...values, id: String(_id) };
  Object.defineProperties(row, {
    save: {
      value: async () => {
        const input = Object.fromEntries(
          Object.keys(model.fields)
            .filter((key) => Object.hasOwn(row, key))
            .map((key) => [key, row[key]]),
        );
        const parsed = model.parseAsync
          ? await model.parseAsync(input)
          : model.parse(input);
        await signals.preSave.sendAsync({
          sender: model,
          instance: parsed as Record<string, unknown>,
          created: false,
          using: database,
        });
        await (
          await database.collection(name)
        ).replaceOne({ _id }, parsed as Stored, database.session());
        await signals.postSave.sendAsync({
          sender: model,
          instance: row,
          created: false,
          using: database,
        });
        return row;
      },
    },
    delete: {
      value: async () => {
        await signals.preDelete.sendAsync({
          sender: model,
          instance: row,
          using: database,
        });
        const result = await (
          await database.collection(name)
        ).deleteOne({ _id }, database.session());
        if (result.deletedCount)
          await signals.postDelete.sendAsync({
            sender: model,
            instance: row,
            using: database,
          });
        return result.deletedCount > 0;
      },
    },
  });
  return row;
}
const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export class MongoQuerySet<T = Record<string, unknown>> {
  private where: Filter<Stored> = {};
  private sort: Sort = { _id: 1 };
  private rowLimit = 100;
  private rowOffset = 0;
  private projection: string[] | undefined;
  constructor(
    private readonly database: MongoDatabase,
    private readonly name: string,
    private readonly fields: Set<string>,
    private readonly validate: (input: unknown) => unknown | Promise<unknown>,
    private readonly sender: unknown,
    private readonly numericIds: boolean,
    private readonly decode: (row: Stored) => T,
  ) {}
  private copy(): MongoQuerySet<T> {
    const next = new MongoQuerySet(
      this.database,
      this.name,
      this.fields,
      this.validate,
      this.sender,
      this.numericIds,
      this.decode,
    );
    next.where = this.where;
    next.sort = this.sort;
    next.rowLimit = this.rowLimit;
    next.rowOffset = this.rowOffset;
    next.projection = this.projection;
    return next;
  }
  private id(value: unknown): ObjectId | number {
    if (this.numericIds) {
      if (typeof value !== 'number' || !Number.isSafeInteger(value))
        throw new Error('Invalid document id');
      return value;
    }
    if (typeof value !== 'string' || !ObjectId.isValid(value))
      throw new Error('Invalid document id');
    return new ObjectId(value);
  }
  filter(input: Record<string, unknown>): MongoQuerySet<T> {
    const next = this.copy(),
      conditions: Document[] = [];
    for (const [expression, value] of Object.entries(input)) {
      const exact = expression === 'id' || this.fields.has(expression),
        parts = expression.split('__'),
        op = exact ? 'eq' : parts.pop()!,
        field = exact ? expression : parts.join('__');
      if (field !== 'id' && !this.fields.has(field))
        throw new Error(`Unknown document field ${field}`);
      const key = field === 'id' ? '_id' : field;
      const transform = (value: unknown) =>
        field === 'id' ? this.id(value) : value;
      if (op === 'in') {
        if (!Array.isArray(value)) throw new Error('in requires an array');
        conditions.push({ [key]: { $in: value.map(transform) } });
      } else if (
        ['contains', 'icontains', 'startswith', 'endswith', 'iexact'].includes(
          op,
        )
      ) {
        if (typeof value !== 'string') throw new Error('Expected text filter');
        const pattern =
          (op === 'startswith' || op === 'iexact' ? '^' : '') +
          escaped(value) +
          (op === 'endswith' || op === 'iexact' ? '$' : '');
        conditions.push({
          [key]: {
            $regex: pattern,
            ...(['icontains', 'iexact'].includes(op) ? { $options: 'i' } : {}),
          },
        });
      } else if (op === 'isnull') {
        if (typeof value !== 'boolean')
          throw new Error('isnull requires boolean');
        conditions.push({ [key]: value ? { $eq: null } : { $ne: null } });
      } else {
        const operator = (
          {
            eq: '$eq',
            ne: '$ne',
            gt: '$gt',
            gte: '$gte',
            lt: '$lt',
            lte: '$lte',
          } as Record<string, string>
        )[op];
        if (!operator) throw new Error('Unsupported document filter');
        conditions.push({ [key]: { [operator]: transform(value) } });
      }
    }
    next.where = { $and: [this.where, ...conditions] } as Filter<Stored>;
    return next;
  }
  orderBy(...fields: string[]): MongoQuerySet<T> {
    const next = this.copy();
    next.sort = Object.fromEntries(
      fields.map((value) => {
        const key = value.startsWith('-') ? value.slice(1) : value;
        if (key !== 'id' && !this.fields.has(key))
          throw new Error('Unknown sort field');
        return [key === 'id' ? '_id' : key, value.startsWith('-') ? -1 : 1];
      }),
    );
    return next;
  }
  order(...fields: string[]) {
    return this.orderBy(...fields);
  }
  limit(value: number): MongoQuerySet<T> {
    if (!Number.isSafeInteger(value) || value < 1 || value > 1000)
      throw new Error('Invalid document limit');
    const next = this.copy();
    next.rowLimit = value;
    return next;
  }
  offset(value: number): MongoQuerySet<T> {
    if (!Number.isSafeInteger(value) || value < 0)
      throw new Error('Invalid offset');
    const next = this.copy();
    next.rowOffset = value;
    return next;
  }
  values(...fields: string[]): MongoQuerySet<Record<string, unknown>> {
    for (const key of fields)
      if (key !== 'id' && !this.fields.has(key))
        throw new Error('Unknown projection field');
    const next = this.copy();
    next.projection = fields;
    return next as unknown as MongoQuerySet<Record<string, unknown>>;
  }
  async all(): Promise<T[]> {
    const collection = await this.database.collection(this.name);
    const rows = await collection
      .find(this.where, this.database.session())
      .sort(this.sort)
      .skip(this.rowOffset)
      .limit(this.rowLimit)
      .toArray();
    return rows.map((row) => {
      const value = this.decode(row);
      return this.projection
        ? (Object.fromEntries(
            this.projection.map((key) => [
              key,
              (value as Record<string, unknown>)[key],
            ]),
          ) as T)
        : value;
    });
  }
  async first(): Promise<T | undefined> {
    return (await this.limit(1).all())[0];
  }
  async get(): Promise<T> {
    const rows = await this.limit(2).all();
    if (!rows.length) throw new HttpError(404, 'Document not found');
    if (rows.length > 1) throw new MultipleDocumentsFound();
    return rows[0]!;
  }
  async count(): Promise<number> {
    return (await this.database.collection(this.name)).countDocuments(
      this.where,
      this.database.session(),
    );
  }
  async exists(): Promise<boolean> {
    return !!(await this.first());
  }
  async paginate(page = 1, pageSize = 20): Promise<Page<T>> {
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
  async create(input: Record<string, unknown>): Promise<T> {
    const data = (await this.validate(input)) as Record<string, unknown>;
    await signals.preSave.sendAsync({
      sender: this.sender,
      instance: data,
      created: true,
      using: this.database,
    });
    const _id = this.numericIds
      ? Object.hasOwn(data, 'id')
        ? this.id(data.id)
        : await this.database.nextId(this.name)
      : new ObjectId();
    const { id, ...values } = data;
    const stored = { ...values, _id };
    await (
      await this.database.collection(this.name)
    ).insertOne(stored, this.database.session());
    const result = this.decode(stored);
    await signals.postSave.sendAsync({
      sender: this.sender,
      instance: result as Record<string, unknown>,
      created: true,
      using: this.database,
    });
    return result;
  }
  async update(values: Record<string, unknown>): Promise<number> {
    if (
      !values ||
      Object.keys(values).some((key) => key === 'id' || !this.fields.has(key))
    )
      throw new Error('Invalid update fields');
    let count = 0;
    for (const row of await (
      await this.database.collection(this.name)
    )
      .find(this.where, this.database.session())
      .toArray()) {
      const { _id, ...existing } = row;
      const input = (await this.validate({ ...existing, ...values })) as Record<
        string,
        unknown
      >;
      await signals.preSave.sendAsync({
        sender: this.sender,
        instance: input,
        created: false,
        using: this.database,
        updateFields: Object.keys(values),
      });
      await (
        await this.database.collection(this.name)
      ).replaceOne(
        { _id },
        { ...input, _id } as Stored,
        this.database.session(),
      );
      await signals.postSave.sendAsync({
        sender: this.sender,
        instance: this.decode({ ...input, _id } as Stored) as Record<
          string,
          unknown
        >,
        created: false,
        using: this.database,
        updateFields: Object.keys(values),
      });
      count++;
    }
    return count;
  }
  async delete(): Promise<number> {
    let count = 0;
    for (const row of await (
      await this.database.collection(this.name)
    )
      .find(this.where, this.database.session())
      .toArray()) {
      const instance = this.decode(row) as Record<string, unknown>;
      await signals.preDelete.sendAsync({
        sender: this.sender,
        instance,
        using: this.database,
      });
      const result = await (
        await this.database.collection(this.name)
      ).deleteOne({ _id: row._id }, this.database.session());
      if (result.deletedCount) {
        await signals.postDelete.sendAsync({
          sender: this.sender,
          instance,
          using: this.database,
        });
        count++;
      }
    }
    return count;
  }
}
export class MongoEntityRepository<E extends typeof Entity> {
  constructor(
    readonly database: MongoDatabase,
    readonly entity: E,
  ) {}
  filter(where: Record<string, unknown> = {}): MongoQuerySet<Row<E>> {
    const entity = this.entity;
    const validate = (input: unknown) => {
      if (!input || typeof input !== 'object' || Array.isArray(input))
        throw new Error('Expected a record');
      const data = { ...input } as Record<string, unknown>;
      for (const key of Object.keys(data))
        if (!Object.hasOwn(entity.columns, key))
          throw new Error(`Unknown column ${key}`);
      for (const [key, column] of Object.entries(entity.columns)) {
        if (key === 'id') continue;
        if (!Object.hasOwn(data, key)) {
          if (column.definition.defaultFactory)
            data[key] = column.definition.defaultFactory();
          else if (Object.hasOwn(column.definition, 'defaultValue'))
            data[key] = structuredClone(column.definition.defaultValue);
          else if (column.definition.nullable) data[key] = null;
        }
        encode(data[key], column.definition, key);
      }
      return data;
    };
    return new MongoQuerySet<Row<E>>(
      this.database,
      entity.table,
      new Set(Object.keys(entity.columns).filter((key) => key !== 'id')),
      validate,
      entity,
      true,
      (row) => {
        const { _id, ...values } = row;
        return { ...values, id: Number(_id) } as Row<E>;
      },
    ).filter(where);
  }
  async create(data: Insert<E>): Promise<Row<E>> {
    return this.filter().create(data as Record<string, unknown>);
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
  async findById(id: number): Promise<Row<E> | undefined> {
    return this.filter({ id }).first();
  }
  async getOr404(id: number): Promise<Row<E>> {
    const row = await this.findById(id);
    if (!row) throw new HttpError(404, 'Record not found');
    return row;
  }
  async update(
    id: number,
    data: Partial<Omit<Row<E>, 'id'>>,
  ): Promise<Row<E> | undefined> {
    const query = this.filter({ id });
    if (!(await query.exists())) return undefined;
    await query.update(data);
    return this.findById(id);
  }
  async delete(id: number): Promise<boolean> {
    return (await this.filter({ id }).delete()) > 0;
  }
  count(where: Record<string, unknown> = {}): Promise<number> {
    return this.filter(where).count();
  }
  exists(where: Record<string, unknown> = {}): Promise<boolean> {
    return this.filter(where).exists();
  }
  bulkCreate(records: readonly Insert<E>[]): Promise<Row<E>[]> {
    return this.database.transaction(async () => {
      const result: Row<E>[] = [];
      for (const data of records) result.push(await this.create(data));
      return result;
    });
  }
}
