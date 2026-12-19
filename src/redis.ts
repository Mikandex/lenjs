import './runtime.js';
import { createClient } from 'redis';
const makeClient = (url: string) =>
  createClient({
    url,
    socket: {
      connectTimeout: 5000,
      reconnectStrategy: (retries: number) =>
        retries >= 2
          ? new Error('Redis connection unavailable')
          : 100 * (retries + 1),
    },
  });
import type { SecurityStore, CounterResult } from './services.js';
export class RedisStore implements SecurityStore {
  private constructor(
    private readonly client: ReturnType<typeof makeClient>,
    private readonly prefix: string,
  ) {}
  static async connect(
    url: string,
    options: { prefix?: string; onError?: (error: unknown) => void } = {},
  ): Promise<RedisStore> {
    const client = makeClient(url);
    client.on('error', options.onError ?? (() => {}));
    await client.connect();
    return new RedisStore(client, options.prefix ?? 'lenjs');
  }
  private key(key: string) {
    return `${this.prefix}:data:${key}`;
  }
  async get(key: string): Promise<string | undefined> {
    return (await this.client.get(this.key(key))) ?? undefined;
  }
  async set(key: string, value: string, ttl: number): Promise<void> {
    if (!Number.isFinite(ttl) || ttl <= 0) throw new Error('Invalid TTL');
    await this.client.set(this.key(key), value, { PX: Math.ceil(ttl * 1000) });
  }
  async delete(key: string): Promise<boolean> {
    return (await this.client.del(this.key(key))) > 0;
  }
  async take(key: string): Promise<string | undefined> {
    return (await this.client.getDel(this.key(key))) ?? undefined;
  }
  async consume(
    key: string,
    limit: number,
    seconds: number,
  ): Promise<CounterResult> {
    const result = (await this.client.eval(
      `local n=tonumber(redis.call('GET',KEYS[1]) or '0'); local ttl=redis.call('PTTL',KEYS[1]); if n>=tonumber(ARGV[1]) then return {0,0,ttl} end; if n==0 then redis.call('SET',KEYS[1],1,'PX',ARGV[2]); ttl=tonumber(ARGV[2]); else redis.call('INCR',KEYS[1]); end; return {1,tonumber(ARGV[1])-n-1,ttl};`,
      {
        keys: [`${this.prefix}:quota:${key}`],
        arguments: [String(limit), String(Math.ceil(seconds * 1000))],
      },
    )) as number[];
    return {
      allowed: result[0] === 1,
      remaining: result[1]!,
      retryAfter: Math.max(1, Math.ceil(result[2]! / 1000)),
    };
  }
  async close(): Promise<void> {
    await this.client.quit();
  }
}
