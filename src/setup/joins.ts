import { confirm } from '@inquirer/prompts';
import type { InventoryResourceConfig, RelationConfig } from '../config/config.types.js';
import type { IntrospectedTable } from './introspect.js';
import {
  postgresIdentifierLookup,
  unquotePostgresIdentifier,
  type JoinSuggestion,
  type UnsupportedJoin,
} from './suggest.js';

/** Whether every column a saved `through` relation reads is still there. */
export function throughColumnsExist(
  relation: RelationConfig,
  listingColumns: IntrospectedTable['columns'],
  joinTable: IntrospectedTable,
  farTable: IntrospectedTable | undefined,
): boolean {
  if (!relation.through || !farTable) return false;
  const has = (columns: IntrospectedTable['columns'], expression: string) =>
    columns.some((column) => column.name === postgresIdentifierLookup(expression));
  return (
    has(listingColumns, relation.referenceKey) &&
    [
      relation.foreignKey,
      relation.through.column,
      ...(relation.orderBy ? [relation.orderBy.column] : []),
    ].every((column) => has(joinTable.columns, column)) &&
    [relation.through.key, ...Object.values(relation.fields)].every((column) =>
      has(farTable.columns, column),
    )
  );
}

/**
 * Offers the far side of each join table. A rerun defaults to the saved answer,
 * and a saved child-table relation on the join table is left as it was.
 */
export async function collectJoins(options: {
  suggestions: { joins: JoinSuggestion[]; unsupported: UnsupportedJoin[] };
  /** The saved mapping, only when it describes the same table. */
  existingInventory: InventoryResourceConfig | undefined;
  selectedSchema: string;
  listingTable: IntrospectedTable;
  tables: IntrospectedTable[];
  /** Keys the listing row or a lookup already publishes. */
  takenNames: Iterable<string>;
  quote: (name: string) => string;
}) {
  const { suggestions, existingInventory, selectedSchema, listingTable, tables, quote } = options;
  const relations: Record<string, RelationConfig> = {};
  /** Keys the accepted lists publish under. */
  const names = new Set<string>();
  const skippedJoins: string[] = [];
  const askedRelationNames: string[] = [];
  /** Join tables that are not worth also offering as a child table. */
  const replacedTables = new Set<string>();
  const leftOut: string[] = [];
  const taken = new Set(options.takenNames);
  const savedOn = (table: string) =>
    Object.entries(existingInventory?.relations ?? {}).filter(
      ([, relation]) =>
        (relation.schema ?? selectedSchema) === selectedSchema && relation.table === table,
    );
  const replaces = ({ table, linkOnly }: { table: string; linkOnly: boolean }) => {
    if (linkOnly && !savedOn(table).some(([, relation]) => !relation.through)) {
      replacedTables.add(table);
    }
  };

  for (const unsupported of suggestions.unsupported) {
    replaces(unsupported);
    if (savedOn(unsupported.table).length > 0) continue;
    console.log(
      `\nNote: setup cannot publish values through ${unsupported.table}: ${unsupported.reason}. ` +
        'To publish them, expose them through a view that has one row per listing and select ' +
        'the view as the inventory table.',
    );
  }

  for (const suggestion of suggestions.joins) {
    replaces(suggestion);
    const key = `${suggestion.table}__${suggestion.farColumn}`;
    const saved = savedOn(suggestion.table).find(
      ([, relation]) =>
        relation.through?.table === suggestion.farTable &&
        unquotePostgresIdentifier(relation.through.column) === suggestion.farColumn &&
        unquotePostgresIdentifier(relation.foreignKey) === suggestion.foreignKeyColumn,
    );
    // Keep a hand-edited relation (another column, a filter) while its columns exist.
    const kept =
      saved &&
      throughColumnsExist(
        saved[1],
        listingTable.columns,
        tables.find((table) => table.name === suggestion.table)!,
        tables.find((table) => table.name === suggestion.farTable),
      )
        ? saved[1]
        : undefined;

    // `category` also publishes `categories`, so both keys have to be free.
    const isFree = (name: string) =>
      !taken.has(name) && !(name === 'category' && taken.has('categories'));
    let publishAs = kept?.publishAs ?? suggestion.publishAs;
    if (!kept && !isFree(publishAs)) {
      const base = publishAs === 'category' ? 'categories' : publishAs;
      publishAs = base;
      for (let suffix = 2; !isFree(publishAs); suffix++) publishAs = `${base}_${suffix}`;
    }

    const isImages = suggestion.kind === 'images';
    const source = `${suggestion.farTable}.${suggestion.valueColumn}`;
    const declinedBefore = existingInventory?.skippedJoins?.includes(key);
    const addedByHand = savedOn(suggestion.table).some(([, relation]) => !relation.through);
    const accepted = await confirm({
      message: isImages
        ? `Use ${source} as product photos, through ${suggestion.table}?`
        : `Publish ${source} through ${suggestion.table}?`,
      default: saved !== undefined || (!declinedBefore && !addedByHand && suggestion.recommended),
    });
    if (saved) askedRelationNames.push(saved[0]);
    if (!accepted) {
      skippedJoins.push(key);
      if (suggestion.recommended) leftOut.push(`${source} (through ${suggestion.table})`);
      continue;
    }

    if (!isImages) {
      for (const name of publishAs === 'category' ? [publishAs, 'categories'] : [publishAs]) {
        taken.add(name);
        names.add(name);
      }
    }
    const alias = isImages ? 'url' : publishAs;
    const translated =
      !isImages &&
      tables
        .find((table) => table.name === suggestion.farTable)
        ?.columns.some(
          (column) => column.name === suggestion.valueColumn && column.translationLanguages,
        );
    const relation: RelationConfig = kept ?? {
      schema: selectedSchema,
      table: suggestion.table,
      foreignKey: quote(suggestion.foreignKeyColumn),
      referenceKey: quote(suggestion.toColumn),
      fields: { [alias]: quote(suggestion.valueColumn) },
      ...(isImages ? { imageUrlField: alias } : { flatten: alias, publishAs, searchable: true }),
      through: {
        table: suggestion.farTable,
        column: quote(suggestion.farColumn),
        key: quote(suggestion.farKeyColumn),
      },
      ...(suggestion.orderBy
        ? {
            orderBy: {
              column: quote(suggestion.orderBy.column),
              direction: suggestion.orderBy.direction,
            },
          }
        : {}),
    };
    relations[saved?.[0] ?? key] = { ...relation, ...(translated ? { translated } : {}) };
  }

  if (leftOut.length > 0) {
    console.log(`\nNote: left out of the catalog: ${leftOut.join(', ')}.`);
  }

  return { relations, names, skippedJoins, askedRelationNames, replacedTables };
}
