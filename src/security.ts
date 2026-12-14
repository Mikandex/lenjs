import {
  createHash,
  randomBytes,
  scrypt as scryptCallback,
  timingSafeEqual,
  createHmac,
} from 'node:crypto';
import { promisify } from 'node:util';
import { SignJWT, jwtVerify } from 'jose';
import type { RequestContext } from './context.js';
import { HttpError } from './errors.js';
export type Identity = unknown;
export type Authenticator = ((
  context: RequestContext,
) => Identity | Promise<Identity>) & {
  schemeName?: string;
  scheme?: Record<string, unknown>;
};
const unauthorized = (challenge = 'Bearer') =>
  new HttpError(401, 'Authentication required', {
    'www-authenticate': challenge,
  });
const bearer = (context: RequestContext) => {
  const value = /^Bearer\s+(\S+)$/i.exec(
    context.request.headers.get('authorization') ?? '',
  );
  if (!value) throw unauthorized();
  return value[1]!;
};
export function APIKeyAuth(options: {
  lookup: (
    digest: string,
    context: RequestContext,
  ) => Identity | Promise<Identity>;
  header?: string;
  name?: string;
}): Authenticator {
  const header = options.header ?? 'x-api-key';
  return Object.assign(
    async (context: RequestContext) => {
      const key = context.request.headers.get(header);
      if (!key || key.length > 4096) throw unauthorized('ApiKey');
      const identity = await options.lookup(hashAPIKey(key), context);
      if (!identity) throw unauthorized('ApiKey');
      return identity;
    },
    {
      schemeName: options.name ?? 'APIKey',
      scheme: { type: 'apiKey', in: 'header', name: header },
    },
  );
}
export function BasicAuth(
  verify: (
    username: string,
    password: string,
    context: RequestContext,
  ) => Identity | Promise<Identity>,
): Authenticator {
  return Object.assign(
    async (context: RequestContext) => {
      const match = /^Basic\s+([A-Za-z0-9+/]+={0,2})$/i.exec(
        context.request.headers.get('authorization') ?? '',
      );
      if (!match || match[1]!.length > 8192)
        throw unauthorized('Basic realm="LenJS", charset="UTF-8"');
      const data = Buffer.from(match[1]!, 'base64').toString('utf8'),
        index = data.indexOf(':');
      if (index < 1) throw unauthorized('Basic realm="LenJS"');
      const identity = await verify(
        data.slice(0, index),
        data.slice(index + 1),
        context,
      );
      if (!identity) throw unauthorized('Basic realm="LenJS"');
      return identity;
    },
    { schemeName: 'BasicAuth', scheme: { type: 'http', scheme: 'basic' } },
  );
}
export function BearerAuth(
  lookup: (
    token: string,
    context: RequestContext,
  ) => Identity | Promise<Identity>,
): Authenticator {
  return Object.assign(
    async (context: RequestContext) => {
      const identity = await lookup(bearer(context), context);
      if (!identity) throw unauthorized();
      return identity;
    },
    { schemeName: 'BearerAuth', scheme: { type: 'http', scheme: 'bearer' } },
  );
}
export interface JWTOptions {
  secret: string;
  issuer: string;
  audience: string;
}
function jwtKey(options: JWTOptions): Uint8Array {
  if (
    Buffer.byteLength(options.secret) < 32 ||
    !options.issuer ||
    !options.audience
  )
    throw new Error(
      'JWT requires a secret of at least 32 bytes, issuer and audience',
    );
  return new TextEncoder().encode(options.secret);
}
export async function createToken(
  subject: string,
  options: JWTOptions & {
    expiresIn?: number;
    claims?: Record<string, unknown>;
  },
): Promise<string> {
  const key = jwtKey(options),
    duration = options.expiresIn ?? 3600;
  if (!subject || !Number.isSafeInteger(duration) || duration < 1)
    throw new Error('Invalid token subject or lifetime');
  return new SignJWT(options.claims ?? {})
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(subject)
    .setIssuer(options.issuer)
    .setAudience(options.audience)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + duration)
    .sign(key);
}
export function JWTAuth(options: JWTOptions): Authenticator {
  const key = jwtKey(options);
  return Object.assign(
    async (context: RequestContext) => {
      const token = bearer(context);
      try {
        const { payload } = await jwtVerify(token, key, {
          algorithms: ['HS256'],
          issuer: options.issuer,
          audience: options.audience,
          requiredClaims: ['sub', 'iat', 'exp'],
        });
        return payload;
      } catch {
        throw unauthorized();
      }
    },
    {
      schemeName: 'JWTAuth',
      scheme: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
  );
}
export function requireRole(
  role: string,
): (context: RequestContext) => unknown {
  return (context) => {
    const user = context.user as { roles?: unknown } | null;
    if (!Array.isArray(user?.roles) || !user.roles.includes(role))
      throw new HttpError(403, 'Permission denied');
    return context.user;
  };
}
export function requirePermission(
  permission: string,
): (context: RequestContext) => unknown {
  return (context) => {
    const user = context.user as { permissions?: unknown } | null;
    if (
      !Array.isArray(user?.permissions) ||
      !user.permissions.includes(permission)
    )
      throw new HttpError(403, 'Permission denied');
    return context.user;
  };
}
export function requireOwner(ownerId: unknown, identity: unknown): void {
  if (typeof ownerId !== 'string' && typeof ownerId !== 'number')
    throw new HttpError(403, 'Permission denied');
  if (
    identity === undefined ||
    identity === null ||
    String(ownerId) !== String(identity)
  )
    throw new HttpError(403, 'Permission denied');
}
export function makeAPIKey(): string {
  return randomBytes(32).toString('base64url');
}
export function hashAPIKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}
const scrypt = promisify(scryptCallback);
export async function hashPassword(password: string): Promise<string> {
  if (
    typeof password !== 'string' ||
    password.length < 1 ||
    Buffer.byteLength(password) > 4096
  )
    throw new Error('Invalid password length');
  const salt = randomBytes(16).toString('hex');
  const hash = (await scrypt(password, salt, 64)) as Buffer;
  return `lenjs$scrypt$${salt}$${hash.toString('hex')}`;
}
export async function verifyPassword(
  password: string,
  encoded: string,
): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    Buffer.byteLength(password) > 4096 ||
    !/^lenjs\$scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/.test(encoded)
  )
    return false;
  const parts = encoded.split('$');
  const actual = (await scrypt(password, parts[2]!, 64)) as Buffer;
  return timingSafeEqual(actual, Buffer.from(parts[3]!, 'hex'));
}
export function WebhookAuth(options: {
  secret: string;
  header?: string;
  prefix?: string;
}): Authenticator {
  if (Buffer.byteLength(options.secret) < 16)
    throw new Error('Webhook secret must be at least 16 bytes');
  const header = options.header ?? 'x-signature';
  return Object.assign(
    (context: RequestContext) => {
      const signature = context.request.headers.get(header) ?? '',
        prefix = options.prefix ?? 'sha256=';
      if (!signature.startsWith(prefix)) throw unauthorized('HMAC');
      const digest = signature.slice(prefix.length);
      const expected = createHmac('sha256', options.secret)
        .update(context.rawBody)
        .digest();
      if (
        !/^[0-9a-f]{64}$/i.test(digest) ||
        !timingSafeEqual(expected, Buffer.from(digest, 'hex'))
      )
        throw unauthorized('HMAC');
      return { verified: true };
    },
    {
      schemeName: 'WebhookSignature',
      scheme: { type: 'apiKey', in: 'header', name: header },
    },
  );
}

