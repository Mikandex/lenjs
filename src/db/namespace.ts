import { Entity, Column } from './index.js';
const sources = new WeakMap<typeof Entity, typeof Entity>();
export function sourceEntity(entity: typeof Entity): typeof Entity {
  return sources.get(entity) ?? entity;
}
export function namespaceSQL(sql: string, namespace: string): string {
  if (!namespace) return sql;
  return sql
    .split(/('(?:[^']|'')*')/g)
    .map((part, index) =>
      index % 2
        ? part
        : part.replace(/\b_lenjs_([A-Za-z0-9_]+)\b/g, (full, suffix: string) =>
            suffix.startsWith(namespace + '_')
              ? full
              : `_lenjs_${namespace}_${suffix}`,
          ),
    )
    .join('');
}
export class EntityBinder {
  private readonly cache = new WeakMap<typeof Entity, typeof Entity>();
  readonly namespace: string;
  constructor(namespace = '') {
    if (namespace && !/^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(namespace))
      throw new Error('Namespace must be a short project identifier');
    this.namespace = namespace.replace(/-/g, '_');
  }
  bind<E extends typeof Entity>(entity: E): E {
    if (!this.namespace) return entity;
    if (sourceEntity(entity) !== entity)
      return this.bind(sourceEntity(entity)) as E;
    const existing = this.cache.get(entity);
    if (existing) return existing as E;
    const name = `${this.namespace}_${entity.table}`;
    if (name.length > 63)
      throw new Error('Namespaced table name exceeds 63 characters');
    class Bound extends Entity {}
    Object.defineProperty(Bound, 'name', { value: entity.name });
    Bound.table = name;
    this.cache.set(entity, Bound);
    sources.set(Bound, sourceEntity(entity));
    Bound.columns = Object.fromEntries(
      Object.entries(entity.columns).map(([key, column]) => [
        key,
        new Column({
          ...column.definition,
          ...(column.definition.reference
            ? {
                reference: {
                  ...column.definition.reference,
                  target: () =>
                    this.bind(
                      column.definition.reference!.target() as typeof Entity,
                    ),
                },
              }
            : {}),
        }),
      ]),
    );
    Bound.relations = Object.fromEntries(
      Object.entries(entity.relations).map(([key, relation]) => [
        key,
        {
          ...relation,
          target: () => this.bind(relation.target()),
          ...(relation.kind === 'manyToMany'
            ? { through: `${this.namespace}_${relation.through}` }
            : {}),
        },
      ]),
    );
    Bound.indexes = entity.indexes.map((index) => ({
      ...index,
      fields: [...index.fields],
    }));
    return Bound as E;
  }
}
