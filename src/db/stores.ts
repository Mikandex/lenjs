import '../runtime.js';
import type { SQLiteDatabase } from './index.js';
import type {
  CacheBackend,
  CounterResult,
  SecurityStore,
} from '../services.js';
export class SQLiteStore implements CacheBackend, SecurityStore {
  constructor(private readonly db: SQLiteDatabase) {
    db.execute('PRAGMA busy_timeout = 5000');
    db.execute(
      'CREATE TABLE IF NOT EXISTS _lenjs_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)',
    );
  }
  async get(key: string): Promise<string | undefined> {
    const row = this.db
      .statement('SELECT value FROM _lenjs_store WHERE key=? AND expires>?')
      .get(`cache:${key}`, Date.now());
    return row ? String(row.value) : undefined;
  }
  async set(key: string, value: string, ttl: number): Promise<void> {
    this.db
      .statement(
        'INSERT INTO _lenjs_store VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires=excluded.expires',
      )
      .run(`cache:${key}`, value, Date.now() + ttl * 1000);
  }
  async delete(key: string): Promise<boolean> {
    return (
      this.db
        .statement('DELETE FROM _lenjs_store WHERE key=?')
        .run(`cache:${key}`).changes > 0
    );
  }
  async take(key: string): Promise<string | undefined> {
    const row = this.db
      .statement(
        'DELETE FROM _lenjs_store WHERE key=? AND expires>? RETURNING value',
      )
      .get(`cache:${key}`, Date.now());
    return row ? String(row.value) : undefined;
  }
  async consume(
    key: string,
    limit: number,
    seconds: number,
  ): Promise<CounterResult> {
    return this.db.transaction(() => {
      const now = Date.now();
      const name = `quota:${key}`;
      this.db
        .statement(
          'INSERT INTO _lenjs_store VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING',
        )
        .run(name, '0', now + seconds * 1000);
      const row = this.db
        .statement('SELECT value,expires FROM _lenjs_store WHERE key=?')
        .get(name)!;
      let count = Number(row.value),
        expires = Number(row.expires);
      if (expires <= now) {
        count = 0;
        expires = now + seconds * 1000;
      }
      const allowed = count < limit;
      if (allowed) count++;
      this.db
        .statement('UPDATE _lenjs_store SET value=?,expires=? WHERE key=?')
        .run(String(count), expires, name);
      return {
        allowed,
        remaining: Math.max(0, limit - count),
        retryAfter: Math.max(1, Math.ceil((expires - now) / 1000)),
      };
    });
  }
}
