import {
  INVENTORY_STATUSES,
  type InventoryResourceConfig,
  type InventoryStatus,
  type RelationConfig,
  type StatusValuesConfig,
  type UnknownStatusPolicy,
} from '../config/config.types.js';
import { toPublishedInstantText } from './instant-text.js';
import { dotlessIFoldSql } from './search-fold.js';
import { isTranslatedColumn, pickTranslation } from './translated-text.js';
import { z } from 'zod';

export interface ConnectorInventoryItem {
  externalId: string;
  title: string;
  description: string | null;
  price: number;
  currency: string;
  category: string;
  status: string;
  images: string[];
  attributes: Record<string, unknown>;
  updatedAt: string | null;
}

/**
 * Attribute names holding a per-listing customer URL or page path. `handle` is
 * deliberately absent: it is a slug (Shopify's page is `/products/<handle>`),
 * so joining it to the site origin publishes a 404. Kasbly links it only when
 * the value is already an absolute web URL.
 */
export const LISTING_URL_ATTRIBUTE_KEYS = ['url', 'listingUrl', 'listing_url', 'link'];

/**
 * Clock skew and a listing stamped a few hours ahead are fine. A 1000× seconds
 * vs milliseconds mistake is a finite year-+056157 date, which `Date.parse`
 * alone will not reject.
 */
const UPDATED_AT_FUTURE_HORIZON_MS = 24 * 60 * 60 * 1000;

/**
 * Keep the standalone producer on the same strict inventory wire contract its
 * consumers enforce. Validation happens after JSON serialization so values
 * such as NaN cannot become a silent `null` on the wire.
 */
const connectorInventoryItemWireSchema = z
  .object({
    externalId: z.string().trim().min(1),
    title: z.string().trim().min(1),
    description: z.string().nullable(),
    price: z.number().finite(),
    currency: z.string().trim().min(1),
    category: z.string(),
    status: z.string(),
    images: z.array(z.string().trim().min(1)),
    attributes: z.record(z.string(), z.unknown()),
    updatedAt: z
      .string()
      .refine((value) => Number.isFinite(Date.parse(value)), 'Invalid updatedAt date')
      .refine((value) => {
        const parsed = Date.parse(value);
        return !Number.isFinite(parsed) || parsed <= Date.now() + UPDATED_AT_FUTURE_HORIZON_MS;
      }, 'updatedAt is more than 1 day in the future')
      .nullable(),
  })
  .strict();

function formatWireIssues(issues: z.core.$ZodIssue[]): string {
  return issues
    .map((issue) => `${issue.path.length ? issue.path.join('.') : 'response'}: ${issue.message}`)
    .join('; ');
}

/** Validate one mapped item as it will actually be sent through JSON. */
export function validateInventoryItemWireContract(
  item: ConnectorInventoryItem,
  mappedImageValues: unknown[] = [],
  imageUrlPrefix?: string,
): void {
  let serialized: string;
  try {
    serialized = JSON.stringify(item);
  } catch (error) {
    throw new Error(`Inventory sample cannot be serialized: ${errorMessage(error)}`);
  }

  const parsed = connectorInventoryItemWireSchema.safeParse(JSON.parse(serialized) as unknown);
  if (!parsed.success) {
    throw new Error(
      `Inventory sample violates wire contract: ${formatWireIssues(parsed.error.issues)}`,
    );
  }

  const { malformed } = getImageValueProblems(mappedImageValues, imageUrlPrefix);
  if (malformed.length > 0) {
    throw new Error(`Inventory sample violates wire contract: ${malformed.join('; ')}`);
  }
}

/** What is wrong with one listing's configured image values, split by severity. */
export interface ImageValueProblems {
  /**
   * Values whose shape the mapper cannot interpret at all - a broken or
   * non-array JSON string. The listing is withheld from customers.
   */
  malformed: string[];
  /**
   * Values `normalizeImageUrls` already drops while leaving the rest of the
   * listing intact: a well-formed image string that cannot be resolved with
   * its configured public origin (a storage key, #25790), an object
   * shape with no `src`/`url`/`href`/`path` string (#27421, #32982), or a
   * non-string scalar such as a
   * leftover numeric id or boolean (#28747). The listing itself is still
   * sellable, just without that photo.
   */
  unservable: string[];
}

/**
 * Inspect the raw configured image values behind one listing.
 *
 * The split is the whole point. #25605 made a non-absolute image URL fail the
 * wire contract, which withheld the listing - and because every row of a
 * WordPress/Magento-shaped catalogue stores relative paths, *every* sampled row
 * failed, which 503s the inventory resource and blocks `npm run setup`
 * entirely. A photo the connector cannot serve is a data advisory, not a broken
 * mapping: title, price and currency are still valid, so the listing is served
 * without those images (#25790, #24913).
 */
export function getImageValueProblems(
  mappedImageValues: readonly unknown[],
  imageUrlPrefix?: string,
): ImageValueProblems {
  const problems: ImageValueProblems = { malformed: [], unservable: [] };
  mappedImageValues.forEach((value, index) => {
    collectImageValueProblems(
      value,
      `images${mappedImageValues.length > 1 ? `[${index}]` : ''}`,
      problems,
      imageUrlPrefix,
    );
  });
  return problems;
}

