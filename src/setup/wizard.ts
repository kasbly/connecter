import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { input, select, confirm, checkbox, password } from '@inquirer/prompts';
import { parse } from 'dotenv';
import * as yaml from 'js-yaml';
import { isPostgresIdentifier } from '../config/config.schema.js';
import { loadConfig, parseConnectorConfig } from '../config/config.loader.js';
import type {
  AuthKeyConfig,
  ConnectorConfig,
  RelationConfig,
  UnknownStatusPolicy,
} from '../config/config.types.js';
import {
  compareSetupTablesByRowCount,
  formatSetupTableChoice,
  introspectDatabase,
  introspectTables,
  listReadableSchemas,
  type IntrospectedColumn,
  type IntrospectedTable,
} from './introspect.js';
import {
  INVENTORY_STATUSES,
  type InventoryStatus,
  type StatusValuesConfig,
} from '../config/config.types.js';
import {
  suggestFieldMappings,
  suggestIdColumn,
  suggestUpdatedAtColumn,
  suggestPublishedColumns,
  suggestInStockFilter,
  suggestStockTables,
  suggestSoftDeleteColumns,
  suggestRelations,
  suggestLookups,
  suggestJoins,
  suggestSearchableColumns,
  splitColumnLanguage,
  suggestFilterableColumns,
  suggestImageTypeColumn,
  suggestJoinColumn,
  suggestReferenceColumn,
  hasListingKeyColumn,
  areJoinColumnsComparable,
  classifyRelationType,
  isTextColumn,
  getInStockFilterDefault,
  normalizeFilterClause,
  splitTopLevelAndClauses,
  wrapCustomFilterClause,
  getSearchableColumnDefault,
  findStatusLookup,
  statusFromName,
  statusFromFlag,
  suggestSoldColumn,
  postgresIdentifierLookup,
  isAttributeEligibleColumn,
  isTemporalColumn,
  isTagListColumn,
  assignAttributeKeys,
  isListingUrlColumn,
  type FilterableColumnSuggestion,
  type RowFilterSuggestion,
  type RelationSuggestion,
} from './suggest.js';
import {
  isImageUrlColumn,
  mapRelationFields,
  pickFlattenColumn,
  pickImageUrlColumn,
  readSavedRelation,
} from './relation-columns.js';
import {
  collectLookups,
  formatLeftOutIdColumns,
  readStatusNames,
  suggestStatusLookup,
} from './lookups.js';
import { collectJoins, throughColumnsExist } from './joins.js';
import {
  collectPublicUrls,
  formatListingLinkPreview,
  formatPhotoAddressPreview,
} from './public-urls.js';
import { collectPriceSettings, type PriceSettings } from './price-settings.js';
import { adviseVariantLayout } from './variants.js';
import { askStockTableFilter } from './stock-table.js';
import {
  normalizeStatusValue,
  toStatusValueToken,
  UNMAPPED_STATUS_FALLBACK,
  LISTING_URL_ATTRIBUTE_KEYS,
} from '../mapping/field-mapper.js';
import { createDatabaseAdapter } from '../db/adapter.factory.js';
import {
  formatUnknownStatusWarning,
  formatUnservableImageWarning,
  formatUnreadableUpdatedAtWarning,
  formatUnsearchableRelationWarning,
  formatUnservableListingUrlWarning,
  formatWireContractViolationWarning,
  isTransientProbeError,
  probeInventoryResource,
} from '../routes/health.route.js';
import {
  buildOrderByClause,
  escapeRawFragmentPlaceholders,
  qualifiedTable,
} from '../db/postgres.adapter.js';
import { getDefaultSort } from '../mapping/query-builder.js';
import { isTextTypeName } from '../mapping/instant-text.js';
import { getUpdatedAtEpochPrompt, sampleUpdatedAtValue } from './updated-at-epoch.js';
import {
  askColumnLanguage,
  collectTranslationSettings,
  markTranslatedColumns,
} from './translated-columns.js';

interface DatabaseTlsSettings {
  enabled: boolean;
  ca?: string;
  rejectUnauthorized: boolean;
}

export const FIELD_MAPPING_TARGETS = [
  'title',
  'price',
  'currency',
  'category',
  'status',
  'description',
  'images',
] as const;

type FieldMappingTarget = (typeof FIELD_MAPPING_TARGETS)[number];

export const UNMAPPED_FIELD_VALUE = '\0unmapped';
export const FIXED_VALUE_FIELD_VALUE = '\0fixed-value';
export const CHOOSE_COLUMN_VALUE = '\0choose-column';
const FIXED_VALUE_FIELDS = new Set<FieldMappingTarget>(['currency', 'category', 'status']);
// The wizard cannot save without these, so their prompt never offers "Do not map".
const REQUIRED_FIELDS: readonly FieldMappingTarget[] = ['title', 'price', 'currency'];

/** Fail-closed copy when a required mapping is still missing at save time. */
export function formatMissingRequiredMappingsError(fields: readonly string[]): string {
  const mapped = `Cannot save configuration: map ${fields.join(' and ')} before continuing.`;
  if (!fields.includes('price')) return mapped;
  return (
    `${mapped} The listing id cannot be used as the price. Map a numeric price column ` +
    `or a text column of numeric prices (for example '149'), or expose one through a view ` +
    `(for example CAST(price AS numeric)).`
  );
}

interface FieldMappingPrompt {
  message: string;
  choices: Array<{ name: string; value: string }>;
  default: string;
}

interface MappingColumn {
  name: string;
  type: string;
  udtName?: string;
  isEnum?: boolean;
  isPrimaryKey?: boolean;
  /** A status-named key into a table of status names; any key type can hold it. */
  isStatusLookup?: boolean;
  translationLanguages?: string[];
}

function isListingIdLikeColumn(column: string | MappingColumn): boolean {
  const name = typeof column === 'string' ? column : column.name;
  if (/^id$/i.test(name) || /_id$/i.test(name)) return true;
  return typeof column !== 'string' && column.isPrimaryKey === true;
}

function isCompatibleFieldColumn(field: FieldMappingTarget, column: MappingColumn): boolean {
  const normalizedType = column.type.trim().toLowerCase();
  if (field === 'price') {
    // The listing id is a finite number, but quoting it as the price is never
    // a valid default — setup used to pick the integer PK when a text `price`
    // column was filtered out (#38635).
    if (isListingIdLikeColumn(column)) return false;
    if (
      /^(smallint|integer|bigint|decimal|numeric|real|double precision|float)/.test(normalizedType)
    ) {
      return true;
    }
    // Imported catalogues store prices as text ('149'), which
    // mapRowToInventoryItem parses with Number().
    return isTextColumn(column);
  }

  if (field === 'images') {
    return /(char|text|json|xml|array)/.test(normalizedType);
  }

  if (field === 'status') {
    // USER-DEFINED alone also includes extension types, not just enums.
    // Integer status codes are common in older catalogues too.
    return (
      /(char|text|xml|enum|smallint|integer|boolean|bool)/.test(normalizedType) ||
      column.isEnum === true ||
      column.isStatusLookup === true
    );
  }

  if (
    field === 'title' ||
    field === 'currency' ||
    field === 'category' ||
    field === 'description'
  ) {
    if (column.translationLanguages && field !== 'currency') return true;
    return isTextColumn(column) || column.isEnum === true || /(xml|enum)/.test(normalizedType);
  }

  return /(char|text|json|xml|enum)/.test(normalizedType);
}

/**
 * How many distinct source status values the wizard asks about. A high-cardinality
 * column would otherwise present one unanswerable prompt per value with no way out
 * but Ctrl-C, which discards the whole session. Anything past the cap — and anything
 * explicitly left unmapped — is covered by `unknownStatusPolicy`.
 */
export const STATUS_VALUE_PROMPT_LIMIT = 25;
export const STATUS_VALUE_SCAN_LIMIT = 5_000;

/**
 * Default answer for a status-value prompt: the saved answer, else the status its
 * lookup `name`, its yes/no `column` name or its own spelling says, else "leave
 * unmapped". Never falls through to the first
 * choice (ACTIVE), which would silently make sold/reserved rows sellable on Enter.
 */
export function getStatusValueDefault(
  value: string,
  existingStatusValues?: StatusValuesConfig,
  name?: string,
  column?: string,
  savedUnmapped?: readonly string[],
): InventoryStatus | typeof UNMAPPED_FIELD_VALUE {
  const key = normalizeStatusValue(value);
  const isSame = (saved: string) => normalizeStatusValue(saved) === key;
  for (const status of INVENTORY_STATUSES) {
    if (existingStatusValues?.[status]?.some(isSame)) return status;
  }
  if (savedUnmapped?.some(isSame)) return UNMAPPED_FIELD_VALUE;
  const fromLookup = name === undefined ? undefined : statusFromName(name);
  if (fromLookup) return fromLookup;
  const fromFlag = column === undefined ? undefined : statusFromFlag(column, value);
  if (fromFlag) return fromFlag;
  return statusFromName(value) ?? UNMAPPED_FIELD_VALUE;
}

/**
 * Keep saved mappings this run never offered a prompt for. Presented tokens
 * stay as answered — including an explicit "Leave unmapped" — so a remap does
 * not also keep the old parent, and a stock-gap rerun does not drop a token
 * that only the previous sample saw.
 */
export function mergeUnpromptedStatusValues(
  prompted: StatusValuesConfig,
  presentedValues: readonly string[],
  existingStatusValues?: StatusValuesConfig,
): StatusValuesConfig {
  if (!existingStatusValues) return prompted;
  const presented = new Set(presentedValues);
  // A carried spelling that compares equal to a prompted one (`R` carried, `r` just
  // answered) is the same code; the fresh answer wins instead of saving a conflict.
  const promptedKeys = new Set(presentedValues.map(normalizeStatusValue));
  const merged: StatusValuesConfig = { ...prompted };
  for (const status of INVENTORY_STATUSES) {
    const carried = (existingStatusValues[status] ?? []).filter(
      (value) => !presented.has(value) && !promptedKeys.has(normalizeStatusValue(value)),
    );
    if (carried.length === 0) continue;
    merged[status] = [...(merged[status] ?? []), ...carried];
  }
  return merged;
}

async function collectStatusValues(
  db: Awaited<ReturnType<typeof introspectDatabase>>['db'],
  schema: string,
  table: string,
  column: string,
  idColumn: string,
  updatedAtColumn: string | null | undefined,
  existingStatusValues?: StatusValuesConfig,
  names?: ReadonlyMap<string, string>,
  savedUnmapped: readonly string[] = [],
): Promise<{ statusValues: StatusValuesConfig; unmappedStatusValues: string[] }> {
  // Without an explicit ORDER BY, Postgres serves the bounded scan below in
  // physical heap order, which skews toward old/never-updated rows and can miss
  // a status value that only shows up on rows changed after the scan cap on a
  // large table (#25985) — the same failure mode `distinctValues` in
  // postgres.adapter.ts guards against for the runtime `/health` probe. Follow
  // the resource's default sort (recency, falling back to id) here too, so this
  // sample sees the same rows that probe would.
  const sort = getDefaultSort({
    table,
    idColumn: quoteIfNeeded(idColumn),
    ...(updatedAtColumn ? { updatedAtColumn: quoteIfNeeded(updatedAtColumn) } : {}),
    fields: {},
  });
  const orderByClause = buildOrderByClause(sort);

  // Keep the distinct operation outside a bounded subquery. A bare DISTINCT must
  // inspect the complete merchant table before returning any values. Fetch one value
  // more than the wizard will prompt for: that extra row is the only evidence that
  // the column overflows the cap, and without it the warning below can never fire.
  // NULL and empty cells stay in the sample so an all-blank column is still offered.
  const result = await db.raw<{ rows: Array<{ value: unknown }> }>(
    `SELECT DISTINCT "value" FROM (SELECT ${escapeRawFragmentPlaceholders(quoteIfNeeded(column))} AS "value" ` +
      `FROM ${qualifiedTable(schema, table)} ORDER BY ${orderByClause} LIMIT ?) AS "sampled_rows" LIMIT ?`,
    [STATUS_VALUE_SCAN_LIMIT, STATUS_VALUE_PROMPT_LIMIT + 1],
  );
  const distinctValues = Array.from(
    new Set(result.rows.map((row) => toStatusValueToken(row.value))),
  ).sort();
  const presentedValues = distinctValues.slice(0, STATUS_VALUE_PROMPT_LIMIT);
  // The query stops one past the cap, so the true distinct count is unknown here —
  // report the overflow as a lower bound rather than inventing a total.
  if (distinctValues.length > presentedValues.length) {
    console.log(
      `\n"${column}" has more than ${STATUS_VALUE_PROMPT_LIMIT} distinct values. Mapping the first ${presentedValues.length}; the rest use the unknown-status policy chosen next.`,
    );
  }
  const statusValues: StatusValuesConfig = {};
  // Remembered so a rerun does not suggest a status the merchant turned down.
  const leftUnmapped = savedUnmapped.filter((value) => !presentedValues.includes(value));
  // The connector compares source values trimmed and case-insensitively, so `R` and
  // `r` are one code. Remember each answered spelling to catch a second spelling that
  // is sent to a different status before the mapping is saved.
  const answered = new Map<string, { value: string; status: InventoryStatus }>();
  const askStatus = (message: string, fallback: InventoryStatus | typeof UNMAPPED_FIELD_VALUE) =>
    select<InventoryStatus | typeof UNMAPPED_FIELD_VALUE>({
      message,
      default: fallback,
      choices: [
        ...INVENTORY_STATUSES.map((inventoryStatus) => ({
          name: inventoryStatus,
          value: inventoryStatus as InventoryStatus | typeof UNMAPPED_FIELD_VALUE,
        })),
        {
          name: 'Leave unmapped (use the unknown-status policy)',
          value: UNMAPPED_FIELD_VALUE as InventoryStatus | typeof UNMAPPED_FIELD_VALUE,
        },
      ],
    });
  const label = (value: string) => (value === '' ? 'blank' : `"${value}"`);

  for (const value of presentedValues) {
    const name = names?.get(value);
    // A yes/no value means nothing without its column: `is_sold = true`.
    let status = await askStatus(
      /^(true|false)$/i.test(value) && !name
        ? `${column} = ${value}: which Kasbly status is that?`
        : `Which Kasbly status matches ${label(value)}${name ? ` (${name})` : ''}?`,
      getStatusValueDefault(value, existingStatusValues, name, column, savedUnmapped),
    );
    if (status === UNMAPPED_FIELD_VALUE) {
      leftUnmapped.push(value);
      continue;
    }

    const key = normalizeStatusValue(value);
    const earlier = answered.get(key);
    if (earlier && earlier.status !== status) {
      console.log(
        `\n${label(value)} and ${label(earlier.value)} are the same status code: the connector compares source values without case or surrounding whitespace, so they cannot map to different statuses (${earlier.status} vs ${status}).`,
      );
      const resolution = await select<'same' | 'both'>({
        message: `How should ${label(value)} and ${label(earlier.value)} be mapped?`,
        default: 'same',
        choices: [
          { name: `Both ${earlier.status} (keep the earlier answer)`, value: 'same' },
          { name: 'Both a different status (change the earlier answer too)', value: 'both' },
        ],
      });
      if (resolution === 'same') {
        status = earlier.status;
      } else {
        const corrected = await askStatus(
          `Which Kasbly status matches both ${label(earlier.value)} and ${label(value)}?`,
          status,
        );
        // Move every earlier spelling of this code, not just the first one.
        const spellings = (statusValues[earlier.status] ?? []).filter(
          (candidate) => normalizeStatusValue(candidate) === key,
        );
        const remaining = (statusValues[earlier.status] ?? []).filter(
          (candidate) => !spellings.includes(candidate),
        );
        if (remaining.length > 0) statusValues[earlier.status] = remaining;
        else delete statusValues[earlier.status];
        if (corrected === UNMAPPED_FIELD_VALUE) {
          answered.delete(key);
          continue;
        }
        (statusValues[corrected] ??= []).push(...spellings);
        status = corrected;
      }
    }
    (statusValues[status] ??= []).push(value);
    answered.set(key, { value: earlier?.value ?? value, status });
  }

  const merged = mergeUnpromptedStatusValues(statusValues, presentedValues, existingStatusValues);
  const mapped = new Set(Object.values(merged).flat().map(normalizeStatusValue));
  return {
    statusValues: merged,
    unmappedStatusValues: leftUnmapped.filter((value) => !mapped.has(normalizeStatusValue(value))),
  };
}

/**
 * How many distinct values of a relation table's type/kind/category column
 * the wizard offers as filter choices. Mirrors STATUS_VALUE_PROMPT_LIMIT's
 * reasoning: an unbounded checkbox prompt for a high-cardinality column has
 * no good escape but Ctrl-C.
 */
export const IMAGE_TYPE_VALUE_SCAN_LIMIT = 5_000;
export const IMAGE_TYPE_VALUE_PROMPT_LIMIT = 25;

