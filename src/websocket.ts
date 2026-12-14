import { WebSocketServer, WebSocket as NativeWebSocket } from 'ws';
import type { RawData } from 'ws';
import type { Server, IncomingMessage } from 'node:http';
import type { RequestContext } from './context.js';
import type { Authenticator } from './security.js';
import type { Throttle } from './services.js';
import { Router } from './app.js';
import { HttpError } from './errors.js';
export class WebSocketDisconnect extends Error {
  constructor(public readonly code = 1000) {
    super(`WebSocket disconnected (${code})`);
  }
}
export interface WebSocketOptions {
  auth?: Authenticator | null;
  allowedOrigins?: string[];
  maxMessageSize?: number;
  throttle?: Throttle;
}
export interface SocketRoute {
  pattern: RegExp;
  keys: string[];
  path: string;
  canonical: string;
  options: WebSocketOptions;
  handler: (
    socket: WebSocketConnection,
    context: RequestContext,
  ) => unknown | Promise<unknown>;
}
export class WebSocketConnection implements AsyncIterable<string | Uint8Array> {
  private readonly queue: { data: Buffer; binary: boolean }[] = [];
  private readonly waiters: {
    resolve: (value: { data: Buffer; binary: boolean }) => void;
    reject: (error: unknown) => void;
  }[] = [];
  private disconnected: WebSocketDisconnect | undefined;
  lastPong = Date.now();
  constructor(
    readonly native: NativeWebSocket,
    private readonly maxSize = 65536,
  ) {
    native.on('message', (data: RawData, binary: boolean) => {
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data as ArrayBuffer);
      if (bytes.length > maxSize) {
        this.close(1009, 'Message too large');
        return;
      }
      const pending = this.waiters.shift();
      if (pending) pending.resolve({ data: bytes, binary });
      else if (this.queue.length < 100)
        this.queue.push({ data: bytes, binary });
      else this.close(1013, 'Consumer is too slow');
    });
    native.on('pong', () => {
      this.lastPong = Date.now();
    });
    native.once('close', (code: number) => this.finish(code));
    native.once('error', () => this.finish(1011));
  }
  private finish(code: number) {
    this.disconnected = new WebSocketDisconnect(code);
    for (const waiter of this.waiters.splice(0))
      waiter.reject(this.disconnected);
  }
  async accept(): Promise<void> {
    /* Authorization and upgrade are completed before the handler runs. */
  }
  private receive(): Promise<{ data: Buffer; binary: boolean }> {
    const message = this.queue.shift();
    if (message) return Promise.resolve(message);
    if (this.disconnected) return Promise.reject(this.disconnected);
    return new Promise((resolve, reject) =>
      this.waiters.push({ resolve, reject }),
    );
  }
  async receiveText(): Promise<string> {
    const message = await this.receive();
    if (message.binary) throw new WebSocketDisconnect(1003);
    return message.data.toString('utf8');
  }
  async receiveBytes(): Promise<Uint8Array> {
    return new Uint8Array((await this.receive()).data);
  }
  async receiveJSON<T = unknown>(): Promise<T> {
    try {
      return JSON.parse(await this.receiveText()) as T;
    } catch (error) {
      if (error instanceof WebSocketDisconnect) throw error;
      this.close(1007, 'Invalid JSON');
      throw new WebSocketDisconnect(1007);
    }
  }
  private send(data: string | Uint8Array): Promise<void> {
    if (this.native.readyState !== NativeWebSocket.OPEN)
      return Promise.reject(new WebSocketDisconnect());
    if (
      Buffer.byteLength(data) > this.maxSize ||
      this.native.bufferedAmount > this.maxSize * 4
    ) {
      this.close(1013, 'Backpressure limit');
      return Promise.reject(new WebSocketDisconnect(1013));
    }
    return new Promise((resolve, reject) =>
      this.native.send(data, (error) => (error ? reject(error) : resolve())),
    );
  }
  sendText(value: string): Promise<void> {
    return this.send(value);
  }
  sendJSON(value: unknown): Promise<void> {
    return this.send(JSON.stringify(value));
  }
  sendBytes(value: Uint8Array): Promise<void> {
    return this.send(value);
  }
  close(code = 1000, reason = ''): void {
    let safe = reason;
    while (Buffer.byteLength(safe) > 123) safe = safe.slice(0, -1);
    if (this.native.readyState === NativeWebSocket.OPEN)
      this.native.close(code, safe);
  }
  async *[Symbol.asyncIterator](): AsyncIterator<string | Uint8Array> {
    try {
      while (true) {
        const message = await this.receive();
        yield message.binary
          ? new Uint8Array(message.data)
          : message.data.toString('utf8');
      }
    } catch (error) {
      if (!(error instanceof WebSocketDisconnect)) throw error;
    }
  }
}
export function attachWebSockets(
  server: Server,
  routes: readonly SocketRoute[],
  prepare: (
    route: SocketRoute,
    request: Request,
    ip: string,
  ) => Promise<RequestContext>,
  onError: (error: unknown) => void,
): () => Promise<void> {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: Math.max(
      65536,
      ...routes.map((route) => route.options.maxMessageSize ?? 65536),
    ),
    perMessageDeflate: false,
  });
  server.on('upgrade', (incoming: IncomingMessage, socket, head) => {
    void (async () => {
      try {
        const url = new URL(
          incoming.url ?? '/',
          'http://' + (incoming.headers.host ?? 'localhost'),
        );
        const route = routes.find((route) => route.pattern.test(url.pathname));
        if (!route) throw new HttpError(404, 'WebSocket route not found');
        const origin = incoming.headers.origin;
        if (!origin || !(route.options.allowedOrigins ?? []).includes(origin))
          throw new HttpError(403, 'WebSocket origin rejected');
        const headers = new Headers();
        for (const [key, value] of Object.entries(incoming.headers))
          if (value !== undefined)
            headers.set(key, Array.isArray(value) ? value.join(', ') : value);
        const context = await prepare(
          route,
          new Request(url, { headers }),
          incoming.socket.remoteAddress ?? 'unknown',
        );
        if (socket.destroyed) return;
        wss.handleUpgrade(incoming, socket, head, (native) => {
          const connection = new WebSocketConnection(
            native,
            route.options.maxMessageSize ?? 65536,
          );
          void Promise.resolve(route.handler(connection, context))
            .catch((error) => {
              if (!(error instanceof WebSocketDisconnect)) {
                try {
                  onError(error);
                } catch {}
                connection.close(1011, 'WebSocket handler failed');
              }
            })
            .finally(() => {
              connection.close();
            });
        });
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500)
          try {
            onError(error);
          } catch {}
        socket.end(
          `HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Unauthorized'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
      }
    })();
  });
  return async () => {
    for (const client of wss.clients)
      client.close(1001, 'Server shutting down');
    await new Promise<void>((resolve) => {
      const timeout = setTimeout(() => {
        for (const client of wss.clients) client.terminate();
        resolve();
      }, 1000);
      timeout.unref();
      wss.close(() => {
        clearTimeout(timeout);
        resolve();
      });
    });
  };
}
export type SocketServiceType =
  'chat' | 'video' | 'chat_video' | 'json' | 'message' | 'byte';
export class WebSocketService {
  private readonly rooms = new Map<string, Set<WebSocketConnection>>();
  constructor(
    private readonly options: {
      path?: string;
      type?: SocketServiceType;
      auth?: Authenticator | null;
      allowedOrigins: string[];
      maxMessageSize?: number;
      maxConnections?: number;
      maxTotalConnections?: number;
      heartbeatSeconds?: number;
    },
  ) {}
  router(): Router {
    const router = new Router();
    router.websocket(
      this.options.path ?? '/ws/:roomId',
      { ...this.options, allowedOrigins: this.options.allowedOrigins },
      async (socket, request) => {
        const room = String(
          request.params.roomId ??
            request.params.room_id ??
            request.query.room ??
            'default',
        );
        const clients = this.rooms.get(room) ?? new Set<WebSocketConnection>();
        const total = [...this.rooms.values()].reduce(
          (count, room) => count + room.size,
          0,
        );
        if (
          clients.size >= (this.options.maxConnections ?? 100) ||
          total >= (this.options.maxTotalConnections ?? 100)
        ) {
          socket.close(1013, 'Connection limit');
          return;
        }
        clients.add(socket);
        this.rooms.set(room, clients);
        const heartbeat = this.options.heartbeatSeconds ?? 30;
        const timer =
          heartbeat > 0
            ? setInterval(() => {
                if (Date.now() - socket.lastPong > heartbeat * 2000)
                  socket.close(1001, 'Heartbeat timeout');
                else if (socket.native.readyState === NativeWebSocket.OPEN)
                  socket.native.ping();
              }, heartbeat * 1000)
            : undefined;
        timer?.unref();
        try {
          for await (const message of socket) {
            const type = this.options.type ?? 'chat';
            if (type === 'message') {
              if (typeof message !== 'string')
                throw new WebSocketDisconnect(1003);
              await this.send(room, message);
            } else if (type === 'byte') {
              if (typeof message === 'string')
                throw new WebSocketDisconnect(1003);
              await this.send(room, message);
            } else {
              if (typeof message !== 'string')
                throw new WebSocketDisconnect(1003);
              let value: unknown;
              try {
                value = JSON.parse(message);
              } catch {
                socket.close(1007, 'Invalid JSON');
                break;
              }
              if (type !== 'json') {
                const kind =
                  value && typeof value === 'object'
                    ? (value as Record<string, unknown>).type
                    : undefined;
                const allowed =
                  type === 'chat'
                    ? ['chat.message']
                    : type === 'video'
                      ? ['offer', 'answer', 'candidate']
                      : ['chat.message', 'offer', 'answer', 'candidate'];
                if (!allowed.includes(String(kind))) {
                  socket.close(1008, 'Unsupported message type');
                  break;
                }
              }
              await this.send(room, value);
            }
          }
        } finally {
          if (timer) clearInterval(timer);
          clients.delete(socket);
          if (!clients.size) this.rooms.delete(room);
        }
      },
    );
    return router;
  }
  async send(room: string, value: unknown): Promise<number> {
    let delivered = 0;
    for (const client of this.rooms.get(room) ?? []) {
      try {
        if ((this.options.type ?? 'chat') === 'byte')
          await client.sendBytes(value as Uint8Array);
        else if (this.options.type === 'message')
          await client.sendText(String(value));
        else await client.sendJSON(value);
        delivered++;
      } catch {
        client.close(1013, 'Delivery failed');
      }
    }
    return delivered;
  }
  disconnect(room: string): void {
    for (const client of this.rooms.get(room) ?? []) client.close();
    this.rooms.delete(room);
  }
}
