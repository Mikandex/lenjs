import './runtime.js';
import { randomUUID } from 'node:crypto';
import type { AsyncDatabase } from './db/async.js';
import type { Job, JobOptions } from './jobs.js';
export class AsyncBackgroundQueue {
  private ready?: Promise<unknown>;
  private readonly handlers = new Map<
    string,
    (...args: unknown[]) => unknown | Promise<unknown>
  >();
  constructor(
    private readonly db: AsyncDatabase,
    private readonly leaseSeconds = 60,
  ) {
    if (!Number.isFinite(leaseSeconds) || leaseSeconds < 1)
      throw new Error('Invalid lease');
  }
  private init() {
    return (this.ready ??= this.db.execute(
      'CREATE TABLE IF NOT EXISTS _lenjs_jobs (id VARCHAR(64) PRIMARY KEY,name VARCHAR(128) NOT NULL,args TEXT NOT NULL,status VARCHAR(20) NOT NULL,attempts INTEGER NOT NULL,max_attempts INTEGER NOT NULL,run_at BIGINT NOT NULL,backoff INTEGER NOT NULL,locked_until BIGINT,lease VARCHAR(64),error TEXT,result TEXT)',
    ));
  }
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
    await this.init();
    const delay = options.delay ?? 0,
      attempts = options.maxAttempts ?? 3,
      backoff = options.backoff ?? 1;
    if (
      !/^[A-Za-z0-9_.-]{1,128}$/.test(name) ||
      !Array.isArray(args) ||
      !Number.isFinite(delay) ||
      delay < 0 ||
      delay > 31536000 ||
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      attempts > 100 ||
      !Number.isFinite(backoff) ||
      backoff < 0 ||
      backoff > 86400
    )
      throw new Error('Invalid job options');
    const id = randomUUID();
    await this.db.execute(
      "INSERT INTO _lenjs_jobs (id,name,args,status,attempts,max_attempts,run_at,backoff) VALUES (?,?,?,'queued',0,?,?,?)",
      [
        id,
        name,
        JSON.stringify(args),
        attempts,
        Date.now() + delay * 1000,
        backoff,
      ],
    );
    return id;
  }
  async get(id: string): Promise<Job | undefined> {
    await this.init();
    const row = (
      await this.db.execute('SELECT * FROM _lenjs_jobs WHERE id=?', [id])
    ).rows[0];
    return row
      ? {
          id: String(row.id),
          name: String(row.name),
          status: String(row.status),
          attempts: Number(row.attempts),
          maxAttempts: Number(row.max_attempts),
          error: row.error == null ? null : String(row.error),
          result:
            row.result == null ? undefined : JSON.parse(String(row.result)),
        }
      : undefined;
  }
  async runNext(): Promise<boolean> {
    await this.init();
    const now = Date.now(),
      lease = randomUUID();
    const job = await this.db.transaction(async () => {
      await this.db.execute(
        "UPDATE _lenjs_jobs SET status='failed',error='Worker lease expired' WHERE status='processing' AND locked_until<=? AND attempts>=max_attempts",
        [now],
      );
      const row = (
        await this.db.execute(
          "SELECT * FROM _lenjs_jobs WHERE ((status='queued' AND run_at<=?) OR (status='processing' AND locked_until<=?)) AND attempts<max_attempts ORDER BY run_at,id LIMIT 1" +
            (this.db.dialect === 'sqlite' ? '' : ' FOR UPDATE SKIP LOCKED'),
          [now, now],
        )
      ).rows[0];
      if (!row) return undefined;
      await this.db.execute(
        "UPDATE _lenjs_jobs SET status='processing',attempts=attempts+1,lease=?,locked_until=? WHERE id=?",
        [lease, now + this.leaseSeconds * 1000, String(row.id)],
      );
      return { ...row, attempts: Number(row.attempts) + 1 } as Record<
        string,
        unknown
      > & { attempts: number };
    });
    if (!job) return false;
    const heartbeat = setInterval(
      () => {
        void this.db
          .execute(
            'UPDATE _lenjs_jobs SET locked_until=? WHERE id=? AND lease=?',
            [Date.now() + this.leaseSeconds * 1000, String(job.id), lease],
          )
          .catch(() => {});
      },
      Math.max(250, (this.leaseSeconds * 1000) / 3),
    );
    heartbeat.unref();
    try {
      const handler = this.handlers.get(String(job.name));
      if (!handler) throw new Error('Job handler is not registered');
      const result = await handler(
        ...(JSON.parse(String(job.args)) as unknown[]),
      );
      await this.db.execute(
        "UPDATE _lenjs_jobs SET status='completed',result=?,error=NULL,lease=NULL,locked_until=NULL WHERE id=? AND lease=?",
        [JSON.stringify(result ?? null), String(job.id), lease],
      );
    } catch (error) {
      await this.db.execute(
        'UPDATE _lenjs_jobs SET status=?,run_at=?,error=?,lease=NULL,locked_until=NULL WHERE id=? AND lease=?',
        [
          Number(job.attempts) < Number(job.max_attempts) ? 'queued' : 'failed',
          Date.now() +
            1000 *
              Math.min(
                86400,
                Number(job.backoff) * 2 ** (Number(job.attempts) - 1),
              ),
          error instanceof Error ? error.message.slice(0, 2000) : 'Job failed',
          String(job.id),
          lease,
        ],
      );
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }
}
