import { confirm } from '@inquirer/prompts';
import type { InventoryResourceConfig, RelationConfig } from '../config/config.types.js';
import type { IntrospectedTable } from './introspect.js';
import {
  postgresIdentifierLookup,
  unquotePostgresIdentifier,
  type FieldSuggestion,
  type LookupSuggestion,
} from './suggest.js';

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
    lookups[saved?.[0] ?? `${suggestion.table}__${suggestion.column}`] = keptRelation ?? {
      schema: selectedSchema,
      table: suggestion.table,
      foreignKey: quote(suggestion.keyColumn),
      referenceKey: quote(suggestion.column),
      fields: { [publishAs]: quote(nameColumn) },
      flatten: publishAs,
      publishAs,
      lookup: true,
    };
  }

  return { lookups, skippedLookups, askedLookupRelations };
}

/**
 * Id columns are never attributes or filters, so name the ones that stay
 * unpublished instead of leaving them out silently. Null when none do.
 */
export function formatLeftOutIdColumns(
  columnNames: string[],
  publishedColumns: (string | undefined)[],
  relations: Record<string, RelationConfig>,
): string | null {
  const published = new Set([
    ...publishedColumns,
    ...Object.values(relations)
      .filter((relation) => relation.lookup)
      .map((relation) => unquotePostgresIdentifier(relation.referenceKey)),
  ]);
  const leftOut = columnNames.filter((name) => /(Id|_id)$/.test(name) && !published.has(name));
  if (leftOut.length === 0) return null;
  return (
    `\nNote: left out of the catalog: ${leftOut.join(', ')}. To publish what an id ` +
    'column points at, accept its lookup table in Step 3 or expose the value through a view.'
  );
}
