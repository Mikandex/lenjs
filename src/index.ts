import './runtime.js';
/** A small greeting retained for compatibility. */
export function hello(name = 'developer'): string {
  return `Welcome to LenJS, ${name}!`;
}

export { Field, Model, ValidationError, fields } from './models.js';
export type {
  Infer,
  InferFields,
  JSONSchema,
  ParseResult,
  ValidationIssue,
} from './models.js';

export { LenJS, Router, HttpError, json } from './app.js';
export type { Context, RouteOptions, AppOptions } from './app.js';

export type { OpenAPIDocument, OpenAPIOperation } from './openapi.js';

export { Depends } from './context.js';
export type {
  RequestContext,
  Middleware,
  Dependency,
  Resolver,
} from './context.js';
export {
  Cache,
  MemoryCacheBackend,
  MemorySecurityStore,
  BackgroundTasks,
} from './services.js';
export type { SecurityStore, CacheBackend, Throttle } from './services.js';
export {
  APIKeyAuth,
  BasicAuth,
  BearerAuth,
  JWTAuth,
  WebhookAuth,
  createToken,
  hashPassword,
  verifyPassword,
  makeAPIKey,
  hashAPIKey,
  requireRole,
  requirePermission,
  requireOwner,
} from './security.js';
export type { Authenticator, JWTOptions } from './security.js';
export { UploadFile, fileResponse, setCookie, deleteCookie } from './files.js';
export { loadSettings } from './settings.js';
export type { ProjectSettings } from './settings.js';

export {
  RequestIDMiddleware,
  TimingMiddleware,
  CORSMiddleware,
  GZipMiddleware,
  DocsAuthMiddleware,
} from './middleware.js';
export {
  HMACAuth,
  hmacRequestSignature,
  OpaqueTokens,
  SessionAuth,
  CSRFProtect,
} from './security.js';
export { OIDCAuth } from './oidc.js';
export {
  WebSocketConnection,
  WebSocketDisconnect,
  WebSocketService,
} from './websocket.js';
export type { WebSocketOptions } from './websocket.js';
export { preSave, postSave, preDelete, postDelete } from './signals.js';

export { OpenAI, Ollama, Faker, getLogger, logger } from './integrations.js';