/** Sentinel for the images-relation "Include every type" checkbox. */
const INCLUDE_EVERY_IMAGE_TYPE_VALUE = '\0all-image-types';
/** Sentinel for the images-relation "No type" checkbox (SQL NULL). */
const NO_IMAGE_TYPE_VALUE = '\0no-image-type';

/**
 * Sample distinct values of one column on a relation table, capped so a
 * high-cardinality or huge child table can't hang setup. Used to build
 * the images relation's `filter:` choices.
 *
 * SQL NULL stays in the bounded sample so setup can offer a distinct No type
 * choice; named types are still sorted and capped at
 * `IMAGE_TYPE_VALUE_PROMPT_LIMIT`. A child table (e.g. one row per photo) is
 * routinely *larger* than its parent catalog, not smaller, so this is exposed
 * to the same heap-order skew `collectStatusValues` guards against for
 * #25985: an unordered bounded scan can miss a type value (e.g. a `'featured'`
 * tag added to only the most recently inserted rows) that never appears in
 * the first `IMAGE_TYPE_VALUE_SCAN_LIMIT` rows. When the relation table has a
 * primary key, order the scan by it (descending) as a best-effort recency
 * proxy — imperfect for non-sequential keys like UUIDs, but strictly better
 * than an arbitrary heap-order sample, and free since the column is always
 * indexed.
 */
async function collectDistinctColumnValues(
  db: Awaited<ReturnType<typeof introspectDatabase>>['db'],
  schema: string,
  table: string,
  column: string,
  orderColumn?: string,
): Promise<{ values: string[]; hasNull: boolean }> {
  const orderByClause = orderColumn
    ? `ORDER BY ${escapeRawFragmentPlaceholders(quoteIfNeeded(orderColumn))} DESC `
    : '';
  const quotedColumn = escapeRawFragmentPlaceholders(quoteIfNeeded(column));
  const result = await db.raw<{ rows: Array<{ value: unknown }> }>(
    `SELECT DISTINCT "value" FROM (SELECT ${quotedColumn} AS "value" FROM ${qualifiedTable(schema, table)} ` +
      `${orderByClause}LIMIT ?) AS "sampled_rows"`,
    [IMAGE_TYPE_VALUE_SCAN_LIMIT],
  );
  const hasNull = result.rows.some((row) => row.value === null);
  const values = Array.from(
    new Set(result.rows.filter((row) => row.value !== null).map((row) => String(row.value))),
  ).sort();
  return { values, hasNull };
}

function imageTypeFilterPredicate(typeColumn: string, value: string): string {
  return value === NO_IMAGE_TYPE_VALUE
    ? `${quoteIfNeeded(typeColumn)} IS NULL`
    : `${quoteIfNeeded(typeColumn)} = ${toConfigLiteral(value)}`;
}

/**
 * The map key a relation config lives under is a disambiguated
 * `table__foreignKey` key so two FKs onto the same child table can't
 * collide (#26144) — it was never meant to double as the customer-facing
 * attribute name. A child table conventionally named `<MainTable><Noun>`
 * (e.g. `CarFeatures` off `Car`) publishes under just the noun, lower-cased
 * (`features`), matching the README's example and what `search_inventory`'s
 * AI card templates read from `attributes`. Falls back to the whole table
 * name (lower-cased) when it doesn't share the main table's prefix.
 */
export function derivePublishedRelationName(table: string, mainTable: string): string {
  const lowerTable = table.toLowerCase();
  const lowerMain = mainTable.toLowerCase();

  let noun = table;
  if (lowerTable.startsWith(`${lowerMain}s`) && /^[_-]/.test(table.slice(mainTable.length + 1))) {
    // Plural main-table prefix, e.g. `cars_features` off a `car`/`cars` table.
    // Tested before the singular-prefix branch below since `lowerMain + 's'`
    // starting is a strict subset of `lowerMain` starting — the singular
    // branch would otherwise always win and this one would never run.
    // Require a separator so `CarSpecs` keeps the noun's leading `s`.
    noun = table.slice(mainTable.length + 1);
  } else if (lowerTable.startsWith(lowerMain) && lowerTable.length > lowerMain.length) {
    noun = table.slice(mainTable.length);
  }
  noun = noun.replace(/^[_-]+/, '') || table;

  return noun.charAt(0).toLowerCase() + noun.slice(1);
}

/** Build the selectable mapping choices for one standard inventory field. */
export function getFieldMappingPrompt(
  field: FieldMappingTarget,
  columns: Array<string | MappingColumn>,
  suggestedColumn?: string,
  keepFixedValue = false,
): FieldMappingPrompt {
  const columnNames = columns
    .filter((column): column is string | MappingColumn => {
      if (typeof column === 'string') {
        return field !== 'price' || !isListingIdLikeColumn(column);
      }
      return isCompatibleFieldColumn(field, column);
    })
    .map((column) => (typeof column === 'string' ? column : column.name));
  const choices: FieldMappingPrompt['choices'] = [
    // With no compatible column at all (and no fixed-value choice) the prompt would
    // have no choices, so skipping stays possible and the save check below fails setup.
    ...(REQUIRED_FIELDS.includes(field) && (FIXED_VALUE_FIELDS.has(field) || columnNames.length > 0)
      ? []
      : [{ name: 'Do not map this field', value: UNMAPPED_FIELD_VALUE }]),
    ...(FIXED_VALUE_FIELDS.has(field)
      ? [{ name: 'Use a fixed value for every row', value: FIXED_VALUE_FIELD_VALUE }]
      : []),
    ...columnNames.map((columnName) => ({
      name: columnName === suggestedColumn ? `${columnName} (suggested)` : columnName,
      value: columnName,
    })),
  ];

  // A saved fixed value wins over a newly suggested column; the column stays a choice.
  let defaultValue =
    keepFixedValue && FIXED_VALUE_FIELDS.has(field)
      ? FIXED_VALUE_FIELD_VALUE
      : suggestedColumn && columnNames.includes(suggestedColumn)
        ? suggestedColumn
        : field === 'currency'
          ? FIXED_VALUE_FIELD_VALUE
          : UNMAPPED_FIELD_VALUE;
  // With nothing recognised for title or price, any preselected column is a guess
  // that Enter would save (a stock count quoted as the price, #43656). The prompt
  // needs some first choice, so make it one that selects no column.
  if (
    defaultValue === UNMAPPED_FIELD_VALUE &&
    REQUIRED_FIELDS.includes(field) &&
    columnNames.length > 0
  ) {
    choices.unshift({ name: 'Choose a column below', value: CHOOSE_COLUMN_VALUE });
    defaultValue = CHOOSE_COLUMN_VALUE;
  }

  return {
    message:
      field === 'images'
        ? 'Which column contains the images? (one URL or path, a PostgreSQL text array, or a JSON array of URLs or {"src": "..."} / {"url": "..."} objects; e.g. ["https://example.com/photo.jpg"]). Absolute http(s) URLs work directly. Site-relative paths such as "/uploads/car-123.jpg" and bare filenames such as "car-123.jpg" work when you enter the public photo base address in Step 6a.'
        : `Which column contains the ${field}?`,
    choices,
    default: defaultValue,
  };
}

/** Build the required unique-listing-id prompt; never invent a column that is not on the table. */
export function getIdColumnPrompt(
  columns: Array<{ name: string; isPrimaryKey?: boolean }>,
  suggestedColumn?: string | null,
): { message: string; choices: Array<{ name: string; value: string }>; default?: string } {
  const columnNames = columns.map((column) => column.name);
  const compositeKey = columns.filter((column) => column.isPrimaryKey).length > 1;
  const defaultColumn =
    suggestedColumn &&
    columnNames.includes(suggestedColumn) &&
    !(
      compositeKey &&
      columns.some((column) => column.name === suggestedColumn && column.isPrimaryKey)
    )
      ? suggestedColumn
      : undefined;

  return {
    message: compositeKey
      ? 'Which column is the unique listing id? This table has a composite key; one key column is not necessarily unique. Choose a verified unique alternative, or expose a stable unique ID through a view.'
      : 'Which column is the unique listing id?',
    choices: columnNames.map((columnName) => ({
      name: columnName === defaultColumn ? `${columnName} (suggested)` : columnName,
      value: columnName,
    })),
    ...(defaultColumn ? { default: defaultColumn } : {}),
  };
}

/** Verify a manually selected alternative to a composite key before saving it. */
export async function verifyUniqueListingIdColumn(
  db: Awaited<ReturnType<typeof introspectDatabase>>['db'],
  schema: string,
  table: string,
  column: string,
): Promise<void> {
  // The setup pool enforces its existing statement timeout. Fail closed if the
  // merchant cannot prove uniqueness within it; sampling alone cannot prove it.
  const quotedColumn = escapeRawFragmentPlaceholders(quoteIfNeeded(column));
  const result = await db.raw<{ rows: Array<{ value: unknown }> }>(
    `SELECT ${quotedColumn} AS value FROM ${qualifiedTable(schema, table)} GROUP BY ${quotedColumn}
     HAVING COUNT(*) > 1 OR ${quotedColumn} IS NULL OR BTRIM(${quotedColumn}::text) = '' LIMIT 1`,
  );
  if (result.rows.length > 0) {
    throw new Error(
      `Unique listing id "${column}" contains duplicate or blank values. Choose a unique alternative or expose a stable unique ID through a view.`,
    );
  }
}

/** Build the optional last-updated prompt; numeric and epoch-valued text columns get a units prompt. */
export function getUpdatedAtColumnPrompt(
  columns: Array<{ name: string }>,
  suggestedColumn?: string | null,
): FieldMappingPrompt {
  const columnNames = columns.map((column) => column.name);
  const defaultColumn =
    suggestedColumn && columnNames.includes(suggestedColumn)
      ? suggestedColumn
      : UNMAPPED_FIELD_VALUE;

  return {
    message: 'Which column is the last-updated timestamp?',
    choices: [
      { name: 'Do not map this field', value: UNMAPPED_FIELD_VALUE },
      ...columnNames.map((columnName) => ({
        name: columnName === suggestedColumn ? `${columnName} (suggested)` : columnName,
        value: columnName,
      })),
    ],
    default: defaultColumn,
  };
}

export function toConfigLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Runtime identifier rules, plus a single-identifier guard so `schema.table` is not a schema. */
export function validatePostgresSchemaName(value: string): true | string {
  const name = value.trim();
  if (!isPostgresIdentifier(name)) {
    return 'Schema must be a nonempty PostgreSQL identifier without a NUL byte.';
  }
  if (name.includes('.')) {
    return 'Schema must be a single identifier, not schema.table.';
  }
  return true;
}

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

/**
 * True for a host that only ever means "this machine" — `localhost`,
 * `127.0.0.1`, `::1`. Inside a Compose deployment that machine is the
 * connector's own container, not the operator's host, so this is also
 * what flags the Docker + loopback DB_HOST trap (#28245, #37400).
 */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host.trim().toLowerCase());
}

export function shouldDefaultToTls(host: string): boolean {
  return !isLoopbackHost(host);
}

/** Default Compose IPAM subnet; override with CONNECTOR_NETWORK_SUBNET when it overlaps. */
export const DEFAULT_COMPOSE_NETWORK_SUBNET = '172.30.0.0/24';
/** Caddy's static address on the default subnet (.2 of the /24). */
export const DEFAULT_COMPOSE_CADDY_IPV4 = '172.30.0.2';
/** Connector's static address on the default subnet (.3 of the /24). */
export const DEFAULT_COMPOSE_CONNECTOR_IPV4 = '172.30.0.3';

export interface ComposeNetworkAddresses {
  subnet: string;
  caddyIpv4: string;
  connectorIpv4: string;
}

/**
 * Parse an IPv4 /24 whose last octet is 0. Caddy is always .2 and the
 * connector .3 so `server.trustedProxies` stays an exact host, not a range.
 */
export function parseComposeNetworkSubnet(value: string): ComposeNetworkAddresses | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/24$/.exec(value.trim());
  if (!match) return undefined;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((n) => n > 255) || octets[3] !== 0) return undefined;
  const prefix = `${octets[0]}.${octets[1]}.${octets[2]}`;
  return { subnet: `${prefix}.0/24`, caddyIpv4: `${prefix}.2`, connectorIpv4: `${prefix}.3` };
}

export function composeNetworkAddressesFromEnv(
  env: Record<string, string | undefined>,
): ComposeNetworkAddresses {
  return (
    parseComposeNetworkSubnet(env['CONNECTOR_NETWORK_SUBNET'] ?? '') ?? {
      subnet: DEFAULT_COMPOSE_NETWORK_SUBNET,
      caddyIpv4: DEFAULT_COMPOSE_CADDY_IPV4,
      connectorIpv4: DEFAULT_COMPOSE_CONNECTOR_IPV4,
    }
  );
}

function isBundledCaddyAddress(existing: string | undefined, caddyIpv4: string): boolean {
  return existing === caddyIpv4 || existing === DEFAULT_COMPOSE_CADDY_IPV4;
}

/** Default `server.port` / Compose health-check and Caddy upstream port. */
const DEFAULT_LISTEN_PORT = 4000;

/**
 * The sample values `.env.example` ships, which `cp .env.example .env` copies
 * into a merchant's real `.env`. They are public (the example file is mirrored),
 * so setup must treat them as "not configured yet" instead of keeping them.
 */
export const PLACEHOLDER_DOMAIN = 'connector.example.com';

/** True for the published `.env.example` API key (`kc_change_me_…`) or any other `change_me` stand-in. */
export function isPlaceholderApiKey(value: string | undefined): boolean {
  return /change_me/i.test(value?.trim() ?? '');
}

/** True for the published `.env.example` domain. */
export function isPlaceholderDomain(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === PLACEHOLDER_DOMAIN;
}

/** Reject a value that is a URL or a host:port rather than a bare DNS name. */
export function isPublicHostname(value: string): boolean {
  return /^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/.test(
    value.trim(),
  );
}

/** Which start recipe the wizard's final "next steps" print block recommends. */
export type ProxyTopology = 'bundled' | 'custom' | 'none';

interface ProxyTopologySelection {
  topology: ProxyTopology;
  trustedProxies: string | undefined;
  composeNetwork?: ComposeNetworkAddresses;
}

async function collectComposeNetwork(
  proposed: ComposeNetworkAddresses,
): Promise<ComposeNetworkAddresses> {
  const keep = await confirm({
    message: `Use Docker network subnet ${proposed.subnet}? Change it if compose reports a pool overlap.`,
    default: true,
  });
  if (keep) return proposed;
  const subnet = await input({
    message: 'Docker network subnet for this Compose project (IPv4 /24):',
    default: proposed.subnet,
    validate: (value) =>
      parseComposeNetworkSubnet(value)
        ? true
        : 'Enter an IPv4 /24 such as 172.30.0.0/24 whose last octet is 0.',
  });
  return parseComposeNetworkSubnet(subnet) ?? proposed;
}

/**
 * The connector reads forwarded headers only from this allowlist, so the value
 * has to match the proxy actually deployed in front of it. `undefined` means no
 * proxy: the raw socket peer is used, which is the fail-closed default.
 *
 * The choice also decides the start recipe the wizard recommends at the end:
 * only `bundled` starts the Compose file's Caddy service, which is the only
 * topology Caddy's internal address is meaningful for.
 */
async function collectTrustedProxies(
  existing: string | undefined,
  existingBind?: string,
  existingEnv: Record<string, string | undefined> = {},
): Promise<ProxyTopologySelection> {
  const proposedNetwork = composeNetworkAddressesFromEnv(existingEnv);
  const bundledCaddyAddress = proposedNetwork.caddyIpv4;
  const bundledProxy = isBundledCaddyAddress(existing, bundledCaddyAddress);
  const topology = await select({
    message: 'Which reverse proxy will sit in front of the connector?',
    choices: [
      {
        name: `The bundled Docker HTTPS proxy — Caddy at ${bundledCaddyAddress} (recommended)`,
        value: 'bundled' as const,
      },
      { name: 'A different proxy (enter its IPs/CIDRs)', value: 'custom' as const },
      { name: 'None — the connector is exposed directly', value: 'none' as const },
    ],
    // "None" saves no trustedProxies; its only marker is CONNECTOR_BIND=0.0.0.0
    // in the existing .env, so a None install must not rerun defaulting to
    // bundled (which would drop CONNECTOR_BIND and strand the connector).
    default:
      existing === undefined
        ? existingBind === '0.0.0.0'
          ? ('none' as const)
          : ('bundled' as const)
        : bundledProxy
          ? ('bundled' as const)
          : ('custom' as const),
  });

  if (topology === 'none') return { topology, trustedProxies: undefined };
  if (topology === 'bundled') {
    const composeNetwork = await collectComposeNetwork(proposedNetwork);
    return { topology, trustedProxies: composeNetwork.caddyIpv4, composeNetwork };
  }

  // Through Docker's published port on Linux, a proxy on this host reaches the
  // connector from the Compose network's gateway, not from 127.0.0.1.
  const dockerGateway = proposedNetwork.subnet.replace(/0\/24$/, '1');
  const proxies = await input({
    message:
      'Trusted proxy IPs/CIDRs (comma-separated; if the proxy is on this Linux host and ' +
      `the connector runs in Docker, enter ${dockerGateway}, not 127.0.0.1):`,
    default: bundledProxy ? undefined : existing,
    validate: (value) =>
      value.trim() ? true : 'Enter the direct proxy IPs/CIDRs, or choose "None" instead.',
  });
  return { topology, trustedProxies: proxies.trim() };
}

