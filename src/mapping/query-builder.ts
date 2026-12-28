import type {
  FilterableColumnConfig,
  InventoryResourceConfig,
  RelationConfig,
  RelationOrderByConfig,
} from '../config/config.types.js';
import type { QueryCondition, PaginationOptions, SortOptions } from '../db/adapter.interface.js';
import { isSafeOrderByColumn, RELATION_ROWS_PER_PARENT_LIMIT } from '../db/postgres.adapter.js';
import {
  getFixedInventoryStatus,
  getRequiredColumns,
  getStatusFilterPredicate,
} from './field-mapper.js';
import {
  fallbackPriceExpression,
  safeNumericRangeExpression,
  wholePriceExpression,
} from './numeric-range.js';
import { throughRelationSource } from './through-relation.js';
import {
  allTranslationsTextSql,
  isTranslatedColumn,
  resolvedColumnName,
  translatedTextSql,
} from './translated-text.js';

export const MAX_PAGE_SIZE = 100;
export const MAX_PAGE_OFFSET = 100_000;
/** Default number of listings returned by GET /inventory. */
export const DEFAULT_PAGE_SIZE = 20;
const MAX_SEARCH_LENGTH = 200;
const MAX_SEARCH_TERMS = 10;
const SAFE_COLUMN_EXPRESSION = /^([A-Za-z_][A-Za-z0-9_]*|"(?:[^"]|"")+")$/;
const RELATION_SEARCH_ALIAS = '__kasbly_search_relation';

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function isSafeColumnExpression(expression: string): boolean {
  return SAFE_COLUMN_EXPRESSION.test(expression);
}

/**
 * `LIMIT` without `ORDER BY` keeps an arbitrary subset that can change after
 * `VACUUM` (#34301). Use the relation's `orderBy` when that column is safe,
 * otherwise the foreign key then the flattened column as text.
 */
function flattenedRelationSearchOrderBy(
  foreignKey: string,
  flattenedColumn: string,
  orderBy: RelationOrderByConfig | undefined,
): string {
  if (orderBy && isSafeOrderByColumn(orderBy.column)) {
    const direction = orderBy.direction === 'asc' ? 'ASC' : 'DESC';
    return `${RELATION_SEARCH_ALIAS}.${orderBy.column} ${direction} NULLS LAST`;
  }
  return (
    `${RELATION_SEARCH_ALIAS}.${foreignKey} ASC NULLS LAST, ` +
    `(${RELATION_SEARCH_ALIAS}.${flattenedColumn})::text ASC NULLS LAST`
  );
}

/**
 * The columns the outer search query reads from a filtered relation: the join
 * key, the flattened field and the sort column. Projecting only these keeps
 * the derived table inside a connector role that has column-level SELECT
 * grants, where `SELECT *` fails with 42501 (#42543).
 */
function filteredRelationProjection(
  foreignKey: string,
  flattenedColumn: string,
  orderBy: RelationOrderByConfig | undefined,
): string {
  const columns = [foreignKey, flattenedColumn];
  if (orderBy && isSafeOrderByColumn(orderBy.column)) columns.push(orderBy.column);
  const seen = new Set<string>();
  return columns
    .filter((column) => {
      const name = resolvedColumnName(column);
      if (seen.has(name)) return false;
      seen.add(name);
      return true;
    })
    .join(', ');
}

/**
 * Flattened relations whose search subquery the database rejected (SQLSTATE
 * `42883`, e.g. a `varchar` child join column against an `integer` parent
 * key, #36279). The health probe records them here so the same resource's
 * live search leaves them out instead of failing every read, and removes a
 * name once that relation's subquery compiles again (#40220).
 */
const unsearchableRelations = new WeakMap<InventoryResourceConfig, Set<string>>();

/** Leaves one flattened relation out of free-text search for this resource. */
export function excludeRelationFromSearch(config: InventoryResourceConfig, name: string): void {
  const names = unsearchableRelations.get(config) ?? new Set<string>();
  names.add(name);
  unsearchableRelations.set(config, names);
}