function collectImageValueProblems(
  value: unknown,
  path: string,
  problems: ImageValueProblems,
  imageUrlPrefix?: string,
): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    value.forEach((entry, index) => {
      collectImageValueProblems(entry, `${path}[${index}]`, problems, imageUrlPrefix);
    });
    return;
  }
  if (isPlainObject(value)) {
    // `{src, alt}` / `{url}` entries (Woo/Magento-shaped jsonb) carry the URL
    // under a well-known key; judge that value like any other string (#32982).
    const found = findImageObjectUrl(value);
    if (found) {
      collectImageValueProblems(found.url, `${path}.${found.key}`, problems, imageUrlPrefix);
      return;
    }
  }
  if (typeof value !== 'string') {
    // Non-string entries (numeric attachment ids, booleans, objects without a
    // `src`/`url`/`href`/`path` string) cannot be served as photos, but
    // `normalizeImageUrls` already returns `[]` for them. Classifying scalars
    // as malformed withheld otherwise-valid listings and 503'd catalogues
    // whose images column is a list of ids (#28747, same advisory split as
    // #27421 / #25790).
    problems.unservable.push(`${path}: image values must be URL strings (got ${typeof value})`);
    return;
  }

  const trimmed = value.trim();
  if (!trimmed) return;
  if (trimmed.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      problems.malformed.push(`${path}: invalid JSON image array`);
      return;
    }
    if (!Array.isArray(parsed)) {
      problems.malformed.push(`${path}: JSON image value must be an array`);
      return;
    }
    parsed.forEach((entry, index) => {
      collectImageValueProblems(entry, `${path}[${index}]`, problems, imageUrlPrefix);
    });
    return;
  }

  const parts = splitImageValues(trimmed);
  if (parts.length > 1) {
    // Judge each link alone, so one good link cannot hide a bad one beside it.
    parts.forEach((part, index) => {
      collectImageValueProblems(part, `${path}[${index}]`, problems, imageUrlPrefix);
    });
    return;
  }

  if (!normalizeImageUrls(trimmed, imageUrlPrefix).length) {
    problems.unservable.push(
      `${path}: image values must be absolute http(s) URLs (got ${JSON.stringify(trimmed)})`,
    );
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * A PostgreSQL DATE: a `Date` at UTC midnight for comparisons and `updatedAt`,
 * serialised as the calendar day (`2027-01-05`) wherever a row value is
 * published.
 */
export class CalendarDate extends Date {
  override toJSON(): string {
    return this.toISOString().split('T')[0]!;
  }
}

/**
 * Coerce a mapped price. `Number(null ?? 0)` is 0, which is legal on the wire
 * and would quote an unpriced listing as free. NULL/missing/blank/non-finite values
 * must fail the same contract empty title/currency already fail.
 */
function toFinitePrice(value: unknown): number {
  if (value === null || value === undefined) return Number.NaN;
  // `Number('')` and `Number('   ')` are 0: blank text cells are unpriced, not free.
  if (typeof value === 'string' && value.trim() === '') return Number.NaN;
  const price = Number(value);
  return Number.isFinite(price) ? price : Number.NaN;
}

// ISO 4217 currencies whose smallest unit is not a hundredth.
export const ZERO_DECIMAL_CURRENCIES = [
  'BIF',
  'CLP',
  'DJF',
  'GNF',
  'ISK',
  'JPY',
  'KMF',
  'KRW',
  'PYG',
  'RWF',
  'UGX',
  'UYI',
  'VND',
  'VUV',
  'XAF',
  'XOF',
  'XPF',
];
export const THREE_DECIMAL_CURRENCIES = ['BHD', 'IQD', 'JOD', 'KWD', 'LYD', 'OMR', 'TND'];

/**
 * How many smallest units make one whole unit of `currency`, for a price column
 * declared `priceUnit: minor`. An unrecognized code counts as two-decimal.
 */
export function minorUnitsPerWhole(currency: string): number {
  const code = trimStatusValue(currency).toUpperCase();
  if (ZERO_DECIMAL_CURRENCIES.includes(code)) return 1;
  return THREE_DECIMAL_CURRENCIES.includes(code) ? 1000 : 100;
}

/**
 * Keep object-valued database fields from being silently serialized as
 * "[object Object]". Empty strings then fail the inventory wire contract with
 * the same field-specific error as a missing mapped value.
 */
function toMappedString(value: unknown): string {
  if (value === null || value === undefined || typeof value === 'object') return '';
  return String(value);
}

/**
 * Flattened feature search matches `column::text`. node-pg returns int/real
 * and boolean as JS values (bigint/numeric already arrive as strings), so
 * publish those scalars as the same text. Dates and timestamps publish as they
 * serialise elsewhere. Null, non-finite numbers, other objects, and arrays stay
 * dropped.
 */
function flattenRelationValue(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
    return String(value);
  }
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.toJSON();
  return undefined;
}