const SKIP_MANUAL_RELATION = '\0none';

export const EMPTY_RELATION_FK_HINT =
  'No foreign keys point at this table/view. Photos stored in a child table have to be added here, or as a row-level images column.';

async function collectConfiguredRelation(options: {
  suggestion: RelationSuggestion;
  relTable: IntrospectedTable;
  relationSchema: string;
  selectedTableName: string;
  parentColumns: IntrospectedColumn[];
  idColumn: string;
  existingRelation: RelationConfig | undefined;
  existingRelationName: string | undefined;
  db: Awaited<ReturnType<typeof introspectDatabase>>['db'];
  usedPublishedNames: Set<string>;
}): Promise<{ name: string; relation: RelationConfig } | undefined> {
  const {
    suggestion,
    relTable,
    relationSchema,
    selectedTableName,
    parentColumns,
    idColumn,
    existingRelation,
    existingRelationName,
    db,
    usedPublishedNames,
  } = options;

  // Several listing columns can point at one photo table, and a lookup may
  // already own `table__column`.
  const relationName =
    existingRelationName ??
    (suggestion.fromListing
      ? `${suggestion.table}__${suggestion.toColumn}_photos`
      : `${suggestion.table}__${suggestion.foreignKeyColumn}`);

  const saved = readSavedRelation(existingRelation, relTable.columns);
  const relationType = saved.relationType ?? suggestion.relationType;

  // A type/kind/category-like column (e.g. Image.type) distinguishes
  // customer-facing gallery/featured photos from thumbnails, icons, and
  // invoices the same table can also store — detect it up front so it can
  // both be offered in the "expose" checkbox below and drive the filter
  // prompt further down.
  const typeColumn = relationType === 'images' ? suggestImageTypeColumn(relTable.columns) : null;
  // `_at` dates stay hidden here as they do in the row attribute list.
  const isExposable = (col: IntrospectedColumn) =>
    isAttributeEligibleColumn(col) && !(isTemporalColumn(col) && /(At|_at)$/.test(col.name));
  const selectableColumns = relTable.columns.filter((col) => {
    if (saved.columnNames.has(col.name)) return true;
    if (col.name === suggestion.foreignKeyColumn || col.isPrimaryKey) return false;
    // Only the URL field (via `imageUrlField`) and the type column (via
    // `filter`) ever influence a mapped item for an images relation —
    // every other column would be queried and then silently discarded,
    // which reads as "expose" without exposing anything (#27231).
    if (relationType === 'images') {
      return isImageUrlColumn(col) || col.name === typeColumn;
    }
    // Same text/numeric/enum allowlist as row attributes — bytea/geometry
    // would ship as Buffer JSON inside a generic relation's attributes.
    return isExposable(col);
  });
  const defaultColumn =
    relationType === 'images'
      ? pickImageUrlColumn(selectableColumns)
      : relationType === 'features'
        ? // Date and time columns are offered unticked.
          pickFlattenColumn(selectableColumns.filter((col) => !isTemporalColumn(col)))
        : undefined;
  if (selectableColumns.length === 0) {
    const hasBinaryColumn = relTable.columns.some(
      (col) => col.name !== suggestion.foreignKeyColumn && !col.isPrimaryKey && !isExposable(col),
    );
    console.log(
      `\nNote: ${suggestion.table} has no eligible columns to expose. ` +
        (hasBinaryColumn
          ? 'A blob/binary column cannot become images[] or a relation attribute.'
          : relationType === 'images'
            ? 'No text column there looks like an image URL or path.'
            : 'To publish values from a table it links to, expose them through a view.'),
    );
    return undefined;
  }
  const selectedColumns = await checkbox({
    message: `Select columns from ${suggestion.table} to expose:`,
    choices: selectableColumns.map((col) => ({
      name: col.name,
      value: col.name,
      checked:
        saved.columnNames.has(col.name) ||
        (saved.needsDefaults && (col.name === defaultColumn?.name || col.name === typeColumn)),
    })),
  });
  const selectedColumnNames = new Set(selectedColumns);
  const { fieldsMap, aliasByColumn } = mapRelationFields(
    saved,
    selectableColumns.map((col) => col.name).filter((name) => selectedColumnNames.has(name)),
    quoteIfNeeded,
  );
  if (Object.keys(fieldsMap).length === 0) {
    console.log(
      `\nNote: no columns selected from ${suggestion.table}, so the relation is not added.`,
    );
    return undefined;
  }

  const relation: RelationConfig = {
    schema: relationSchema,
    table: suggestion.table,
    foreignKey: quoteIfNeeded(suggestion.foreignKeyColumn),
    referenceKey: quoteIfNeeded(suggestion.toColumn ?? idColumn),
    fields: fieldsMap,
    ...(existingRelation?.filter !== undefined ? { filter: existingRelation.filter } : {}),
    ...(existingRelation?.orderBy &&
    carriedColumnStillApplies(existingRelation.orderBy.column, true, relTable.columns)
      ? { orderBy: existingRelation.orderBy }
      : {}),
  };

  if (relationType === 'images') {
    const urlCol = pickImageUrlColumn(
      relTable.columns.filter((c) => selectedColumnNames.has(c.name)),
    );
    const imageUrlField =
      saved.selector !== undefined && Object.hasOwn(fieldsMap, saved.selector)
        ? saved.selector
        : urlCol && aliasByColumn.get(urlCol.name);
    if (imageUrlField !== undefined) {
      relation['imageUrlField'] = imageUrlField;
    }

    const orderColumn = relation.orderBy
      ? relTable.columns.find((col) => unquoteIdentifier(relation.orderBy!.column) === col.name)
      : relTable.columns.find((col) =>
          /^(sort_?order|position|order|is_?primary)$/i.test(col.name),
        );
    if (orderColumn) {
      const defaultDirection = /^is_?primary$/i.test(orderColumn.name) ? 'desc' : 'asc';
      const useOrder = await confirm({
        message: `Order images by ${orderColumn.name}?`,
        // First setup: the merchant's own order. A rerun keeps the saved answer.
        default: existingRelation ? Boolean(existingRelation.orderBy) : true,
      });
      if (useOrder) {
        relation['orderBy'] = relation.orderBy ?? {
          column: quoteIfNeeded(orderColumn.name),
          direction: defaultDirection,
        };
      } else {
        delete relation.orderBy;
      }
    }

    // Offer a filter matching the README's `type = 'gallery' OR type =
    // 'featured'` shape when a type/kind/category column exists; `filter`
    // is a raw SQL predicate the relation query applies directly against
    // the source column (see queryRelation), independent of the `fields`
    // map above. A hand-written predicate may hide private rows using clauses
    // these checkboxes cannot express. Keep it verbatim instead of replacing
    // it with a broader, type-only predicate on a rerun.
    if (typeColumn) {
      const pkColumn = relTable.columns.find((col) => col.isPrimaryKey);
      const { values: distinctTypeValues, hasNull: sampleHasNull } =
        await collectDistinctColumnValues(
          db,
          relationSchema,
          suggestion.table,
          typeColumn,
          pkColumn?.name,
        );
      // With no sampled types (named or SQL NULL), preserve a saved policy
      // and let a new mapping defer photos until a later run can offer them.
      if (distinctTypeValues.length > 0 || sampleHasNull || existingRelation === undefined) {
        const presentedValues = distinctTypeValues.slice(0, IMAGE_TYPE_VALUE_PROMPT_LIMIT);
        const savedFilter = existingRelation?.filter;
        const savedValues = presentedValues.filter((value) =>
          savedFilter?.includes(toConfigLiteral(value)),
        );
        const nullPredicate = `${quoteIfNeeded(typeColumn)} IS NULL`;
        const savedHasNull =
          savedFilter !== undefined &&
          normalizeFilterClause(savedFilter).includes(normalizeFilterClause(nullPredicate));
        const savedTypeFilter = [
          ...savedValues.map((value) => imageTypeFilterPredicate(typeColumn, value)),
          ...(savedHasNull ? [nullPredicate] : []),
        ].join(' OR ');
        const customFilter =
          savedFilter !== undefined &&
          normalizeFilterClause(savedFilter) !== normalizeFilterClause('FALSE') &&
          normalizeFilterClause(savedFilter) !== normalizeFilterClause(savedTypeFilter);
        if (distinctTypeValues.length > presentedValues.length) {
          console.log(
            `\n"${typeColumn}" has more than ${IMAGE_TYPE_VALUE_PROMPT_LIMIT} distinct values. Offering the first ${presentedValues.length}; re-run setup after narrowing the column down if a customer-facing value is missing.`,
          );
        }
        if (customFilter) {
          console.log(
            `\nKeeping the existing custom filter on ${suggestion.table}: ${savedFilter}`,
          );
        } else {
          const includedValues = await checkbox({
            message:
              presentedValues.length === 0 && !sampleHasNull
                ? `No "${typeColumn}" values found on ${suggestion.table}. Leave the choice unchecked to defer publishing photos until types are available.`
                : `Which "${typeColumn}" values on ${suggestion.table} are customer-facing photos? (unchecked values — e.g. thumbnails, icons, invoices — are left out of images[])`,
            choices: [
              ...presentedValues.map((value) => ({
                name: value,
                value,
                checked: existingRelation
                  ? existingRelation.filter !== undefined &&
                    existingRelation.filter.includes(toConfigLiteral(value))
                  : /gallery|featured|photo|primary|main|hero/i.test(value),
              })),
              ...(sampleHasNull
                ? [
                    {
                      name: 'No type',
                      value: NO_IMAGE_TYPE_VALUE,
                      checked: Boolean(existingRelation && savedHasNull),
                    },
                  ]
                : []),
              {
                name: 'Include every type (including thumbnails, icons, invoices, and values not shown)',
                value: INCLUDE_EVERY_IMAGE_TYPE_VALUE,
                // A saved relation without a filter is the earlier Include
                // every type choice; defaulting it off would silently narrow
                // the photos on an unrelated setup rerun.
                checked: existingRelation !== undefined && existingRelation.filter === undefined,
              },
            ],
          });
          // No checked types means no photos, including when clearing a saved
          // filter. Only the explicit all-types choice may remove the predicate.
          if (!includedValues.includes(INCLUDE_EVERY_IMAGE_TYPE_VALUE)) {
            relation['filter'] =
              includedValues.length > 0
                ? includedValues
                    .map((value) => imageTypeFilterPredicate(typeColumn, value))
                    .join(' OR ')
                : 'FALSE';
          } else {
            delete relation.filter;
          }
        }
      }
    }
  } else if (relationType === 'features') {
    const nameCol = pickFlattenColumn(
      relTable.columns.filter((c) => selectedColumnNames.has(c.name)),
    );
    // A saved `flatten` stays while its column is ticked and no column was added.
    const keepSavedFlatten =
      saved.selectorColumn != null &&
      selectedColumnNames.has(saved.selectorColumn) &&
      selectedColumns.every((name) => saved.columnNames.has(name));
    // Flattening publishes only one field. Keep multiple selected columns as
    // relation objects so every column offered as "expose" reaches the item.
    const flatten = keepSavedFlatten
      ? saved.selector
      : nameCol && Object.keys(fieldsMap).length === 1
        ? aliasByColumn.get(nameCol.name)
        : undefined;
    if (flatten !== undefined) {
      relation['flatten'] = flatten;
      // Keep this explicit in generated config. Runtime also treats omitted
      // legacy values as enabled so upgraded connectors gain the behavior.
      const joinTypesComparable = areJoinColumnsComparable(
        relTable.columns.find((column) => column.name === suggestion.foreignKeyColumn),
        parentColumns.find((column) => column.name === suggestion.toColumn),
      );
      // Keep an explicit saved opt-out on a compatible rerun. New relations
      // and incompatible joins still follow the join-type check (#41008).
      relation['searchable'] = joinTypesComparable && existingRelation?.searchable !== false;
      if (!joinTypesComparable) {
        // Search compares the join columns directly (42883 otherwise, #36279).
        console.log(
          `\nNote: ${suggestion.table}.${suggestion.foreignKeyColumn} and ` +
            `${selectedTableName}.${suggestion.toColumn} have different types, so ` +
            `${suggestion.table} is served as features but not searched.`,
        );
      }
    }
  }

  // The map key (`relationName`) stays the disambiguated `table__foreignKey`
  // key so two FKs onto the same child table can't collide (#26144). A
  // flatten/generic relation's runtime *output* attribute is published
  // under a separate, stable semantic name instead — the disambiguated
  // key is an internal collision guard, not a customer-facing name.
  if (relationType === 'features' || relationType === 'generic') {
    const basePublishedName =
      existingRelation?.publishAs ??
      derivePublishedRelationName(suggestion.table, selectedTableName);
    let publishedName = basePublishedName;
    for (let suffix = 2; usedPublishedNames.has(publishedName); suffix++) {
      publishedName = `${basePublishedName}_${suffix}`;
    }
    usedPublishedNames.add(publishedName);
    relation['publishAs'] = publishedName;
  }

  return { name: relationName, relation };
}