/** Puts an excluded relation back into this resource's free-text search. */
export function restoreRelationToSearch(config: InventoryResourceConfig, name: string): void {
  unsearchableRelations.get(config)?.delete(name);
}

/**
 * Relation names the probe removed from search because their join cannot compile.
 * A `searchable: false` relation is not listed: it was never searched.
 */
export function getUnsearchableRelationNames(config: InventoryResourceConfig): string[] {
  return [...(unsearchableRelations.get(config) ?? [])].filter(
    (name) => config.relations?.[name]?.searchable !== false,
  );
}

/**
 * `<value> FROM <relation> WHERE <join> ORDER BY <order>`, correlated with the
 * listing row: the body of a flattened relation's scalar subqueries. Null when
 * a configured column cannot be interpolated safely.
 */
function relationSubquery(
  config: InventoryResourceConfig,
  relation: RelationConfig,
  use: 'search' | 'filter',
): string | null {
  const flattenedColumn = relation.flatten ? relation.fields[relation.flatten] : undefined;
  if (
    !flattenedColumn ||
    !isSafeColumnExpression(flattenedColumn) ||
    !isSafeColumnExpression(relation.foreignKey) ||
    !isSafeColumnExpression(relation.referenceKey)
  ) {
    return null;
  }

  const relationSchema = relation.schema ?? config.schema ?? 'public';
  const inventorySchema = config.schema ?? 'public';
  const relationTable = `${quoteIdentifier(relationSchema)}.${quoteIdentifier(relation.table)}`;
  // A table-qualified filter (`"features".enabled`) is valid against the
  // source table, but PostgreSQL cannot resolve that name after the child is
  // aliased as `__kasbly_search_relation`. Apply the filter first, then alias.
  // Project only the columns the outer query uses; `SELECT *` needs SELECT on
  // every column of the table, which a column-grant role does not have.
  const relationFrom = relation.through
    ? throughRelationSource({
        schema: relationSchema,
        table: relation.table,
        foreignKey: relation.foreignKey,
        fields: [flattenedColumn],
        through: relation.through,
        orderColumn:
          relation.orderBy && isSafeOrderByColumn(relation.orderBy.column)
            ? relation.orderBy.column
            : undefined,
        filter: relation.filter,
      })
    : relation.filter
      ? `(SELECT ${filteredRelationProjection(relation.foreignKey, flattenedColumn, relation.orderBy)} FROM ${relationTable} WHERE (${relation.filter}))`
      : relationTable;

  // Placeholder escaping happens once, in the adapter, for the whole expression.
  let orderByClause = flattenedRelationSearchOrderBy(
    relation.foreignKey,
    flattenedColumn,
    relation.orderBy,
  );
  // As in `queryRelation`: tied join rows fall back to the value.
  if (relation.through && relation.orderBy) {
    orderByClause += `, (${RELATION_SEARCH_ALIAS}.${flattenedColumn})::text ASC NULLS LAST`;
  }
  const column = `${RELATION_SEARCH_ALIAS}.${flattenedColumn}`;
  let value = `${column}::text`;
  if (relation.translated && config.publishLanguage) {
    value =
      use === 'search'
        ? allTranslationsTextSql(column)
        : translatedTextSql(column, config.publishLanguage);
  }
  return (
    `${value} AS value ` +
    `FROM ${relationFrom} AS ${RELATION_SEARCH_ALIAS} ` +
    `WHERE ${RELATION_SEARCH_ALIAS}.${relation.foreignKey} = ${quoteIdentifier(inventorySchema)}.${quoteIdentifier(config.table)}.${relation.referenceKey} ` +
    `ORDER BY ${orderByClause}`
  );
}

type EffectiveFilter = FilterableColumnConfig | { column: string; type: 'any' };

function publishesRelationFilter(relation: RelationConfig): boolean {
  return Boolean(relation.lookup || (relation.through && relation.flatten));
}