const DEFAULT_STATUS_VALUES: Required<StatusValuesConfig> = {
  ACTIVE: ['ACTIVE', 'active'],
  DRAFT: ['DRAFT', 'draft'],
  RESERVED: ['RESERVED', 'reserved'],
  SOLD: ['SOLD', 'sold'],
  EXPIRED: ['EXPIRED', 'expired'],
};

/**
 * Wire form of a blank source status (SQL NULL or a trim-empty cell).
 * Setup stores it in `statusValues`; `/diagnostics` reports the same token.
 * The English defaults do not include it, so an unmapped blank stays unknown.
 */
export const BLANK_STATUS_VALUE = '';

/**
 * Characters both the status read path and `filter.status` IN predicate strip.
 * One-argument PostgreSQL `btrim` only removes space, so a CRLF/Excel leftover
 * (`\r`, tab, NBSP, BOM) used to read as ACTIVE while `filter.status=ACTIVE`
 * silently dropped the row (#35432).
 *
 * Space, tab, LF, CR, FF, VT, NBSP (U+00A0), BOM (U+FEFF).
 */
export const STATUS_VALUE_TRIM_CHARS = ' \t\n\r\f\v\u00A0\uFEFF';

/**
 * `btrim` second argument for {@link STATUS_VALUE_TRIM_CHARS}. A SQL constant,
 * never a `?` binding — Knex would steal it from the IN placeholders.
 *
 * Two PostgreSQL traps (#36278): `\v` is not an escape (an unknown one is the
 * character itself, so `E'\v'` strips a lowercase `v`) — use `\x0B`; and
 * `chr(160)` / `chr(65279)` raise SQLSTATE 54000 outside a UTF8 database, so
 * the `CASE` sits inside `chr(...)` (a `CASE` around `chr(...)` is folded at
 * plan time and still fails) and falls back to a space, already in the set.
 * NBSP/BOM are therefore only trimmed by SQL on UTF8 databases.
 */
export const STATUS_VALUE_BTRIM_CHARS_SQL =
  "E' \\t\\n\\r\\f\\x0B' || chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 160 ELSE 32 END) || chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 65279 ELSE 32 END)";

/**
 * U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE. `chr(CASE …)` keeps the
 * integer inside `chr` so a non-UTF8 database does not raise SQLSTATE 54000
 * (#36278); the fallback is `I`, already the replacement.
 */
export const STATUS_VALUE_DOTTED_CAPITAL_I_SQL =
  "chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 304 ELSE 73 END)";

/**
 * U+0307 COMBINING DOT ABOVE. Outside UTF8 the search/replacement pair is
 * `I`/`I`, a no-op. A `CASE` around `chr(775)` is folded at plan time and
 * still fails on a non-UTF8 database, so the integer stays inside `chr`.
 */
export const STATUS_VALUE_COMBINING_DOT_SQL =
  "chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 775 ELSE 73 END)";

/** Drop U+0307 on UTF8; keep `I` outside UTF8 so the replace is a no-op. */
export const STATUS_VALUE_COMBINING_DOT_REPLACEMENT_SQL =
  "CASE WHEN getdatabaseencoding() = 'UTF8' THEN '' ELSE 'I' END";

/**
 * SQL case-fold of a trimmed status expression. Matches {@link foldStatusCase}:
 * map U+0130 to `I` before `lower`, then strip a leftover U+0307. JavaScript
 * `toLowerCase()` emits `i` plus combining dot for dotted capital I;
 * PostgreSQL `lower()` on libc collations emits `i` alone, so an exact
 * `İLANDA` alias used to miss `filter.status=ACTIVE` and fall through to
 * the DRAFT `NOT IN` (#40409). `I` and `ı` fold to `i` first, because a Turkish
 * `lower('ACTIVE')` is `actıve` (#45334).
 */
export function statusValueCaseFoldSql(trimmedExpression: string): string {
  const undotted = `replace(${trimmedExpression}, ${STATUS_VALUE_DOTTED_CAPITAL_I_SQL}, 'I')`;
  return `replace(lower(${dotlessIFoldSql(undotted)}), ${STATUS_VALUE_COMBINING_DOT_SQL}, ${STATUS_VALUE_COMBINING_DOT_REPLACEMENT_SQL})`;
}

/** Strip {@link STATUS_VALUE_TRIM_CHARS} from both ends — JS counterpart of the SQL `btrim`. */
export function trimStatusValue(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && STATUS_VALUE_TRIM_CHARS.includes(value.charAt(start))) start += 1;
  while (end > start && STATUS_VALUE_TRIM_CHARS.includes(value.charAt(end - 1))) end -= 1;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/** Collapse NULL and trim-empty cells to the blank token; keep every other spelling. */
export function toStatusValueToken(value: unknown): string {
  if (value === null || value === undefined) return BLANK_STATUS_VALUE;
  const text = String(value);
  return trimStatusValue(text) === '' ? BLANK_STATUS_VALUE : text;
}

