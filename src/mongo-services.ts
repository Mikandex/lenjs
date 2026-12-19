import './runtime.js';
import { randomUUID } from 'node:crypto';
import type { SecurityStore, CounterResult } from './services.js';
import type { MongoDatabase } from './mongodb.js';
import type { JobOptions, Job } from './jobs.js';
type StoreRow = {
  _id: string;
  value?: string;
  count?: number;
  expiresAt: Date;
};
export class MongoStore implements SecurityStore {
  private ready?: Promise<unknown>;
  constructor(private readonly db: MongoDatabase) {}
  private async collection() {
    const collection = await this.db.collection<StoreRow>(
      '_lenjs_security_store',
    );
    await (this.ready ??= collection.createIndex(
      { expiresAt: 1 },
      { expireAfterSeconds: 0 },
    ));
    return collection;
  }
  async get(key: string): Promise<string | undefined> {
    const row = await (
      await this.collection()
    ).findOne({ _id: `data:${key}`, expiresAt: { $gt: new Date() } });
    return row?.value;
  }
  async set(key: string, value: string, ttl: number): Promise<void> {
    await (
      await this.collection()
    ).updateOne(
      { _id: `data:${key}` },
      { $set: { value, expiresAt: new Date(Date.now() + ttl * 1000) } },
      { upsert: true },
    );
  }
  async delete(key: string): Promise<boolean> {
    return (
      (await (await this.collection()).deleteOne({ _id: `data:${key}` }))
        .deletedCount > 0
    );
  }
  async take(key: string): Promise<string | undefined> {
    return (
      await (
        await this.collection()
      ).findOneAndDelete({ _id: `data:${key}`, expiresAt: { $gt: new Date() } })
    )?.value;
  }
  async consume(
    key: string,
    limit: number,
    seconds: number,
  ): Promise<CounterResult> {
    const collection = await this.collection(),
      _id = `quota:${key}`,
      now = new Date(),
      expiresAt = new Date(Date.now() + seconds * 1000);
    await collection.updateOne(
      { _id, expiresAt: { $lte: now } },
      { $set: { count: 0, expiresAt } },
    );
    try {
      await collection.insertOne({ _id, count: 0, expiresAt });
    } catch (error) {
      if ((error as { code?: number }).code !== 11000) throw error;
    }
    const row = await collection.findOneAndUpdate(
      { _id, count: { $lt: limit } },
      { $inc: { count: 1 } },
      { returnDocument: 'after' },
    );
    const current = row ?? (await collection.findOne({ _id }));
    return {
      allowed: !!row,
      remaining: Math.max(0, limit - (current?.count ?? limit)),
      retryAfter: Math.max(
        1,
        Math.ceil(
          ((current?.expiresAt.getTime() ?? Date.now() + 1000) - Date.now()) /
            1000,
        ),
      ),
    };
  }
}
type JobRow = {
  _id: string;
  name: string;
  args: unknown[];
  status: string;
  attempts: number;
  maxAttempts: number;
  runAt: Date;
  backoff: number;
  lockedUntil?: Date;
  lease?: string;
  error?: string;
  result?: unknown;
};
export class MongoBackgroundQueue {
  private readonly handlers = new Map<
    string,
    (...args: unknown[]) => unknown | Promise<unknown>
  >();
  constructor(
    private readonly db: MongoDatabase,
    private readonly leaseSeconds = 60,
  ) {}
  register<A extends unknown[]>(
    name: string,
    handler: (...args: A) => unknown | Promise<unknown>,
  ): this {
    if (this.handlers.has(name)) throw new Error('Duplicate job handler');
    this.handlers.set(name, handler as (...args: unknown[]) => unknown);
    return this;
  }
  async enqueue(
    name: string,
    args: unknown[] = [],
    options: JobOptions = {},
  ): Promise<string> {
    const delay = options.delay ?? 0,
      maxAttempts = options.maxAttempts ?? 3,
      backoff = options.backoff ?? 1;
    if (
      !/^[A-Za-z0-9_.-]{1,128}$/.test(name) ||
      !Array.isArray(args) ||
      !Number.isFinite(delay) ||
      delay < 0 ||
      delay > 31536000 ||
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 100 ||
      !Number.isFinite(backoff) ||
      backoff < 0 ||
      backoff > 86400
    )
      throw new Error('Invalid job options');
    const id = randomUUID();
    await (
      await this.db.collection<JobRow>('_lenjs_jobs')
    ).insertOne({
      _id: id,
      name,
      args,
      status: 'queued',
      attempts: 0,
      maxAttempts,
      runAt: new Date(Date.now() + delay * 1000),
      backoff,
    });
    return id;
  }
  async get(id: string): Promise<Job | undefined> {
    const row = await (
      await this.db.collection<JobRow>('_lenjs_jobs')
    ).findOne({ _id: id });
    return row
      ? {
          id: row._id,
          name: row.name,
          status: row.status,
          attempts: row.attempts,
          maxAttempts: row.maxAttempts,
          error: row.error ?? null,
          result: row.result,
        }
      : undefined;
  }
  async runNext(): Promise<boolean> {
    const collection = await this.db.collection<JobRow>('_lenjs_jobs'),
      now = new Date(),
      lease = randomUUID();
    await collection.updateMany(
      {
        status: 'processing',
        lockedUntil: { $lte: now },
        $expr: { $gte: ['$attempts', '$maxAttempts'] },
      },
      { $set: { status: 'failed', error: 'Worker lease expired' } },
    );
    const job = await collection.findOneAndUpdate(
      {
        $or: [
          { status: 'queued', runAt: { $lte: now } },
          { status: 'processing', lockedUntil: { $lte: now } },
        ],
        $expr: { $lt: ['$attempts', '$maxAttempts'] },
      },
      {
        $set: {
          status: 'processing',
          lease,
          lockedUntil: new Date(Date.now() + this.leaseSeconds * 1000),
        },
        $inc: { attempts: 1 },
      },
      { sort: { runAt: 1, _id: 1 }, returnDocument: 'after' },
    );
    if (!job) return false;
    const heartbeat = setInterval(
      () => {
        void collection
          .updateOne(
            { _id: job._id, lease },
            {
              $set: {
                lockedUntil: new Date(Date.now() + this.leaseSeconds * 1000),
              },
            },
          )
          .catch(() => {});
      },
      Math.max(250, (this.leaseSeconds * 1000) / 3),
    );
    heartbeat.unref();
    try {
      const handler = this.handlers.get(job.name);
      if (!handler) throw new Error('Job handler is not registered');
      const result = await handler(...job.args);
      await collection.updateOne(
        { _id: job._id, lease },
        {
          $set: { status: 'completed', result: result ?? null },
          $unset: { lease: '', lockedUntil: '', error: '' },
        },
      );
    } catch (error) {
      await collection.updateOne(
        { _id: job._id, lease },
        {
          $set: {
            status: job.attempts < job.maxAttempts ? 'queued' : 'failed',
            error:
              error instanceof Error
                ? error.message.slice(0, 2000)
                : 'Job failed',
            runAt: new Date(
              Date.now() +
                1000 * Math.min(86400, job.backoff * 2 ** (job.attempts - 1)),
            ),
          },
          $unset: { lease: '', lockedUntil: '' },
        },
      );
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }
}
