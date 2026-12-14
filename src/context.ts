import type { BackgroundTasks } from './services.js';
import type { UploadFile } from './files.js';
export interface RequestContext {
  request: Request;
  params: Record<string, unknown>;
  query: Record<string, unknown>;
  body: unknown;
  rawBody: Uint8Array;
  cookies: Record<string, string>;
  files: Record<string, UploadFile[]>;
  user: unknown;
  dependencies: Record<string, unknown>;
  state: Record<string, unknown>;
  clientIP: string;
  background: BackgroundTasks;
}
export type Resolver = <T>(
  dependency: Dependency<T> | DependencyFunction<T>,
) => Promise<T>;
export type DependencyFunction<T = unknown> = (
  context: RequestContext,
  resolve: Resolver,
) => T | Promise<T>;
export interface Dependency<T = unknown> {
  resolve: DependencyFunction<T>;
}
export function Depends<T>(resolve: DependencyFunction<T>): Dependency<T> {
  return { resolve };
}
export function dependencyResolver(context: RequestContext): Resolver {
  const cache = new Map<DependencyFunction, Promise<unknown>>();
  const resolveWith = <T>(
    dependency: Dependency<T> | DependencyFunction<T>,
    stack: Set<DependencyFunction>,
  ): Promise<T> => {
    const fn =
      typeof dependency === 'function' ? dependency : dependency.resolve;
    if (stack.has(fn)) return Promise.reject(new Error('Circular dependency'));
    if (!cache.has(fn)) {
      const nextStack = new Set(stack).add(fn);
      cache.set(
        fn,
        Promise.resolve().then(() =>
          fn(context, (next) => resolveWith(next, nextStack)),
        ),
      );
    }
    return cache.get(fn)! as Promise<T>;
  };
  return (dependency) => resolveWith(dependency, new Set());
}
export type Middleware = (
  context: RequestContext,
  next: () => Promise<Response>,
) => Response | Promise<Response>;
export async function runMiddleware(
  stack: readonly Middleware[],
  context: RequestContext,
  handler: () => Promise<Response>,
  onError?: (error: unknown) => Promise<Response>,
): Promise<Response> {
  let last = -1;
  const dispatch = async (index: number): Promise<Response> => {
    if (index <= last)
      throw new Error('Middleware next() called more than once');
    last = index;
    const middleware = stack[index];
    try {
      const response = await (middleware
        ? middleware(context, () => dispatch(index + 1))
        : handler());
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      if (onError) return onError(error);
      throw error;
    }
  };
  return dispatch(0);
}