function printInventorySortIndexHint(
  schema: string,
  table: IntrospectedTable,
  idColumn: string,
  updatedAtColumn: string | undefined,
  updatedAtType: string,
): void {
  if (isTextTypeName(updatedAtType)) {
    console.log(
      `   No index can serve the order of GET /inventory while "${updatedAtColumn}" is a text column: ` +
        'every inventory page sorts the whole table. Expose a real timestamp through a view to avoid this.',
    );
    console.log('');
    return;
  }
  // GET /inventory and its /health sample sort `<sortColumn> DESC NULLS LAST, <idColumn> DESC`.
  // Only this composite index can serve that order; the read-only connector cannot create it,
  // so print the statement for the operator to run by hand.
  const sortIndexColumn = updatedAtColumn ?? idColumn;
  const sortIndexClause =
    sortIndexColumn === idColumn
      ? `${quoteIfNeeded(sortIndexColumn)} DESC NULLS LAST`
      : `${quoteIfNeeded(sortIndexColumn)} DESC NULLS LAST, ${quoteIfNeeded(idColumn)} DESC`;
  const relation = `${quoteIfNeeded(schema)}.${quoteIfNeeded(table.name)}`;
  if (table.kind === 'view') {
    console.log(
      `   ${relation} is a view, which PostgreSQL cannot index. Index the underlying table on the ` +
        `columns behind (${sortIndexClause}), or select a materialized view instead; without ` +
        'a usable index, every inventory page sorts the whole view.',
    );
    console.log('');
    return;
  }
  console.log(
    '   Create this index so GET /inventory can use it (the connector is read-only and ' +
      'cannot create it itself); without it, every inventory page sorts the whole table:',
  );
  // PostgreSQL refuses CONCURRENTLY on a partitioned parent.
  if (table.partitioned) {
    console.log('   This table is partitioned, so the statement blocks writes while it builds.');
  }
  console.log(
    `   CREATE INDEX ${table.partitioned ? '' : 'CONCURRENTLY '}kasbly_connector_sort_idx ON ` +
      `${relation} (${sortIndexClause});`,
  );
  console.log('');
}
export async function runWizard(): Promise<void> {
  console.log('\n🔧 Kasbly Connector Setup\n');

  const envPath = resolve('.env');
  const hasExistingEnv = existsSync(envPath);
  const existingEnv = hasExistingEnv ? parse(readFileSync(envPath, 'utf-8')) : {};
  // Same target `npm start` and `npm run validate` read: CONFIG_PATH from the
  // process environment, else from the .env the CLI loads, else the default.
  const configPathSetting = process.env['CONFIG_PATH'] ?? existingEnv['CONFIG_PATH'];
  const configPath = resolve(configPathSetting ?? 'connector.config.yml');
  const hasCustomConfigPath = configPathSetting !== undefined;
  const hasExistingConfig = existsSync(configPath);
  if (hasExistingConfig || hasExistingEnv) {
    const overwriteExisting = await confirm({
      message:
        'Existing connector configuration was found. Continue and create timestamped backups before saving?',
      default: false,
    });
    if (!overwriteExisting) {
      console.log('Setup cancelled. Existing files were not changed.');
      return;
    }
  }

  let existingConfig: ConnectorConfig | undefined;
  if (hasExistingConfig) {
    try {
      existingConfig = loadExistingSetupConfig(configPath, envPath);
    } catch (error) {
      console.warn(
        `Could not read ${configPath} (${error instanceof Error ? error.message : String(error)}). ` +
          'Starting from defaults; your existing files are backed up before anything is written.',
      );
    }
  }
  // `cp .env.example .env` leaves the public placeholder key in place; keeping it
  // as the live key (and skipping the first-run "Generate API key?") would hand
  // out a secret anyone can read in the repository.
  const savedApiKey = existingEnv['CONNECTOR_API_KEY']?.trim() || undefined;
  const existingApiKey = isPlaceholderApiKey(savedApiKey) ? undefined : savedApiKey;
  const existingPendingApiKey = existingEnv['CONNECTOR_API_KEY_PENDING']?.trim() || undefined;

  // Step 1: Database Connection
  console.log('Step 1: Database Connection');
  const dbType = await select({
    message: 'Database type:',
    choices: [{ name: 'PostgreSQL', value: 'postgres' as const }],
  });
  const dbHost = await input({
    message: 'Host:',
    default: getSetupHostDefault(existingConfig?.database.host),
  });
  const dbPort = await input({
    message: 'Port:',
    default: String(existingConfig?.database.port ?? 5432),
  });
  const dbName = await input({
    message: 'Database name:',
    default: existingConfig?.database.database,
    validate: (value) => value.trim() !== '' || 'Database name is required',
  });
  const dbUser = await input({
    message: 'Username:',
    default: existingConfig?.database.user,
    validate: (value) => value.trim() !== '' || 'Username is required',
  });
  // Password prompts deliberately have no default. Reuse the validated existing
  // value on edits so a mapping-only change does not require re-entering it —
  // but only while the connection target is unchanged. A saved password belongs
  // to one host/port/database/user; sending it to a different target would
  // fail (or leak it to another server), and leave no way to supply a new one.
  const savedDatabase = existingConfig?.database;
  const reusableSavedPassword =
    savedDatabase !== undefined &&
    savedDatabase.password !== undefined &&
    savedDatabase.host === dbHost &&
    savedDatabase.port === parseInt(dbPort, 10) &&
    savedDatabase.database === dbName &&
    savedDatabase.user === dbUser
      ? savedDatabase.password
      : undefined;
  const promptForDbPassword = (): Promise<string> =>
    password({
      message: 'Password:',
      mask: true,
      // A password carrying both a single quote and a double quote, backslash or `$`
      // makes serializeEnvValue throw when the .env is written at the end of the
      // wizard — by then connector.config.yml may already be on disk with no
      // matching .env (#27786). Reject it here, before ~30 more prompts run.
      validate: (value) => {
        try {
          serializeEnvValue(value);
          return true;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    });
  let dbPassword = reusableSavedPassword ?? (await promptForDbPassword());
  const requiresTls = await confirm({
    message: 'Does this database require TLS?',
    default: existingConfig?.database.ssl ?? shouldDefaultToTls(dbHost),
  });
  const tls = await collectTlsSettings(
    requiresTls,
    existingConfig?.database.ssl
      ? {
          ca: existingConfig.database.sslCa,
          rejectUnauthorized: existingConfig.database.sslRejectUnauthorized,
        }
      : undefined,
  );
  const dbSchema = await input({
    message: 'PostgreSQL schema:',
    default: existingConfig?.resources.inventory.schema ?? 'public',
    validate: validatePostgresSchemaName,
  });
  const selectedSchema = dbSchema?.trim() || 'public';

  console.log('\nConnecting...');
  const connectOptions = (): Parameters<typeof introspectDatabase>[0] => ({
    type: dbType,
    host: dbHost,
    port: parseInt(dbPort, 10),
    database: dbName,
    user: dbUser,
    password: dbPassword,
    ssl: tls.enabled,
    sslCa: tls.ca,
    sslRejectUnauthorized: tls.rejectUnauthorized,
    schema: selectedSchema,
  });
  let connection: Awaited<ReturnType<typeof introspectDatabase>>;
  try {
    connection = await introspectDatabase(connectOptions());
  } catch (error) {
    // 28P01 = invalid_password. Credentials get rotated, so give the operator
    // one chance to type the new password instead of ending the run (and having
    // every rerun resend the same rejected one).
    if (!isPasswordAuthFailure(error)) throw error;
    console.warn(
      `The database rejected the password for user "${dbUser}" (${error instanceof Error ? error.message : String(error)}). Enter the current password to try again.`,
    );
    dbPassword = await promptForDbPassword();
    connection = await introspectDatabase(connectOptions());
  }
  const { db, result } = connection;
  if (connection.retriedWithTls) {
    tls.enabled = true;
    tls.rejectUnauthorized = true;
    console.log('Plaintext connection was rejected; retried with verified TLS.');
  }
  console.log(`✓ Connected! Found ${result.tables.length} tables or views.\n`);

  if (result.tables.length === 0) {
    await db.destroy();
    throw new Error(`No tables or views in schema ${selectedSchema} — pick another schema.`);
  }

  // Step 2: Select Inventory Table
  console.log('Step 2: Select Your Inventory Table');
  const tableChoices = result.tables.sort(compareSetupTablesByRowCount).map((t) => ({
    name: formatSetupTableChoice(t),
    value: t.name,
  }));

  const selectedTableName = await select({
    message: 'Which table contains your products/inventory?',
    choices: tableChoices,
    default: tableChoices.some(
      (choice) => choice.value === existingConfig?.resources.inventory.table,
    )
      ? existingConfig?.resources.inventory.table
      : undefined,
  });

  const selectedTable = result.tables.find((t) => t.name === selectedTableName)!;

  if (selectedTable.columns.length === 0) {
    const message = `Cannot save configuration: this ${selectedTable.kind} has no readable columns — grant SELECT or pick another object.`;
    console.error(message);
    await db.destroy();
    throw new Error(message);
  }

  const variantStop = await adviseVariantLayout({
    selectedTable: selectedTableName,
    tables: result.tables,
    foreignKeys: result.foreignKeys,
    schema: selectedSchema,
    dbUser,
    savedTable: existingConfig?.resources.inventory.table,
    quote: quoteIfNeeded,
  });
  if (variantStop) {
    await db.destroy();
    throw new Error(variantStop);
  }

  await markTranslatedColumns({
    db,
    schema: selectedSchema,
    mainTable: selectedTableName,
    tables: result.tables,
    foreignKeys: result.foreignKeys,
  });

  // Step 3: Field Mapping
  console.log('\nStep 3: Field Mapping');
  const existingInventory = existingConfig?.resources.inventory;
  const sameTable =
    existingInventory !== undefined &&
    existingInventory.table === selectedTableName &&
    (existingInventory.schema ?? selectedSchema) === selectedSchema;
  const columnLanguage = await askColumnLanguage(
    selectedTable.columns,
    sameTable ? existingInventory : undefined,
  );
  const suggestions = suggestFieldMappings(selectedTable.columns, columnLanguage);
  const suggestedAttributes = new Map(
    suggestions
      .filter((suggestion) => suggestion.mappingType === 'attribute')
      .map((suggestion) => [suggestion.columnName, suggestion.suggestedMapping]),
  );
  const suggestedId =
    getExistingMappingSelection(
      existingInventory?.idColumn,
      selectedTable.columns.map((column) => column.name),
    ) ?? suggestIdColumn(selectedTable.columns);
  const idPrompt = getIdColumnPrompt(selectedTable.columns, suggestedId);
  const idColumn = await select(idPrompt);
  if (!selectedTable.columns.some((column) => column.name === idColumn)) {
    const message = `Cannot save configuration: unique listing id "${idColumn}" is not a column on this ${selectedTable.kind}.`;
    console.error(message);
    await db.destroy();
    throw new Error(message);
  }
  if (selectedTable.columns.filter((column) => column.isPrimaryKey).length > 1) {
    try {
      await verifyUniqueListingIdColumn(db, selectedSchema, selectedTableName, idColumn);
    } catch (error) {
      console.error(
        `Cannot save configuration: ${error instanceof Error ? error.message : String(error)}`,
      );
      await db.destroy();
      throw error;
    }
  }
  const suggestedUpdatedAt =
    getExistingMappingSelection(
      existingInventory?.updatedAtColumn,
      selectedTable.columns.map((column) => column.name),
    ) ?? suggestUpdatedAtColumn(selectedTable.columns);
  const selectedUpdatedAt = await select(
    getUpdatedAtColumnPrompt(selectedTable.columns, suggestedUpdatedAt),
  );
  const updatedAtColumn =
    selectedUpdatedAt === UNMAPPED_FIELD_VALUE ? undefined : selectedUpdatedAt;
  const updatedAtColumnMeta = selectedTable.columns.find(
    (column) => column.name === updatedAtColumn,
  );
  const updatedAtType = updatedAtColumnMeta?.type.trim().toLowerCase() ?? '';
  let updatedAtEpoch: 's' | 'ms' | undefined;
  const numericUpdatedAt =
    /^(smallint|integer|bigint|decimal|numeric|real|double precision|float)/.test(updatedAtType);
  const textUpdatedAt = updatedAtColumnMeta !== undefined && isTextColumn(updatedAtColumnMeta);
  if (updatedAtColumn && (numericUpdatedAt || textUpdatedAt)) {
    const sample = await sampleUpdatedAtValue(
      db,
      selectedSchema,
      selectedTableName,
      updatedAtColumn,
    );
    // Numeric columns always need units. Text columns only do when the sample
    // is Unix-epoch digits (or a previous answer already stored units), so ISO
    // date strings keep the instant comparison and omit `updatedAtEpoch`.
    // Saved units only carry over for the same table and last-updated column,
    // like `sameStatusColumn` below: they say nothing about a different column.
    const savedUpdatedAtEpoch =
      sameTable &&
      getExistingMappingSelection(existingInventory.updatedAtColumn, [updatedAtColumn]) ===
        updatedAtColumn
        ? existingInventory.updatedAtEpoch
        : undefined;
    if (numericUpdatedAt || sample !== undefined || savedUpdatedAtEpoch) {
      updatedAtEpoch = await select(getUpdatedAtEpochPrompt(sample, savedUpdatedAtEpoch));
    }
  }
  const allColumnNames = selectedTable.columns.map((c) => c.name);

  // Values held in their own tables (`products.brand_id` -> `brands.name`).
  // Asked first: an accepted category lookup answers the category question.
  const { lookups, skippedLookups, askedLookupRelations, offeredColumns } = await collectLookups({
    suggestions: suggestLookups(selectedTableName, idColumn, result.tables, result.foreignKeys),
    existingInventory: sameTable ? existingInventory : undefined,
    selectedSchema,
    tables: result.tables,
    fieldSuggestions: suggestions,
    quote: quoteIfNeeded,
  });
  const joins = await collectJoins({
    suggestions: suggestJoins(
      selectedTableName,
      result.tables,
      result.foreignKeys,
      pickImageUrlColumn,
    ),
    existingInventory: sameTable ? existingInventory : undefined,
    selectedSchema,
    listingTable: selectedTable,
    tables: result.tables,
    takenNames: [
      ...Object.entries(lookups).map(([name, relation]) => relation.publishAs ?? name),
      ...suggestions.map((suggestion) => suggestion.suggestedMapping),
      ...allColumnNames,
      ...(sameTable && existingInventory.fields.category !== undefined ? ['category'] : []),
      ...(sameTable ? Object.keys(existingInventory.attributes ?? {}) : []),
    ],
    quote: quoteIfNeeded,
  });
  // Keys a lookup or a list through a join table publishes, so nothing else may.
  const lookupNames = new Set([
    ...Object.entries(lookups).map(([name, relation]) => relation.publishAs ?? name),
    ...joins.names,
  ]);

  // A status held in its own table (`products.status_id` -> `statuses.name`).
  const statusLookup = await suggestStatusLookup({
    db,
    schema: selectedSchema,
    tableName: selectedTableName,
    columns: selectedTable.columns,
    tables: result.tables,
    foreignKeys: result.foreignKeys,
    quote: quoteIfNeeded,
  });

  const fieldMappings: Partial<Record<FieldMappingTarget, string>> = {};
  let statusValues: StatusValuesConfig | undefined;
  let unmappedStatusValues: string[] = [];
  let unknownStatusPolicy: UnknownStatusPolicy | undefined;
  let priceSettings: PriceSettings = {};
  // A lookup's key column is published through the lookup, not as an id value.
  const mappedColumnNames = new Set(
    Object.values(lookups).map((relation) => unquoteIdentifier(relation.referenceKey)),
  );
  for (const field of FIELD_MAPPING_TARGETS) {
    if (lookupNames.has(field)) continue;
    const suggestedColumn =
      suggestions.find(
        (suggestion) => suggestion.mappingType === 'field' && suggestion.suggestedMapping === field,
      )?.columnName ??
      (field === 'status'
        ? (statusLookup.suggestedColumn ?? suggestSoldColumn(selectedTable.columns))
        : undefined);
    const existingMapping = existingInventory?.fields[field];
    const existingSelection = getExistingMappingSelection(existingMapping, allColumnNames);
    // Missing fields.images on a same-table rerun is the saved "Do not map"
    // choice. Falling back to the inferred column remaps thumbnails the
    // operator already skipped.
    const keepSavedImageSkip =
      field === 'images' && sameTable && existingSelection === undefined && !existingMapping;
    const prompt = getFieldMappingPrompt(
      field,
      selectedTable.columns.map((column) => ({
        ...column,
        isStatusLookup: statusLookup.lookupColumns.has(column.name),
      })),
      keepSavedImageSkip ? undefined : (existingSelection ?? suggestedColumn),
      !existingSelection && existingMapping?.startsWith("'") === true,
    );
    let selectedValue = await select(prompt);
    while (selectedValue === CHOOSE_COLUMN_VALUE) {
      console.log(
        `\nNo column is preselected for ${field}. Move to the column that holds it and press Enter. ` +
          'If no column does, press Ctrl+C, expose one through a view and run setup again.',
      );
      selectedValue = await select(prompt);
    }

    if (selectedValue === UNMAPPED_FIELD_VALUE) {
      // No config key records "there is no status column", so the one chance the
      // operator gets to learn what an unmapped status means is right here.
      if (field === 'status') {
        console.log(
          `\nNo status column mapped: every listing will be reported as ${UNMAPPED_STATUS_FALLBACK}. ` +
            'Map a status column if some listings are not available.',
        );
      }
      continue;
    }
    if (selectedValue === FIXED_VALUE_FIELD_VALUE) {
      const fixedValue =
        field === 'status'
          ? await select<InventoryStatus>({
              message: 'Fixed Kasbly status for every row:',
              choices: INVENTORY_STATUSES.map((status) => ({ name: status, value: status })),
              default: getFixedConfigValue(existingMapping) as InventoryStatus | undefined,
            })
          : await input({
              message: `Fixed ${field} value for every row:`,
              default: getFixedConfigValue(existingMapping),
              validate: (value) => {
                const trimmed = value.trim();
                if (!trimmed) return 'A fixed value is required.';
                if (trimmed.includes("'")) return 'Fixed values cannot contain single quotes.';
                return true;
              },
            });
      fieldMappings[field] = toConfigLiteral(fixedValue.trim());
      continue;
    }

    fieldMappings[field] = quoteIfNeeded(selectedValue);
    mappedColumnNames.add(selectedValue);
    if (field === 'price') {
      // A saved answer stays with the column it described.
      const samePriceColumn =
        sameTable &&
        getExistingMappingSelection(existingMapping, [selectedValue]) === selectedValue;
      priceSettings = await collectPriceSettings({
        columns: selectedTable.columns,
        priceColumn: selectedValue,
        saved: samePriceColumn ? existingInventory : undefined,
        quote: quoteIfNeeded,
      });
    }
    if (field === 'status') {
      const sameStatusColumn =
        existingInventory !== undefined &&
        existingInventory.table === selectedTableName &&
        (existingInventory.schema ?? selectedSchema) === selectedSchema &&
        getExistingMappingSelection(existingInventory.fields.status, [selectedValue]) ===
          selectedValue;
      const lookup = findStatusLookup(
        selectedTableName,
        selectedValue,
        result.tables,
        result.foreignKeys,
      );
      const collected = await collectStatusValues(
        db,
        selectedSchema,
        selectedTableName,
        selectedValue,
        idColumn,
        updatedAtColumn,
        sameStatusColumn ? existingInventory.statusValues : undefined,
        lookup && (await readStatusNames(db, selectedSchema, lookup, quoteIfNeeded)),
        sameStatusColumn ? existingInventory.unmappedStatusValues : undefined,
      );
      // A present empty block records the choice to leave every value unmapped.
      // Omitting it restores the English defaults when the config is loaded.
      ({ statusValues, unmappedStatusValues } = collected);
      unknownStatusPolicy = await select<UnknownStatusPolicy>({
        message: 'How should newly observed source statuses be exposed until you map them?',
        choices: ['DRAFT', 'RESERVED', 'SOLD', 'EXPIRED'].map((status) => ({
          name: status,
          value: status as UnknownStatusPolicy,
        })),
        default: existingInventory?.unknownStatusPolicy ?? 'DRAFT',
      });
    }
  }

  const missingRequiredMappings = ['title', 'price', 'currency'].filter(
    (field) => !fieldMappings[field as FieldMappingTarget],
  );
  if (missingRequiredMappings.length > 0) {
    await db.destroy();
    // A failed setup must exit non-zero, not look like a finished one with no files.
    throw new Error(formatMissingRequiredMappingsError(missingRequiredMappings));
  }

  // Step 3a: Listing URL
  // A per-row customer-facing listing page, published as `attributes.url` —
  // the key `resolvePublicListingUrl` reads first (packages/shared's
  // listing-url.ts). This gets its own prompt, next to the images mapping
  // above, instead of only being reachable through the generic "additional
  // attributes" checkbox below: a `permalink`/`href`-shaped column is
  // otherwise just another easy-to-miss unchecked extra column, and every
  // default AI card ends with a dead 🔗 after a green Test connection
  // (#25311, #28246).
  console.log('\nStep 3a: Listing URL');
  const suggestedListingUrlColumn = suggestions.find(
    (suggestion) => suggestion.mappingType === 'attribute' && suggestion.suggestedMapping === 'url',
  )?.columnName;
  const existingListingUrlColumn = getExistingMappingSelection(
    existingConfig?.resources.inventory.attributes?.['url'],
    allColumnNames,
  );
  const listingUrlCandidates = allColumnNames.filter(
    (name) => !mappedColumnNames.has(name) && name !== idColumn && name !== updatedAtColumn,
  );
  let listingUrlColumn: string | undefined;
  // Always ask, even with zero remaining candidates (every column already
  // claimed by a field/id/updatedAt mapping) — mirrors getUpdatedAtColumnPrompt's
  // always-shown "Do not map" choice below rather than silently disappearing,
  // so the operator always gets the explicit "or set a template in Kasbly"
  // reminder instead of only the generic column list further down.
  {
    const defaultListingUrlColumn = existingListingUrlColumn ?? suggestedListingUrlColumn;
    const selectedListingUrl = await select({
      message:
        'Which column is the per-row customer-facing listing page (permalink / href / canonical ' +
        'URL)? Skip this only if you will set a listing URL template on this source in Kasbly instead.',
      choices: [
        {
          name: 'Skip — rely on a Kasbly-side listing URL template',
          value: UNMAPPED_FIELD_VALUE,
        },
        ...listingUrlCandidates.map((name) => ({
          name: name === defaultListingUrlColumn ? `${name} (suggested)` : name,
          value: name,
        })),
      ],
      default:
        defaultListingUrlColumn && listingUrlCandidates.includes(defaultListingUrlColumn)
          ? defaultListingUrlColumn
          : UNMAPPED_FIELD_VALUE,
    });
    if (selectedListingUrl !== UNMAPPED_FIELD_VALUE) {
      listingUrlColumn = selectedListingUrl;
      mappedColumnNames.add(selectedListingUrl);
    }
  }

  // Let user select which remaining columns to include as attributes. Columns
  // whose SQL type cannot round-trip as a plain attribute value (bytea,
  // tsvector, geometry, and arrays of those, etc.) are excluded up front —
  // node-postgres hands those back as Buffers or other opaque values that
  // JSON.stringify mangles into `{"type":"Buffer","data":[...]}` on the wire
  // (#28247) — the same text/numeric/enum allowlist filterable columns use.
  const unmappedColumns = selectedTable.columns.filter(
    (column) =>
      !mappedColumnNames.has(column.name) &&
      column.name !== idColumn &&
      column.name !== updatedAtColumn &&
      !/Id$/.test(column.name) &&
      !/_id$/.test(column.name) &&
      !/At$/.test(column.name) &&
      !/_at$/.test(column.name) &&
      isAttributeEligibleColumn(column),
  );

  const tagListColumns = unmappedColumns.filter(isTagListColumn);
  if (tagListColumns.length > 0) {
    console.log(
      `Note: ${tagListColumns.map((column) => `"${column.name}"`).join(', ')} ` +
        'is JSON/array data. Select it below to publish it as an attribute, ' +
        'and in Step 3b to make it searchable.',
    );
  }

  let additionalAttributes: string[] = [];
  if (unmappedColumns.length > 0) {
    additionalAttributes = await checkbox({
      message: 'Select additional columns to include as attributes:',
      // The type is shown in the label so a borderline column (e.g. an enum)
      // is self-documenting, and so an operator never mistakes a truncated
      // choice for a URL — see getFieldMappingPrompt's images choices.
      choices: unmappedColumns.map((column) => ({
        name: `${column.name} (${column.type})`,
        value: column.name,
        checked:
          suggestedAttributes.has(column.name) ||
          Boolean(existingConfig?.resources.inventory.attributes?.[column.name]) ||
          Boolean(
            existingConfig?.resources.inventory.attributes?.[
              suggestedAttributes.get(column.name) ?? ''
            ],
          ),
      })),
    });
  }

  // Resolve the final row-attribute keys first: filters are named after the key
  // each column is published under, and relations must not reuse one.
  const { keyByColumn: attributeKeyByColumn, notes } = assignAttributeKeys({
    selectedColumns: additionalAttributes,
    suggestedAttributes,
    listingUrlColumn,
    reservedKeys: lookupNames,
  });
  notes.forEach((note) => console.log(note));
  const attributes: Record<string, string> = listingUrlColumn
    ? { url: quoteIfNeeded(listingUrlColumn) }
    : {};
  for (const [columnName, key] of attributeKeyByColumn) {
    attributes[key] = quoteIfNeeded(columnName);
  }

  // Step 3b: Searchable Columns
  console.log('\nStep 3b: Search Configuration');
  const searchSuggestions = suggestSearchableColumns(selectedTable.columns);
  const suggestedSearchNames = new Set(searchSuggestions.map((s) => s.columnName));
  const searchColumnChoices = selectedTable.columns
    .filter(
      (column) =>
        isTextColumn(column) ||
        column.isEnum === true ||
        isTagListColumn(column) ||
        column.translationLanguages,
    )
    .filter((column) => !column.isPrimaryKey || suggestedSearchNames.has(column.name))
    .map((c) => c.name);
  // Every language of a mapped text column (`name_ar` beside `name_en`).
  const mappedStems = new Set(
    [fieldMappings.title, fieldMappings.category, fieldMappings.description]
      .flatMap((mapping) => (mapping ? [unquoteIdentifier(mapping)] : []))
      .map((column) => splitColumnLanguage(column).stem),
  );

  let searchableColumns: string[] = [];
  if (searchColumnChoices.length > 0) {
    searchableColumns = await checkbox({
      message: 'Which columns should be searchable? (full-text search)',
      choices: searchColumnChoices.map((name) => ({
        name,
        value: name,
        checked: getSearchableColumnDefault(
          name,
          quoteIfNeeded(name),
          sameTable ? existingInventory.searchableColumns : undefined,
          suggestedSearchNames.has(name) ||
            mappedStems.has(splitColumnLanguage(name).stem) ||
            additionalAttributes.includes(name),
        ),
      })),
    });
  }
  if (searchableColumns.length === 0) {
    console.log(
      'Warning: No searchable columns are configured. Free-text inventory searches will be reported as unsupported.',
    );
  }

  // Step 3c: Filterable Columns
  console.log('\nStep 3c: Filter Configuration');
  // A lookup brings its own filter, reading the value it publishes.
  const filterSuggestions = suggestFilterableColumns(
    selectedTable.columns,
    [
      // A filter must read the same column as the attribute of the same name, so
      // drop a suggestion whose key another column publishes (#44052).
      ...suggestions.filter(
        (suggestion) =>
          suggestion.mappingType === 'attribute' &&
          (attributes[suggestion.suggestedMapping] ?? quoteIfNeeded(suggestion.columnName)) ===
            quoteIfNeeded(suggestion.columnName),
      ),
      ...[...attributeKeyByColumn].map(([columnName, suggestedMapping]) => ({
        columnName,
        suggestedMapping,
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      })),
      ...Object.entries(fieldMappings)
        .filter(([, columnExpr]) => !columnExpr.startsWith("'"))
        .map(([suggestedMapping, columnExpr]) => ({
          columnName: columnExpr.slice(1, -1).replaceAll('""', '"'),
          suggestedMapping,
          confidence: 'high' as const,
          mappingType: 'field' as const,
        })),
    ],
    [...attributeKeyByColumn.keys()],
  ).filter((filter) => !lookupNames.has(filter.filterName));

  let selectedFilters: FilterableColumnSuggestion[] = [];
  if (filterSuggestions.length > 0) {
    const filterChoiceNames = await checkbox({
      message: 'Which filters should be available? (exact match or range)',
      choices: filterSuggestions.map((f) => ({
        name: `${f.filterName} (${f.columnName}, ${f.filterType})`,
        value: f.filterName,
        checked:
          (f.filterName === 'status' && Boolean(fieldMappings.status)) ||
          (sameTable
            ? Boolean(existingInventory.filterableColumns?.[f.filterName]) ||
              // The saved attribute read another column, so this filter could
              // not be offered under its name before (#44052).
              (attributes[f.filterName] === quoteIfNeeded(f.columnName) &&
                (existingInventory.attributes?.[f.filterName] ?? attributes[f.filterName]) !==
                  attributes[f.filterName])
            : true),
      })),
    });
    const selectedNames = new Set(filterChoiceNames);
    selectedFilters = filterSuggestions.filter((f) => selectedNames.has(f.filterName));
  }

  // Step 4: Filters
  console.log('\nStep 4: Filters');
  const inStockFilter = suggestInStockFilter(selectedTable.columns);

  const baseFilterParts: string[] = [];
  const existingBaseFilter = existingConfig?.resources.inventory.baseFilter?.trim() || undefined;
  // Top-level AND clauses of the old filter; null when it cannot be split safely.
  const existingClauses = existingBaseFilter ? splitTopLevelAndClauses(existingBaseFilter) : [];
  const existingClauseKeys = new Set((existingClauses ?? []).map(normalizeFilterClause));
  // Only a top-level AND clause is a saved "Yes"; the same text inside an OR is not.
  const existingHasClause = (expression: string): boolean =>
    existingClauseKeys.has(normalizeFilterClause(expression));
  // Clauses the wizard asks about below; every other clause is the merchant's own.
  const detectedClauseKeys = new Set<string>();

  const askRowFilters = async (suggested: RowFilterSuggestion[]) => {
    for (const { column, expression, question } of suggested) {
      const clause = expression.replace(column, quoteIfNeeded(column));
      detectedClauseKeys.add(normalizeFilterClause(clause));
      const accepted = await confirm({
        message: question,
        default: !sameTable || existingHasClause(clause),
      });
      if (accepted) baseFilterParts.push(clause);
    }
  };

  await askRowFilters(suggestPublishedColumns(selectedTable.columns));

  if (inStockFilter) {
    const stockFilterExpression = inStockFilter.expression.replace(
      inStockFilter.column,
      quoteIfNeeded(inStockFilter.column),
    );
    detectedClauseKeys.add(normalizeFilterClause(stockFilterExpression));
    const exposeInStock = await confirm({
      message: `Only expose in-stock items? (detected column: ${inStockFilter.column})`,
      default:
        !sameTable ||
        getInStockFilterDefault(
          existingBaseFilter,
          quoteIfNeeded(inStockFilter.column),
          stockFilterExpression,
        ),
    });
    if (exposeInStock) {
      baseFilterParts.push(stockFilterExpression);
    }
  }

  const stockTableFilter = await askStockTableFilter({
    stockTables: suggestStockTables(selectedTableName, result.tables, result.foreignKeys),
    schema: selectedSchema,
    mainTable: selectedTableName,
    existingBaseFilter: sameTable ? existingBaseFilter : undefined,
    existingHasClause: (clause) => sameTable && existingHasClause(clause),
    quote: quoteIfNeeded,
  });
  stockTableFilter.clauseKeys.forEach((key) => detectedClauseKeys.add(key));
  if (stockTableFilter.clause) baseFilterParts.push(stockTableFilter.clause);

  await askRowFilters(suggestSoftDeleteColumns(selectedTable.columns));

  // Carry the merchant's own clauses forward (#35253). The wizard has no
  // question for a rule like `"store_id" = 42`, so rebuilding the filter from
  // the detected clauses alone would silently expose the rows it hid.
  // They only apply to the same table: another table's clauses name columns
  // this one may not have.
  if (existingBaseFilter !== undefined && sameTable) {
    if (existingClauses) {
      for (const clause of existingClauses) {
        if (!detectedClauseKeys.has(normalizeFilterClause(clause))) {
          baseFilterParts.push(wrapCustomFilterClause(clause));
        }
      }
    } else {
      const keepCustomFilter = await confirm({
        message: `Keep your existing custom filter \`${existingBaseFilter}\`?`,
        default: true,
      });
      if (keepCustomFilter) {
        // Drop a detected clause the kept filter already contains verbatim.
        for (let index = baseFilterParts.length - 1; index >= 0; index -= 1) {
          if (existingBaseFilter.includes(baseFilterParts[index]!))
            baseFilterParts.splice(index, 1);
        }
        baseFilterParts.push(wrapCustomFilterClause(existingBaseFilter));
      }
    }
  }
  const baseFilter = baseFilterParts.length > 0 ? baseFilterParts.join(' AND ') : undefined;

  // Carry forward an existing attributes key only when no column in this
  // run's schema even offers it as a checkbox candidate. `additionalAttributes`
  // already lets the merchant deselect any suggested attribute (including a
  // pattern-matched make/year/model column, or an unsuggested column checked
  // under its own name, e.g. `legacy_attribute`) and have that removal
  // honoured — that's a deliberate, tested rerun behaviour, not a bug. The
  // actual gap (#28985) is narrower: a hand-edited `attributes.year` pointed
  // at a column whose name doesn't itself look year-shaped is never a
  // suggestion for *any* column this run (that column would instead publish
  // under its own name if checked), so `year` never appears in the checkbox
  // as an achievable outcome and had no way to be reselected — that's the
  // only case worth preserving. `url` is excluded: Step 3a always asks
  // explicitly, so an unpicked url this run is deliberate too.
  const droppedStaleMappings: string[] = [];
  const reachableAttributeTargets = new Set(
    unmappedColumns.map(
      (column) =>
        suggestedAttributes.get(column.name) ??
        (isListingUrlColumn(column.name) ? 'url' : column.name),
    ),
  );
  for (const [key, column] of Object.entries(
    existingConfig?.resources.inventory.attributes ?? {},
  )) {
    if (key === 'url' || key in attributes || reachableAttributeTargets.has(key)) continue;
    if (lookupNames.has(key)) continue;
    // A column saved under its own name had a checkbox, so leaving it unticked
    // is deliberate even when its suggested key differs.
    if (unmappedColumns.some((c) => c.name === key && quoteIfNeeded(c.name) === column)) continue;
    // Another table, or a column since dropped or renamed, would put a
    // `column does not exist` error into the pre-save probe's SELECT list and
    // block setup for good (#35653). Drop it and say so.
    if (!carriedColumnStillApplies(column, sameTable, selectedTable.columns)) {
      droppedStaleMappings.push(`attributes.${key} (${column})`);
      continue;
    }
    attributes[key] = column;
  }

  // Step 5: Relations
  console.log('\nStep 5: Related Tables');
  const relationSuggestions = suggestRelations(
    selectedTableName,
    result.tables,
    result.foreignKeys,
  );
  const relations: Record<string, RelationConfig> = { ...lookups, ...joins.relations };
  const askedRelationNames = new Set<string>([
    ...askedLookupRelations,
    ...joins.askedRelationNames,
  ]);
  const carriedRelations = new Map<string, RelationConfig>();
  const extraSchemaTables = new Map<string, IntrospectedTable[] | null>();
  for (const [name, relation] of Object.entries(existingInventory?.relations ?? {})) {
    const relationSchema = relation.schema ?? selectedSchema;
    const relTables = await loadRelationTables(
      db,
      relationSchema,
      selectedSchema,
      result.tables,
      extraSchemaTables,
    );
    if (relTables === null) {
      droppedStaleMappings.push(`relations.${name} (schema ${relationSchema} inaccessible)`);
      continue;
    }
    const relTable = relTables.find((table) => table.name === relation.table);
    const columnsStillApply = relation.through
      ? sameTable &&
        relTable !== undefined &&
        throughColumnsExist(
          relation,
          selectedTable.columns,
          relTable,
          relTables.find((table) => table.name === relation.through!.table),
        )
      : relTable !== undefined &&
        carriedColumnStillApplies(relation.referenceKey, sameTable, selectedTable.columns) &&
        [
          relation.foreignKey,
          ...Object.values(relation.fields),
          ...(relation.orderBy ? [relation.orderBy.column] : []),
        ].every((column) => carriedColumnStillApplies(column, sameTable, relTable.columns));
    if (!columnsStillApply) {
      droppedStaleMappings.push(
        relTable
          ? `relations.${name}`
          : `relations.${name} (table ${relation.table} not in schema ${relationSchema})`,
      );
      continue;
    }
    carriedRelations.set(name, relation);
  }
  // Share the attribute namespace with row mappings and earlier relations.
  // A collision gets a `_2` suffix instead of replacing an existing value.
  const getUsedPublishedNames = (existingName?: string) =>
    new Set([
      ...Object.keys(attributes),
      ...joins.names,
      ...Object.entries(relations)
        .filter(([, relation]) => !relation.imageUrlField)
        .map(([name, relation]) => relation.publishAs ?? name),
      ...[...carriedRelations]
        .filter(
          ([name, relation]) =>
            name !== existingName &&
            !askedRelationNames.has(name) &&
            !relation.imageUrlField &&
            // A join table relation is never re-asked as a child table below.
            (relation.through !== undefined ||
              !relationSuggestions.some(
                (suggestion) =>
                  !suggestion.fromListing &&
                  suggestion.table === relation.table &&
                  suggestion.foreignKeyColumn === unquoteIdentifier(relation.foreignKey),
              )),
        )
        .map(([name, relation]) => relation.publishAs ?? name),
    ]);
  // A photo table the listing points at stays in the manual picker when it also
  // holds rows about listings (`default_image_id` plus a `product_id` gallery).
  const suggestedRelationTables = new Set(
    relationSuggestions
      .filter(
        (suggestion) =>
          !suggestion.fromListing ||
          !hasListingKeyColumn(
            selectedTableName,
            result.tables.find((table) => table.name === suggestion.table)?.columns ?? [],
          ),
      )
      .map((suggestion) => suggestion.table),
  );
  const listingKeyRelationNames = new Set<string>();
  const hasChildSuggestion = relationSuggestions.some((suggestion) => !suggestion.fromListing);

  const findExistingRelation = (table: string, foreignKey: string, relationSchema: string) =>
    Object.entries(sameTable ? (existingInventory.relations ?? {}) : {}).find(
      ([, relation]) =>
        !relation.through &&
        (relation.schema ?? selectedSchema) === relationSchema &&
        relation.table === table &&
        unquoteIdentifier(relation.foreignKey) === foreignKey,
    );
  // A relation saved as `media.id = products.id` while `products.image_id`
  // points at media is the wrong-photos default of #44690: offer it corrected.
  const findListingKeyRelation = ({ table, foreignKeyColumn, toColumn }: RelationSuggestion) => {
    const saved = Object.entries(sameTable ? (existingInventory.relations ?? {}) : {}).filter(
      ([name, relation]) =>
        !askedRelationNames.has(name) &&
        !relation.through &&
        !relation.lookup &&
        (relation.schema ?? selectedSchema) === selectedSchema &&
        relation.table === table &&
        unquoteIdentifier(relation.foreignKey) === foreignKeyColumn,
    );
    const referencing = (column: string) =>
      saved.find(([, relation]) => unquoteIdentifier(relation.referenceKey) === column);
    return referencing(toColumn) ?? referencing(idColumn);
  };
  const skippedRelations: string[] = [];
  for (const suggestion of relationSuggestions) {
    const relTable = result.tables.find((t) => t.name === suggestion.table);
    if (!relTable || joins.replacedTables.has(suggestion.table)) continue;

    // Relation names are also the keys used to load relation rows at runtime. Keep
    // a matching existing key when rerunning setup, but default new relations to a
    // table+foreignKey key so accepting more than one relation — including two FKs
    // from the same child table (#26144) — cannot overwrite a previous one.
    const existingRelationEntry = suggestion.fromListing
      ? findListingKeyRelation(suggestion)
      : findExistingRelation(suggestion.table, suggestion.foreignKeyColumn, selectedSchema);
    if (existingRelationEntry) askedRelationNames.add(existingRelationEntry[0]);

    const join = suggestion.fromListing
      ? `${selectedTableName}.${suggestion.toColumn} -> ${suggestion.table}.${suggestion.foreignKeyColumn}`
      : suggestion.foreignKeyColumn;
    // Two listing columns can point at one photo table, so the listing column
    // is part of that answer's identity.
    const skipKey = [
      suggestion.table,
      suggestion.foreignKeyColumn,
      ...(suggestion.fromListing ? [suggestion.toColumn] : []),
    ].join('__');
    const declinedBefore = sameTable && existingInventory.skippedRelations?.includes(skipKey);
    const addRelation = await confirm({
      message: `Add relation: ${suggestion.table} (${suggestion.relationType}, FK: ${join})?`,
      default:
        Boolean(existingRelationEntry) || (!declinedBefore && suggestion.confidence !== 'low'),
    });
    // Other tables default to No anyway; only a declined photo table needs saving.
    if (!addRelation && suggestion.relationType === 'images') skippedRelations.push(skipKey);

    if (addRelation) {
      const configured = await collectConfiguredRelation({
        suggestion,
        relTable,
        relationSchema: selectedSchema,
        selectedTableName,
        parentColumns: selectedTable.columns,
        idColumn,
        existingRelation: existingRelationEntry?.[1],
        existingRelationName: existingRelationEntry?.[0],
        db,
        usedPublishedNames: getUsedPublishedNames(existingRelationEntry?.[0]),
      });
      if (!configured) continue;
      relations[configured.name] = configured.relation;
      if (suggestion.fromListing) listingKeyRelationNames.add(configured.name);
    }
  }

  // Views cannot be FOREIGN KEY targets, and unconstrained child tables never
  // appear in suggestRelations — offer a manual table/join picker so photos
  // stored that way can still be written as the same `relations:` shape.
  // Photos may live in another readable schema; first-time setup has to pick
  // that schema here, because YAML-only extra-schema lookup is a rerun path.
  if (!hasChildSuggestion && listingKeyRelationNames.size === 0) {
    console.log(EMPTY_RELATION_FK_HINT);
  }

  const readableSchemas = await listReadableSchemas(db, selectedSchema);
  const hasOtherSchemas = readableSchemas.some((schema) => schema !== selectedSchema);

  let offerManualPicker = !hasChildSuggestion;
  while (true) {
    const addedKeys = new Set(
      Object.entries(relations)
        .filter(([name]) => !listingKeyRelationNames.has(name))
        .map(([, relation]) => `${relation.schema ?? selectedSchema}.${relation.table}`),
    );
    const remainingInventoryTables = result.tables.filter(
      (table) =>
        table.name !== selectedTableName &&
        table.columns.length > 0 &&
        !addedKeys.has(`${selectedSchema}.${table.name}`) &&
        !suggestedRelationTables.has(table.name),
    );
    if (remainingInventoryTables.length === 0 && !hasOtherSchemas) break;

    if (!offerManualPicker) {
      const addManual = await confirm({
        message: 'Add a related table or view that has no foreign key?',
        default: false,
      });
      if (!addManual) break;
    }
    offerManualPicker = false;

    const relationSchema =
      readableSchemas.length > 1
        ? await select({
            message: 'Which schema holds the related table (for example photos)?',
            choices: readableSchemas.map((schema) => ({
              name: schema === selectedSchema ? `${schema} (inventory)` : schema,
              value: schema,
            })),
            default: selectedSchema,
          })
        : selectedSchema;

    const relTables = await loadRelationTables(
      db,
      relationSchema,
      selectedSchema,
      result.tables,
      extraSchemaTables,
    );
    if (relTables === null) {
      console.log(`Could not read schema ${relationSchema}.`);
      continue;
    }

    const remainingTables = relTables.filter(
      (table) =>
        !(relationSchema === selectedSchema && table.name === selectedTableName) &&
        table.columns.length > 0 &&
        !addedKeys.has(`${relationSchema}.${table.name}`) &&
        !(relationSchema === selectedSchema && suggestedRelationTables.has(table.name)),
    );
    if (remainingTables.length === 0) {
      console.log(`No remaining related tables in schema ${relationSchema}.`);
      continue;
    }

    const imageLike = remainingTables.find((table) => classifyRelationType(table) === 'images');
    const tableName = await select({
      message: 'Which table or view holds related rows (for example photos)?',
      choices: [
        { name: 'None — continue without a related table', value: SKIP_MANUAL_RELATION },
        ...remainingTables
          .slice()
          .sort(compareSetupTablesByRowCount)
          .map((table) => ({
            name: formatSetupTableChoice(table),
            value: table.name,
          })),
      ],
      default: imageLike?.name ?? SKIP_MANUAL_RELATION,
    });
    if (tableName === SKIP_MANUAL_RELATION) break;

    const relTable = remainingTables.find((table) => table.name === tableName);
    if (!relTable) break;

    const suggestedFk = suggestJoinColumn(selectedTableName, idColumn, relTable.columns);
    // Without a plausible column Enter skips the table, rather than taking the
    // first column in the list (usually its `id`).
    const noJoin = { name: 'None — do not add this table', value: SKIP_MANUAL_RELATION };
    const foreignKeyColumn = await select({
      message: `Which column on ${tableName} joins to ${selectedTableName}?`,
      choices: [
        ...(suggestedFk ? [] : [noJoin]),
        ...relTable.columns.map((column) => ({
          name: column.name === suggestedFk ? `${column.name} (suggested)` : column.name,
          value: column.name,
        })),
      ],
      default: suggestedFk ?? SKIP_MANUAL_RELATION,
    });
    if (foreignKeyColumn === SKIP_MANUAL_RELATION) continue;

    const existingRelationEntry = findExistingRelation(tableName, foreignKeyColumn, relationSchema);
    if (existingRelationEntry) askedRelationNames.add(existingRelationEntry[0]);

    // The child column may join a non-id parent column (sku/permalink, #32166).
    const suggestedReference = suggestReferenceColumn({
      parentColumns: selectedTable.columns,
      childColumn: foreignKeyColumn,
      idColumn,
      mainTable: selectedTableName,
      childTable: relTable,
      savedReference: existingRelationEntry
        ? unquoteIdentifier(existingRelationEntry[1].referenceKey)
        : undefined,
    });
    const referenceColumn = await select({
      message: `Which column on ${selectedTableName} does ${tableName}.${foreignKeyColumn} match?`,
      choices: [
        ...(suggestedReference ? [] : [noJoin]),
        ...selectedTable.columns.map(({ name }) => ({ name, value: name })),
      ],
      default: suggestedReference ?? SKIP_MANUAL_RELATION,
    });
    if (referenceColumn === SKIP_MANUAL_RELATION) continue;

    const suggestion: RelationSuggestion = {
      table: tableName,
      foreignKeyColumn,
      toColumn: referenceColumn,
      relationType: classifyRelationType(relTable),
      confidence: 'low',
    };
    const configured = await collectConfiguredRelation({
      suggestion,
      relTable,
      relationSchema,
      selectedTableName,
      parentColumns: selectedTable.columns,
      idColumn,
      existingRelation: existingRelationEntry?.[1],
      existingRelationName: existingRelationEntry?.[0],
      db,
      usedPublishedNames: getUsedPublishedNames(existingRelationEntry?.[0]),
    });
    if (configured) relations[configured.name] = configured.relation;
  }

  // The manual picker is optional: declining to add another relation does not
  // reject saved relations it never asked about. Carry those forward only when
  // their parent, child, and referenced columns still exist. A child table may
  // live in another schema; verify it there instead of dropping it (#40049).
  for (const [name, relation] of carriedRelations) {
    if (name in relations || askedRelationNames.has(name)) continue;
    relations[name] = relation;
  }

  const leftOutNote = formatLeftOutIdColumns(
    allColumnNames,
    [idColumn, updatedAtColumn, ...mappedColumnNames],
    relations,
    offeredColumns,
  );
  if (leftOutNote) console.log(leftOutNote);

  // A blob/bytea column can never become images[] (#28247) — if the operator
  // left the images field unmapped and never configured an images relation
  // either, point them at what would actually work instead of shipping a
  // catalog with no photos.
  const hasImagesRelation = Object.values(relations).some((relation) =>
    Boolean(relation.imageUrlField),
  );
  if (!fieldMappings.images && !hasImagesRelation) {
    console.log(
      '\nNote: no images source configured. A blob/binary column cannot become images[] — ' +
        'map a URL, PostgreSQL text array, or JSON array column to "images" in Step 3, or add a ' +
        'child table of photo rows as an images relation here.',
    );
  }

  // Step 6: Security
  console.log('\nStep 6: Security');
  let currentApiKey = existingApiKey ?? '';
  let pendingApiKey: string | undefined = existingPendingApiKey;
  let retirePreviousKey = false;
  let discardedStagedKey = false;
  // Both keys already on disk: keep the rotation, discard the staged key
  // (dashboard Discard staged key on the host), or retire after Kasbly switched.
  // Discarding then falls through so the operator can stage a different key.
  let promptForApiKey = true;

  if (existingApiKey && existingPendingApiKey) {
    const stagedKeyAction = await select({
      message: 'What should setup do with the staged API key?',
      choices: [
        {
          name: 'Keep both keys — leave the rotation staged',
          value: 'keep' as const,
        },
        {
          name: 'Discard the staged key — keep the current live key',
          value: 'discard' as const,
        },
        {
          name: 'Retire the previous API key — only after Kasbly has switched to the staged key',
          value: 'retire' as const,
        },
      ],
      default: 'keep' as const,
    });
    if (stagedKeyAction === 'retire') {
      retirePreviousKey = true;
      currentApiKey = existingPendingApiKey;
      pendingApiKey = undefined;
      promptForApiKey = false;
    } else if (stagedKeyAction === 'keep') {
      currentApiKey = existingApiKey;
      promptForApiKey = false;
      console.log(
        '✓ Rotation remains staged. The connector accepts both current and pending keys.',
      );
    } else {
      discardedStagedKey = true;
      currentApiKey = existingApiKey;
      pendingApiKey = undefined;
    }
  }

  if (promptForApiKey) {
    const generateKey = await confirm(
      existingApiKey
        ? {
            message: 'Generate and stage a replacement API key for zero-downtime rotation?',
            default: false,
          }
        : { message: 'Generate API key?', default: true },
    );
    const generatedOrEnteredKey = generateKey
      ? `kc_${randomBytes(24).toString('hex')}`
      : (existingApiKey ??
        (
          await input({
            message: 'Enter your API key:',
            validate: (value) => (value.trim() ? true : 'Enter a non-empty API key.'),
          })
        ).trim());

    currentApiKey = existingApiKey ?? generatedOrEnteredKey;
    if (existingApiKey && generateKey) pendingApiKey = generatedOrEnteredKey;
  }

  // The reverse-proxy topology decides whether the wizard's final "next
  // steps" run the bundled Compose deployment (`docker compose up -d`) or
  // tell the operator to bind the configured listen port themselves, so it
  // has to be known before asking for a public DNS name. Only the bundled
  // Caddy proxy needs one: `docker compose up -d` refuses to resolve without
  // CONNECTOR_DOMAIN, and without trustedProxies every request behind it is
  // attributed to Caddy's internal address — so `custom`/`none` skip the
  // prompt entirely rather than demanding a domain the printed instructions
  // never use.
  const {
    topology: proxyTopology,
    trustedProxies,
    composeNetwork,
  } = await collectTrustedProxies(
    existingConfig?.server.trustedProxies,
    existingEnv['CONNECTOR_BIND']?.trim(),
    existingEnv,
  );
  const connectorDomain =
    proxyTopology === 'bundled'
      ? (
          await input({
            message:
              'Public DNS name for this connector (its A/AAAA record must point at this host):',
            default: isPlaceholderDomain(existingEnv['CONNECTOR_DOMAIN'])
              ? undefined
              : existingEnv['CONNECTOR_DOMAIN'],
            validate: (value) =>
              isPublicHostname(value) ||
              'Enter a DNS name such as connector.merchant.example — no scheme, port, or path.',
          })
        ).trim()
      : undefined;

  // Build config object
  // Everything below is selected by this wizard, so rebuild it instead of
  // overlaying selections onto the previous inventory mapping. This makes an
  // explicit "No" or an empty checkbox selection remove stale configuration.
  const fields: Record<string, string> = {};

  fields['externalId'] = quoteIfNeeded(idColumn);
  Object.assign(fields, fieldMappings);
  // A rerun rebuilds filterableColumns purely from this run's suggestions —
  // right for anything the merchant was actually asked about this run (an
  // explicit uncheck/skip should indeed remove it, per the "Build config
  // object" comment below — including a filter whose underlying attribute was
  // itself deselected in Step 3a). But a hand-added filterableColumns entry
  // using a key the suggestion heuristics could never derive from *any*
  // column this run, checked or not, had no checkbox to reconfirm it, so a
  // rerun used to silently delete it even though nothing this run ever gave
  // the merchant a chance to remove it (#28985). `maxFilterSuggestions`
  // reruns the same heuristic as if every candidate column were checked,
  // purely to answer "could this key ever appear this run" — it never drives
  // what's actually written below.
  const maxFilterSuggestions = suggestFilterableColumns(
    selectedTable.columns,
    [
      ...suggestions.filter((suggestion) => suggestion.mappingType === 'attribute'),
      ...Object.entries(fieldMappings)
        .filter(([, columnExpr]) => !columnExpr.startsWith("'"))
        .map(([suggestedMapping, columnExpr]) => ({
          columnName: columnExpr.slice(1, -1).replaceAll('""', '"'),
          suggestedMapping,
          confidence: 'high' as const,
          mappingType: 'field' as const,
        })),
    ],
    unmappedColumns.map((column) => column.name),
  );
  const filterableColumnsFromSelection = Object.fromEntries(
    selectedFilters.map((f) => [
      f.filterName,
      { column: quoteIfNeeded(f.columnName), type: f.filterType },
    ]),
  );
  const carriedForwardFilterableColumns = Object.fromEntries(
    Object.entries(existingConfig?.resources.inventory.filterableColumns ?? {}).filter(
      ([key, filter]) => {
        if ([...maxFilterSuggestions, ...filterSuggestions].some((f) => f.filterName === key)) {
          return false;
        }
        // Same guard as the attributes carry-forward: a filter on a column
        // this table lacks would fail the pre-save probe (#35653).
        if (!carriedColumnStillApplies(filter.column, sameTable, selectedTable.columns)) {
          droppedStaleMappings.push(`filterableColumns.${key} (${filter.column})`);
          return false;
        }
        return true;
      },
    ),
  );
  if (droppedStaleMappings.length > 0) {
    console.log(
      `\nDropped existing mappings whose column is not on ${selectedTableName}: ${droppedStaleMappings.join(', ')}`,
    );
  }
  // A saved column filter must not override the value a lookup publishes.
  for (const name of lookupNames) delete carriedForwardFilterableColumns[name];
  const filterableColumns = {
    ...carriedForwardFilterableColumns,
    ...filterableColumnsFromSelection,
  };

  const hasListingUrlAttribute = LISTING_URL_ATTRIBUTE_KEYS.some((key) => Boolean(attributes[key]));
  const hasPhotos = Boolean(fieldMappings.images || hasImagesRelation);
  const publicUrls = await collectPublicUrls({
    existingInventory,
    hasPhotos,
    hasListingUrls: hasListingUrlAttribute,
  });
  const translations = await collectTranslationSettings({
    mainTable: selectedTable,
    tables: result.tables,
    mapping: {
      fields: fieldMappings as Record<string, string>,
      attributes,
      searchableColumns: searchableColumns.map(quoteIfNeeded),
      filterableColumns,
    },
    relations,
    savedLanguage: existingInventory?.publishLanguage,
    columnLanguage,
  });

  const config = {
    ...existingConfig,
    version: existingConfig?.version ?? 1,
    server: {
      port: existingConfig?.server.port ?? DEFAULT_LISTEN_PORT,
      host: existingConfig?.server.host ?? '0.0.0.0',
      // Rebuilt rather than passed through, so choosing "None" this run also
      // drops a trustedProxies value a previous run wrote.
      ...(trustedProxies ? { trustedProxies } : {}),
    },
    auth: {
      // Wizard-managed current/pending keys follow the rotation answers.
      // Independently labeled extras (for example a reporting key) are not
      // prompted, so a mapping-only rerun must keep them (#38640).
      apiKeys: [
        { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
        ...(pendingApiKey
          ? [{ key: '${CONNECTOR_API_KEY_PENDING}', label: 'kasbly-pending' }]
          : []),
        ...extraLabeledApiKeys(
          readExistingApiKeyEntries(configPath) ?? existingConfig?.auth.apiKeys,
          [existingApiKey, existingPendingApiKey, currentApiKey, pendingApiKey],
        ),
      ],
    },
    database: {
      type: dbType,
      host: '${DB_HOST}',
      port: parseInt(dbPort, 10),
      database: '${DB_NAME}',
      user: '${DB_USER}',
      password: '${DB_PASSWORD}',
      ssl: tls.enabled,
      ...(tls.ca ? { sslCa: '${DB_SSL_CA}' } : {}),
      ...(tls.enabled && !tls.rejectUnauthorized ? { sslRejectUnauthorized: false } : {}),
      statementTimeoutMs: existingConfig?.database.statementTimeoutMs ?? 10000,
      pool: existingConfig?.database.pool ?? { min: 2, max: 10 },
    },
    rateLimit: existingConfig?.rateLimit ?? { maxRequests: 100, windowSeconds: 60 },
    audit: existingConfig?.audit ?? {
      enabled: true,
      filePath: './logs/audit.log',
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    },
    resources: {
      ...existingConfig?.resources,
      inventory: {
        schema: selectedSchema,
        table: selectedTableName,
        ...(baseFilter !== undefined ? { baseFilter } : {}),
        idColumn: quoteIfNeeded(idColumn),
        ...(updatedAtColumn ? { updatedAtColumn: quoteIfNeeded(updatedAtColumn) } : {}),
        ...(updatedAtEpoch ? { updatedAtEpoch } : {}),
        ...publicUrls,
        ...translations,
        fields,
        ...priceSettings,
        ...(statusValues ? { statusValues } : {}),
        ...(unmappedStatusValues.length > 0 ? { unmappedStatusValues } : {}),
        ...(unknownStatusPolicy ? { unknownStatusPolicy } : {}),
        ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
        ...(searchColumnChoices.length > 0 ||
        existingConfig?.resources.inventory.searchableColumns?.length === 0
          ? { searchableColumns: searchableColumns.map(quoteIfNeeded) }
          : {}),
        ...(Object.keys(filterableColumns).length > 0 ? { filterableColumns } : {}),
        ...(Object.keys(relations).length > 0 ? { relations } : {}),
        ...(skippedLookups.length > 0 ? { skippedLookups } : {}),
        ...(joins.skippedJoins.length > 0 ? { skippedJoins: joins.skippedJoins } : {}),
        ...(skippedRelations.length > 0 ? { skippedRelations } : {}),
      },
    },
  };

  const configuredRelations = Object.entries(relations);
  if (configuredRelations.length > 0) {
    console.log('\nRelation columns to expose:');
    for (const [relationName, relationConfig] of configuredRelations) {
      const relationFields = (relationConfig as { fields: Record<string, string> }).fields;
      const columnNames = Object.keys(relationFields);
      console.log(
        `  ${relationName} (${relationConfig.table}): ${columnNames.length > 0 ? columnNames.join(', ') : '(none)'}`,
      );
    }
  }

  if (existingInventory) {
    console.log(
      `\nInventory mapping changes:\n${formatInventoryDiff(existingInventory, config.resources.inventory)}`,
    );
  }

  // Validate through the same adapter and probe that `/health`, `validate`, and
  // Kasbly's Test connection use. This keeps setup's sample row, filtering,
  // ordering, relation reads, and wire-contract validation in lockstep.
  let hasUnservableListingUrls = false;
  const validationAdapter = createDatabaseAdapter({
    ...config.database,
    host: dbHost,
    database: dbName,
    user: dbUser,
    password: dbPassword,
    ...(tls.ca ? { sslCa: tls.ca } : {}),
  });
  try {
    await validationAdapter.connect();
    const {
      unknownStatusValues,
      wireContractViolationIds,
      unservableImageIds,
      unservableListingUrlIds,
      unsearchableRelations,
      unreadableUpdatedAtIds,
      sampleImageUrl,
      sampleListingUrl,
      sampleListing,
    } = await probeInventoryResource(validationAdapter, config.resources.inventory);
    hasUnservableListingUrls = unservableListingUrlIds.length > 0;
    // Mirrors `npm run validate` (cli.ts): an unmapped source status is silently
    // reported as unknownStatusPolicy and withheld from customers, so the
    // operator must be told before the config is saved, not just at the next
    // `/health` check (#26873).
    const statusWarning = formatUnknownStatusWarning(unknownStatusValues, unknownStatusPolicy);
    if (statusWarning) console.warn(`Warning: ${statusWarning}`);
    const warning = formatWireContractViolationWarning(wireContractViolationIds);
    if (warning) console.warn(`Warning: ${warning}`);
    const imageWarning = formatUnservableImageWarning(unservableImageIds);
    if (imageWarning) console.warn(`Warning: ${imageWarning}`);
    if (hasPhotos) console.log(formatPhotoAddressPreview(sampleImageUrl));
    if (hasListingUrlAttribute) console.log(formatListingLinkPreview(sampleListingUrl));
    const updatedAtWarning = formatUnreadableUpdatedAtWarning(unreadableUpdatedAtIds);
    if (updatedAtWarning) console.warn(`Warning: ${updatedAtWarning}`);
    const listingUrlWarning = formatUnservableListingUrlWarning(unservableListingUrlIds);
    if (listingUrlWarning) console.warn(`Warning: ${listingUrlWarning}`);
    const unsearchableRelationWarning = formatUnsearchableRelationWarning(unsearchableRelations);
    if (unsearchableRelationWarning) console.warn(`Warning: ${unsearchableRelationWarning}`);
    // Every value can be valid and still wrong (a price 100 times too high), so
    // show one listing the way customers will see it.
    if (sampleListing) {
      const { title, price, currency } = sampleListing;
      console.log(`\nSample listing: ${title} — ${price} ${currency}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const isWireContractFailure = message.startsWith(
      'Inventory resource probe failed for sample row:',
    );
    console.error(
      `Cannot save configuration: ${
        isWireContractFailure
          ? 'inventory sample violates the wire contract'
          : 'inventory probe failed'
      }: ${message}`,
    );
    // The contextual error preserves its transient database code, so show the sort-index remedy before exit.
    if (isTransientProbeError(error)) {
      printInventorySortIndexHint(
        selectedSchema,
        selectedTable,
        idColumn,
        updatedAtColumn,
        updatedAtType,
      );
    }
    await db.destroy();
    throw error;
  } finally {
    await validationAdapter.disconnect();
  }

  // js-yaml v5 replaced `quotingType: '"'` with `quoteStyle: 'double'`.
  const yamlContent = yaml.dump(config, { lineWidth: 120, quoteStyle: 'double' });
  // The wizard and `npm run validate` run on the host, while Compose runs the
  // connector in a container. Keep the host address in .env and let Compose
  // use its container-only override for loopback databases (#28984, #37400).
  // Every reverse-proxy choice can run in Docker, and `npm start` ignores it.
  const dockerLoopbackDbTrap = isLoopbackHost(dbHost);
  // Build the .env content BEFORE writing connector.config.yml. mergeEnvironmentFile
  // (via serializeEnvValue) can still throw here for a rerun that reuses an
  // existingConfig password never run through the prompt's own validate — building
  // it first means that throw happens before either file is touched, instead of
  // after connector.config.yml is already saved with no matching .env (#27786).
  const envContent = mergeEnvironmentFile(hasExistingEnv ? readFileSync(envPath, 'utf-8') : '', {
    DB_HOST: dbHost,
    DB_NAME: dbName,
    DB_USER: dbUser,
    DB_PASSWORD: dbPassword,
    ...(tls.ca ? { DB_SSL_CA: tls.ca } : {}),
    CONNECTOR_API_KEY: currentApiKey,
    CONNECTOR_API_KEY_PENDING: pendingApiKey ?? null,
    // Rebuilt rather than passed through, so switching away from the bundled
    // proxy on a rerun also drops a CONNECTOR_DOMAIN value a previous run
    // wrote — `custom`/`none` never use it.
    CONNECTOR_DOMAIN: connectorDomain ?? null,
    // docker-compose.yml publishes the connector's port on CONNECTOR_BIND
    // (default 127.0.0.1). `none` has no reverse proxy in front of it at
    // all, so it is the one topology that needs the connector reachable
    // from the network; `bundled`/`custom` both put a proxy on this host
    // (Caddy, or the operator's own), so they drop back to the loopback
    // default rather than writing a value (#27785).
    CONNECTOR_BIND: proxyTopology === 'none' ? '0.0.0.0' : null,
    // Compose interpolates this into the published mapping, healthcheck, and
    // Caddy upstream. Keep it in lockstep with server.port so a custom listen
    // port is reachable instead of probing the default 4000.
    CONNECTOR_PORT: String(config.server.port),
    // docker-compose.yml applies this only inside the connector container;
    // retain DB_HOST for host-side setup and validation commands.
    CONNECTOR_CONTAINER_DB_HOST: dockerLoopbackDbTrap ? 'host.docker.internal' : null,
    // Compose IPAM + static addresses. Unset keeps the shipped 172.30.0.0/24
    // so existing installs are unchanged; a non-default /24 writes all three
    // so Caddy, the connector, and trustedProxies stay on the same range.
    ...(proxyTopology === 'bundled'
      ? composeNetwork && composeNetwork.subnet !== DEFAULT_COMPOSE_NETWORK_SUBNET
        ? {
            CONNECTOR_NETWORK_SUBNET: composeNetwork.subnet,
            CONNECTOR_CADDY_IPV4: composeNetwork.caddyIpv4,
            CONNECTOR_IPV4: composeNetwork.connectorIpv4,
          }
        : {
            CONNECTOR_NETWORK_SUBNET: null,
            CONNECTOR_CADDY_IPV4: null,
            CONNECTOR_IPV4: null,
          }
      : {}),
  });
  // The inventory probe uses a directly constructed adapter, so it never
  // parses auth with the entered secret. Refuse to write if loadConfig would
  // reject the interpolated result (for example CONNECTOR_API_KEY='').
  try {
    assertApiKeySlots(envContent, currentApiKey, pendingApiKey);
    validateProspectiveConfig(yamlContent, envContent);
  } catch (error) {
    console.error(
      `Cannot save configuration: generated config is invalid: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    await db.destroy();
    throw error;
  }
  if (hasExistingConfig && existingBaseFilter !== baseFilter) {
    console.log(
      `\nRow filter (baseFilter) changed:\n  before: ${existingBaseFilter ?? '(none)'}\n  after:  ${baseFilter ?? '(none)'}`,
    );
  }
  if (hasExistingConfig) backupPrivateFile(configPath);
  if (hasExistingEnv) backupPrivateFile(envPath);
  if (hasCustomConfigPath) mkdirSync(dirname(configPath), { recursive: true });
  writePrivateFile(configPath, yamlContent);
  console.log(
    `✅ Configuration saved to ${configPath}` +
      (hasCustomConfigPath ? ' (the CONFIG_PATH that start and validate read)' : ''),
  );
  writePrivateFile(envPath, envContent);
  console.log(`✅ Environment saved to ${envPath}`);
  if (retirePreviousKey) {
    console.log('✓ Retired the previous API key. The connector will accept only the current key.');
  } else if (discardedStagedKey && !pendingApiKey) {
    console.log('✓ Discarded the staged API key. The connector will accept only the current key.');
  }

  // Reveal secrets only after the probe has accepted the mapping and both
  // files are on disk. Printing a freshly minted key and then aborting left
  // merchants sharing a secret that was never written (#27936). A discard that
  // then stages a replacement is a new secret even though both slots existed.
  if (!(existingApiKey && existingPendingApiKey) || (discardedStagedKey && pendingApiKey)) {
    if (pendingApiKey) {
      // Deliberately reveal only the new secret, never the retained current one.
      console.log(`✓ New staged API key: ${pendingApiKey}`);
      console.log(
        '⚠ Add and test this key in Kasbly, switch Kasbly to it, then rerun setup and choose to retire the previous key.\n',
      );
    } else {
      console.log(`✓ API key: ${currentApiKey}`);
      console.log('⚠ Share this key with Kasbly only. Store it in your .env file.\n');
    }
  }

  // Topology-specific: only `bundled` starts the Compose file's Caddy
  // service, which is the only deployment `docker compose up -d` is correct
  // for. `custom`/`none` traffic reaches the connector directly (or from the
  // operator's own proxy) rather than from Caddy's internal address, so starting
  // Caddy anyway would put an untrusted hop in front of the connector.
  // Compose reads env_file and interpolated service settings only when creating
  // containers. Compare parsed values so quoting/comment-only rewrites still
  // use the lightweight restart that reloads the bind-mounted mapping. With
  // CONFIG_PATH set, that mount may have moved since the container was created,
  // and `restart` would keep reading the previous file (#39830).
  const nextEnv = parse(envContent);
  const environmentChanged = [
    ...new Set([...Object.keys(existingEnv), ...Object.keys(nextEnv)]),
  ].some((key) => existingEnv[key] !== nextEnv[key]);
  const domainChanged = existingEnv['CONNECTOR_DOMAIN'] !== nextEnv['CONNECTOR_DOMAIN'];
  const listenPortChanged = existingEnv['CONNECTOR_PORT'] !== nextEnv['CONNECTOR_PORT'];
  const composeNetworkChanged = [
    'CONNECTOR_NETWORK_SUBNET',
    'CONNECTOR_CADDY_IPV4',
    'CONNECTOR_IPV4',
  ].some((key) => existingEnv[key] !== nextEnv[key]);
  const needsRecreate = environmentChanged || hasCustomConfigPath;
  // IPAM cannot be updated in place; a subnet change has to replace the network.
  const dockerReloadCommand =
    proxyTopology === 'bundled' && composeNetworkChanged
      ? 'docker compose down && docker compose up -d'
      : needsRecreate
        ? `docker compose up -d --force-recreate connector${
            proxyTopology === 'bundled' && (domainChanged || listenPortChanged) ? ' caddy' : ''
          }`
        : 'docker compose restart connector';
  const listenPort = config.server.port;
  if (proxyTopology === 'bundled') {
    console.log(
      hasExistingConfig || hasExistingEnv
        ? `\n   ${needsRecreate ? 'Recreate' : 'Restart'} the connector: ${dockerReloadCommand}`
        : '\n   Start the connector: docker compose up -d',
    );
    console.log(`   Verify the public endpoint: curl -fsS https://${connectorDomain}/health`);
    console.log(`   Give Kasbly this URL: https://${connectorDomain}`);
  } else {
    console.log(
      // Naming the service starts it without Caddy (which depends on it, not the
      // reverse), so the tracked docker-compose.yml stays clean for `git pull`.
      hasExistingConfig || hasExistingEnv
        ? `\n   Restart your npm start process (or \`${dockerReloadCommand}\` with Docker)`
        : '\n   Start the connector: npm run build && npm start (or `docker compose up -d connector` with Docker)',
    );
    if (proxyTopology === 'custom') {
      console.log(`   Put your own reverse proxy in front of this host on port ${listenPort}.`);
    }
    console.log(`   Verify locally: curl -fsS http://localhost:${listenPort}/health`);
    console.log(
      proxyTopology === 'custom'
        ? '   Give Kasbly the public HTTPS URL your reverse proxy exposes.'
        : `   Give Kasbly this URL: http://<this-host>:${listenPort} (no public DNS name needed)`,
    );
  }
  if (dockerLoopbackDbTrap) {
    console.log(
      `\n   ℹ DB_HOST remains ${dbHost} for host-side setup and validation; Docker uses ` +
        'CONNECTOR_CONTAINER_DB_HOST=host.docker.internal inside the connector container (#28984).',
    );
    console.log(
      '   Make sure PostgreSQL accepts connections from the Docker bridge network ' +
        `(${composeNetworkAddressesFromEnv(nextEnv).subnet}), not only 127.0.0.1 — set listen_addresses in postgresql.conf and add ` +
        'a matching pg_hba.conf entry, then restart PostgreSQL.',
    );
  }
  // Without one of these, every AI inventory card ends with a dead 🔗 after a
  // successful Test connection — Kasbly only builds a customer link from one
  // of these `attributes` keys (packages/shared's `providerCustomerListingUrl`)
  // or a Kasbly-side listingUrlTemplate (#25311). The connector has no access
  // to that Kasbly-side setting, so this can't tell whether a template is
  // already covering it — same limitation the original warning had — but it
  // now checks every alias Kasbly reads, not just `url`/`listingUrl`, so a
  // column already published under `listing_url`/`link` no longer trips a
  // false warning (#28246). A `handle` counts only when the sampled values are
  // already absolute URLs, which the probe reports.
  if (!hasListingUrlAttribute && (!attributes['handle'] || hasUnservableListingUrls)) {
    console.log(
      '   No listing-URL column was mapped: every AI product card will be missing its link ' +
        'until you either rerun setup and answer "Which column is the per-row customer-facing ' +
        'listing page?" (any permalink/href/canonical_url/product_link/listing_url-style column ' +
        'works — see Step 3a above) or set a listing URL template on this source in Kasbly.',
    );
  }
  printInventorySortIndexHint(
    selectedSchema,
    selectedTable,
    idColumn,
    updatedAtColumn,
    updatedAtType,
  );

  await db.destroy();
}

/** Write generated credentials/config owner-only, repairing existing files on reruns. */
export function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: 'utf-8', mode: 0o600 });
  chmodSync(path, 0o600);
}

/** Make an owner-only timestamped backup beside a generated file before replacing it. */
export function backupPrivateFile(path: string, timestamp: Date = new Date()): string {
  const backupPath = `${path}.${timestamp.toISOString().replaceAll(/[:.]/g, '-')}.bak`;
  copyFileSync(path, backupPath);
  chmodSync(backupPath, 0o600);
  return backupPath;
}

/**
 * dotenv's own line pattern, with group 1 ending at the value: the trailing `\s*(?:#.*)?` it also
 * consumes can reach into the comment lines that follow.
 */
const DOTENV_ASSIGNMENT =
  /^(\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(?:\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?)\s*(?:#.*)?$/gm;

/** First and last line index of every assignment dotenv reads for `name`. */
function findEnvAssignmentLines(content: string, name: string): [number, number][] {
  const normalized = content.replace(/\r\n?/g, '\n');
  const lineAt = (offset: number) => normalized.slice(0, offset).split('\n').length - 1;
  return [...normalized.matchAll(DOTENV_ASSIGNMENT)]
    .filter((match) => match[2] === name)
    .map((match) => {
      const assignment = match[1]!;
      const start = match.index + assignment.length - assignment.trimStart().length;
      return [lineAt(start), lineAt(match.index + assignment.trimEnd().length)];
    });
}

/**
 * Update wizard-owned env vars without dropping unrelated operator configuration. Every earlier
 * assignment of an updated or cleared name goes: dotenv lets the last one win, so a leftover
 * duplicate would keep a retired API key active (#39828).
 */
export function mergeEnvironmentFile(
  existing: string,
  values: Record<string, string | null>,
): string {
  let result = existing;
  for (const [name, value] of Object.entries(values)) {
    const entry = value === null ? '' : `${name}=${serializeEnvValue(value)}\n`;
    // Whole lines, each keeping its own terminator. A PEM CA bundle or other quoted
    // value spans several of them, and all of those belong to the one assignment.
    const lines = result.split(/(?<=\n|\r(?!\n))/);
    const assignments = findEnvAssignmentLines(result, name);
    if (assignments.length === 0) {
      if (entry) result = `${result}${result.endsWith('\n') || !result ? '' : '\n'}${entry}`;
      continue;
    }
    // Back to front so earlier line indexes stay valid; the first keeps the new entry.
    for (const [index, [first, last]] of [...assignments.entries()].reverse()) {
      lines.splice(first, last - first + 1, index === 0 ? entry : '');
    }
    result = lines.join('');
  }
  return result.endsWith('\n') ? result : `${result}\n`;
}

/** Refuse to save `.env` unless dotenv reads back exactly the chosen rotation. */
function assertApiKeySlots(envContent: string, current: string, pending: string | undefined): void {
  const saved = parse(envContent);
  if (saved['CONNECTOR_API_KEY'] !== current || saved['CONNECTOR_API_KEY_PENDING'] !== pending) {
    // Names only: the values are secrets.
    throw new Error(
      '.env would not read back the chosen API keys. Fix the CONNECTOR_API_KEY and ' +
        'CONNECTOR_API_KEY_PENDING lines (and any unclosed quote) in .env, then rerun setup.',
    );
  }
}

/** Parse generated YAML with the prospective .env values, without changing the process environment. */
function validateProspectiveConfig(yamlContent: string, envContent: string): void {
  const envValues = parse(envContent);
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(envValues)) {
    previous.set(name, process.env[name]);
    process.env[name] = value;
  }
  try {
    parseConnectorConfig(yamlContent);
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const WIZARD_MANAGED_API_KEY_REFS = new Set([
  '${CONNECTOR_API_KEY}',
  '${CONNECTOR_API_KEY_PENDING}',
]);

/**
 * Keys the wizard does not stage, discard, or retire: independently labeled extras
 * such as a reporting credential. Wizard-managed current/pending env keys are
 * excluded so rotation still owns those two slots.
 */
export function extraLabeledApiKeys(
  existingKeys: readonly AuthKeyConfig[] | undefined,
  managedKeyValues: readonly (string | undefined)[],
): AuthKeyConfig[] {
  const managed = new Set(WIZARD_MANAGED_API_KEY_REFS);
  for (const value of managedKeyValues) {
    if (value) managed.add(value);
  }
  const extras: AuthKeyConfig[] = [];
  for (const entry of existingKeys ?? []) {
    if (!entry.key || !entry.label || managed.has(entry.key)) continue;
    extras.push({ key: entry.key, label: entry.label });
  }
  return extras;
}

/** Uninterpolated `auth.apiKeys` so extra entries keep their original key expressions. */
function readExistingApiKeyEntries(configPath: string): AuthKeyConfig[] | undefined {
  try {
    const parsed = yaml.load(readFileSync(configPath, 'utf-8')) as {
      auth?: { apiKeys?: AuthKeyConfig[] };
    };
    return parsed?.auth?.apiKeys?.filter((entry) => entry?.key && entry?.label);
  } catch {
    return undefined;
  }
}

/** Load the existing config with its local .env values, without changing the process environment. */
export function loadExistingSetupConfig(configPath: string, envPath: string): ConnectorConfig {
  const envValues = existsSync(envPath) ? parse(readFileSync(envPath, 'utf-8')) : {};
  const addedNames: string[] = [];
  for (const [name, value] of Object.entries(envValues)) {
    if (process.env[name] === undefined) {
      process.env[name] = value;
      addedNames.push(name);
    }
  }
  try {
    return loadConfig(configPath);
  } finally {
    for (const name of addedNames) delete process.env[name];
  }
}

/** PostgreSQL `invalid_password` (SQLSTATE 28P01): the server rejected the credentials. */
function isPasswordAuthFailure(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '28P01'
  );
}

/** Convert the legacy container-only host value back to the host-side default on reruns. */
export function getSetupHostDefault(host: string | undefined): string {
  return host === 'host.docker.internal' ? 'localhost' : (host ?? 'localhost');
}

/** Format a concise YAML-style preview of changes to wizard-owned inventory mappings. */
export function formatInventoryDiff(
  previous: ConnectorConfig['resources']['inventory'],
  next: ConnectorConfig['resources']['inventory'],
): string {
  const previousLines = dumpInventoryDiffLines(previous);
  const nextLines = dumpInventoryDiffLines(next);
  const nextLineSet = new Set(nextLines);
  const previousLineSet = new Set(previousLines);
  const changes = [
    ...previousLines.filter((line) => !nextLineSet.has(line)).map((line) => `- ${line}`),
    ...nextLines.filter((line) => !previousLineSet.has(line)).map((line) => `+ ${line}`),
  ];

  return changes.length > 0 ? changes.join('\n') : '  (no changes)';
}

/**
 * YAML lines for the inventory diff. Nested lists dump on the same line as
 * their parent key so a token that only swaps status buckets is not invisible
 * to the set-diff (`- ready` under ACTIVE vs RESERVED is otherwise identical).
 */
function dumpInventoryDiffLines(value: ConnectorConfig['resources']['inventory']): string[] {
  return yaml
    .dump(value, { lineWidth: 120, quoteStyle: 'double', flowLevel: 2 })
    .trimEnd()
    .split('\n');
}

function getExistingMappingSelection(
  value: string | undefined,
  columnNames: string[],
): string | undefined {
  if (!value || value.startsWith("'")) return undefined;
  const unquoted = value.match(/^"((?:[^"]|"")*)"$/)?.[1]?.replaceAll('""', '"') ?? value;
  return columnNames.includes(unquoted) ? unquoted : undefined;
}

function unquoteIdentifier(value: string): string {
  return value.match(/^"((?:[^"]|"")*)"$/)?.[1]?.replaceAll('""', '"') ?? value;
}

