import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import type { AsyncDatabase } from './db/async.js';
import type { MongoDatabase } from './mongodb.js';
import type { RedisStore } from './redis.js';
import type { AdminSite } from './admin.js';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Server } from 'node:http';
import { HttpError, json } from './errors.js';
import { Depends, dependencyResolver, runMiddleware } from './context.js';
import type {
  RequestContext,
  Middleware,
  Dependency,
  DependencyFunction,
} from './context.js';
import {
  BackgroundTasks,
  Cache,
  MemorySecurityStore,
  parseRate,
  DeferredStore,
  prefixedCache,
} from './services.js';
import type { SecurityStore, Throttle } from './services.js';
import type { Authenticator } from './security.js';
import { fileResponse, UploadFile, parseCookies } from './files.js';
import { loadSettings, DEFAULT_PORT } from './settings.js';
import type { ProjectSettings } from './settings.js';
import { attachWebSockets } from './websocket.js';
import type {
  SocketRoute,
  WebSocketOptions,
  WebSocketConnection,
} from './websocket.js';
import { Model, ValidationError } from './models.js';
import type { Infer } from './models.js';
import {
  generateOpenAPI,
  swaggerHTML,
  swaggerAsset,
  redocHTML,
} from './openapi.js';
import type { OpenAPIDocument } from './openapi.js';

export { HttpError, json } from './errors.js';
type Schema = typeof Model;
export interface RouteOptions {
  body?: Schema;
  query?: Schema;
  params?: Schema;
  status?: number;
  response?: Schema;
  summary?: string;
  description?: string;
  tags?: string[];
  operationId?: string;
  tagName?: string;
  auth?: Authenticator | null;
  dependencies?: Record<string, Dependency | DependencyFunction>;
  throttle?: Throttle;
  apiFlag?: boolean;
  coolTime?: number;
  middleware?: Middleware[];
  includeInSchema?: boolean;
}
type Parsed<O, Key extends string, Fallback> =
  O extends Record<Key, infer M extends Schema> ? Infer<M> : Fallback;
export interface Context<O extends RouteOptions = RouteOptions> extends Omit<
  RequestContext,
  'params' | 'query' | 'body' | 'dependencies'
> {
  request: Request;
  params: Parsed<O, 'params', Record<string, string>>;
  query: Parsed<O, 'query', Record<string, string>>;
  body: Parsed<O, 'body', unknown>;
  dependencies: O extends {
    dependencies: infer D extends Record<
      string,
      Dependency | DependencyFunction
    >;
  }
    ? {
        [K in keyof D]: D[K] extends Dependency<infer T>
          ? Awaited<T>
          : D[K] extends DependencyFunction<infer T>
            ? Awaited<T>
            : never;
      }
    : Record<string, unknown>;
}
type Handler<O extends RouteOptions> = (
  context: Context<O>,
) => unknown | Promise<unknown>;
export type Method =
  'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD' | 'OPTIONS';