/**
 * Status reported when `fields.status` is not mapped at all. An absent mapping is
 * the merchant asserting "every listing is active" — that is what the README and
 * the example config promise — whereas an unrecognized value from a mapped column
 * is source drift and stays governed by `unknownStatusPolicy`.
 */
export const UNMAPPED_STATUS_FALLBACK: InventoryStatus = 'ACTIVE';

/**
 * Case-fold a status token so JavaScript and PostgreSQL `lower()` agree.
 * Unicode maps U+0130 to `i` + U+0307; glibc `lower()` maps it to `i`. A
 * Turkish `lower()` maps `I` to `ı`, so both sides read `ı` as `i`.
 */
export function foldStatusCase(value: string): string {
  return value
    .replaceAll('\u0130', 'I')
    .replaceAll('\u0131', 'i')
    .toLowerCase()
    .replaceAll('\u0307', '');
}

/** The comparison key `resolveInventoryStatus` and the status filter use for one source value. */
export function normalizeStatusValue(value: unknown): string {
  return foldStatusCase(trimStatusValue(toStatusValueToken(value)));
}

export interface StatusValueConflict {
  /** Spelling listed under {@link status}. */
  value: string;
  status: InventoryStatus;
  /** An earlier spelling that compares equal to `value` but sits under another status. */
  otherValue: string;
  otherStatus: InventoryStatus;
}

/**
 * Source values the connector reads as one code (trimmed, case-insensitive) that a
 * `statusValues` block files under different Kasbly statuses. `R` -> ACTIVE with
 * `r` -> SOLD cannot both hold: list/detail resolve the first match and the SOLD
 * filter matches both spellings, so a retired row would be published as ACTIVE.
 */
export function findStatusValueConflicts(
  statusValues: StatusValuesConfig | undefined,
): StatusValueConflict[] {
  if (!statusValues) return [];
  const seen = new Map<string, { value: string; status: InventoryStatus }>();
  const conflicts: StatusValueConflict[] = [];
  for (const status of INVENTORY_STATUSES) {
    for (const value of statusValues[status] ?? []) {
      const key = normalizeStatusValue(value);
      const earlier = seen.get(key);
      if (!earlier) {
        seen.set(key, { value, status });
      } else if (earlier.status !== status) {
        conflicts.push({
          value,
          status,
          otherValue: earlier.value,
          otherStatus: earlier.status,
        });
      }
    }
  }
  return conflicts;
}

/** Resolve a source-system status to Kasbly's closed inventory-status vocabulary. */
export function resolveInventoryStatus(
  value: unknown,
  statusValues: StatusValuesConfig | undefined,
): InventoryStatus | undefined {
  // Blank is a real token (`''`). It matches only when a list contains it —
  // `IN ('')` cannot see SQL NULL, and the defaults do not list blank, so an
  // unmapped NULL stays unknown instead of becoming ACTIVE.
  const normalizedValue = normalizeStatusValue(value);

  // A `statusValues` block that is present is read literally, matching the
  // filter direction below and the README: a key the merchant left out of the
  // block means "this catalogue has no listings in that status", not "assume
  // the English default". Filling a missing key in from
  // `DEFAULT_STATUS_VALUES` let a source value such as `active` resolve here
  // while `getSourceStatusValues` reported the same status as having no
  // source values at all, so `filter.status=ACTIVE` returned zero rows for a
  // catalogue every unfiltered read reported as fully active. Only an
  // entirely absent block falls back to the defaults.
  const mappings = statusValues ?? DEFAULT_STATUS_VALUES;
  return INVENTORY_STATUSES.find((status) =>
    (mappings[status] ?? []).some(
      (sourceValue) => normalizeStatusValue(sourceValue) === normalizedValue,
    ),
  );
}

/** The status a listing is published with for one raw value of a mapped status field. */
function resolveEmittedStatus(value: unknown, config: InventoryResourceConfig): InventoryStatus {
  return (
    resolveInventoryStatus(value, config.statusValues) ?? config.unknownStatusPolicy ?? 'DRAFT'
  );
}

/**
 * The one status every listing carries when `fields.status` is not a source
 * column: unmapped (every listing is ACTIVE) or a fixed literal such as
 * `'SOLD'` ("Use a fixed value for every row"). It is the status
 * {@link mapRowToInventoryItem} emits, so `filter.status` can be answered
 * without a column. `undefined` when the status comes from a column.
 */
export function getFixedInventoryStatus(
  config: InventoryResourceConfig,
): InventoryStatus | undefined {
  const statusField = config.fields['status'];
  if (statusField === undefined) return UNMAPPED_STATUS_FALLBACK;
  if (!/^'.+'$/.test(statusField.trim())) return undefined;
  return resolveEmittedStatus(resolveColumnValue({}, statusField), config);
}

/**
 * Return source-system values that correspond to a Kasbly status filter.
 *
 * A `statusValues` block that is present is the merchant's own declaration of
 * which source values exist — the setup wizard prompts for every distinct value
 * in the status column, so a key it left out has nothing behind it. Filling
 * that key in from Kasbly's English defaults sent 'RESERVED'/'EXPIRED' to the
 * merchant's status column as a comparison value, which aborts with SQLSTATE
 * 22P02 on an enum or integer column (#25114). `undefined` here means "no rows
 * can be in this status"; only an entirely absent block uses the defaults.
 */
