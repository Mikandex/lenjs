import { quote } from './index.js';
import type { Entity } from './index.js';
interface Plan {
  sql: string;
  parameters: number[];
  target: typeof Entity;
  apply: (rows: Record<string, unknown>[]) => void;
}
/** One bounded parent query plus one query per requested relationship. */
export function relationPlans(
  entity: typeof Entity,
  rows: Record<string, unknown>[],
  names: readonly string[],
): Plan[] {
  const plans: Plan[] = [];
  for (const name of names) {
    const relation = entity.relations[name];
    if (!relation) throw new Error(`Unknown relationship ${name}`);
    if (Object.hasOwn(entity.columns, name))
      throw new Error('Relationship output cannot overwrite a column');
    const target = relation.target();
    if (relation.kind === 'belongsTo') {
      const ids = [
        ...new Set(
          rows
            .map((row) => row[relation.foreignKey])
            .filter((value) => value != null)
            .map(Number),
        ),
      ];
      if (!ids.length) {
        for (const row of rows) row[name] = null;
        continue;
      }
      plans.push({
        sql: `SELECT * FROM ${quote(target.table)} WHERE id IN (${ids.map(() => '?').join(',')})`,
        parameters: ids,
        target,
        apply: (related) => {
          const map = new Map(related.map((row) => [Number(row.id), row]));
          for (const row of rows)
            row[name] = map.get(Number(row[relation.foreignKey])) ?? null;
        },
      });
    } else {
      const ids = rows.map((row) => Number(row.id));
      if (!ids.length) continue;
      const many = relation.kind === 'manyToMany';
      const sql = many
        ? `SELECT target.*, junction.${quote(relation.sourceColumn)} AS "__lenjs_parent" FROM ${quote(target.table)} AS target JOIN ${quote(relation.through)} AS junction ON target.id=junction.${quote(relation.targetColumn)} WHERE junction.${quote(relation.sourceColumn)} IN (${ids.map(() => '?').join(',')})`
        : `SELECT * FROM ${quote(target.table)} WHERE ${quote(relation.foreignKey)} IN (${ids.map(() => '?').join(',')})`;
      plans.push({
        sql,
        parameters: ids,
        target,
        apply: (related) => {
          const groups = new Map<number, Record<string, unknown>[]>();
          for (const item of related) {
            const key = Number(
              many
                ? item.__lenjs_parent
                : item[(relation as { foreignKey: string }).foreignKey],
            );
            const clean = { ...item };
            delete clean.__lenjs_parent;
            const list = groups.get(key) ?? [];
            list.push(clean);
            groups.set(key, list);
          }
          for (const row of rows) row[name] = groups.get(Number(row.id)) ?? [];
        },
      });
    }
  }
  return plans;
}