/**
 * Whether an existing attribute/filter mapping can be carried into a rerun.
 * Only the same table can keep it, and a plain or quoted column reference must
 * still exist there. Anything else is a SQL expression the wizard cannot
 * check, so it is kept on the same table only (#35653).
 */
/**
 * Tables for a saved relation's schema. Inventory-schema relations reuse the
 * setup introspection; a different schema is inspected on demand so a rerun
 * can keep working cross-schema mappings (#40049). `null` means the schema
 * could not be read.
 */
async function loadRelationTables(
  db: Awaited<ReturnType<typeof introspectDatabase>>['db'],
  schema: string,
  selectedSchema: string,
  selectedTables: IntrospectedTable[],
  cache: Map<string, IntrospectedTable[] | null>,
): Promise<IntrospectedTable[] | null> {
  if (schema === selectedSchema) return selectedTables;
  if (cache.has(schema)) return cache.get(schema) ?? null;
  try {
    const tables = await introspectTables(db, schema);
    if (!Array.isArray(tables)) {
      cache.set(schema, null);
      return null;
    }
    cache.set(schema, tables);
    return tables;
  } catch {
    cache.set(schema, null);
    return null;
  }
}

function carriedColumnStillApplies(
  expression: string,
  sameTable: boolean,
  columns: ReadonlyArray<{ name: string }>,
): boolean {
  if (!sameTable) return false;
  const lookup = postgresIdentifierLookup(expression);
  // SQL expressions that are not a single identifier stay on the same table.
  if (lookup === null) return true;
  return columns.some((column) => column.name === lookup);
}

