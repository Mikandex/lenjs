export interface CounterResult {
  allowed: boolean;
  remaining: number;
  retryAfter: number;
}
export interface SecurityStore extends CacheBackend {
  take(key: string): Promise<string | undefined>;
  consume(key: string, limit: number, seconds: number): Promise<CounterResult>;
}
/** Process-local fixed-window counters. Supply a shared store in multi-worker deployments. */
export class MemorySecurityStore implements SecurityStore {
  private readonly data = new Map<string, { value: string; expires: number }>();
  private readonly counters = new Map<
    string,
    { count: number; expires: number }
  >();
  constructor(
    private readonly maxEntries = 10000,
    private readonly now = () => Date.now(),
  ) {}
  async get(key: string): Promise<string | undefined> {
    const entry = this.data.get(key);
    if (!entry || entry.expires <= this.now()) {
      this.data.delete(key);
      return undefined;
    }
    return entry.value;
  }
  async set(key: string, value: string, ttl: number): Promise<void> {
    for (const [name, entry] of this.data)
      if (entry.expires <= this.now()) this.data.delete(name);
    if (!this.data.has(key) && this.data.size >= this.maxEntries)
      throw new Error('Security store capacity reached');
    this.data.set(key, { value, expires: this.now() + ttl * 1000 });
  }
  async delete(key: string): Promise<boolean> {
    return this.data.delete(key);
  }
  async take(key: string): Promise<string | undefined> {
    const entry = this.data.get(key);
    this.data.delete(key);
    return entry && entry.expires > this.now() ? entry.value : undefined;
  }
  async consume(
    key: string,
    limit: number,
    seconds: number,
  ): Promise<CounterResult> {
    const now = this.now();
    for (const [name, value] of this.counters)
      if (value.expires <= now) this.counters.delete(name);
    let counter = this.counters.get(key);
    if (!counter) {
      if (this.counters.size >= this.maxEntries)
        return { allowed: false, remaining: 0, retryAfter: 1 };
      counter = { count: 0, expires: now + seconds * 1000 };
      this.counters.set(key, counter);
    }
    const allowed = counter.count < limit;
    if (allowed) counter.count++;
    return {
      allowed,
      remaining: Math.max(0, limit - counter.count),
      retryAfter: Math.max(1, Math.ceil((counter.expires - now) / 1000)),
    };
  }
}
export interface CacheBackend {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string, ttl: number): Promise<void>;
  delete(key: string): Promise<boolean>;
}
export class MemoryCacheBackend implements CacheBackend {
  private readonly values = new Map<
    string,
    { data: string; expires: number }
  >();
  constructor(
    private readonly maxEntries = 10000,
    private readonly now = () => Date.now(),
  ) {}
  async get(key: string) {
    const value = this.values.get(key);
    if (!value) return undefined;
    if (value.expires <= this.now()) {
      this.values.delete(key);
      return undefined;
    }
    return value.data;
  }
  async set(key: string, data: string, ttl: number) {
    for (const [name, value] of this.values)
      if (value.expires <= this.now()) this.values.delete(name);
    if (!this.values.has(key) && this.values.size >= this.maxEntries)
      this.values.delete(this.values.keys().next().value!);
    this.values.set(key, { data, expires: this.now() + ttl * 1000 });
  }
  async delete(key: string) {
    return this.values.delete(key);
  }
}
export class Cache {
  constructor(
    private readonly backend: CacheBackend = new MemoryCacheBackend(),
  ) {}
  async get<T = unknown>(key: string): Promise<T | undefined> {
    const value = await this.backend.get(key);
    return value === undefined ? undefined : (JSON.parse(value) as T);
  }
  async set(
    key: string,
    value: unknown,
    options: { ttl?: number } | number = {},
  ): Promise<void> {
    const ttl = typeof options === 'number' ? options : (options.ttl ?? 300);
    if (!Number.isFinite(ttl) || ttl <= 0)
      throw new RangeError('Cache ttl must be positive seconds');
    const data = JSON.stringify(value);
    if (data === undefined)
      throw new TypeError('Cache values must be JSON-serializable');
    await this.backend.set(key, data, ttl);
  }
  delete(key: string): Promise<boolean> {
    return this.backend.delete(key);
  }
}
export class BackgroundTasks {
  private readonly tasks: (() => unknown | Promise<unknown>)[] = [];
  private started = false;
  addTask<A extends unknown[]>(
    callback: (...args: A) => unknown | Promise<unknown>,
    ...args: A
  ): void {
    if (this.started) throw new Error('Background tasks have already started');
    this.tasks.push(() => callback(...args));
  }
  async run(onError: (error: unknown) => void = console.error): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const task of this.tasks) {
      try {
        await task();
      } catch (error) {
        try {
          onError(error);
        } catch {
          /* logging must not abort later tasks */
        }
      }
    }
  }
}
export type Throttle = Partial<
  Record<'ip' | 'anonymous' | 'authenticated', string>
>;
export function parseRate(rate: string): { limit: number; seconds: number } {
  const match = /^(\d+)\s*\/\s*(second|minute|hour|day|s|m|h|d)s?$/.exec(rate);
  const limit = Number(match?.[1]);
  const seconds = (
    {
      second: 1,
      minute: 60,
      hour: 3600,
      day: 86400,
      s: 1,
      m: 60,
      h: 3600,
      d: 86400,
    } as Record<string, number>
  )[match?.[2] ?? ''];
  if (!Number.isSafeInteger(limit) || limit < 1 || !seconds)
    throw new Error(`Invalid request rate: ${rate}`);
  return { limit, seconds };
}
export class DeferredStore implements SecurityStore {
  private backend?: Promise<SecurityStore>;
  constructor(private readonly factory: () => Promise<SecurityStore>) {}
  private ready() {
    return (this.backend ??= this.factory());
  }
  async get(key: string) {
    return (await this.ready()).get(key);
  }
  async set(key: string, value: string, ttl: number) {
    await (await this.ready()).set(key, value, ttl);
  }
  async delete(key: string) {
    return (await this.ready()).delete(key);
  }
  async take(key: string) {
    return (await this.ready()).take(key);
  }
  async consume(key: string, limit: number, seconds: number) {
    return (await this.ready()).consume(key, limit, seconds);
  }
}
export function prefixedCache(
  backend: CacheBackend,
  prefix = 'cache:',
): CacheBackend {
  return {
    get: (key) => backend.get(prefix + key),
    set: (key, value, ttl) => backend.set(prefix + key, value, ttl),
    delete: (key) => backend.delete(prefix + key),
  };
}
