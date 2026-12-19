import '../runtime.js';
import type { SecurityStore, CounterResult } from '../services.js';
import type { AsyncDatabase } from './async.js';
export class AsyncSQLStore implements SecurityStore {
  private ready?: Promise<unknown>;
  constructor(private readonly db: AsyncDatabase) {}
  private init() {
    return (this.ready ??= this.db.execute(
      'CREATE TABLE IF NOT EXISTS _lenjs_store ("key" VARCHAR(512) PRIMARY KEY, value TEXT NOT NULL, expires BIGINT NOT NULL)',
    ));
  }
  async get(key: string): Promise<string | undefined> {
    await this.init();
    const result = await this.db.execute(
      'SELECT "value" FROM _lenjs_store WHERE "key"=? AND "expires">?',
      [`data:${key}`, Date.now()],
    );
    return result.rows[0] ? String(result.rows[0].value) : undefined;
  }
  async set(key: string, value: string, ttl: number): Promise<void> {
    await this.init();
    const conflict =
      this.db.dialect === 'mysql'
        ? ' ON DUPLICATE KEY UPDATE value=VALUES(value),expires=VALUES(expires)'
        : ' ON CONFLICT("key") DO UPDATE SET "value"=excluded."value","expires"=excluded."expires"';
    await this.db.execute(
      'INSERT INTO _lenjs_store ("key","value","expires") VALUES (?,?,?)' +
        conflict,
      [`data:${key}`, value, Date.now() + ttl * 1000],
    );
  }
  async delete(key: string): Promise<boolean> {
    await this.init();
    return (
      (
        await this.db.execute('DELETE FROM _lenjs_store WHERE "key"=?', [
          `data:${key}`,
        ])
      ).rowCount > 0
    );
  }
  async take(key: string): Promise<string | undefined> {
    await this.init();
    return this.db.transaction(async () => {
      const result = await this.db.execute(
        'SELECT "value" FROM _lenjs_store WHERE "key"=? AND "expires">?' +
          (this.db.dialect === 'sqlite' ? '' : ' FOR UPDATE'),
        [`data:${key}`, Date.now()],
      );
      if (!result.rows[0]) return undefined;
      await this.db.execute('DELETE FROM _lenjs_store WHERE "key"=?', [
        `data:${key}`,
      ]);
      return String(result.rows[0].value);
    });
  }
  async consume(
    key: string,
    limit: number,
    seconds: number,
  ): Promise<CounterResult> {
    await this.init();
    return this.db.transaction(async () => {
      const now = Date.now(),
        name = `quota:${key}`,
        conflict =
          this.db.dialect === 'mysql'
            ? ' ON DUPLICATE KEY UPDATE "key"="key"'
            : ' ON CONFLICT("key") DO NOTHING';
      await this.db.execute(
        'INSERT INTO _lenjs_store ("key","value","expires") VALUES (?,?,?)' +
          conflict,
        [name, '0', now + seconds * 1000],
      );
      const row = (
        await this.db.execute(
          'SELECT "value","expires" FROM _lenjs_store WHERE "key"=?' +
            (this.db.dialect === 'sqlite' ? '' : ' FOR UPDATE'),
          [name],
        )
      ).rows[0]!;
      let count = Number(row.value),
        expires = Number(row.expires);
      if (expires <= now) {
        count = 0;
        expires = now + seconds * 1000;
      }
      const allowed = count < limit;
      if (allowed) count++;
      await this.db.execute(
        'UPDATE _lenjs_store SET "value"=?,"expires"=? WHERE "key"=?',
        [String(count), expires, name],
      );
      return {
        allowed,
        remaining: Math.max(0, limit - count),
        retryAfter: Math.max(1, Math.ceil((expires - now) / 1000)),
      };
    });
  }
}