/**
 * A `filter.<publishAs>` for each lookup relation, comparing the same value the
 * listing publishes, and for each list read through a join table, matching any
 * entry. A relation the health probe found incomparable is left out.
 */
function getRelationFilterColumns(
  config: InventoryResourceConfig,
): Record<string, EffectiveFilter> {
  const filters: Record<string, EffectiveFilter> = {};
  const excludedNames = unsearchableRelations.get(config);
  for (const [name, relation] of Object.entries(config.relations ?? {})) {
    if (!publishesRelationFilter(relation) || excludedNames?.has(name)) continue;
    const subquery = relationSubquery(config, relation, 'filter');
    if (!subquery) continue;
    filters[relation.publishAs ?? name] = relation.lookup
      ? { column: `(SELECT ${subquery} LIMIT 1)`, type: 'string' }
      : { column: `SELECT ${subquery}`, type: 'any' };
  }
  return filters;
}

/** A relation's search subquery as a standalone scalar expression the health probe can test. */
function relationSearchExpression(
  config: InventoryResourceConfig,
  relation: RelationConfig,
): string | null {
  const subquery = relationSubquery(config, relation, 'search');
  if (!subquery) return null;

  return (
    `COALESCE((SELECT string_agg(${RELATION_SEARCH_ALIAS}_bounded.value, ' ') FROM (` +
    `SELECT ${subquery} ` +
    `LIMIT ${RELATION_ROWS_PER_PARENT_LIMIT}) AS ${RELATION_SEARCH_ALIAS}_bounded), '')`
  );
}

/**
 * The search subquery of every flattened relation that has not opted out with
 * `searchable: false`, keyed by relation name. By default only the relations
 * live search uses are returned; `excluded: true` returns those the probe left
 * out instead, so it can test them again. Each is a standalone scalar
 * expression, so the health probe can test one in isolation.
 */
export function getRelationSearchExpressions(
  config: InventoryResourceConfig,
  { excluded = false }: { excluded?: boolean } = {},
): { name: string; expression: string }[] {
  const expressions: { name: string; expression: string }[] = [];
  const excludedNames = unsearchableRelations.get(config);

  for (const [name, relation] of Object.entries(config.relations ?? {})) {
    if (!relation.flatten || relation.searchable === false) continue;
    if ((excludedNames?.has(name) ?? false) !== excluded) continue;

    const expression = relationSearchExpression(config, relation);
    if (expression) expressions.push({ name, expression });
  }

  return expressions;
}

/**
 * The same expression for each `searchable: false` relation that still
 * publishes a filter: its join runs on a filtered read, so it needs testing too.
 */
export function getFilterOnlyRelationExpressions(
  config: InventoryResourceConfig,
): { name: string; expression: string }[] {
  return Object.entries(config.relations ?? {}).flatMap(([name, relation]) => {
    if (relation.searchable !== false || !publishesRelationFilter(relation)) return [];
    const expression = relationSearchExpression(config, relation);
    return expression ? [{ name, expression }] : [];
  });
}

/**
 * Returns main-table searchable columns and scalar subqueries for flattened
 * child relations. This preserves the existing term grouping: one term can
 * match either a listing column or a flattened feature value.
 */
export function getSearchableColumns(config: InventoryResourceConfig): string[] {
  return [
    ...(config.searchableColumns ?? []).map((column) =>
      isTranslatedColumn(config, column) ? allTranslationsTextSql(column) : column,
    ),
    ...getRelationSearchExpressions(config).map(({ expression }) => expression),
  ];
}

export interface ParsedQuery {
  conditions: QueryCondition[];
  pagination: PaginationOptions;
  sort: SortOptions;
  /** Filter names supplied by the caller that this connector cannot apply. */
  ignoredFilters: string[];
}

export interface RawQueryParams {
  page?: string | string[];
  pageSize?: string | string[];
  search?: string | string[];
  updatedSince?: string | string[];
  sortBy?: string | string[];
  sortDirection?: string | string[];
  [key: string]: string | string[] | undefined;
}

export class QueryValidationError extends Error {
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'QueryValidationError';
  }
}

