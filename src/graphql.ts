import './runtime.js';
import {
  parse,
  validate,
  execute,
  getOperationAST,
  specifiedRules,
  NoSchemaIntrospectionCustomRule,
} from 'graphql';
import type { GraphQLSchema, DocumentNode, SelectionSetNode } from 'graphql';
import { Router } from './app.js';
import type { RequestContext } from './context.js';
import type { Authenticator } from './security.js';
export * from 'graphql';
function complexity(
  document: DocumentNode,
  maxDepth: number,
  maxFields: number,
): void {
  const fragments = new Map(
    document.definitions
      .filter((def) => def.kind === 'FragmentDefinition')
      .map((def) => [def.name.value, def]),
  );
  let fields = 0;
  const walk = (
    selection: SelectionSetNode,
    depth: number,
    seen: Set<string>,
  ) => {
    if (depth > maxDepth) throw new Error('GraphQL query is too deep');
    for (const node of selection.selections) {
      if (node.kind === 'Field') {
        if (++fields > maxFields)
          throw new Error('GraphQL query is too complex');
        if (node.selectionSet) walk(node.selectionSet, depth + 1, seen);
      } else if (node.kind === 'InlineFragment')
        walk(node.selectionSet, depth, seen);
      else {
        if (seen.has(node.name.value))
          throw new Error('Cyclic GraphQL fragment');
        const fragment = fragments.get(node.name.value);
        if (fragment)
          walk(
            fragment.selectionSet,
            depth,
            new Set(seen).add(node.name.value),
          );
      }
    }
  };
  for (const definition of document.definitions)
    if (definition.kind === 'OperationDefinition')
      walk(definition.selectionSet, 0, new Set());
}
export class GraphQLRouter {
  readonly router: Router;
  constructor(
    schema: GraphQLSchema,
    options: {
      path?: string;
      auth?: Authenticator | null;
      context?: (request: RequestContext) => unknown | Promise<unknown>;
      introspection?: boolean;
      maxDepth?: number;
      maxFields?: number;
    } = {},
  ) {
    this.router = new Router({
      ...('auth' in options ? { auth: options.auth! } : {}),
      tagName: 'GraphQL',
    });
    const handler = async (context: RequestContext) => {
      try {
        const input =
          context.request.method === 'GET' ? context.query : context.body;
        if (!input || typeof input !== 'object' || Array.isArray(input))
          return Response.json(
            { errors: [{ message: 'Expected GraphQL input' }] },
            { status: 400 },
          );
        const data = input as Record<string, unknown>;
        if (typeof data.query !== 'string' || data.query.length > 50000)
          return Response.json(
            { errors: [{ message: 'Invalid GraphQL query' }] },
            { status: 400 },
          );
        const document = parse(data.query, { maxTokens: 10000 });
        complexity(document, options.maxDepth ?? 20, options.maxFields ?? 1000);
        const errors = validate(
          schema,
          document,
          options.introspection === false
            ? [...specifiedRules, NoSchemaIntrospectionCustomRule]
            : specifiedRules,
        );
        if (errors.length) return Response.json({ errors }, { status: 400 });
        const operationName =
            typeof data.operationName === 'string'
              ? data.operationName
              : undefined,
          operation = getOperationAST(document, operationName);
        if (
          context.request.method === 'GET' &&
          operation?.operation !== 'query'
        )
          return Response.json(
            {
              errors: [{ message: 'Mutations and subscriptions require POST' }],
            },
            { status: 405, headers: { allow: 'POST' } },
          );
        const variables =
          typeof data.variables === 'string'
            ? JSON.parse(data.variables)
            : data.variables;
        if (
          variables !== undefined &&
          (variables === null ||
            typeof variables !== 'object' ||
            Array.isArray(variables))
        )
          return Response.json(
            { errors: [{ message: 'Invalid GraphQL variables' }] },
            { status: 400 },
          );
        const result = await execute({
          schema,
          document,
          contextValue: options.context
            ? await options.context(context)
            : context,
          ...(operationName ? { operationName } : {}),
          ...(variables
            ? { variableValues: variables as Record<string, unknown> }
            : {}),
        });
        return Response.json(result, {
          status: Object.hasOwn(result, 'data') ? 200 : 400,
        });
      } catch {
        return Response.json(
          { errors: [{ message: 'Invalid GraphQL request' }] },
          { status: 400 },
        );
      }
    };
    this.router.get(options.path ?? '/graphql', handler);
    this.router.post(options.path ?? '/graphql', handler);
  }
}
