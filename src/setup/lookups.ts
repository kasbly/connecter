import { confirm } from '@inquirer/prompts';
import type { InventoryResourceConfig, RelationConfig } from '../config/config.types.js';
import { escapeRawFragmentPlaceholders, qualifiedTable } from '../db/postgres.adapter.js';
import { toStatusValueToken } from '../mapping/field-mapper.js';
import { pickTranslation } from '../mapping/translated-text.js';
import type {
  ForeignKeyInfo,
  IntrospectedColumn,
  IntrospectedTable,
  SetupDatabase,
} from './introspect.js';
import {
  findStatusLookup,
  postgresIdentifierLookup,
  statusFromName,
  statusIdColumns,
  unquotePostgresIdentifier,
  type FieldSuggestion,
  type LookupSuggestion,
  type StatusLookup,
} from './suggest.js';

// A status table is a handful of rows; the cap only guards against a mistaken key.
const STATUS_NAME_LIMIT = 1_000;

/** Names in a status lookup table, keyed by the value the listing column holds. */
export async function readStatusNames(
  db: SetupDatabase,
  schema: string,
  lookup: StatusLookup,
  quote: (name: string) => string,
): Promise<Map<string, string>> {
  const key = escapeRawFragmentPlaceholders(quote(lookup.keyColumn));
  const name = escapeRawFragmentPlaceholders(quote(lookup.nameColumn));
  const result = await db.raw<{ rows: Array<{ value: unknown; label: unknown }> }>(
    `SELECT ${key} AS "value", ${name} AS "label" FROM ${qualifiedTable(schema, lookup.table)} LIMIT ?`,
    [STATUS_NAME_LIMIT],
  );
  return new Map(
    result.rows.flatMap((row) => {
      // English is preferred; statusFromName also knows common Arabic names.
      const label = String(pickTranslation(row.label, 'en') ?? '').trim();
      return label ? [[toStatusValueToken(row.value), label] as const] : [];
    }),
  );
}

/**
 * Status-named id columns that point at a table with names, and the one to
 * preselect. `state_id` often means a place, so it is preselected only when
 * its table holds at least one status name.
 */
export async function suggestStatusLookup(options: {
  db: SetupDatabase;
  schema: string;
  tableName: string;
  columns: IntrospectedColumn[];
  tables: IntrospectedTable[];
  foreignKeys: ForeignKeyInfo[];
  quote: (name: string) => string;
}): Promise<{ lookupColumns: Set<string>; suggestedColumn: string | undefined }> {
  const { db, schema, tableName, columns, tables, foreignKeys, quote } = options;
  const lookupColumns = new Set<string>();
  let suggestedColumn: string | undefined;
  for (const column of statusIdColumns(columns)) {
    const lookup = findStatusLookup(tableName, column, tables, foreignKeys);
    if (!lookup) continue;
    lookupColumns.add(column);
    if (suggestedColumn !== undefined) continue;
    if (
      /^state_?id$/i.test(column) &&
      ![...(await readStatusNames(db, schema, lookup, quote)).values()].some(statusFromName)
    ) {
      continue;
    }
    suggestedColumn = column;
  }
  return { lookupColumns, suggestedColumn };
}

/**
 * Offers each lookup table the listing rows point at. A rerun defaults to the
 * saved answer; a saved relation that already joins the same column (added by
 * hand) is kept unless the merchant replaces it with the lookup.
 */