function getSingleQueryValue(params: RawQueryParams, key: string): string | undefined {
  const value = params[key];
  if (Array.isArray(value)) {
    throw new QueryValidationError(`Query parameter "${key}" must be provided only once`);
  }
  return value;
}

/** PostgreSQL rejects 0x00 in UTF8 bindings (SQLSTATE 22021); fail closed instead of stripping. */
function assertNoNulByte(value: string, key: string): void {
  if (value.includes('\0')) {
    throw new QueryValidationError(`Query parameter "${key}" must not contain a NUL byte`);
  }
}

function parseNumericFilter(value: string, key: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new QueryValidationError(`Query parameter "${key}" must be a finite number`);
  }
  return parsed;
}

function normalizeSortColumn(columnExpr: string): string {
  const trimmedColumnExpr = columnExpr.trim();
  const quotedColumnMatch = /^"(.+)"$/.exec(trimmedColumnExpr);
  return quotedColumnMatch ? quotedColumnMatch[1]! : trimmedColumnExpr;
}

/**
 * Kasbly sends canonical field names (`sortBy=price`), not the merchant's
 * column vocabulary. Translate them to the mapped column before the allowlist
 * check so a `fields.price: sale_price` config still sorts by price (#35913).
 * Literal values (`'0'`) are not columns and cannot be sorted, and the result
 * must be safe to interpolate into the raw `ORDER BY`.
 */
function resolveCanonicalSortColumn(
  requestedSortBy: string,
  config: InventoryResourceConfig,
): string | undefined {
  let column: string | undefined;
  if (requestedSortBy === 'price' || requestedSortBy === 'title') {
    column = config.fields[requestedSortBy]?.trim();
  } else if (requestedSortBy === 'updatedAt') {
    column = config.updatedAtColumn?.trim();
  }
  if (!column || /^'.*'$/.test(column) || !isSafeOrderByColumn(column)) return undefined;
  return column;
}

/**
 * Whether sorting this column must compare ISO text timestamps by instant. The
 * adapter only applies it to character columns, so a native timestamp column
 * (or an integer epoch, which `updatedAtEpoch` declares) keeps its own order
 * (#39099). Epoch text uses `sortsByEpochText` instead.
 */
function sortsByIsoTextInstant(column: string, config: InventoryResourceConfig): boolean {
  return (
    config.updatedAtColumn !== undefined &&
    !config.updatedAtEpoch &&
    normalizeSortColumn(column) === normalizeSortColumn(config.updatedAtColumn)
  );
}

/**
 * Whether sorting this column must compare Unix epoch text numerically. A text
 * column of epoch digits orders lexicographically, so `'001765000000'` sorts
 * before `'1764000000'` although it is the newer instant. The adapter only
 * applies it to character columns, so a real numeric column keeps its own order.
 */
function sortsByEpochText(column: string, config: InventoryResourceConfig): boolean {
  return (
    config.updatedAtColumn !== undefined &&
    !!config.updatedAtEpoch &&
    normalizeSortColumn(column) === normalizeSortColumn(config.updatedAtColumn)
  );
}

/**
 * A test for "does this expression read the mapped price column, whose published
 * price differs from the stored value?". Always false unless `priceUnit` is
 * `minor` or a `priceFallback` is set.
 */
function derivedPriceMatcher(config: InventoryResourceConfig): (column: string) => boolean {
  const priceColumn = config.fields['price']?.trim();
  if (
    (config.priceUnit !== 'minor' && !config.priceFallback) ||
    !priceColumn ||
    !isSafeColumnExpression(priceColumn)
  ) {
    return () => false;
  }
  const priceName = resolvedColumnName(priceColumn);
  return (column) => resolvedColumnName(column.trim()) === priceName;
}