export function getSourceStatusValues(
  status: string,
  statusValues: StatusValuesConfig | undefined,
): string[] | undefined {
  if (!INVENTORY_STATUSES.includes(status as InventoryStatus)) return undefined;

  const inventoryStatus = status as InventoryStatus;
  const sourceValues = statusValues
    ? statusValues[inventoryStatus]
    : DEFAULT_STATUS_VALUES[inventoryStatus];
  return sourceValues?.length ? sourceValues : undefined;
}

/**
 * How `filter.status` should match the same effective status list/detail
 * publish via {@link resolveInventoryStatus} and `unknownStatusPolicy`.
 *
 * Explicit mappings stay an `IN` of those source values. The configured
 * fallback also has to include every source value that is not in any
 * `statusValues` list — those rows read as the policy, but an `IN` of only
 * the explicit tokens hides them. `NOT IN` the other statuses' source values
 * matches both the explicit fallback tokens and the unmapped remainder
 * without sending the Kasbly token (or an unknown spelling) to an enum or
 * integer column (#25114, #38179).
 */
export type StatusFilterPredicate =
  | { kind: 'all' }
  | { kind: 'none' }
  | { kind: 'in'; values: string[] }
  | { kind: 'not-in'; values: string[] };

export function getStatusFilterPredicate(
  status: string,
  statusValues: StatusValuesConfig | undefined,
  unknownStatusPolicy: UnknownStatusPolicy | undefined,
): StatusFilterPredicate {
  if (!INVENTORY_STATUSES.includes(status as InventoryStatus)) return { kind: 'none' };

  const inventoryStatus = status as InventoryStatus;
  const fallback: UnknownStatusPolicy = unknownStatusPolicy ?? 'DRAFT';
  if (inventoryStatus === fallback) {
    const mappings = statusValues ?? DEFAULT_STATUS_VALUES;
    const otherValues = INVENTORY_STATUSES.flatMap((candidate) =>
      candidate === inventoryStatus ? [] : (mappings[candidate] ?? []),
    );
    return otherValues.length === 0 ? { kind: 'all' } : { kind: 'not-in', values: otherValues };
  }

  const sourceValues = getSourceStatusValues(status, statusValues);
  return sourceValues ? { kind: 'in', values: sourceValues } : { kind: 'none' };
}

/**
 * The raw price of one row. With a `priceFallback`, a sale price that is empty,
 * 0 or negative means "not on sale". Text that is not a number stays in place,
 * so the listing is withheld instead of being quoted at the regular price.
 */
function resolveRawPrice(
  row: Record<string, unknown>,
  salePrice: unknown,
  fallback: InventoryResourceConfig['priceFallback'],
): unknown {
  if (!fallback) return salePrice;
  const notOnSale =
    salePrice === null ||
    salePrice === undefined ||
    (typeof salePrice === 'string' && salePrice.trim() === '') ||
    Number(salePrice) <= 0;
  return notOnSale ? resolveColumnValue(row, fallback) : salePrice;
}

/** The row with each translation object replaced by the published language. */
function translateRow(
  row: Record<string, unknown>,
  config: InventoryResourceConfig,
): Record<string, unknown> {
  if (!config.translatedColumns?.length) return row;
  return Object.fromEntries(
    Object.entries(row).map(([name, value]) => [
      name,
      isTranslatedColumn(config, `"${name.replaceAll('"', '""')}"`)
        ? pickTranslation(value, config.publishLanguage!)
        : value,
    ]),
  );
}

function translateRelationRows(
  rows: Record<string, unknown>[],
  relation: RelationConfig,
  language: string | undefined,
): Record<string, unknown>[] {
  const alias = relation.flatten;
  if (!relation.translated || !alias || !language) return rows;
  return rows.map((row) => ({ ...row, [alias]: pickTranslation(row[alias], language) }));
}

