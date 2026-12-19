import './runtime.js';
import { randomUUID } from 'node:crypto';
import type { SQLiteDatabase } from './db/index.js';
export interface JobOptions {
  delay?: number;
  maxAttempts?: number;
  backoff?: number;
}
export interface Job {
  id: string;
  name: string;
  status: string;
  attempts: number;
  maxAttempts: number;
  error: string | null;
  result: unknown;
}
/** Durable at-least-once jobs. Handlers must be idempotent when external side effects are involved. */
export class BackgroundQueue {
  private readonly handlers = new Map<
    string,
    (...args: unknown[]) => unknown | Promise<unknown>
  >();
  constructor(
    private readonly db: SQLiteDatabase,
    private readonly leaseSeconds = 60,
  ) {
    if (!Number.isFinite(leaseSeconds) || leaseSeconds < 1)
      throw new Error('Invalid job lease');
    db.execute('PRAGMA busy_timeout = 5000');
    db.execute(
      'CREATE TABLE IF NOT EXISTS _lenjs_jobs (id TEXT PRIMARY KEY, name TEXT NOT NULL, args TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL, max_attempts INTEGER NOT NULL, run_at INTEGER NOT NULL, backoff INTEGER NOT NULL, locked_until INTEGER, lease TEXT, error TEXT, result TEXT)',
    );
    db.execute(
      'CREATE INDEX IF NOT EXISTS _lenjs_jobs_due ON _lenjs_jobs(status,run_at)',
    );
  }
  register<A extends unknown[]>(
    name: string,
    handler: (...args: A) => unknown | Promise<unknown>,
  ): this {
    if (this.handlers.has(name)) throw new Error('Duplicate job handler');
    this.handlers.set(name, handler as (...args: unknown[]) => unknown);
    return this;
  }
  enqueue(
    name: string,
    args: unknown[] = [],
    options: JobOptions = {},
  ): string {
    const delay = options.delay ?? 0,
      attempts = options.maxAttempts ?? 3,
      backoff = options.backoff ?? 1;
    if (
      !/^[A-Za-z0-9_.-]{1,128}$/.test(name) ||
      !Number.isFinite(delay) ||
      delay < 0 ||
      delay > 31536000 ||
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      attempts > 100 ||
      !Number.isFinite(backoff) ||
      backoff < 0 ||
      backoff > 86400 ||
      !Array.isArray(args)
    )
      throw new Error('Invalid job options');
    const id = randomUUID();
    this.db
      .statement(
        "INSERT INTO _lenjs_jobs (id,name,args,status,attempts,max_attempts,run_at,backoff) VALUES (?,?,?,'queued',0,?,?,?)",
      )
      .run(
        id,
        name,
        JSON.stringify(args),
        attempts,
        Date.now() + delay * 1000,
        backoff,
      );
    return id;
  }
  get(id: string): Job | undefined {
    const row = this.db
      .statement('SELECT * FROM _lenjs_jobs WHERE id=?')
      .get(id);
    return row
      ? {
          id: String(row.id),
          name: String(row.name),
          status: String(row.status),
          attempts: Number(row.attempts),
          maxAttempts: Number(row.max_attempts),
          error: row.error === null ? null : String(row.error),
          result:
            row.result === null ? undefined : JSON.parse(String(row.result)),
        }
      : undefined;
  }
  async runNext(): Promise<boolean> {
    const lease = randomUUID(),
      now = Date.now();
    const job = this.db.transaction(() => {
      this.db
        .statement(
          "UPDATE _lenjs_jobs SET status='failed',error='Worker lease expired' WHERE status='processing' AND locked_until<=? AND attempts>=max_attempts",
        )
        .run(now);
      const candidate = this.db
        .statement(
          "SELECT id FROM _lenjs_jobs WHERE ((status='queued' AND run_at<=?) OR (status='processing' AND locked_until<=?)) AND attempts<max_attempts ORDER BY run_at,id LIMIT 1",
        )
        .get(now, now);
      if (!candidate) return undefined;
      return this.db
        .statement(
          "UPDATE _lenjs_jobs SET status='processing',attempts=attempts+1,lease=?,locked_until=? WHERE id=? RETURNING *",
        )
        .get(lease, now + this.leaseSeconds * 1000, String(candidate.id));
    });
    if (!job) return false;
    const heartbeat = setInterval(
      () => {
        try {
          this.db
            .statement(
              'UPDATE _lenjs_jobs SET locked_until=? WHERE id=? AND lease=?',
            )
            .run(Date.now() + this.leaseSeconds * 1000, String(job.id), lease);
        } catch {
          /* Completion will fail if the database closed unexpectedly. */
        }
      },
      Math.max(250, (this.leaseSeconds * 1000) / 3),
    );
    heartbeat.unref();
    try {
      const handler = this.handlers.get(String(job.name));
      if (!handler) throw new Error(`No handler registered for ${job.name}`);
      const result = await handler(
        ...(JSON.parse(String(job.args)) as unknown[]),
      );
      this.db
        .statement(
          "UPDATE _lenjs_jobs SET status='completed',result=?,error=NULL,lease=NULL,locked_until=NULL WHERE id=? AND lease=?",
        )
        .run(JSON.stringify(result ?? null), String(job.id), lease);
    } catch (error) {
      const retry = Number(job.attempts) < Number(job.max_attempts);
      this.db
        .statement(
          'UPDATE _lenjs_jobs SET status=?,run_at=?,error=?,lease=NULL,locked_until=NULL WHERE id=? AND lease=?',
        )
        .run(
          retry ? 'queued' : 'failed',
          Date.now() +
            1000 *
              Math.min(
                86400,
                Number(job.backoff) * 2 ** (Number(job.attempts) - 1),
              ),
          error instanceof Error ? error.message.slice(0, 2000) : 'Job failed',
          String(job.id),
          lease,
        );
    } finally {
      clearInterval(heartbeat);
    }
    return true;
  }
}