/**
 * The filterable columns a request is checked against.
 *
 * Kasbly always sends `filter.status=ACTIVE` on customer searches, so a mapped
 * status column must stay filterable even when `filterableColumns.status` is
 * absent (the merchant unchecked it in wizard Step 3c, or the YAML predates it).
 * Otherwise the connector reports `ignoredFilters: ["status"]` and every search
 * fails (#32903). A literal non-ACTIVE status (`'SOLD'`) is not a column, so it
 * is left alone.
 *
 * Schema-aware clients send `wattageMin` while setup writes `minWattage`.
 * Expose aliases only for configured filters, preserving explicit mappings.
 */
function getEffectiveFilterableColumns(
  config: InventoryResourceConfig,
): Record<string, EffectiveFilter> {
  // An explicit entry wins over the filter a relation provides.
  const configured = { ...getRelationFilterColumns(config), ...config.filterableColumns };
  const effective = { ...configured };
  const statusField = config.fields.status?.trim();
  if (!effective.status && statusField && !statusField.startsWith("'")) {
    effective.status = { column: statusField, type: 'string' };
  }

  for (const [key, filter] of Object.entries(configured)) {
    const match = /^(min|max)([A-Z].*)$/.exec(key);
    if (!match || filter.type !== (match[1] === 'min' ? 'gte' : 'lte')) continue;

    const attribute = match[2]!.charAt(0).toLowerCase() + match[2]!.slice(1);
    const bound = match[1] === 'min' ? 'Min' : 'Max';
    effective[`${attribute}${bound}`] ??= filter;
    // Setup normalizes mileage columns to the canonical kilometers attribute.
    if (attribute === 'kilometers') effective[`mileage${bound}`] ??= filter;
  }
  if (configured.fuelType) effective.fuel ??= configured.fuelType;

  // A text filter compares the language the listing publishes.
  for (const [key, filter] of Object.entries(effective)) {
    if (filter.type !== 'string' || !isTranslatedColumn(config, filter.column)) continue;
    effective[key] = {
      ...filter,
      column: translatedTextSql(filter.column, config.publishLanguage!),
    };
  }

  return effective;
}

/**
 * Adds the resource's unique id column as a final sort key.
 *
 * `LIMIT`/`OFFSET` paging over a non-unique sort column (the wizard-preferred
 * `updatedAt`, which a nightly import leaves identical across every row, and
 * which `NULLS LAST` leaves entirely unordered when it is mostly NULL) leaves
 * tied rows in no defined order. Page 1 and page 2 are separate requests and
 * may order that tied block differently, so a listing served on page 1 can
 * reappear on page 2 while another is never returned at all (#24914). The id
 * column is unique, so appending it totally orders the result set.
 *
 * Skipped when the sort column already is the id column — it is unique on its
 * own — and when the configured id column is not a plain column expression the
 * adapter is allowed to interpolate into a raw `ORDER BY` (an id mapped to
 * something like `CAST(id AS text)` still works everywhere else, so it must not
 * start failing requests here).
 */
function withIdTiebreaker(sort: SortOptions, config: InventoryResourceConfig): SortOptions {
  if (normalizeSortColumn(sort.column) === normalizeSortColumn(config.idColumn)) {
    return sort;
  }
  if (!isSafeOrderByColumn(config.idColumn)) {
    return sort;
  }
  return { ...sort, tiebreaker: config.idColumn };
}

/**
 * Default GET /inventory sort: `updatedAt DESC` when configured, otherwise
 * `id DESC`. `/health` and `npm run validate` must sample this same order so
 * they inspect the listing Kasbly's Test connection reads (#23588).
 */
export function getDefaultSort(config: InventoryResourceConfig): SortOptions {
  const column = config.updatedAtColumn ?? config.idColumn;
  return withIdTiebreaker(
    {
      column,
      direction: 'desc',
      ...(sortsByIsoTextInstant(column, config) ? { isoTextInstant: true } : {}),
      ...(sortsByEpochText(column, config) ? { epochText: true } : {}),
    },
    config,
  );
}

/**
 * Source-unit bound for `updatedSince`. Fractional Unix seconds stay fractional
 * so a decimal/numeric column is inclusive at a sub-second checkpoint. Whole
 * seconds and milliseconds stay integers so bigint columns still get an integer
 * parameter.
 */