function getFixedConfigValue(value: string | undefined): string | undefined {
  return value?.match(/^'([^']*)'$/)?.[1];
}

export function quoteIfNeeded(name: string): string {
  // Always quote generated PostgreSQL identifiers so reserved words and
  // case-sensitive or otherwise unusual column names remain valid SQL.
  return `"${name.replaceAll('"', '""')}"`;
}

const PEM_CERTIFICATE_BEGIN = '-----BEGIN CERTIFICATE-----';
const PEM_CERTIFICATE_END = '-----END CERTIFICATE-----';

/**
 * Read the PEM the operator pointed setup at.
 *
 * The prompt asks for a path rather than the certificate body because
 * `@inquirer/prompts`' `input` is a single-line readline prompt: a pasted PEM
 * submits at its first newline, leaving `-----BEGIN CERTIFICATE-----` as the
 * trust anchor and feeding the base64 body to the following prompts.
 */
export function readCaCertificate(path: string): string {
  return readFileSync(resolve(path.trim()), 'utf-8').trim();
}

/** Reject a path that is missing, unreadable, or not a complete PEM certificate. */
export function validateCaCertificatePath(value: string): true | string {
  const path = value.trim();
  if (!path) return 'A path to a PEM CA certificate or bundle is required.';

  let contents: string;
  try {
    contents = readCaCertificate(path);
  } catch {
    return `Cannot read ${path}. Enter the path to a PEM CA certificate or bundle.`;
  }

  if (!contents.includes(PEM_CERTIFICATE_BEGIN) || !contents.includes(PEM_CERTIFICATE_END)) {
    return `${path} is not a complete PEM certificate: expected ${PEM_CERTIFICATE_BEGIN} … ${PEM_CERTIFICATE_END}.`;
  }

  return true;
}

