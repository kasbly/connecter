import type { RelationConfig } from '../config/config.types.js';
import {
  IMAGE_TYPE_COLUMN_PATTERNS,
  isTextColumn,
  postgresIdentifierLookup,
  type RelationSuggestion,
} from './suggest.js';

/** Which child columns a wizard relation exposes, and under which aliases. */

// Several columns can match the url/name heuristics (`thumbnail_url` + `url`,
// `filename` + `name`). Prefer the canonical column over the lookalike so
// neither the pre-checked default nor the saved `imageUrlField`/`flatten`
// binds to a thumbnail or file name by ordinal position (#32460).
function pickPreferredColumn<T extends { name: string }>(
  columns: readonly T[],
  matches: RegExp,
  exact: RegExp,
  lookalike: RegExp,
): T | undefined {
  const candidates = columns.filter((col) => matches.test(col.name));
  return (
    candidates.find((col) => exact.test(col.name)) ??
    candidates.find((col) => !lookalike.test(col.name)) ??
    candidates[0]
  );
}

type ImageColumnCandidate = { name: string; type: string; udtName?: string | undefined };

/**
 * Whether a child column can hold the image URL / site-relative path. `url`
 * and `src` names always qualify; the bare `image`/`photo`/`picture`/
 * `thumbnail` names the relation classifier uses to detect a photo table
 * qualify only when the column is text or JSON — a `bytea` `image` is binary
 * and cannot become an `imageUrlField` (#32981). The type-discriminator names
 * (`image_type`, `photo_type`, `type`, ...) share the `image`/`photo` prefix but
 * hold `gallery`/`thumbnail` labels, never a URL, so they never qualify.
 */
export function isImageUrlColumn(col: ImageColumnCandidate): boolean {
  if (IMAGE_TYPE_COLUMN_PATTERNS.some((pattern) => pattern.test(col.name))) return false;
  if (/url$/i.test(col.name) || /^src$/i.test(col.name)) return true;
  if (!/^(image|photo|picture|thumbnail)/i.test(col.name) || /_id$/i.test(col.name)) return false;
  const type = col.type.trim().toLowerCase();
  return isTextColumn(col) || type === 'json' || type === 'jsonb';
}

export function pickImageUrlColumn<T extends ImageColumnCandidate>(
  columns: readonly T[],
): T | undefined {
  return pickPreferredColumn(
    columns.filter(isImageUrlColumn),
    /./,
    /^(url|src)$/i,
    /thumb|preview|icon/i,
  );
}

export function pickFlattenColumn<T extends { name: string }>(
  columns: readonly T[],
): T | undefined {
  return pickPreferredColumn(
    columns,
    /name|value|label/i,
    /^(name|value|label)$/i,
    /file_?name|filename/i,
  );
}

/**
 * What a saved relation says about its columns on a rerun. `fields` maps alias ->
 * column, so saved columns are matched by what each alias points to, and
 * `imageUrlField`/`flatten` keep the saved role even when the column names match
 * no pattern, e.g. photos stored in `path` (#44051).
 */
export function readSavedRelation(
  relation: RelationConfig | undefined,
  columns: ReadonlyArray<{ name: string }>,
) {
  const fields = Object.entries(relation?.fields ?? {}).map(([alias, expression]) => ({
    alias,
    expression,
    column: postgresIdentifierLookup(expression),
  }));
  const columnNames = new Set(
    columns.map((col) => col.name).filter((name) => fields.some((field) => field.column === name)),
  );
  const selector = relation?.imageUrlField ?? relation?.flatten;
  const selectorColumn = fields.find((field) => field.alias === selector)?.column;
  const relationType: RelationSuggestion['relationType'] | undefined = relation?.imageUrlField
    ? 'images'
    : relation?.flatten
      ? 'features'
      : columnNames.size > 0
        ? 'generic'
        : undefined;
  return {
    fields,
    columnNames,
    selector,
    selectorColumn,
    relationType,
    // Saved columns alone are pre-ticked, unless none are left or the saved
    // `imageUrlField`/`flatten` column is gone and needs a replacement.
    needsDefaults:
      columnNames.size === 0 || (selector !== undefined && !columnNames.has(selectorColumn ?? '')),
  };
}

/** The `fields` map for the ticked columns; saved aliases and expressions are kept. */
export function mapRelationFields(
  saved: ReturnType<typeof readSavedRelation>,
  selectedColumns: readonly string[],
  quote: (name: string) => string,
) {
  const fieldsMap: Record<string, string> = {};
  const aliasByColumn = new Map<string, string>();
  for (const { alias, expression, column } of saved.fields) {
    if (column === null || !selectedColumns.includes(column)) continue;
    fieldsMap[alias] = expression;
    aliasByColumn.set(column, alias);
  }
  for (const name of selectedColumns) {
    if (aliasByColumn.has(name)) continue;
    let alias = name;
    for (let suffix = 2; Object.hasOwn(fieldsMap, alias); suffix++) alias = `${name}_${suffix}`;
    fieldsMap[alias] = quote(name);
    aliasByColumn.set(name, alias);
  }
  return { fieldsMap, aliasByColumn };
}