function toEpochUpdatedSinceBound(updatedSince: string, units: 's' | 'ms'): number {
  const millis = Date.parse(updatedSince);
  return units === 's' ? millis / 1000 : millis;
}

export function buildQuery(params: RawQueryParams, config: InventoryResourceConfig): ParsedQuery {
  const conditions: QueryCondition[] = [];
  const pageParam = getSingleQueryValue(params, 'page');
  const pageSizeParam = getSingleQueryValue(params, 'pageSize');
  const search = getSingleQueryValue(params, 'search');
  const updatedSince = getSingleQueryValue(params, 'updatedSince');
  const requestedSortBy = getSingleQueryValue(params, 'sortBy');
  const requestedSortDirection = getSingleQueryValue(params, 'sortDirection');
  const statusFilter = getSingleQueryValue(params, 'filter.status');
  const searchableColumns = getSearchableColumns(config);
  const fixedStatus = getFixedInventoryStatus(config);
  const filterableColumns = getEffectiveFilterableColumns(config);

  const configuredFilterKeys = new Set(Object.keys(filterableColumns));
  // An unmapped status, or a literal one ('ACTIVE', 'SOLD'), declares that every
  // row carries that single status. The filter is therefore enforced against it
  // without a source column, rather than ignored (#24344, #39569).
  if (fixedStatus && statusFilter) configuredFilterKeys.add('status');
  const ignoredFilters = Object.keys(params)
    .filter(
      (key) => key.startsWith('filter.') && !configuredFilterKeys.has(key.slice('filter.'.length)),
    )
    .map((key) => key.slice('filter.'.length));

  // A free-text search without configured columns used to be silently omitted,
  // which made a caller mistake an unfiltered catalog page for search results.
  // Keep this capability signal in the existing response contract used for
  // unsupported configured filters.
  if (search?.trim() && searchableColumns.length === 0) {
    ignoredFilters.push('search');
  }

  // An updatedSince filter without a mapped updatedAtColumn used to be silently
  // dropped, answering with the full catalog as if every row matched. Keep this
  // capability signal in the same response contract used for unsupported search.
  if (updatedSince && !config.updatedAtColumn) {
    ignoredFilters.push('updatedSince');
  }

  if (search) {
    assertNoNulByte(search, 'search');
  }
  if (search && search.length > MAX_SEARCH_LENGTH) {
    throw new QueryValidationError(
      `Query parameter "search" must not exceed ${MAX_SEARCH_LENGTH} characters`,
    );
  }

  // Pagination
  const page = Math.max(1, parseInt(pageParam ?? '1', 10) || 1);
  const rawPageSize = parseInt(pageSizeParam ?? String(DEFAULT_PAGE_SIZE), 10) || DEFAULT_PAGE_SIZE;
  const pageSize = Math.min(Math.max(1, rawPageSize), MAX_PAGE_SIZE);
  const offset = (page - 1) * pageSize;
  if (offset > MAX_PAGE_OFFSET) {
    throw new QueryValidationError(
      `Query parameter "page" must not exceed an offset of ${MAX_PAGE_OFFSET} rows`,
    );
  }

  // Sort — sortBy is client-controlled (query string) and ends up interpolated into a raw
  // ORDER BY clause in postgres.adapter.ts, so it must never be trusted as-is (#14461).
  // Restrict it to columns the resource config actually knows about — reusing
  // getRequiredColumns() (the same set already used to build the SELECT clause) as the
  // allowlist, rather than maintaining a second list that could drift from the config.
  // Anything else — including SQL injection payloads — silently falls back to the default
  // sort column instead of ever reaching raw SQL.
  const defaultSort = getDefaultSort(config);
  const allowedSortColumns = new Map(
    getRequiredColumns(config).map((column) => [normalizeSortColumn(column), column]),
  );
  const canonicalSortColumn =
    requestedSortBy !== undefined ? resolveCanonicalSortColumn(requestedSortBy, config) : undefined;
  const servedSortColumn =
    canonicalSortColumn ??
    (requestedSortBy !== undefined
      ? allowedSortColumns.get(normalizeSortColumn(requestedSortBy))
      : undefined);
  const sortBy = servedSortColumn ?? defaultSort.column;
  // A requested sort that cannot be served used to fall back silently, so a
  // caller read the default order as sorted. Report it like any other
  // unsupported request parameter (#35913).
  if (requestedSortBy?.trim() && servedSortColumn === undefined) {
    ignoredFilters.push('sortBy');
  }
  const sortDirection = requestedSortDirection === 'asc' ? ('asc' as const) : defaultSort.direction;
  // The mapped price may be a text column, which PostgreSQL orders lexicographically
  // ('100' before '9') ahead of the page limit; the response serves it as a number.
  const sortsByPrice = canonicalSortColumn !== undefined && requestedSortBy === 'price';
  const isDerivedPrice = derivedPriceMatcher(config);
  const sortsByDerivedPrice = isDerivedPrice(sortBy);
  const inMinorUnits = config.priceUnit === 'minor';
  const priceFallback = config.priceFallback || undefined;

  // Search across searchable columns
  // Split search into individual terms — each term must match at least one searchable column (AND between terms, OR between columns per term)
  if (search && searchableColumns.length > 0) {
    const searchTerms = search
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length > 0)
      .slice(0, MAX_SEARCH_TERMS);

    for (const term of searchTerms) {
      for (const col of searchableColumns) {
        conditions.push({
          column: col,
          operator: 'ILIKE',
          value: term,
          _group: term,
        });
      }
    }
  }

  // Updated since filter
  if (updatedSince && Number.isNaN(Date.parse(updatedSince))) {
    throw new QueryValidationError(
      'Query parameter "updatedSince" must be a valid date or timestamp',
    );
  }
  if (updatedSince && config.updatedAtColumn) {
    conditions.push({
      column: config.updatedAtColumn,
      operator: '>=',
      // DATE and zone-less timestamp columns keep this ISO string: the adapter
      // promotes both to UTC so PostgreSQL does not drop the cutoff's time
      // (#38180) or compare a UTC clock against a zone-less source clock
      // (#40408). timestamptz keeps the same ISO bind. Epoch columns keep
      // fractional Unix seconds; the adapter casts a non-integer bound to
      // numeric so bigint columns do not reject the parameter. Text columns
      // that store those digits compare through `numericCompare`.
      value: config.updatedAtEpoch
        ? toEpochUpdatedSinceBound(updatedSince, config.updatedAtEpoch)
        : new Date(updatedSince).toISOString(),
      ...(config.updatedAtEpoch ? { numericCompare: true } : {}),
    });
  }

  if (fixedStatus && statusFilter) {
    if (statusFilter !== fixedStatus) {
      // A fixed-status catalogue has no rows in any other status. Use a
      // constant false predicate so both the page and total query stay empty.
      conditions.push({ column: '1', operator: '=', value: 0 });
    }
  }

  // Dynamic filters from filterableColumns config. Unknown keys are reported
  // in the response instead of making an otherwise valid inventory request fail.
  for (const [filterKey, filterConfig] of Object.entries(filterableColumns)) {
    const paramKey = `filter.${filterKey}`;
    const paramValue = getSingleQueryValue(params, paramKey);
    if (paramValue === undefined || paramValue === '') continue;
    // A literal status was answered above; it has no column to compare.
    if (filterKey === 'status' && fixedStatus && config.fields['status'] !== undefined) continue;

    // The caller speaks the published price, so every filter on such a price
    // column compares the converted number.
    if (isDerivedPrice(filterConfig.column)) {
      conditions.push({
        column: inMinorUnits
          ? wholePriceExpression(filterConfig.column, config.fields['currency']!, priceFallback)
          : fallbackPriceExpression(filterConfig.column, priceFallback!),
        operator: filterConfig.type === 'gte' ? '>=' : filterConfig.type === 'lte' ? '<=' : '=',
        value: parseNumericFilter(paramValue, paramKey),
      });
      continue;
    }

    switch (filterConfig.type) {
      case 'any':
        assertNoNulByte(paramValue, paramKey);
        conditions.push({ column: filterConfig.column, operator: 'ANY ILIKE', value: paramValue });
        break;
      case 'string':
        assertNoNulByte(paramValue, paramKey);
        if (filterKey === 'status') {
          const predicate = getStatusFilterPredicate(
            paramValue,
            config.statusValues,
            config.unknownStatusPolicy,
          );
          // Kasbly's status vocabulary only reaches the merchant's column
          // through statusValues (and, for the configured fallback, through
          // `NOT IN` the other statuses' source values). A status with no
          // configured source values and that is not the fallback has no
          // rows, so answer empty with the same constant-false predicate the
          // fixed-ACTIVE branch uses above — comparing the Kasbly token itself
          // against an enum or integer status column aborts the query with
          // SQLSTATE 22P02 instead (#25114).
          // `''` in the value list is the blank token. The adapter turns that
          // entry into `IS NULL` OR an empty string — `IN ('')` never matches NULL.
          if (predicate.kind === 'all') break;
          conditions.push(
            predicate.kind === 'none'
              ? { column: '1', operator: '=', value: 0 }
              : {
                  column: filterConfig.column,
                  operator: predicate.kind === 'in' ? 'IN' : 'NOT IN',
                  value: predicate.values,
                },
          );
          break;
        }
        conditions.push({
          column: filterConfig.column,
          operator: '=',
          value: paramValue,
        });
        break;
      case 'number':
        conditions.push({
          column: filterConfig.column,
          operator: '=',
          value: parseNumericFilter(paramValue, paramKey),
        });
        break;
      case 'gte':
        // Range filters are bound to JS numbers even for imported text/varchar
        // columns. The CASE expression both makes that comparison possible and
        // prevents one dirty source value (for example `N/A`) from aborting the
        // whole query during an unconditional `::numeric` cast (#29552).
        conditions.push({
          column: safeNumericRangeExpression(filterConfig.column),
          operator: '>=',
          value: parseNumericFilter(paramValue, paramKey),
        });
        break;
      case 'lte':
        conditions.push({
          column: safeNumericRangeExpression(filterConfig.column),
          operator: '<=',
          value: parseNumericFilter(paramValue, paramKey),
        });
        break;
    }
  }

  return {
    conditions,
    pagination: { page, pageSize },
    sort: withIdTiebreaker(
      {
        column: sortBy,
        direction: sortDirection,
        ...(sortsByPrice || sortsByDerivedPrice ? { numeric: true } : {}),
        ...(isTranslatedColumn(config, sortBy)
          ? { translationLanguage: config.publishLanguage! }
          : {}),
        // Rows may mix currencies, so the order follows the converted amount.
        ...(sortsByDerivedPrice && inMinorUnits
          ? { minorUnitCurrency: config.fields['currency']! }
          : {}),
        ...(sortsByDerivedPrice && priceFallback ? { priceFallbackColumn: priceFallback } : {}),
        ...(sortsByIsoTextInstant(sortBy, config) ? { isoTextInstant: true } : {}),
        ...(sortsByEpochText(sortBy, config) ? { epochText: true } : {}),
      },
      config,
    ),
    ignoredFilters,
  };
}

export function isSearchCondition(condition: QueryCondition): boolean {
  return condition.operator === 'ILIKE';
}

/**
 * Splits conditions into search conditions (OR logic) and filter conditions (AND logic).
 * Search conditions use OR among themselves; filter conditions use AND.
 */
export function splitConditions(conditions: QueryCondition[]): {
  searchConditions: QueryCondition[];
  filterConditions: QueryCondition[];
} {
  const searchConditions: QueryCondition[] = [];
  const filterConditions: QueryCondition[] = [];

  for (const c of conditions) {
    if (isSearchCondition(c)) {
      searchConditions.push(c);
    } else {
      filterConditions.push(c);
    }
  }

  return { searchConditions, filterConditions };
}