export function hmacRequestSignature(
  secret: string,
  options: {
    timestamp: string;
    nonce: string;
    method: string;
    path: string;
    body?: Uint8Array | string;
  },
): string {
  const digest = createHash('sha256')
    .update(options.body ?? '')
    .digest('hex');
  return createHmac('sha256', secret)
    .update(
      `${options.timestamp}\n${options.method.toUpperCase()}\n${options.path}\n${digest}\n${options.nonce}`,
    )
    .digest('hex');
}
export function HMACAuth(options: {
  secret: string;
  store: import('./services.js').SecurityStore;
  header?: string;
  tolerance?: number;
}): Authenticator {
  if (Buffer.byteLength(options.secret) < 32)
    throw new Error('HMAC secret requires at least 32 bytes');
  const header = options.header ?? 'x-lenjs-signature',
    tolerance = options.tolerance ?? 300;
  if (!Number.isSafeInteger(tolerance) || tolerance < 1 || tolerance > 86400)
    throw new Error('Invalid HMAC tolerance');
  return Object.assign(
    async (context: RequestContext) => {
      const timestamp =
        context.request.headers.get('x-lenjs-timestamp') ??
        context.request.headers.get('x-lenapi-timestamp') ??
        '';
      const nonce =
        context.request.headers.get('x-lenjs-nonce') ??
        context.request.headers.get('x-lenapi-nonce') ??
        '';
      const signature = context.request.headers.get(header) ?? '';
      if (
        !/^\d{1,12}$/.test(timestamp) ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(nonce) ||
        !/^[0-9a-f]{64}$/i.test(signature) ||
        Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance
      )
        throw unauthorized('HMAC');
      const url = new URL(context.request.url),
        expected = hmacRequestSignature(options.secret, {
          timestamp,
          nonce,
          method: context.request.method,
          path: url.pathname + url.search,
          body: context.rawBody,
        });
      if (
        !timingSafeEqual(
          Buffer.from(expected, 'hex'),
          Buffer.from(signature, 'hex'),
        )
      )
        throw unauthorized('HMAC');
      const replay = await options.store.consume(
        `hmac:${hashAPIKey(options.secret)}:${nonce}`,
        1,
        tolerance * 2 + 1,
      );
      if (!replay.allowed) throw unauthorized('HMAC');
      return { verified: true, id: hashAPIKey(options.secret).slice(0, 16) };
    },
    {
      schemeName: 'HMACAuth',
      scheme: { type: 'apiKey', in: 'header', name: header },
    },
  );
}
export class OpaqueTokens {
  constructor(
    private readonly store: import('./services.js').SecurityStore,
    private readonly prefix = 'opaque',
  ) {}
  async issue(identity: unknown, ttl = 3600): Promise<string> {
    if (!Number.isSafeInteger(ttl) || ttl < 1)
      throw new Error('Invalid token lifetime');
    const token = makeAPIKey();
    const value = JSON.stringify(identity);
    if (!value || identity === null || identity === false)
      throw new Error('Invalid token identity');
    await this.store.set(`${this.prefix}:${hashAPIKey(token)}`, value, ttl);
    return token;
  }
  async lookup(token: string): Promise<unknown> {
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) return undefined;
    const value = await this.store.get(`${this.prefix}:${hashAPIKey(token)}`);
    return value === undefined ? undefined : JSON.parse(value);
  }
  async revoke(token: string): Promise<boolean> {
    return this.store.delete(`${this.prefix}:${hashAPIKey(token)}`);
  }
  auth(): Authenticator {
    return BearerAuth((token) => this.lookup(token));
  }
}
export function SessionAuth(options: {
  store: import('./services.js').SecurityStore;
  cookieName?: string;
}): Authenticator {
  const cookieName = options.cookieName ?? 'session_id',
    tokens = new OpaqueTokens(options.store, 'session');
  return Object.assign(
    async (context: RequestContext) => {
      const token = context.cookies[cookieName];
      if (!token) throw unauthorized('Session');
      const identity = await tokens.lookup(token);
      if (!identity) throw unauthorized('Session');
      return identity;
    },
    {
      schemeName: 'SessionAuth',
      scheme: { type: 'apiKey', in: 'cookie', name: cookieName },
    },
  );
}
export function CSRFProtect(options: {
  secret: string;
  cookieName?: string;
  sessionCookie?: string;
  header?: string;
  allowedOrigins?: string[];
}): import('./context.js').Middleware & { issue: (session: string) => string } {
  if (Buffer.byteLength(options.secret) < 32)
    throw new Error('CSRF secret requires at least 32 bytes');
  const sign = (session: string, nonce: string) =>
    createHmac('sha256', options.secret)
      .update(session + '\n' + nonce)
      .digest('hex');
  const middleware: import('./context.js').Middleware = async (
    context,
    next,
  ) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(context.request.method))
      return next();
    const origin =
      context.request.headers.get('origin') ??
      (() => {
        try {
          return new URL(context.request.headers.get('referer') ?? '').origin;
        } catch {
          return '';
        }
      })();
    const allowed = options.allowedOrigins ?? [
      new URL(context.request.url).origin,
    ];
    if (!origin || !allowed.includes(origin))
      throw new HttpError(403, 'CSRF origin rejected');
    const cookie = context.cookies[options.cookieName ?? 'csrf_token'] ?? '',
      header =
        context.request.headers.get(options.header ?? 'x-csrf-token') ?? '';
    const parts = cookie.split('.'),
      session = context.cookies[options.sessionCookie ?? 'session_id'] ?? '';
    if (
      Buffer.byteLength(cookie) !== Buffer.byteLength(header) ||
      !cookie ||
      !timingSafeEqual(Buffer.from(cookie), Buffer.from(header)) ||
      !/^[A-Za-z0-9_-]{43}$/.test(parts[0] ?? '') ||
      !/^[0-9a-f]{64}$/.test(parts[1] ?? '') ||
      !timingSafeEqual(
        Buffer.from(sign(session, parts[0]!), 'hex'),
        Buffer.from(parts[1]!, 'hex'),
      )
    )
      throw new HttpError(403, 'CSRF token rejected');
    return next();
  };
  return Object.assign(middleware, {
    issue: (session: string) => {
      const nonce = makeAPIKey();
      return `${nonce}.${sign(session, nonce)}`;
    },
  });
}