export async function collectLookups(options: {
  suggestions: LookupSuggestion[];
  /** The saved mapping, only when it describes the same table. */
  existingInventory: InventoryResourceConfig | undefined;
  selectedSchema: string;
  tables: IntrospectedTable[];
  fieldSuggestions: FieldSuggestion[];
  quote: (name: string) => string;
}) {
  const { suggestions, existingInventory, selectedSchema, tables, fieldSuggestions, quote } =
    options;
  const lookups: Record<string, RelationConfig> = {};
  const skippedLookups: string[] = [];
  const askedLookupRelations: string[] = [];
  const offeredColumns: string[] = [];

  for (const suggestion of suggestions) {
    const joining = Object.entries(existingInventory?.relations ?? {}).filter(
      ([, relation]) =>
        (relation.schema ?? selectedSchema) === selectedSchema &&
        relation.table === suggestion.table &&
        unquotePostgresIdentifier(relation.referenceKey) === suggestion.column &&
        unquotePostgresIdentifier(relation.foreignKey) === suggestion.keyColumn,
    );
    const saved = joining.find(([, relation]) => relation.lookup);
    const table = tables.find((candidate) => candidate.name === suggestion.table)!;
    // Keep a hand-edited lookup (another display column, a filter) while its columns exist.
    const keptRelation =
      saved &&
      Object.values(saved[1].fields).every((expression) =>
        table.columns.some((column) => column.name === postgresIdentifierLookup(expression)),
      )
        ? saved[1]
        : undefined;
    const publishAs = keptRelation?.publishAs ?? suggestion.publishAs;
    // Another lookup already publishes this name.
    if (Object.values(lookups).some((relation) => relation.publishAs === publishAs)) continue;
    const nameColumn = keptRelation?.flatten
      ? unquotePostgresIdentifier(keptRelation.fields[keptRelation.flatten]!)
      : suggestion.nameColumn;

    const rowAlreadyPublishes =
      fieldSuggestions.some(
        (field) => field.suggestedMapping === publishAs && field.columnName !== suggestion.column,
      ) ||
      (publishAs === 'category'
        ? existingInventory?.fields.category !== undefined
        : existingInventory?.attributes?.[publishAs] !== undefined);
    const skippedBefore = existingInventory?.skippedLookups?.some(
      (column) => unquotePostgresIdentifier(column) === suggestion.column,
    );
    const source = `${suggestion.table}.${nameColumn}`;
    offeredColumns.push(suggestion.column);
    const accepted = await confirm({
      message:
        publishAs === 'category'
          ? `Use ${source} as the category? (${suggestion.column} points at it)`
          : `Publish ${source} as ${publishAs}? (${suggestion.column} points at it)`,
      default:
        saved !== undefined ||
        (joining.length === 0 && !skippedBefore && !rowAlreadyPublishes && suggestion.recommended),
    });
    if (saved) askedLookupRelations.push(saved[0]);
    if (!accepted) {
      skippedLookups.push(quote(suggestion.column));
      continue;
    }
    askedLookupRelations.push(...joining.map(([name]) => name));
    const translated = table.columns.some(
      (column) => column.name === nameColumn && column.translationLanguages,
    );
    lookups[saved?.[0] ?? `${suggestion.table}__${suggestion.column}`] = {
      ...(keptRelation ?? {
        schema: selectedSchema,
        table: suggestion.table,
        foreignKey: quote(suggestion.keyColumn),
        referenceKey: quote(suggestion.column),
        fields: { [publishAs]: quote(nameColumn) },
        flatten: publishAs,
        publishAs,
        lookup: true,
      }),
      ...(translated ? { translated } : {}),
    };
  }

  return { lookups, skippedLookups, askedLookupRelations, offeredColumns };
}

/**
 * Id columns are never attributes or filters, so name the ones that stay
 * unpublished instead of leaving them out silently. Null when none do.
 */
export function formatLeftOutIdColumns(
  columnNames: string[],
  publishedColumns: (string | undefined)[],
  relations: Record<string, RelationConfig>,
  /** Columns Step 3 asked a lookup question about. */
  offeredColumns: string[],
): string | null {
  const published = new Set([
    ...publishedColumns,
    ...Object.values(relations)
      // A photo key is published as the photo it points at.
      .filter((relation) => relation.lookup || relation.imageUrlField)
      .map((relation) => unquotePostgresIdentifier(relation.referenceKey)),
  ]);
  const leftOut = columnNames.filter((name) => /(Id|_id)$/.test(name) && !published.has(name));
  if (leftOut.length === 0) return null;
  const offered = leftOut.filter((name) => offeredColumns.includes(name));
  const lookupAdvice =
    offered.length === 0
      ? ''
      : offered.length === leftOut.length
        ? 'accept its lookup table in Step 3 or '
        : `accept the lookup table Step 3 offered for ${offered.join(', ')} or `;
  return (
    `\nNote: left out of the catalog: ${leftOut.join(', ')}. To publish what an id ` +
    `column points at, ${lookupAdvice}expose the value through a view.`
  );
}