async function collectTlsSettings(
  requiresTls: boolean,
  saved?: { ca?: string; rejectUnauthorized?: boolean },
): Promise<DatabaseTlsSettings> {
  if (!requiresTls) return { enabled: false, rejectUnauthorized: true };

  // A rerun (the README's key rotation) defaults to the saved choice, so
  // pressing Enter does not fall back to the system CA store and fail against
  // a private-CA database. The wizard only stores the PEM contents, not the
  // path, hence the "keep" choice instead of a path default.
  const savedCa = saved?.ca;
  const defaultMode =
    savedCa !== undefined
      ? ('saved-ca' as const)
      : saved?.rejectUnauthorized === false
        ? ('insecure' as const)
        : ('system-ca' as const);
  const tlsMode = await select({
    message: 'TLS certificate verification:',
    default: defaultMode,
    choices: [
      {
        name: 'Verify with the system CA store (recommended)',
        value: 'system-ca',
      },
      ...(savedCa !== undefined
        ? [{ name: 'Keep the saved CA bundle', value: 'saved-ca' as const }]
        : []),
      {
        name: 'Supply a PEM CA certificate/bundle',
        value: 'custom-ca',
      },
      {
        name: 'Disable verification (temporary escape hatch)',
        value: 'insecure',
      },
    ],
  });

  if (tlsMode === 'saved-ca' && savedCa !== undefined) {
    return { enabled: true, ca: savedCa, rejectUnauthorized: true };
  }

  if (tlsMode === 'custom-ca') {
    const caPath = await input({
      message: 'Path to the PEM CA certificate or bundle:',
      validate: validateCaCertificatePath,
    });
    return { enabled: true, ca: readCaCertificate(caPath), rejectUnauthorized: true };
  }

  return { enabled: true, rejectUnauthorized: tlsMode !== 'insecure' };
}