interface Route {
  path: string;
  method: Method;
  pattern: RegExp;
  keys: string[];
  canonical: string;
  options: RouteOptions;
  handler: (context: RequestContext) => unknown;
}
function compile(
  path: string,
): Pick<Route, 'path' | 'pattern' | 'keys' | 'canonical'> {
  if (!path.startsWith('/') || path.includes('?') || path.includes('#'))
    throw new Error(
      'Route paths must start with / and contain no query or fragment',
    );
  const keys: string[] = [];
  const segments =
    path === '/' ? [] : path.replace(/\/$/, '').slice(1).split('/');
  const patterns = segments.map((segment) => {
    const parameter =
      /^(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|:([A-Za-z_][A-Za-z0-9_]*))$/.exec(
        segment,
      );
    if (parameter) {
      const key = (parameter[1] ?? parameter[2])!;
      if (keys.includes(key))
        throw new Error(`Duplicate path parameter ${key}`);
      keys.push(key);
      return '([^/]+)';
    }
    if (!segment || /[{}]/.test(segment) || segment.startsWith(':'))
      throw new Error(
        'Use /resource/:id or /resource/{id} for path parameters',
      );
    return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return {
    path:
      '/' +
      segments
        .map((segment) =>
          segment.startsWith(':') ? `{${segment.slice(1)}}` : segment,
        )
        .join('/'),
    pattern: new RegExp(
      `^/${patterns.join('/')}${segments.length ? '/?' : ''}$`,
    ),
    keys,
    canonical: patterns.join('/'),
  };
}
export interface AppOptions extends ProjectSettings {
  loadSettings?: boolean;
  settingsFile?: string;
  onError?: (
    error: unknown,
    request: Request,
  ) => Response | undefined | Promise<Response | undefined>;
  logger?: (error: unknown) => void;
  auth?: Authenticator | null;
  throttle?: Throttle;
  securityStore?: SecurityStore;
  cache?: Cache;
}
export interface HandleOptions {
  clientIP?: string;
  basePath?: string;
}
function joinPath(prefix: string, path: string): string {
  return `${prefix.replace(/\/$/, '')}/${path.replace(/^\//, '')}` || '/';
}
export class LenJS {
  private readonly routes: Route[] = [];
  private readonly socketRoutes: SocketRoute[] = [];
  private readonly socketClosers = new Map<Server, () => Promise<void>>();
  private readonly middleware: Middleware[] = [];
  private readonly mounts: { prefix: string; app: LenJS }[] = [];
  private readonly pending = new Set<Promise<void>>();
  private readonly startupCallbacks: (() => unknown | Promise<unknown>)[] = [];
  private readonly shutdownCallbacks: (() => unknown | Promise<unknown>)[] = [];
  private started?: Promise<void>;
  private stopped?: Promise<void>;
  private readonly servers = new Set<Server>();
  private readonly maxBodySize: number | null;
  private readonly bodyTimeout: number | null;
  readonly securityStore: SecurityStore;
  protected routePrefix = '';
  protected defaultTag?: string;
  readonly cache: Cache;
  admin: AdminSite | undefined;
  private databasePromise: Promise<AsyncDatabase | MongoDatabase> | undefined;
  private storePromise: Promise<SecurityStore> | undefined;
  private redisPromise: Promise<RedisStore> | undefined;
  private authCallback: Authenticator | undefined;
  private readonly config: AppOptions;
  constructor(options: AppOptions = {}) {
    this.config = {
      ...(options.loadSettings === false
        ? {}
        : loadSettings(options.settingsFile)),
      ...options,
    };
    this.maxBodySize =
      this.config.maxBodySize === undefined
        ? 10 * 1024 * 1024
        : this.config.maxBodySize;
    this.bodyTimeout =
      this.config.bodyTimeout === undefined ? 30000 : this.config.bodyTimeout;
    if (
      this.maxBodySize !== null &&
      (!Number.isSafeInteger(this.maxBodySize) || this.maxBodySize < 1)
    )
      throw new RangeError(
        'maxBodySize must be a positive safe integer or null',
      );
    if (
      this.bodyTimeout !== null &&
      (!Number.isFinite(this.bodyTimeout) || this.bodyTimeout <= 0)
    )
      throw new RangeError('bodyTimeout must be positive milliseconds or null');
    this.securityStore =
      this.config.securityStore ??
      (this.config.securityStorage === 'memory'
        ? new MemorySecurityStore()
        : new DeferredStore(() =>
            this.storeFor(
              this.config.securityStorage === 'redis' ? 'redis' : 'database',
            ),
          ));
    this.cache =
      this.config.cache ??
      (this.config.cacheBackend && this.config.cacheBackend !== 'memory'
        ? new Cache(
            prefixedCache(
              new DeferredStore(() =>
                this.storeFor(
                  this.config.cacheBackend === 'redis' ? 'redis' : 'database',
                ),
              ),
            ),
          )
        : new Cache());
    for (const rate of Object.values(this.config.throttle ?? {}))
      parseRate(rate);
  }
  private add(
    method: Method,
    path: string,
    optionsOrHandler: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    if (!path.startsWith('/')) throw new Error('Route paths must start with /');
    path = joinPath(this.routePrefix, path);
    const options: RouteOptions =
      typeof optionsOrHandler === 'function' ? {} : { ...optionsOrHandler };
    if (options.auth === undefined && this.config.auth !== undefined)
      options.auth = this.config.auth;
    if (options.throttle === undefined && this.config.throttle !== undefined)
      options.throttle = this.config.throttle;
    if (
      options.auth?.schemeName === 'BasicAuth' &&
      options.throttle === undefined
    )
      options.throttle = { ip: '10/minute' };
    if (!options.tags && (options.tagName ?? this.defaultTag))
      options.tags = [options.tagName ?? this.defaultTag!];
    for (const rate of Object.values(options.throttle ?? {})) parseRate(rate);
    if (
      options.coolTime !== undefined &&
      (!Number.isFinite(options.coolTime) || options.coolTime <= 0)
    )
      throw new Error('coolTime must be positive seconds');
    const callback =
      typeof optionsOrHandler === 'function' ? optionsOrHandler : handler;
    if (typeof callback !== 'function')
      throw new TypeError('A route handler is required');
    if (
      options.status !== undefined &&
      (!Number.isInteger(options.status) ||
        options.status < 200 ||
        options.status > 599)
    )
      throw new RangeError('status must be between 200 and 599');
    if (options.response && [204, 205, 304].includes(options.status ?? 200))
      throw new Error('Bodyless responses cannot have a response model');
    if (
      this.config.docs !== false &&
      [this.docsUrl, this.openapiUrl, this.redocUrl].some(
        (url) =>
          url &&
          (path.replace(/\/$/, '') === url ||
            (url === this.docsUrl && path.startsWith(`${url}/`))),
      )
    )
      throw new Error('Path is reserved for automatic API documentation');
    const compiled = compile(path);
    if (
      this.routes.some(
        (route) =>
          route.method === method && route.canonical === compiled.canonical,
      )
    )
      throw new Error(`Duplicate route ${method} ${path}`);
    const normalizedPath = compiled.path;
    const operationId =
      options.operationId ??
      `${method.toLowerCase()}_${Buffer.from(normalizedPath).toString('hex')}`;
    if (
      this.routes.some(
        (route) =>
          (route.options.operationId ??
            `${route.method.toLowerCase()}_${Buffer.from(route.path).toString('hex')}`) ===
          operationId,
      )
    )
      throw new Error('Duplicate operationId');
    if (
      this.routes.some(
        (route) =>
          route.canonical === compiled.canonical &&
          route.path !== normalizedPath,
      )
    )
      throw new Error('Path parameter names must be consistent across methods');
    if (options.params) {
      const properties = options.params.jsonSchema().properties as Record<
        string,
        unknown
      >;
      if (
        Object.keys(properties).length !== compiled.keys.length ||
        compiled.keys.some((key) => !Object.hasOwn(properties, key))
      )
        throw new Error(
          'Parameter model fields must match route path parameters',
        );
    }
    this.routes.push({
      method,
      ...compiled,
      options,
      handler: callback as Route['handler'],
    });
    // Specific routes precede parameterized routes, irrespective of registration order.
    this.routes.sort((a, b) => a.keys.length - b.keys.length);
    return this;
  }
  get(path: string, handler: Handler<{}>): this;
  get<O extends RouteOptions>(
    path: string,
    options: O,
    handler: Handler<O>,
  ): this;
  get(
    path: string,
    options: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    return this.add('GET', path, options, handler);
  }
  post(path: string, handler: Handler<{}>): this;
  post<O extends RouteOptions>(
    path: string,
    options: O,
    handler: Handler<O>,
  ): this;
  post(
    path: string,
    options: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    return this.add('POST', path, options, handler);
  }
  put(path: string, handler: Handler<{}>): this;
  put<O extends RouteOptions>(
    path: string,
    options: O,
    handler: Handler<O>,
  ): this;
  put(
    path: string,
    options: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    return this.add('PUT', path, options, handler);
  }
  patch(path: string, handler: Handler<{}>): this;
  patch<O extends RouteOptions>(
    path: string,
    options: O,
    handler: Handler<O>,
  ): this;
  patch(
    path: string,
    options: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    return this.add('PATCH', path, options, handler);
  }
  delete(path: string, handler: Handler<{}>): this;
  delete<O extends RouteOptions>(
    path: string,
    options: O,
    handler: Handler<O>,
  ): this;
  delete(
    path: string,
    options: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    return this.add('DELETE', path, options, handler);
  }

  async database(): Promise<AsyncDatabase | MongoDatabase> {
    return (this.databasePromise ??= (async () => {
      const url = this.config.databaseUrl ?? './data/app.sqlite';
      if (url.startsWith('mongodb')) {
        const { MongoDatabase } = await import('./mongodb.js');
        return new MongoDatabase(
          url,
          this.config.mongoDatabase ||
            url.split('?')[0]!.split('/').at(-1) ||
            this.projectName,
          this.config.projectName?.replace(/-/g, '_') ?? '',
        );
      }
      const { AsyncDatabase } = await import('./db/async.js');
      if (
        url !== ':memory:' &&
        (!/^[a-z]+:/i.test(url) || url.startsWith('sqlite:///'))
      ) {
        await mkdir(
          dirname(resolve(url.startsWith('sqlite:///') ? url.slice(10) : url)),
          { recursive: true },
        );
      }
      return new AsyncDatabase(url, {
        ...(this.config.projectName
          ? { namespace: this.config.projectName }
          : {}),
      });
    })());
  }
  private storeFor(backend: 'database' | 'redis'): Promise<SecurityStore> {
    if (backend === 'redis')
      return (this.redisPromise ??= (async () => {
        const { RedisStore } = await import('./redis.js');
        return RedisStore.connect(
          this.config.redisUrl ?? 'redis://127.0.0.1:6379/0',
          { prefix: this.projectName },
        );
      })());
    return (this.storePromise ??= (async () => {
      const db = await this.database();
      if ('dialect' in db) {
        const { AsyncSQLStore } = await import('./db/async-stores.js');
        return new AsyncSQLStore(db);
      }
      const { MongoStore } = await import('./mongo-services.js');
      return new MongoStore(db);
    })());
  }
  get authenticator(): Authenticator {
    if (this.authCallback) return this.authCallback;
    const mode = this.config.authentication ?? 'jwt';
    let ready: Promise<Authenticator> | undefined;
    const authenticate: Authenticator = async (context) => {
      const auth = await (ready ??= (async () => {
        const { UserService } = await import('./auth.js');
        const users = new UserService(await this.database());
        return users.authenticator(mode, {
          store: this.securityStore,
          ...(mode === 'jwt'
            ? {
                jwt: {
                  secret: this.config.secretKey ?? '',
                  issuer: this.config.tokenIssuer ?? this.projectName,
                  audience: this.config.tokenAudience ?? this.projectName,
                },
              }
            : {}),
        });
      })());
      return auth(context);
    };
    const metadata =
      mode === 'api_key'
        ? {
            schemeName: 'APIKey',
            scheme: { type: 'apiKey', in: 'header', name: 'x-api-key' },
          }
        : mode === 'basic_login'
          ? {
              schemeName: 'BasicAuth',
              scheme: { type: 'http', scheme: 'basic' },
            }
          : mode === 'session'
            ? {
                schemeName: 'SessionAuth',
                scheme: { type: 'apiKey', in: 'cookie', name: 'session_id' },
              }
            : {
                schemeName: mode === 'jwt' ? 'JWTAuth' : 'BearerAuth',
                scheme: { type: 'http', scheme: 'bearer' },
              };
    return (this.authCallback = Object.assign(authenticate, metadata));
  }
  async jobs() {
    const db = await this.database();
    if ('dialect' in db) {
      const { AsyncBackgroundQueue } = await import('./async-jobs.js');
      return new AsyncBackgroundQueue(db);
    }
    const { MongoBackgroundQueue } = await import('./mongo-services.js');
    return new MongoBackgroundQueue(db);
  }
  private async bootstrapAdmin(): Promise<void> {
    if (this.config.loadSettings === false || !this.config.adminEnabled) return;
    const modulePath = ['app/admin.js', 'app/admin.ts']
      .map((path) => resolve(path))
      .find((path) => existsSync(path));
    const { AdminSite } = await import('./admin.js'),
      { UserService, AdminUser } = await import('./auth.js');
    const database = await this.database(),
      users = new UserService(database, AdminUser);
    const site = new AdminSite({
      auth: users.authenticator('basic_login'),
      enabled: this.config.adminEnabled ?? false,
      monitoring: this.config.adminMonitoringEnabled ?? false,
      path: this.config.adminUrl ?? '/admin',
      users,
    });
    if (modulePath) {
      const module = await import(pathToFileURL(modulePath).href);
      if (
        Object.keys(module).length &&
        typeof module.registerAdmin !== 'function'
      )
        throw new Error(
          'Export registerAdmin(admin,database) from app/admin.js',
        );
      if (typeof module.registerAdmin === 'function')
        await module.registerAdmin(site, database);
    }
    site.install(this);
  }
  websocket(
    path: string,
    handler: (
      socket: WebSocketConnection,
      context: RequestContext,
    ) => unknown | Promise<unknown>,
  ): this;
  websocket(
    path: string,
    options: WebSocketOptions,
    handler: (
      socket: WebSocketConnection,
      context: RequestContext,
    ) => unknown | Promise<unknown>,
  ): this;
  websocket(
    path: string,
    optionsOrHandler:
      | WebSocketOptions
      | ((
          socket: WebSocketConnection,
          context: RequestContext,
        ) => unknown | Promise<unknown>),
    handler?: (
      socket: WebSocketConnection,
      context: RequestContext,
    ) => unknown | Promise<unknown>,
  ): this {
    if (!path.startsWith('/'))
      throw new Error('WebSocket paths must start with /');
    const options: WebSocketOptions =
      typeof optionsOrHandler === 'function' ? {} : { ...optionsOrHandler };
    const callback =
      typeof optionsOrHandler === 'function' ? optionsOrHandler : handler;
    if (!callback) throw new Error('WebSocket handler is required');
    if (options.auth === undefined && this.config.auth !== undefined)
      options.auth = this.config.auth;
    options.allowedOrigins ??= this.config.websocketAllowedOrigins ?? [];
    const max = options.maxMessageSize ?? 65536;
    if (!Number.isSafeInteger(max) || max < 1 || max > 10485760)
      throw new Error('Invalid WebSocket message size');
    const compiled = compile(joinPath(this.routePrefix, path));
    if (
      this.socketRoutes.some((route) => route.canonical === compiled.canonical)
    )
      throw new Error('Duplicate WebSocket route');
    this.socketRoutes.push({ ...compiled, options, handler: callback });
    return this;
  }
  head(path: string, handler: Handler<{}>): this {
    return this.add('HEAD', path, handler);
  }
  options(path: string, handler: Handler<{}>): this {
    return this.add('OPTIONS', path, handler);
  }
  route<O extends RouteOptions>(
    method: Method,
    path: string,
    options: O,
    handler: Handler<O>,
  ): this;
  route(method: Method, path: string, handler: Handler<{}>): this;
  route(
    method: Method,
    path: string,
    options: RouteOptions | Handler<RouteOptions>,
    handler?: Handler<RouteOptions>,
  ): this {
    return this.add(method, path, options, handler);
  }
  use(middleware: Middleware): this {
    this.middleware.push(middleware);
    return this;
  }
  addMiddleware(middleware: Middleware): this {
    return this.use(middleware);
  }
  includeRouter(
    router: Router,
    options: {
      prefix?: string;
      tagName?: string;
      auth?: Authenticator | null;
    } = {},
  ): this {
    const before = [...this.routes],
      beforeSockets = [...this.socketRoutes];
    try {
      for (const route of router.routes)
        this.add(
          route.method,
          joinPath(options.prefix ?? '', route.path),
          {
            ...route.options,
            ...(options.tagName !== undefined
              ? { tags: [options.tagName] }
              : {}),
            ...(options.auth !== undefined ? { auth: options.auth } : {}),
            middleware: [
              ...router.middleware,
              ...(route.options.middleware ?? []),
            ],
          },
          route.handler as Handler<RouteOptions>,
        );
      for (const route of router.socketRoutes)
        this.websocket(
          joinPath(options.prefix ?? '', route.path),
          {
            ...route.options,
            ...(options.auth !== undefined ? { auth: options.auth } : {}),
          },
          route.handler,
        );
    } catch (error) {
      this.routes.splice(0, this.routes.length, ...before);
      this.socketRoutes.splice(0, this.socketRoutes.length, ...beforeSockets);
      throw error;
    }
    return this;
  }
  addRouter(prefix: string, router: Router): this {
    return this.includeRouter(router, { prefix });
  }
  mount(prefix: string, app: LenJS): this {
    if (
      !prefix.startsWith('/') ||
      prefix === '/' ||
      /[{}:? #]/.test(prefix) ||
      this.mounts.some((mount) => mount.prefix === prefix.replace(/\/$/, '')) ||
      app === this
    )
      throw new Error('Invalid or duplicate mount prefix');
    const visit = (candidate: LenJS, seen = new Set<LenJS>()): boolean => {
      if (candidate === this) return true;
      if (seen.has(candidate)) return false;
      seen.add(candidate);
      return candidate.mounts.some((mount) => visit(mount.app, seen));
    };
    if (visit(app)) throw new Error('Application mount cycle');
    this.mounts.push({ prefix: prefix.replace(/\/$/, ''), app });
    this.mounts.sort((a, b) => b.prefix.length - a.prefix.length);
    return this;
  }
  get mountedApplications(): readonly { prefix: string; app: LenJS }[] {
    return [...this.mounts];
  }
  get projectName(): string {
    return this.config.projectName ?? this.config.title ?? 'app';
  }
  onStartup(callback: () => unknown | Promise<unknown>): this {
    if (this.started) throw new Error('Application startup has already begun');
    this.startupCallbacks.push(callback);
    return this;
  }
  onShutdown(callback: () => unknown | Promise<unknown>): this {
    this.shutdownCallbacks.push(callback);
    return this;
  }
  startup(): Promise<void> {
    return (this.started ??= (async () => {
      for (const mount of this.mounts) await mount.app.startup();
      await this.bootstrapAdmin();
      for (const callback of this.startupCallbacks) await callback();
    })());
  }
  async drainBackground(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending]);
  }
  shutdown(): Promise<void> {
    return (this.stopped ??= (async () => {
      await this.drainBackground();
      for (const mount of this.mounts) await mount.app.shutdown();
      for (const callback of [...this.shutdownCallbacks].reverse())
        await callback();
      if (this.storePromise) await this.storePromise;
      if (this.databasePromise) await (await this.databasePromise).close();
      if (this.redisPromise) await (await this.redisPromise).close();
    })());
  }
  async close(): Promise<void> {
    await Promise.all([...this.socketClosers.values()].map((close) => close()));
    await Promise.all(
      [...this.servers].map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
    );
    await this.shutdown();
  }
  get docsUrl(): string | null {
    return this.config.docs === false || this.config.openapiUrl === null
      ? null
      : this.config.docsUrl === undefined
        ? '/docs'
        : this.config.docsUrl;
  }
  get openapiUrl(): string | null {
    return this.config.docs === false
      ? null
      : this.config.openapiUrl === undefined
        ? '/openapi.json'
        : this.config.openapiUrl;
  }
  get redocUrl(): string | null {
    return this.config.docs === false || this.config.openapiUrl === null
      ? null
      : this.config.redocUrl === undefined
        ? '/redoc'
        : this.config.redocUrl;
  }
  openapi(basePath = ''): OpenAPIDocument {
    const doc = generateOpenAPI(
      this.routes.filter((route) => route.options.includeInSchema !== false),
      {
        title: this.config.title ?? 'LenJS API',
        version: this.config.version ?? '0.1.0',
        ...(this.config.description !== undefined
          ? { description: this.config.description }
          : {}),
      },
    );
    if (basePath) doc.servers = [{ url: basePath }];
    return doc;
  }
  private documentation(
    request: Request,
    path: string,
    basePath: string,
  ): Response | undefined {
    const normalized = path.replace(/\/$/, '');
    const isDocs = this.docsUrl !== null && normalized === this.docsUrl;
    const isRedoc = this.redocUrl !== null && normalized === this.redocUrl;
    const isSpec = this.openapiUrl !== null && normalized === this.openapiUrl;
    const assetBase = this.docsUrl ?? this.redocUrl;
    const prefix = `${assetBase}/assets/`;
    const asset =
      assetBase && path.startsWith(prefix)
        ? swaggerAsset(path.slice(prefix.length), {
            basePath,
            docsUrl: assetBase!,
            openapiUrl: this.openapiUrl ?? '/openapi.json',
          })
        : undefined;
    if (!isDocs && !isRedoc && !isSpec && !asset) return undefined;
    if (!['GET', 'HEAD'].includes(request.method))
      return new Response(JSON.stringify({ error: 'Method not allowed' }), {
        status: 405,
        headers: { 'content-type': 'application/json', allow: 'GET, HEAD' },
      });
    if (isDocs)
      return new Response(
        swaggerHTML(this.config.title ?? 'LenJS API', {
          basePath,
          docsUrl: this.docsUrl!,
          openapiUrl: this.openapiUrl ?? '/openapi.json',
        }),
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          },
        },
      );
    if (isRedoc)
      return new Response(
        redocHTML(this.config.title ?? 'LenJS API', {
          basePath,
          docsUrl: assetBase ?? '/docs',
          openapiUrl: this.openapiUrl ?? '/openapi.json',
        }),
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          },
        },
      );
    if (isSpec)
      return new Response(JSON.stringify(this.openapi(basePath)), {
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        },
      });
    return new Response(asset!.body, {
      headers: {
        'content-type': asset!.type,
        'cache-control': 'public, max-age=3600',
      },
    });
  }
  private async readBody(request: Request): Promise<Uint8Array> {
    const reader = request.body?.getReader();
    if (!reader) return new Uint8Array();
    const chunks: Uint8Array[] = [];
    let size = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout =
      this.bodyTimeout === null
        ? undefined
        : new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new HttpError(408, 'Request body timed out'));
              void reader.cancel().catch(() => {});
            }, this.bodyTimeout!);
          });
    try {
      while (true) {
        const { value, done } = await (timeout
          ? Promise.race([reader.read(), timeout])
          : reader.read());
        if (done) break;
        size += value.length;
        if (this.maxBodySize !== null && size > this.maxBodySize) {
          void reader.cancel().catch(() => {});
          throw new HttpError(413, 'Request body limit exceeded');
        }
        chunks.push(value);
      }
    } finally {
      if (timer) clearTimeout(timer);
      reader.releaseLock();
    }
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  }
  private async quota(
    context: RequestContext,
    route: Pick<Route, 'path' | 'options'> | undefined,
    scope: 'ip' | 'anonymous' | 'authenticated',
  ): Promise<void> {
    const policy = route?.options.throttle ?? this.config.throttle;
    const rate = policy?.[scope];
    if (!rate) return;
    let identity = context.clientIP;
    if (scope === 'authenticated') {
      if (!context.user) return;
      const user = context.user as {
        id?: unknown;
        sub?: unknown;
        username?: unknown;
      };
      const key =
        typeof context.user === 'string' || typeof context.user === 'number'
          ? context.user
          : (user.id ?? user.sub ?? user.username);
      if (typeof key !== 'string' && typeof key !== 'number')
        throw new Error(
          'Authenticated throttles require an id, sub or username',
        );
      identity = String(key);
    }
    const { limit, seconds } = parseRate(rate);
    const bucket =
      route?.options.throttle === this.config.throttle
        ? 'app'
        : (route?.path ?? 'app');
    const result = await this.securityStore.consume(
      `${bucket}:${scope}:${identity}`,
      limit,
      seconds,
    );
    context.state.rateLimit = limit;
    context.state.rateRemaining = result.remaining;
    if (!result.allowed)
      throw new HttpError(429, 'Too many requests', {
        'retry-after': String(result.retryAfter),
        'x-ratelimit-limit': String(limit),
        'x-ratelimit-remaining': '0',
      });
  }
  private async dispatch(
    context: RequestContext,
    meta: HandleOptions,
  ): Promise<Response> {
    const request = context.request,
      path = new URL(request.url).pathname;
    const documentation = this.documentation(
      request,
      path,
      meta.basePath ?? '',
    );
    if (documentation) return documentation;
    const mount = this.mounts.find(
      (mount) => path === mount.prefix || path.startsWith(`${mount.prefix}/`),
    );
    if (mount) {
      context.rawBody = await this.readBody(request.clone());
      if (this.config.auth) {
        context.user = await this.config.auth(context);
        if (!context.user) throw new HttpError(401, 'Authentication required');
      }
      const url = new URL(request.url);
      url.pathname = path.slice(mount.prefix.length) || '/';
      const childRequest = new Request(url, {
        method: request.method,
        headers: request.headers,
        ...(!['GET', 'HEAD'].includes(request.method) && context.rawBody.length
          ? { body: new Uint8Array(context.rawBody) }
          : {}),
      });
      return mount.app.handle(childRequest, {
        clientIP: context.clientIP,
        basePath: `${meta.basePath ?? ''}${mount.prefix}`,
      });
    }
    const candidates = this.routes.filter((route) => route.pattern.test(path));
    const route =
      candidates.find((candidate) => candidate.method === request.method) ??
      (request.method === 'HEAD'
        ? candidates.find((candidate) => candidate.method === 'GET')
        : undefined);
    if (!route) {
      if (candidates.length)
        return new Response(JSON.stringify({ error: 'Method not allowed' }), {
          status: 405,
          headers: {
            'content-type': 'application/json',
            allow: [
              ...new Set(
                candidates.flatMap((candidate) =>
                  candidate.method === 'GET'
                    ? ['GET', 'HEAD']
                    : [candidate.method],
                ),
              ),
            ].join(', '),
          },
        });
      throw new HttpError(404, 'Route not found');
    }
    const match = route.pattern.exec(path)!;
    try {
      context.params = Object.fromEntries(
        route.keys.map((key, index) => [
          key,
          decodeURIComponent(match[index + 1]!),
        ]),
      );
    } catch {
      throw new HttpError(400, 'Invalid path encoding');
    }
    const entries = [...new URL(request.url).searchParams];
    if (new Set(entries.map(([key]) => key)).size !== entries.length)
      throw new HttpError(400, 'Duplicate query parameters');
    context.query = Object.fromEntries(entries);
    if (route.options.params)
      context.params = await route.options.params.parseAsync(context.params);
    if (route.options.query)
      context.query = await route.options.query.parseAsync(context.query);
    await this.quota(context, route, 'ip');
    await this.quota(context, route, 'anonymous');
    context.rawBody = await this.readBody(request.clone());
    const resolve = dependencyResolver(context);
    if (route.options.auth) {
      context.user = await resolve(route.options.auth);
      if (
        context.user === undefined ||
        context.user === null ||
        context.user === false
      )
        throw new HttpError(401, 'Authentication required');
    }
    await this.quota(context, route, 'authenticated');
    if (route.options.apiFlag) {
      const result = await this.securityStore.consume(
        `cooldown:${route.method}:${route.path}:${context.clientIP}`,
        1,
        route.options.coolTime ?? 300,
      );
      if (!result.allowed)
        throw new HttpError(429, 'Route cooldown active', {
          'retry-after': String(result.retryAfter),
        });
    }
    const contentType = request.headers
      .get('content-type')
      ?.split(';')[0]
      ?.trim()
      .toLowerCase();
    if (route.options.body && contentType !== 'application/json')
      throw new HttpError(415, 'Use Content-Type: application/json');
    if (
      contentType === 'application/json' &&
      (context.rawBody.length || route.options.body)
    ) {
      try {
        context.body = JSON.parse(new TextDecoder().decode(context.rawBody));
      } catch {
        throw new HttpError(400, 'Invalid JSON body');
      }
    } else if (contentType === 'application/x-www-form-urlencoded')
      context.body = Object.fromEntries(
        new URLSearchParams(new TextDecoder().decode(context.rawBody)),
      );
    else if (contentType?.startsWith('multipart/')) {
      let form: FormData;
      try {
        form = await new Response(new Uint8Array(context.rawBody), {
          headers: { 'content-type': request.headers.get('content-type')! },
        }).formData();
      } catch {
        throw new HttpError(400, 'Invalid multipart body');
      }
      const fields: [string, string][] = [];
      let count = 0;
      for (const [key, value] of form) {
        if (++count > 100) throw new HttpError(413, 'Too many form fields');
        if (typeof value === 'string') fields.push([key, value]);
        else {
          const files = Object.hasOwn(context.files, key)
            ? context.files[key]!
            : [];
          files.push(new UploadFile(value));
          Object.defineProperty(context.files, key, {
            value: files,
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
      context.body = Object.fromEntries(fields);
    }
    if (route.options.body)
      context.body = await route.options.body.parseAsync(context.body);
    for (const [key, dependency] of Object.entries(
      route.options.dependencies ?? {},
    ))
      Object.defineProperty(context.dependencies, key, {
        value: await resolve(dependency),
        enumerable: true,
      });
    return runMiddleware(route.options.middleware ?? [], context, async () => {
      const value = await route.handler(context);
      let response: Response;
      if (value instanceof Response) response = value;
      else if ([204, 205, 304].includes(route.options.status ?? 200))
        response = new Response(null, { status: route.options.status ?? 200 });
      else response = json(value ?? null, route.options.status ?? 200);
      if (
        route.options.response &&
        response.status >= 200 &&
        response.status < 300 &&
        ![204, 205].includes(response.status)
      ) {
        try {
          const output = await route.options.response.parseAsync(
            value instanceof Response ? await response.clone().json() : value,
          );
          response = new Response(
            JSON.stringify(output, (_key, item) =>
              typeof item === 'bigint' ? item.toString() : item,
            ),
            { status: response.status, headers: response.headers },
          );
          response.headers.set('content-type', 'application/json');
          response.headers.delete('content-length');
        } catch (error) {
          throw new Error('Response validation failed', { cause: error });
        }
      }
      return response;
    });
  }
  private async errorResponse(
    error: unknown,
    request: Request,
  ): Promise<Response> {
    if (error instanceof ValidationError)
      return json({ error: 'Validation failed', issues: error.issues }, 422);
    if (error instanceof HttpError)
      return new Response(JSON.stringify({ error: error.message }), {
        status: error.status,
        headers: {
          'content-type': 'application/json',
          ...Object.fromEntries(new Headers(error.headers)),
        },
      });
    try {
      const custom = await this.config.onError?.(error, request);
      if (custom) return custom;
      (this.config.logger ?? console.error)(error);
    } catch {
      /* Do not expose callback errors. */
    }
    return json({ error: 'Internal server error' }, 500);
  }
  handle = async (
    request: Request,
    meta: HandleOptions = {},
  ): Promise<Response> => {
    const context: RequestContext = {
      request,
      params: {},
      query: {},
      body: undefined,
      rawBody: new Uint8Array(),
      cookies: parseCookies(request.headers.get('cookie')),
      files: {},
      user: undefined,
      dependencies: {},
      state: {},
      clientIP: meta.clientIP ?? 'unknown',
      background: new BackgroundTasks(),
    };
    let response: Response;
    try {
      await this.startup();
      response = await runMiddleware(
        this.middleware,
        context,
        () => this.dispatch(context, meta),
        (error) => this.errorResponse(error, request),
      );
    } catch (error) {
      response = await this.errorResponse(error, request);
    }
    if (
      context.state.rateLimit !== undefined &&
      !response.headers.has('x-ratelimit-limit')
    ) {
      response.headers.set(
        'x-ratelimit-limit',
        String(context.state.rateLimit),
      );
      response.headers.set(
        'x-ratelimit-remaining',
        String(context.state.rateRemaining),
      );
    }
    const task = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => context.background.run(this.config.logger ?? console.error))
      .finally(() => this.pending.delete(task));
    this.pending.add(task);
    return request.method === 'HEAD'
      ? new Response(null, {
          status: response.status,
          headers: response.headers,
        })
      : response;
  };
  file(path: string, options: { inline?: boolean } = {}): Promise<Response> {
    return fileResponse(this.config.mediaRoot ?? 'media', path, options);
  }
  privateFile(
    path: string,
    options: { inline?: boolean } = {},
  ): Promise<Response> {
    return fileResponse(this.config.privateMediaRoot ?? 'private_media', path, {
      ...options,
      private: true,
    });
  }
  listen(
    port = this.config.port ?? DEFAULT_PORT,
    host = this.config.host || '127.0.0.1',
    callback?: () => void,
  ): Server {
    if (!Number.isInteger(port) || port < 0 || port > 65535)
      throw new RangeError('Invalid port');
    const server = createServer(async (incoming, outgoing) => {
      try {
        const method = incoming.method ?? 'GET';
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers))
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        const init: RequestInit & { duplex?: 'half' } = { method, headers };
        if (!['GET', 'HEAD'].includes(method)) {
          init.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
          init.duplex = 'half';
        }
        const request = new Request(
          new URL(
            incoming.url ?? '/',
            `http://${incoming.headers.host ?? 'localhost'}`,
          ),
          init,
        );
        const response = await this.handle(request, {
          clientIP: incoming.socket.remoteAddress ?? 'unknown',
        });
        const responseHeaders: Record<string, string | string[]> =
          Object.fromEntries(response.headers);
        const cookies = response.headers.getSetCookie();
        if (cookies.length) responseHeaders['set-cookie'] = cookies;
        if ([408, 413].includes(response.status))
          responseHeaders.connection = 'close';
        outgoing.writeHead(response.status, responseHeaders);
        if (response.body)
          await pipeline(
            Readable.fromWeb(
              response.body as import('node:stream/web').ReadableStream,
            ),
            outgoing,
          );
        else outgoing.end();
      } catch {
        if (!outgoing.headersSent)
          outgoing.writeHead(500, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ error: 'Internal server error' }));
      }
    });
    const socketRoutes: SocketRoute[] = [],
      socketOwners = new Map<SocketRoute, { owner: LenJS; parents: LenJS[] }>();
    const collectSockets = (owner: LenJS, prefix: string, parents: LenJS[]) => {
      for (const original of owner.socketRoutes) {
        const route = { ...original, ...compile(prefix + original.path) };
        socketRoutes.push(route);
        socketOwners.set(route, { owner, parents });
      }
      for (const mount of owner.mounts)
        collectSockets(mount.app, prefix + mount.prefix, [...parents, owner]);
    };
    collectSockets(this, '', []);
    if (socketRoutes.length)
      this.socketClosers.set(
        server,
        attachWebSockets(
          server,
          socketRoutes,
          async (route, request, ip) => {
            await this.startup();
            const match = route.pattern.exec(new URL(request.url).pathname)!;
            const context: RequestContext = {
              request,
              params: Object.fromEntries(
                route.keys.map((key, index) => [
                  key,
                  decodeURIComponent(match[index + 1]!),
                ]),
              ),
              query: Object.fromEntries(new URL(request.url).searchParams),
              body: undefined,
              rawBody: new Uint8Array(),
              cookies: parseCookies(request.headers.get('cookie')),
              files: {},
              user: undefined,
              dependencies: {},
              state: {},
              clientIP: ip,
              background: new BackgroundTasks(),
            };
            const { owner, parents } = socketOwners.get(route)!;
            for (const parent of parents) {
              await parent.quota(context, undefined, 'ip');
              if (parent.config.auth) {
                context.user = await parent.config.auth(context);
                if (!context.user)
                  throw new HttpError(401, 'Authentication required');
              }
            }
            await owner.quota(context, route, 'ip');
            await owner.quota(context, route, 'anonymous');
            if (route.options.auth) {
              context.user = await route.options.auth(context);
              if (!context.user)
                throw new HttpError(401, 'Authentication required');
            }
            await owner.quota(context, route, 'authenticated');
            return context;
          },
          this.config.logger ?? console.error,
        ),
      );
    server.requestTimeout = this.bodyTimeout ?? 0;
    server.headersTimeout = this.bodyTimeout ?? 60000;
    this.servers.add(server);
    server.once('close', () => {
      this.servers.delete(server);
      const sockets = this.socketClosers.get(server);
      this.socketClosers.delete(server);
      if (sockets) void sockets();
      if (!this.servers.size)
        void this.shutdown().catch(this.config.logger ?? console.error);
    });
    void this.startup()
      .then(() => server.listen(port, host, callback))
      .catch((error) => server.emit('error', error));
    return server;
  }
}
export interface RouterOptions {
  prefix?: string;
  tagName?: string;
  auth?: Authenticator | null;
  throttle?: Throttle;
}
export class Router extends LenJS {
  constructor(options: RouterOptions = {}) {
    super({
      loadSettings: false,
      docs: false,
      ...(options.auth !== undefined ? { auth: options.auth } : {}),
      ...(options.throttle !== undefined ? { throttle: options.throttle } : {}),
    });
    this.routePrefix = options.prefix ?? '';
    if (options.tagName !== undefined) this.defaultTag = options.tagName;
  }
}