export function mapRowToInventoryItem(
  sourceRow: Record<string, unknown>,
  config: InventoryResourceConfig,
  relationData: Map<string, Map<string, Record<string, unknown>[]>>,
): ConnectorInventoryItem {
  const row = translateRow(sourceRow, config);
  const idValue = resolveColumnValue(row, config.idColumn);
  const externalId = String(idValue ?? '');

  // Map fixed fields
  const fields: Record<string, unknown> = {};
  for (const [mappedName, columnExpr] of Object.entries(config.fields)) {
    fields[mappedName] = resolveColumnValue(row, columnExpr);
  }

  // Map attributes
  const attributes: Record<string, unknown> = {};
  if (config.attributes) {
    for (const [attrName, columnExpr] of Object.entries(config.attributes)) {
      attributes[attrName] = resolveColumnValue(row, columnExpr);
    }
  }

  // WordPress and Magento frequently keep the public listing path in a
  // permalink/href column rather than storing an absolute URL. Join it to the
  // configured link address so Kasbly receives a customer-safe URL.
  for (const key of LISTING_URL_ATTRIBUTE_KEYS) {
    const value = attributes[key];
    if (typeof value !== 'string') continue;
    const url = normalizeListingUrl(value, getListingUrlBase(config));
    if (url) attributes[key] = url;
    else delete attributes[key];
  }

  // Row images are emitted first so a primary image stored on the inventory row
  // remains first when it is supplemented by a related image table.
  const images = normalizeImageUrls(fields['images'], config.imageUrlPrefix);

  let category = toMappedString(fields['category']);

  // Process relations
  if (config.relations) {
    for (const [relationName, relationConfig] of Object.entries(config.relations)) {
      const relData = relationData.get(relationName);
      const referenceValue = resolveColumnValue(row, relationConfig.referenceKey);
      const relRows = translateRelationRows(
        relData?.get(String(referenceValue)) ?? [],
        relationConfig,
        config.publishLanguage,
      );

      if (relationConfig.imageUrlField) {
        for (const relationRow of relRows) {
          images.push(
            ...normalizeImageUrls(relationRow[relationConfig.imageUrlField], config.imageUrlPrefix),
          );
        }
      } else if (relationConfig.lookup && relationConfig.flatten) {
        // A NULL key or one with no match publishes nothing: the listing is
        // still served, without this value.
        const value = flattenRelationValue(relRows[0]?.[relationConfig.flatten]);
        if (value === undefined) continue;
        const name = relationConfig.publishAs ?? relationName;
        if (name === 'category') category = value;
        else attributes[name] = value;
      } else if (relationConfig.through && relationConfig.flatten) {
        const values = [
          ...new Set(
            relRows
              .map((r) => flattenRelationValue(r[relationConfig.flatten!]))
              .filter((v): v is string => v !== undefined),
          ),
        ];
        const name = relationConfig.publishAs ?? relationName;
        if (name === 'category') {
          // Rows arrive in the join table's order, then by name, so the first
          // is the same on every request. All of them stay in `categories`.
          category = values[0] ?? category;
          attributes['categories'] ??= values;
        } else {
          attributes[name] = values;
        }
      } else if (relationConfig.flatten) {
        // `publishAs` (when set by the wizard) is the semantic name AI card
        // templates expect (e.g. `features`); the map key itself stays the
        // disambiguated `table__foreignKey` key so two FKs onto the same
        // child table can't collide (#26144).
        attributes[relationConfig.publishAs ?? relationName] = relRows
          .map((r) => flattenRelationValue(r[relationConfig.flatten!]))
          .filter((v): v is string => v !== undefined);
      } else {
        attributes[relationConfig.publishAs ?? relationName] = relRows;
      }
    }
  }

  // Determine updatedAt
  let updatedAt: string | null = null;
  if (config.updatedAtColumn) {
    const rawDate = resolveColumnValue(row, config.updatedAtColumn);
    if (rawDate !== null && rawDate !== undefined && rawDate !== '') {
      const numericDate =
        typeof rawDate === 'number' ||
        (typeof rawDate === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(rawDate.trim()))
          ? Number(rawDate)
          : NaN;
      if (Number.isFinite(numericDate)) {
        const units = config.updatedAtEpoch ?? (Math.abs(numericDate) < 1e12 ? 's' : 'ms');
        const date = new Date(numericDate * (units === 's' ? 1000 : 1));
        // Keep invalid/out-of-range source values visible to wire validation.
        updatedAt = Number.isFinite(date.getTime()) ? date.toISOString() : String(rawDate);
      } else if (rawDate instanceof Date) {
        updatedAt = rawDate.toISOString();
      } else {
        // Optional metadata the connector cannot read must not withhold a
        // listing whose title, price and currency are valid (#36440).
        updatedAt =
          typeof rawDate === 'string' && isUnreadableUpdatedAtText(rawDate)
            ? null
            : toPublishedInstantText(String(rawDate));
      }
    }
  }

  const currency = toMappedString(fields['currency']);
  const price = toFinitePrice(resolveRawPrice(row, fields['price'], config.priceFallback));

  return {
    externalId,
    title: toMappedString(fields['title']),
    description: toMappedString(fields['description']) || null,
    price: config.priceUnit === 'minor' ? price / minorUnitsPerWhole(currency) : price,
    currency,
    category,
    // A config with no `fields.status` at all declares the whole catalog live, so
    // it maps to ACTIVE. Once a status column IS mapped, a missing or newly
    // introduced source value stays non-sellable until the merchant maps it in
    // statusValues.
    status: config.fields['status']
      ? resolveEmittedStatus(fields['status'], config)
      : UNMAPPED_STATUS_FALLBACK,
    // A cover key and a gallery relation can both reach the same photo.
    images: [...new Set(images)],
    attributes,
    updatedAt,
  };
}

/** `YYYY-MM-DD` followed by end of string or a `T`/space time separator. */
const ISO_DATE_PREFIX = /^\d{4}-\d{2}-\d{2}(?:[T ]|$)/;
/** `NN/NN/YYYY`-style numeric dates, whose day/month order cannot be known. */
const NUMERIC_SEPARATED_DATE = /^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}/;