export function serializeEnvValue(value: string): string {
  if (!value.includes("'")) {
    // Compose reads a last, unpaired `\'` as an escaped quote and runs into the next line (#44909).
    if (!/(?<!\\)(?:\\\\)*\\$/.test(value)) return `'${value}'`;
    // Unquoted, neither parser may unquote, trim, comment out or interpolate any of it.
    if (!/^[\s"`]|[#$\r\n]/.test(value)) return value;
    throw new Error(
      'Environment value ends in a backslash and also starts with a space or quote, or contains #, $ ' +
        'or a line break; no quoting works in both dotenv and Docker Compose env_file.',
    );
  }

  // Backticks are dotenv-only quoting: Docker Compose's `env_file` parser does
  // not strip them, so a value containing `'` must go straight to double
  // quotes instead (#26518). Guard those against `"` and `\` too — dotenv
  // keeps `\"`/`\\` literal while Compose unescapes them, and `$` is never
  // expanded by dotenv but is interpolated by Compose inside double quotes.
  // Escaping as `$$` doesn't help (dotenv keeps it literal), so refuse it.
  if (!/["\\$]/.test(value)) {
    return `"${value}"`;
  }

  throw new Error(
    'Environment value contains both a single quote and a double quote, backslash or dollar sign; ' +
      'no quoting works in both dotenv and Docker Compose env_file — set this variable manually.',
  );
}
