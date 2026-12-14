import { randomUUID } from 'node:crypto';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { HttpError } from './errors.js';
import type { Middleware } from './context.js';
import type { Authenticator } from './security.js';
function vary(response: Response, name: string) {
  const names = new Set(
    (response.headers.get('vary') ?? '')
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );
  names.add(name);
  response.headers.set('vary', [...names].join(', '));
}
export function RequestIDMiddleware(): Middleware {
  return async (context, next) => {
    const incoming = context.request.headers.get('x-request-id');
    const id =
      incoming && /^[A-Za-z0-9._-]{1,128}$/.test(incoming)
        ? incoming
        : randomUUID();
    context.state.requestId = id;
    const response = await next();
    response.headers.set('x-request-id', id);
    return response;
  };
}
export function TimingMiddleware(): Middleware {
  return async (_context, next) => {
    const start = performance.now();
    const response = await next();
    response.headers.set(
      'x-process-time-ms',
      (performance.now() - start).toFixed(3),
    );
    return response;
  };
}
export interface CORSOptions {
  allowOrigins: string[];
  allowMethods?: string[];
  allowHeaders?: string[];
  exposeHeaders?: string[];
  allowCredentials?: boolean;
  maxAge?: number;
}
export function CORSMiddleware(options: CORSOptions): Middleware {
  if (options.allowCredentials && options.allowOrigins.includes('*'))
    throw new Error('Credentialed CORS requires explicit origins');
  const methods = options.allowMethods ?? [
    'GET',
    'POST',
    'PUT',
    'PATCH',
    'DELETE',
    'OPTIONS',
  ];
  const headers = (
    options.allowHeaders ?? ['content-type', 'authorization']
  ).map((x) => x.toLowerCase());
  return async (context, next) => {
    const origin = context.request.headers.get('origin');
    const allowed =
      !!origin &&
      (options.allowOrigins.includes('*') ||
        options.allowOrigins.includes(origin));
    const preflight =
      context.request.method === 'OPTIONS' &&
      !!context.request.headers.get('access-control-request-method');
    if (
      preflight &&
      (!allowed ||
        !methods.includes(
          context.request.headers.get('access-control-request-method')!,
        ) ||
        (context.request.headers.get('access-control-request-headers') ?? '')
          .split(',')
          .filter(Boolean)
          .some((x) => !headers.includes(x.trim().toLowerCase())))
    )
      throw new HttpError(403, 'CORS preflight denied');
    const response = preflight
      ? new Response(null, { status: 204 })
      : await next();
    vary(response, 'Origin');
    if (allowed) {
      response.headers.set(
        'access-control-allow-origin',
        options.allowOrigins.includes('*') ? '*' : origin!,
      );
      if (options.allowCredentials)
        response.headers.set('access-control-allow-credentials', 'true');
      if (options.exposeHeaders?.length)
        response.headers.set(
          'access-control-expose-headers',
          options.exposeHeaders.join(', '),
        );
      if (preflight) {
        response.headers.set(
          'access-control-allow-methods',
          methods.join(', '),
        );
        response.headers.set(
          'access-control-allow-headers',
          headers.join(', '),
        );
        response.headers.set(
          'access-control-max-age',
          String(options.maxAge ?? 600),
        );
      }
    }
    return response;
  };
}
export function GZipMiddleware(
  options: { minimumSize?: number; level?: number } = {},
): Middleware {
  const minimum = options.minimumSize ?? 500,
    level = options.level ?? 6;
  if (
    !Number.isSafeInteger(minimum) ||
    minimum < 0 ||
    !Number.isInteger(level) ||
    level < 0 ||
    level > 9
  )
    throw new Error('Invalid gzip options');
  return async (context, next) => {
    const response = await next();
    const accepts = (context.request.headers.get('accept-encoding') ?? '')
      .split(',')
      .some((value) => {
        const [encoding, ...parameters] = value.trim().toLowerCase().split(';');
        const q = parameters
          .map((x) => x.trim())
          .find((x) => x.startsWith('q='));
        return encoding === 'gzip' && (!q || Number(q.slice(2)) > 0);
      });
    if (
      context.request.method === 'HEAD' ||
      [204, 205, 206, 304].includes(response.status) ||
      !response.body ||
      /text\/event-stream/i.test(response.headers.get('content-type') ?? '') ||
      response.headers.has('content-encoding') ||
      response.headers.has('content-range') ||
      /no-transform/i.test(response.headers.get('cache-control') ?? '') ||
      !/json|text\/|javascript|xml|svg/i.test(
        response.headers.get('content-type') ?? '',
      )
    )
      return response;
    vary(response, 'Accept-Encoding');
    if (!accepts) return response;
    const reader = response.body!.getReader(),
      chunks: Uint8Array[] = [];
    let size = 0,
      done = false;
    while (size < minimum) {
      const next = await reader.read();
      if (next.done) {
        done = true;
        break;
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
    if (done) {
      reader.releaseLock();
      return new Response(Buffer.concat(chunks), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    async function* input() {
      try {
        yield* chunks;
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          yield next.value;
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    const compressed = Readable.from(input()).compose(createGzip({ level }));
    const headers = new Headers(response.headers);
    headers.set('content-encoding', 'gzip');
    headers.delete('content-length');
    headers.delete('etag');
    return new Response(
      Readable.toWeb(compressed) as ReadableStream<Uint8Array>,
      { status: response.status, statusText: response.statusText, headers },
    );
  };
}
export function DocsAuthMiddleware(
  auth: Authenticator,
  paths = ['/docs', '/redoc', '/openapi.json'],
): Middleware {
  return async (context, next) => {
    const path = new URL(context.request.url).pathname;
    if (
      paths.some((prefix) => path === prefix || path.startsWith(`${prefix}/`))
    ) {
      const identity = await auth(context);
      if (identity === undefined || identity === null || identity === false)
        throw new HttpError(401, 'Authentication required');
      context.user = identity;
    }
    return next();
  };
}
