import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { RouteOptions } from './app.js';
import type { Model, JSONSchema } from './models.js';

type Schema = typeof Model;
export interface DocumentedRoute {
  method: string;
  path: string;
  keys: readonly string[];
  options: RouteOptions;
}
export interface OpenAPIOperation {
  operationId: string;
  summary?: string;
  description?: string;
  tags?: string[];
  parameters?: {
    name: string;
    in: 'path' | 'query';
    required: boolean;
    schema: JSONSchema;
  }[];
  requestBody?: {
    required: boolean;
    content: Record<string, { schema: JSONSchema }>;
  };
  security?: Record<string, string[]>[];
  responses: Record<
    string,
    { description: string; content?: Record<string, { schema: JSONSchema }> }
  >;
}
export interface OpenAPIDocument {
  openapi: '3.1.0';
  servers?: { url: string }[];
  info: { title: string; version: string; description?: string };
  paths: Record<string, Record<string, OpenAPIOperation>>;
  components: {
    schemas: Record<string, JSONSchema>;
    securitySchemes?: Record<string, Record<string, unknown>>;
  };
}
export function generateOpenAPI(
  routes: readonly DocumentedRoute[],
  info: OpenAPIDocument['info'],
): OpenAPIDocument {
  const schemas = new Map<string, JSONSchema>();
  const models = new Map<Schema, string>();
  const ref = (model: Schema): JSONSchema => {
    let key = models.get(model);
    if (!key) {
      const base = model.name.replace(/[^A-Za-z0-9._-]/g, '_') || 'Model';
      key = base;
      let suffix = 2;
      while (schemas.has(key)) key = `${base}_${suffix++}`;
      models.set(model, key);
      const schema = model.jsonSchema();
      const relocate = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) relocate(item);
        } else if (value && typeof value === 'object') {
          const record = value as Record<string, unknown>;
          if (
            typeof record.$ref === 'string' &&
            record.$ref.startsWith('#/$defs/')
          )
            record.$ref = `#/components/schemas/${key}/$defs/${record.$ref.slice('#/$defs/'.length)}`;
          for (const item of Object.values(record)) relocate(item);
        }
      };
      relocate(schema);
      schemas.set(key, schema);
    }
    return { $ref: `#/components/schemas/${key}` };
  };
  const securitySchemes: Record<string, Record<string, unknown>> = {};
  const paths = new Map<string, Record<string, OpenAPIOperation>>();
  for (const route of routes) {
    const options = route.options;
    const properties = (
      model: Schema | undefined,
    ): Record<string, JSONSchema> =>
      (model
        ? (ref(model), schemas.get(models.get(model)!)!.properties ?? {})
        : {}) as Record<string, JSONSchema>;
    const pathProperties = properties(options.params);
    const queryProperties = properties(options.query);
    const queryRequired = (options.query?.jsonSchema().required ??
      []) as string[];
    // Also register parameter models as reusable component schemas.
    if (options.params) ref(options.params);
    if (options.query) ref(options.query);
    const parameters: NonNullable<OpenAPIOperation['parameters']> = [
      ...route.keys.map((name) => ({
        name,
        in: 'path' as const,
        required: true,
        schema: pathProperties[name] ?? { type: 'string' },
      })),
      ...Object.entries(queryProperties).map(([name, schema]) => ({
        name,
        in: 'query' as const,
        required: queryRequired.includes(name),
        schema,
      })),
    ];
    const status = String(options.status ?? 200);
    const operation: OpenAPIOperation = {
      operationId:
        options.operationId ??
        `${route.method.toLowerCase()}_${Buffer.from(route.path).toString('hex')}`,
      responses: {
        [status]: [204, 205, 304].includes(Number(status))
          ? { description: 'Successful response' }
          : {
              description: 'Successful response',
              content: {
                'application/json': {
                  schema: options.response ? ref(options.response) : {},
                },
              },
            },
      },
    };
    if (options.auth === null) operation.security = [];
    if (options.auth?.scheme && options.auth.schemeName) {
      const base = options.auth.schemeName;
      let name = base,
        suffix = 2;
      while (
        Object.hasOwn(securitySchemes, name) &&
        JSON.stringify(securitySchemes[name]) !==
          JSON.stringify(options.auth.scheme)
      )
        name = `${base}_${suffix++}`;
      Object.defineProperty(securitySchemes, name, {
        value: { ...options.auth.scheme },
        enumerable: true,
        configurable: true,
      });
      operation.security = [{ [name]: [] }];
    }
    if (options.summary !== undefined) operation.summary = options.summary;
    if (options.description !== undefined)
      operation.description = options.description;
    operation.tags = options.tags
      ? [...options.tags]
      : [
          route.path
            .split('/')
            .find((segment) => segment && !segment.startsWith('{')) ??
            'General',
        ];
    if (parameters.length) operation.parameters = parameters;
    if (options.body)
      operation.requestBody = {
        required: true,
        content: { 'application/json': { schema: ref(options.body) } },
      };
    if (options.body || options.query || options.params)
      operation.responses['422'] = {
        description: 'Request validation failed',
        content: {
          'application/json': {
            schema: {
              type: 'object',
              required: ['error', 'issues'],
              properties: {
                error: { type: 'string' },
                issues: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['path', 'code', 'message'],
                    properties: {
                      path: {
                        type: 'array',
                        items: {
                          anyOf: [{ type: 'string' }, { type: 'integer' }],
                        },
                      },
                      code: { type: 'string' },
                      message: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      };
    if (options.body) {
      operation.responses['400'] = {
        description: 'Malformed JSON, query or path encoding',
      };
      operation.responses['413'] = {
        description: 'Request body limit exceeded',
      };
      operation.responses['415'] = { description: 'Expected application/json' };
    }
    operation.responses['500'] = {
      description: options.response
        ? 'Internal server error or invalid response data'
        : 'Internal server error',
    };
    const item = paths.get(route.path) ?? {};
    item[route.method.toLowerCase()] = operation;
    paths.set(route.path, item);
  }
  return {
    openapi: '3.1.0',
    info: { ...info },
    paths: Object.fromEntries(paths),
    components: {
      schemas: Object.fromEntries(schemas),
      ...(Object.keys(securitySchemes).length ? { securitySchemes } : {}),
    },
  };
}
function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[
        char
      ]!,
  );
}
export interface DocsOptions {
  basePath?: string;
  docsUrl?: string;
  openapiUrl?: string;
}
function urls(options: DocsOptions) {
  return {
    assets: `${options.basePath ?? ''}${options.docsUrl ?? '/docs'}/assets`,
    spec: `${options.basePath ?? ''}${options.openapiUrl ?? '/openapi.json'}`,
  };
}
export function swaggerHTML(title: string, options: DocsOptions = {}): string {
  const { assets } = urls(options);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} — Swagger UI</title><link rel="stylesheet" href="${escapeHtml(assets)}/swagger-ui.css"></head><body><div id="swagger-ui"></div><script src="${escapeHtml(assets)}/swagger-ui-bundle.js"></script><script src="${escapeHtml(assets)}/swagger-initializer.js"></script></body></html>`;
}
export function redocHTML(title: string, options: DocsOptions = {}): string {
  const { assets, spec } = urls(options);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)} — ReDoc</title><style>body{margin:0;padding:0}</style></head><body><redoc spec-url="${escapeHtml(spec)}" disable-google-font="true"></redoc><script src="${escapeHtml(assets)}/redoc.standalone.js"></script></body></html>`;
}
const assets = new Map<string, Uint8Array>();
export function swaggerAsset(
  name: string,
  options: DocsOptions = {},
): { body: Uint8Array<ArrayBuffer>; type: string } | undefined {
  if (name === 'swagger-initializer.js')
    return {
      body: new TextEncoder().encode(
        `window.onload = function () { window.ui = SwaggerUIBundle({ url: ${JSON.stringify(urls(options).spec)}, dom_id: '#swagger-ui', deepLinking: true, validatorUrl: null, presets: [SwaggerUIBundle.presets.apis] }); };`,
      ),
      type: 'application/javascript; charset=utf-8',
    };
  if (
    !['swagger-ui.css', 'swagger-ui-bundle.js', 'redoc.standalone.js'].includes(
      name,
    )
  )
    return undefined;
  let bytes = assets.get(name);
  if (!bytes) {
    try {
      bytes = readFileSync(new URL(`./swagger-ui/${name}`, import.meta.url));
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('code' in error) ||
        error.code !== 'ENOENT'
      )
        throw error;
      bytes = readFileSync(
        createRequire(import.meta.url).resolve(
          name === 'redoc.standalone.js'
            ? 'redoc/bundles/redoc.standalone.js'
            : `swagger-ui-dist/${name}`,
        ),
      );
    }
    assets.set(name, bytes);
  }
  return {
    body: new Uint8Array(bytes),
    type: name.endsWith('.css')
      ? 'text/css; charset=utf-8'
      : 'application/javascript; charset=utf-8',
  };
}