/**
 * True for a text last-updated value that cannot be read unambiguously: not
 * ISO-8601-prefixed, and either unparseable or a numeric `NN/NN/YYYY` date that
 * V8 reads month-first (`25/12/2026` is NaN, `03/10/2026` is 10 March). Such a
 * value is published as `updatedAt: null` instead of failing the wire contract
 * for the whole listing (#36440). ISO-shaped values keep going to wire
 * validation, so a broken `2026-13-45` stays visible.
 */
function isUnreadableUpdatedAtText(rawDate: unknown): boolean {
  const text = String(rawDate).trim();
  if (ISO_DATE_PREFIX.test(text)) return false;
  return !Number.isFinite(Date.parse(text)) || NUMERIC_SEPARATED_DATE.test(text);
}

/**
 * Whether the row's last-updated cell is a text value the mapper publishes as
 * `updatedAt: null` (see `isUnreadableUpdatedAtText`). Numeric values and
 * `Date` objects are handled by the epoch / ISO paths, never reported here.
 */
export function hasUnreadableUpdatedAtText(
  row: Record<string, unknown>,
  config: InventoryResourceConfig,
): boolean {
  if (!config.updatedAtColumn) return false;
  const rawDate = resolveColumnValue(row, config.updatedAtColumn);
  return (
    typeof rawDate === 'string' &&
    rawDate.trim() !== '' &&
    !/^[+-]?\d+(?:\.\d+)?$/.test(rawDate.trim()) &&
    isUnreadableUpdatedAtText(rawDate)
  );
}

/** Keys, in priority order, under which a jsonb image object stores its URL. */
const IMAGE_OBJECT_URL_KEYS = ['src', 'url', 'href', 'path'] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `|` or a line break; a comma only when a new web link follows it (as in CSV import, #45689). */
const IMAGE_SEPARATOR = /[|\r\n]|,(?=\s*https?:\/\/)/i;

/**
 * A comma right after an image file name, as in `a.jpg,b.jpg`. It may be a list
 * or part of one name, so the value is neither split nor joined to the prefix.
 */
const RELATIVE_FILE_LIST = /\.(?:avif|gif|jpe?g|png|webp)\s*,/i;

function splitImageValues(value: string): string[] {
  return value
    .split(IMAGE_SEPARATOR)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** The first non-blank string under a well-known URL key of an image object. */
function findImageObjectUrl(
  value: Record<string, unknown>,
): { key: string; url: string } | undefined {
  for (const key of IMAGE_OBJECT_URL_KEYS) {
    const candidate = value[key];
    if (typeof candidate === 'string' && candidate.trim()) return { key, url: candidate };
  }
  return undefined;
}

/**
 * Normalize a configured image field from PostgreSQL (which returns text arrays
 * as JavaScript arrays), a JSON array, or one string holding one or several
 * separated URLs into non-empty string URLs.
 * Object entries such as `{"src": "...", "alt": "..."}` (a Woo/Magento-shaped
 * jsonb column) contribute their `src`/`url`/`href`/`path` string, which then
 * follows the same absolute / `imageUrlPrefix` rules as a plain string (#32982).
 */
export function normalizeImageUrls(value: unknown, imageUrlPrefix?: string): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((entry) => normalizeImageUrls(entry, imageUrlPrefix));
  }

  if (isPlainObject(value)) {
    const found = findImageObjectUrl(value);
    return found ? normalizeImageUrls(found.url, imageUrlPrefix) : [];
  }

  if (typeof value !== 'string') return [];

  const url = value.trim();
  if (!url) return [];

  if (url.startsWith('[')) {
    try {
      const parsed = JSON.parse(url) as unknown;
      return Array.isArray(parsed)
        ? parsed.flatMap((entry) => normalizeImageUrls(entry, imageUrlPrefix))
        : [];
    } catch {
      return [];
    }
  }

  const parts = splitImageValues(url);
  if (parts[0] !== url) {
    return parts.flatMap((part) => normalizeImageUrls(part, imageUrlPrefix));
  }

  if (/^https?:\/\//i.test(url)) return [url];

  const prefix = getUrlPrefix(imageUrlPrefix);
  if (!prefix || url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) return [];
  if (RELATIVE_FILE_LIST.test(url)) return [];

  if (url.startsWith('/')) return [`${prefix}${url}`];
  return [`${prefix}/${url}`];
}

/**
 * Turn a configured per-listing URL into a public http(s) URL. Unlike images,
 * one invalid value simply means no customer link for that listing.
 */
export function normalizeListingUrl(value: unknown, listingUrlBase?: string): string | undefined {
  if (typeof value !== 'string') return undefined;

  const url = value.trim();
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) return url;

  const base = parseUrlBase(listingUrlBase);
  if (!base || url.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(url)) return undefined;

  // A leading `/` is a path from the site root, so only a bare value such as a
  // slug goes under the base's folder.
  return url.startsWith('/') ? `${base.origin}${url}` : `${getUrlPrefix(listingUrlBase)}/${url}`;
}

