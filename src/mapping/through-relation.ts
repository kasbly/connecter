import type { RelationThroughConfig } from '../config/config.types.js';

const PLAIN_IDENTIFIER = /^([A-Za-z_][A-Za-z0-9_]*|"(?:[^"]|"")+")$/;

/** A column named on its own, the only form a `through` relation can join on. */
export function isPlainColumn(expression: string): boolean {
  return PLAIN_IDENTIFIER.test(expression);
}

const quoteName = (name: string) => `"${name.replaceAll('"', '""')}"`;

/**
 * The rows of a relation reached through a join table, as one derived table:
 * the join table's listing key and sort column beside the far table's published
 * columns, each under its own name, so it can be read like a child table.
 *
 * `filter` applies to the join table's rows. Only the named columns are
 * selected, so column-level grants are enough. Placeholders are not escaped.
 */
export function throughRelationSource(input: {
  schema: string;
  table: string;
  foreignKey: string;
  fields: string[];
  through: RelationThroughConfig;
  orderColumn?: string | undefined;
  filter?: string | undefined;
}): string {
  const { schema, table, foreignKey, fields, through, orderColumn, filter } = input;
  const qualified = (name: string) => `${quoteName(schema)}.${quoteName(name)}`;
  const joinColumns = [...new Set([foreignKey, ...(orderColumn ? [orderColumn] : [])])];
  const inner = [...new Set([...joinColumns, through.column])];
  const selected = [
    ...joinColumns.map((column) => `"__kasbly_join".${column} AS ${column}`),
    ...[...new Set(fields)].map((column) => `"__kasbly_far".${column} AS ${column}`),
  ];
  return (
    `(SELECT ${selected.join(', ')} ` +
    `FROM (SELECT ${inner.join(', ')} FROM ${qualified(table)}` +
    `${filter ? ` WHERE (${filter})` : ''}) AS "__kasbly_join" ` +
    `JOIN ${qualified(through.table)} AS "__kasbly_far" ` +
    `ON "__kasbly_far".${through.key} = "__kasbly_join".${through.column})`
  );
}
