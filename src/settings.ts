import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
export const DEFAULT_PORT = 3009;

export interface ProjectSettings {
  websocketAllowedOrigins?: string[];
  databaseType?: 'sqlite' | 'postgresql' | 'mysql' | 'mongodb';
  mongoDatabase?: string;
  authentication?:
    'jwt' | 'api_key' | 'basic_login' | 'session' | 'opaque_bearer';
  secretKey?: string;
  tokenIssuer?: string;
  tokenAudience?: string;
  tokenLifetime?: number;
  cacheBackend?: 'memory' | 'database' | 'redis';
  securityStorage?: 'memory' | 'database' | 'redis';
  redisUrl?: string;
  adminEnabled?: boolean;
  adminMonitoringEnabled?: boolean;
  adminUrl?: string;
  projectName?: string;
  title?: string;
  version?: string;
  description?: string;
  host?: string;
  port?: number;
  docs?: boolean;
  maxBodySize?: number | null;
  bodyTimeout?: number | null;
  docsUrl?: string | null;
  openapiUrl?: string | null;
  redocUrl?: string | null;
  databaseUrl?: string;
  mediaRoot?: string;
  privateMediaRoot?: string;
}
export function loadSettings(
  path = resolve('lenjs.config.json'),
): ProjectSettings {
  let value: ProjectSettings = {};
  if (existsSync(path)) {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('lenjs.config.json must contain an object');
    value = parsed as ProjectSettings;
  }
  if (process.env.LENJS_HOST !== undefined) value.host = process.env.LENJS_HOST;
  if (process.env.LENJS_PORT !== undefined)
    value.port = Number(process.env.LENJS_PORT);
  if (process.env.LENJS_DATABASE_URL !== undefined)
    value.databaseUrl = process.env.LENJS_DATABASE_URL;
  if (process.env.LENJS_SECRET_KEY !== undefined)
    value.secretKey = process.env.LENJS_SECRET_KEY;
  if (process.env.LENJS_REDIS_URL !== undefined)
    value.redisUrl = process.env.LENJS_REDIS_URL;
  return value;
}