/**
 * One product link from the row as it would be served, and whether the link
 * address was joined to it. `handle` is never one.
 */
export function getSampleListingUrl(
  row: Record<string, unknown>,
  config: InventoryResourceConfig,
): { url: string; joined: boolean } | undefined {
  for (const key of LISTING_URL_ATTRIBUTE_KEYS) {
    const columnExpr = config.attributes?.[key];
    const value = columnExpr ? resolveColumnValue(row, columnExpr) : undefined;
    const url = normalizeListingUrl(value, getListingUrlBase(config));
    if (url) return { url, joined: url !== String(value).trim() };
  }
  return undefined;
}

/** Return configured listing URL values that leave the row without a public URL. */
export function getUnservableListingUrlValues(
  row: Record<string, unknown>,
  config: InventoryResourceConfig,
): unknown[] {
  const read = (key: string): string => {
    const columnExpr = config.attributes?.[key];
    const value = columnExpr ? resolveColumnValue(row, columnExpr) : undefined;
    return typeof value === 'string' && value.trim() ? value : '';
  };
  const values = LISTING_URL_ATTRIBUTE_KEYS.map(read).filter(Boolean);
  const base = getListingUrlBase(config);
  const unservable = values.filter((value) => !normalizeListingUrl(value, base));
  // A handle never takes the origin, and only matters when no other URL works.
  const handle = read('handle');
  if (handle && !normalizeListingUrl(handle) && unservable.length === values.length) {
    unservable.push(handle);
  }
  return unservable;
}

/** The link address as set, else the photo host without the photo folder. */
function getListingUrlBase(config: InventoryResourceConfig): string | undefined {
  return config.listingUrlOrigin || parseUrlBase(config.imageUrlPrefix)?.origin;
}

/** Parse a configured public address, defensively ignoring invalid legacy config. */
function parseUrlBase(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : undefined;
  } catch {
    return undefined;
  }
}

/** A public address: origin plus any folder, without a trailing slash. */
function getUrlPrefix(address: string | undefined): string | undefined {
  const url = parseUrlBase(address);
  return url && `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function resolveColumnValue(row: Record<string, unknown>, columnExpr: string): unknown {
  // Handle literal string values wrapped in single quotes, e.g. "'KRW'"
  const literalMatch = /^'(.+)'$/.exec(columnExpr.trim());
  if (literalMatch) {
    return literalMatch[1];
  }

  // Handle quoted column names (PostgreSQL-style), e.g. '"makeEn"'
  // Embedded quotes are doubled by the setup wizard's quoteIfNeeded, so undo that.
  const quotedMatch = /^"((?:[^"]|"")+)"$/.exec(columnExpr.trim());
  if (quotedMatch) {
    return row[quotedMatch[1]!.replaceAll('""', '"')];
  }

  // Plain column name
  return row[columnExpr.trim()];
}

export function getRelationConfigs(config: InventoryResourceConfig): [string, RelationConfig][] {
  if (!config.relations) return [];
  return Object.entries(config.relations);
}

/**
 * Extract the minimal set of SQL column expressions needed from the main table.
 * Avoids SELECT * by only requesting columns referenced in fields, attributes, and config.
 */
export function getRequiredColumns(config: InventoryResourceConfig): string[] {
  const columns = new Set<string>();

  // ID column
  columns.add(config.idColumn);

  // updatedAt column
  if (config.updatedAtColumn) {
    columns.add(config.updatedAtColumn);
  }

  // Field columns
  for (const columnExpr of Object.values(config.fields)) {
    // Skip literal values like "'KRW'"
    if (/^'.*'$/.test(columnExpr.trim())) continue;
    columns.add(columnExpr);
  }

  if (config.priceFallback) {
    columns.add(config.priceFallback);
  }

  // Attribute columns
  if (config.attributes) {
    for (const columnExpr of Object.values(config.attributes)) {
      if (/^'.*'$/.test(columnExpr.trim())) continue;
      columns.add(columnExpr);
    }
  }

  // Parent columns referenced by relation foreign keys
  if (config.relations) {
    for (const relationConfig of Object.values(config.relations)) {
      columns.add(relationConfig.referenceKey);
    }
  }

  return Array.from(columns);
}

/** Raw configured image values for wire-contract checks that mapping would drop. */
export function getMappedImageValues(
  row: Record<string, unknown>,
  resourceConfig: InventoryResourceConfig,
  relationData: Map<string, Map<string, Record<string, unknown>[]>>,
): unknown[] {
  const values: unknown[] = [];
  const imageColumn = resourceConfig.fields['images'];
  if (imageColumn) values.push(resolveColumnValue(row, imageColumn));

  for (const [relationName, relationConfig] of getRelationConfigs(resourceConfig)) {
    if (!relationConfig.imageUrlField) continue;
    const referenceValue = resolveColumnValue(row, relationConfig.referenceKey);
    const relationRows = relationData.get(relationName)?.get(String(referenceValue)) ?? [];
    values.push(...relationRows.map((relationRow) => relationRow[relationConfig.imageUrlField!]));
  }

  return values;
}
