import knex, { type Knex } from 'knex';
import pg from 'pg';
import type { DatabaseConfig } from '../config/config.types.js';
import type {
  DatabaseAdapter,
  DistinctValuesQuery,
  QueryCondition,
  PaginationOptions,
  SortOptions,
  QueryResult,
  RelationQuery,
  SearchableColumnsProbeQuery,
  TableInfo,
  ColumnInfo,
} from './adapter.interface.js';
import { readInTransaction } from './read-only.js';
import {
  CalendarDate,
  normalizeStatusValue,
  STATUS_VALUE_BTRIM_CHARS_SQL,
  statusValueCaseFoldSql,
  trimStatusValue,
} from '../mapping/field-mapper.js';
import {
  isoTextInstantExpression,
  isTextColumnExpression,
  isTextTypeName,
} from '../mapping/instant-text.js';
import { throughRelationSource } from '../mapping/through-relation.js';
import { arabicFoldFor, defaultCollationTextSql, dotlessIFoldSql } from '../mapping/search-fold.js';
import { translatedTextSql } from '../mapping/translated-text.js';
import {
  fallbackPriceExpression,
  safeNumericRangeExpression,
  wholePriceExpression,
} from '../mapping/numeric-range.js';

const parseTimestampInProcessTimeZone = pg.types.getTypeParser(
  pg.types.builtins.TIMESTAMP,
  'text',
) as (value: string) => unknown;

const parseDateInProcessTimeZone = pg.types.getTypeParser(pg.types.builtins.DATE, 'text') as (
  value: string,
) => unknown;

/**
 * PostgreSQL `timestamp without time zone` stores a clock, not an instant.
 * The pinned `pg` parser reads that clock in the Node process time zone, so
 * `Date#toISOString` (the published `updatedAt`) shifts with the host TZ, and
 * a DST-gap wall time (e.g. 2026-03-08 02:30 in America/New_York) is rewritten
 * to 03:30 before any UTC rebuild. Force the original clock through the UTC
 * path so the wire value matches the cutoff (#40408, #40823). Special values
 * (`infinity` / `-infinity`) have no clock and pass through unchanged.
 * Native `timestamptz` keeps the default parser (OID 1184).
 */
export function parseZoneLessTimestampAsUtc(value: string): unknown {
  return parseTimestampInProcessTimeZone(value.replace(/(\d{2}:\d{2}:\d{2}(?:\.\d+)?)/, '$1+00'));
}

pg.types.setTypeParser(pg.types.builtins.TIMESTAMP, parseZoneLessTimestampAsUtc);

/**
 * A PostgreSQL DATE is a calendar day, not an instant. The pinned `pg` parser
 * builds it at process-local midnight, so under `TZ=Europe/Berlin` a row dated
 * 2026-12-10 published `2026-12-09T23:00:00.000Z` while the cutoff in
 * {@link PostgresAdapter.query} compares it at UTC midnight. Parse it at UTC
 * midnight so the wire `updatedAt` matches the SQL cutoff (#38180, #40408).
 * Special values (`infinity` / `-infinity`) pass through unchanged. The result
 * is a {@link CalendarDate}, so a published attribute stays a calendar day.
 */
export function parseDateAsUtcMidnight(value: string): unknown {
  const parsed = parseDateInProcessTimeZone(value.replace(/^(\d+-\d{2}-\d{2})/, '$1 00:00:00+00'));
  // A year beyond the JavaScript range parses as an Invalid Date; leave it be.
  return parsed instanceof Date && Number.isFinite(parsed.getTime())
    ? new CalendarDate(parsed.getTime())
    : parsed;
}

pg.types.setTypeParser(pg.types.builtins.DATE, parseDateAsUtcMidnight);

/** A type id the driver's typings do not list, such as an array type's. */
const typeId = (oid: number) => oid as Parameters<typeof pg.types.setTypeParser>[0];

/** The driver's own `text[]` parser: an array literal as its strings. */
const parseStringArray = pg.types.getTypeParser(typeId(1009), 'text') as (value: string) => unknown;

/**
 * Applies a scalar parser to every entry of an array. The driver's `date[]` and
 * `timestamp[]` parsers read each entry in the process time zone (#45124).
 */
function parseArrayEntries(parseEntry: (value: string) => unknown) {
  const parse = (entry: unknown): unknown => {
    if (Array.isArray(entry)) return entry.map(parse);
    return typeof entry === 'string' ? parseEntry(entry) : entry;
  };
  return (value: string): unknown => parse(parseStringArray(value));
}

pg.types.setTypeParser(typeId(1115), parseArrayEntries(parseZoneLessTimestampAsUtc)); // timestamp[]
pg.types.setTypeParser(typeId(1182), parseArrayEntries(parseDateAsUtcMidnight)); // date[]

/**
 * The array types of enums, `citext` and domains over text. Their ids differ per
 * database, so the driver has no parser and returns `"{GPS,SUNROOF}"` (#45124).
 * Ids under 16384 are built in, and the driver reads those already.
 */
const STRING_ARRAY_TYPES_SQL = `SELECT typarray::int AS "oid" FROM pg_type WHERE typcategory IN ('E', 'S') AND typarray >= 16384`;

/**
 * Matches a bare SQL identifier (`price`, `updatedAt`) or a single double-quoted
 * identifier (`"makeEn"`, `"Item Number"`, `"제목"`) — the only two column-expression
 * shapes `InventoryResourceConfig` produces (see connector.config.example.yml).
 *
 * The quoted form accepts any content as long as every embedded `"` is doubled
 * (`""`), matching exactly what `quoteIfNeeded` (setup/wizard.ts) generates — it
 * always wraps the identifier in quotes and doubles any `"` inside. This is what
 * lets a column name that only needed quoting for something other than case
 * (spaces, hyphens, non-ASCII scripts, a leading digit, a `$`) through: those are
 * intentionally NOT valid bare identifiers, but they are still safe once quoted,
 * because a lone `"` can never appear unescaped inside the identifier body — it
 * would either be doubled (staying inside the identifier) or end the quoted form
 * right there, so the pattern's own `"..."$` anchor cannot be broken out of
 * early. The unquoted form still refuses whitespace, parentheses, semicolons,
 * and unterminated quotes — a lone `"` with no balancing partner never matches
 * either alternative.
 */
export const SAFE_ORDER_BY_COLUMN_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*|"(?:[^"]|"")+")$/;

export function isSafeOrderByColumn(column: string): boolean {
  return SAFE_ORDER_BY_COLUMN_PATTERN.test(column);
}

/**
 * Builds the raw `ORDER BY` fragment for {@link PostgresAdapter.query}.
 *
 * Defense in depth for #14461: `query-builder.ts` already restricts `sort.column`
 * to the resource's configured columns before it ever reaches this adapter, but
 * this adapter must never interpolate an arbitrary string into raw SQL regardless
 * of what a caller passes in. `sort.direction` is a TS union type narrowed to
 * exactly 'asc' | 'desc' by every caller, so it never needs the same treatment.
 * `sort.tiebreaker` goes through the same guard for the same reason.
 *
 * A `sort.tiebreaker` is appended as a trailing `DESC` key so tied rows keep a
 * stable relative order across the separate requests that fetch page 1 and page
 * 2 (#24914). It is dropped when it is the sort column itself — that column is
 * already unique, so a second key would be dead weight.
 */
export function buildOrderByClause(sort: SortOptions): string {
  if (!isSafeOrderByColumn(sort.column)) {
    throw new Error(`Refusing to sort by unsafe column expression: ${JSON.stringify(sort.column)}`);
  }
  const direction = sort.direction === 'asc' ? 'ASC' : 'DESC';
  // The column was validated above; the numeric wrapper only adds a fixed CASE.
  let orderExpression = sort.numeric ? safeNumericRangeExpression(sort.column) : sort.column;
  // `json` has no ordering operator, and `jsonb` orders by object shape.
  if (sort.translationLanguage !== undefined) {
    orderExpression = translatedTextSql(sort.column, sort.translationLanguage);
  }
  const fallback = sort.priceFallbackColumn;
  if (fallback !== undefined) {
    if (!isSafeOrderByColumn(fallback)) {
      throw new Error(`Refusing to sort by unsafe column expression: ${JSON.stringify(fallback)}`);
    }
    orderExpression = fallbackPriceExpression(sort.column, fallback);
  }
  const currency = sort.minorUnitCurrency;
  if (currency !== undefined) {
    // A quoted literal is only looked up, never interpolated.
    if (!/^'.+'$/.test(currency.trim()) && !isSafeOrderByColumn(currency)) {
      throw new Error(`Refusing to sort by unsafe column expression: ${JSON.stringify(currency)}`);
    }
    orderExpression = wholePriceExpression(sort.column, currency, fallback);
  }
  let clause = `${escapeRawFragmentPlaceholders(orderExpression)} ${direction} NULLS LAST`;
  if (sort.isoTextInstant && !sort.numeric) {
    // Instant first (NULL unless the column is ISO text), native order second.
    clause =
      `${escapeRawFragmentPlaceholders(isoTextInstantExpression(sort.column))} ${direction} NULLS LAST, ` +
      clause;
  }
  if (sort.epochText && !sort.numeric) {
    // Numeric value first (NULL unless the column is epoch text), native order second.
    const epochValue = `CASE WHEN ${isTextColumnExpression(sort.column)} THEN ${safeNumericRangeExpression(sort.column)} END`;
    clause = `${escapeRawFragmentPlaceholders(epochValue)} ${direction} NULLS LAST, ${clause}`;
  }

  if (sort.tiebreaker === undefined || sort.tiebreaker === sort.column) {
    return clause;
  }
  if (!isSafeOrderByColumn(sort.tiebreaker)) {
    throw new Error(
      `Refusing to sort by unsafe column expression: ${JSON.stringify(sort.tiebreaker)}`,
    );
  }
  return `${clause}, ${escapeRawFragmentPlaceholders(sort.tiebreaker)} DESC`;
}

/**
 * Default ceiling for the row count that backs `total`/`totalPages` on
 * `GET /inventory`.
 *
 * The list COUNT carries the same predicates as the data query, but — unlike
 * the data query — it cannot be short-circuited by the page's `LIMIT`, so an
 * exact `COUNT(*)` scans *every* matching row. With the search predicates
 * arriving as unindexable `ILIKE '%term%'` (see `query-builder.ts`), that made
 * every searched request pay two full scans of the merchant's production table
 * instead of one (#17420).
 *
 * Counting through a `LIMIT`ed subquery instead bounds that second scan: the
 * total stays exact for result sets up to the cap (the overwhelming majority of
 * real requests) and degrades to "at least this many" beyond it, flagged by
 * {@link QueryResult.totalIsCapped}.
 */
export const DEFAULT_COUNT_LIMIT = 1000;

/**
 * Most child rows read per parent by {@link PostgresAdapter.queryRelation} (and
 * aggregated per parent by the flattened-relation search subquery). A listing
 * never needs more than a few dozen image URLs or features, so a parent that
 * matches tens of thousands of child rows (variants, or a join that matches
 * most of the table) is clipped instead of timing the statement out (503 on
 * every `/inventory*` and `/health`) or exhausting memory.
 */
export const RELATION_ROWS_PER_PARENT_LIMIT = 100;

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function isUncoercibleValueError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = Reflect.get(error, 'code');
  return code === '22P02' || code === '22003';
}

/** A relation key without the trailing ASCII spaces `character(n)` pads and ignores. */
function unpaddedRelationKey(value: unknown): string {
  return String(value).replace(/ +$/, '');
}

function escapeLikePattern(value: unknown): string {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

/**
 * Case- and Arabic-spelling-insensitive `LIKE` of one text expression against
 * one bound pattern, shared by search, string filters and the health probe
 * (which passes no `term`, so it checks every fold). The pattern is folded in a
 * subquery so it is computed once, not per row. Folding deletes only marks and
 * tatweel, so `LIKE` escapes survive it. `turkicCasing` adds the dotless-i fold,
 * only where the database needs it: a folded column cannot use its index.
 */
function foldedIlike(textExpression: string, term?: string, turkicCasing = false): string {
  const arabicFold = arabicFoldFor(term);
  const fold = turkicCasing
    ? (expression: string) => dotlessIFoldSql(arabicFold ? arabicFold(expression) : expression)
    : arabicFold;
  if (!fold) return `${textExpression} ILIKE ? ESCAPE '\\'`;
  return `${fold(textExpression)} ILIKE (SELECT ${fold('?::text')}) ESCAPE '\\'`;
}

/**
 * Free-text predicate for one searchable expression. An array or JSON column has
 * no `ILIKE` operator (42883), so its text form is compared. The parentheses keep
 * `::text` applying to the whole of a hand-written expression, not just its last
 * operand.
 */
function searchableTextMatch(column: string, term?: string, turkicCasing?: boolean): string {
  const text = defaultCollationTextSql(`(${escapeRawFragmentPlaceholders(column)})`);
  return foldedIlike(text, term, turkicCasing);
}

/**
 * An expression as text without the space, `\r` or NBSP padding CSV and Excel
 * imports leave behind, which an exact match would otherwise miss (#46217).
 */
function trimmedTextSql(expression: string): string {
  return `btrim(${defaultCollationTextSql(expression)}, ${STATUS_VALUE_BTRIM_CHARS_SQL})`;
}

/** The bound side of a filter match, trimmed like {@link trimmedTextSql}. */
function filterLikePattern(value: unknown): string {
  return escapeLikePattern(trimStatusValue(String(value)));
}

/** `type: string` filter predicate; `::text` covers enum/uuid/date columns. */
function stringFilterMatch(column: string, term?: string, turkicCasing?: boolean): string {
  const text = trimmedTextSql(escapeRawFragmentPlaceholders(column));
  return foldedIlike(text, term, turkicCasing);
}

/** Whether a condition compares text with `ILIKE`, which follows the database's casing rules. */
function isTextMatch({ operator, value }: QueryCondition): boolean {
  return (
    operator === 'ILIKE' ||
    operator === 'ANY ILIKE' ||
    (operator === '=' && typeof value === 'string')
  );
}

/**
 * `baseFilter` and relation `filter` are raw SQL predicates the merchant
 * writes by hand (see connector.config.example.yml) and we interpolate
 * directly into `whereRaw`/`db.raw` calls. Knex's raw formatter treats every
 * `?` in that SQL string as a positional binding placeholder (see
 * `replaceRawArrBindings`), regardless of whether it came from us or from
 * the merchant's own SQL — so a PostgreSQL jsonb key-exists operator
 * (`?`, `?|`, `?&`) in a filter desyncs the binding count and knex throws
 * "Expected N bindings, saw M" (or, with no bindings array, silently shifts
 * every later `?` placeholder — e.g. `LIMIT ?` — by one).
 *
 * Knex honours a backslash-escaped `\?` as a literal question mark in raw
 * SQL, so escape every `?` in the merchant's fragment before it reaches
 * `whereRaw`/`db.raw`.
 */
export function escapeRawFragmentPlaceholders(sql: string): string {
  return sql.replaceAll('?', '\\?');
}

/**
 * `"schema"."table"` for a Knex raw fragment, each name kept as exactly one
 * identifier. Knex parses a plain string given to its table builder or to a `??`
 * binding: ` as ` becomes an alias and a dot a qualifier, so the table
 * `retail as products` was silently read from `retail` (#40410).
 */
export function qualifiedTable(schema: string | undefined, table: string): string {
  return escapeRawFragmentPlaceholders(
    `${quoteIdentifier(schema ?? 'public')}.${quoteIdentifier(table)}`,
  );
}

/**
 * How many matching rows the count for `pagination` may examine.
 *
 * Never below `offset + pageSize + 1`, so the cap can never hide the page being
 * served, and a caller paging past the cap still sees one more page's worth of
 * total than it has consumed — i.e. `totalPages` keeps advertising a next page
 * while one exists.
 */
export function resolveCountLimit(
  pagination: PaginationOptions,
  countLimit: number = DEFAULT_COUNT_LIMIT,
): number {
  const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
  return Math.max(countLimit, offset + pagination.pageSize + 1);
}

/**
 * How long the client waits past `statementTimeoutMs` before it gives up on a
 * reply. The server enforces `statement_timeout` and answers with SQLSTATE
 * 57014, so the client deadline only fires when that answer never arrives (a
 * host that lost power or failed over mid-query, a firewall or NAT that dropped
 * the connection's state). Without it the awaiting request, and every probe
 * caller that joined it, waits forever (#43246).
 */
export const QUERY_DEADLINE_GRACE_MS = 1_000;

/** Idle time before the first TCP keepalive probe, so a silently dead peer is noticed. */
const TCP_KEEPALIVE_INITIAL_DELAY_MS = 10_000;

/** The error `pg` raises when `query_timeout` elapses before a reply. */
export function isClientQueryDeadlineError(error: unknown): boolean {
  // knex prefixes the SQL (`SELECT 1 - Query read timeout`), so match the tail.
  return error instanceof Error && /Query read timeout$/.test(error.message);
}

interface PooledConnection {
  __knexUid?: string;
  __knex__disposed?: unknown;
  connection?: { stream?: { destroy: () => void } };
  on?: (event: 'end', listener: () => void) => unknown;
}

export class PostgresAdapter implements DatabaseAdapter {
  private db: Knex | null = null;
  private readonly config: DatabaseConfig;
  /** Pool connections by knex uid, so a timed-out query can find its connection. */
  private readonly pooledConnections = new Map<string, PooledConnection>();
  /** See {@link PostgresAdapter.columnType}. */
  private readonly columnTypes = new Map<string, string>();
  /** See {@link PostgresAdapter.hasTurkicCasing}. */
  private turkicCasing: boolean | undefined;

  constructor(config: DatabaseConfig) {
    this.config = config;
  }

  async connect(): Promise<void> {
    this.db = knex({
      client: 'pg',
      connection: {
        host: this.config.host,
        port: this.config.port,
        database: this.config.database,
        user: this.config.user,
        password: this.config.password,
        ssl: this.config.ssl
          ? {
              rejectUnauthorized: this.config.sslRejectUnauthorized !== false,
              ...(this.config.sslCa ? { ca: this.config.sslCa } : {}),
            }
          : false,
        // A reply that never arrives would otherwise leave the caller waiting
        // forever; `discardTimedOutConnection` keeps the stalled connection out
        // of the pool afterwards (#43246).
        query_timeout: this.config.statementTimeoutMs + QUERY_DEADLINE_GRACE_MS,
        keepAlive: true,
        keepAliveInitialDelayMillis: TCP_KEEPALIVE_INITIAL_DELAY_MS,
      },
      pool: {
        min: this.config.pool.min,
        max: this.config.pool.max,
        afterCreate: (conn: PooledConnection, done: (err: unknown) => void) => {
          this.trackConnection(conn);
          done(null);
        },
      },
    });

    this.db.on('query-error', (error: unknown, query: { __knexUid?: string }) => {
      if (isClientQueryDeadlineError(error)) this.discardTimedOutConnection(query.__knexUid);
    });

    // Warm up the connection pool — create all min connections in parallel
    // so they're ready for the first request
    await Promise.all(
      Array.from({ length: this.config.pool.min }, () => this.read((trx) => trx.raw('SELECT 1'))),
    );
    await this.registerStringArrayTypes();
  }

  private async registerStringArrayTypes(): Promise<void> {
    const result = await this.read((trx) =>
      trx.raw<{ rows: { oid: number }[] }>(STRING_ARRAY_TYPES_SQL),
    );
    for (const { oid } of result?.rows ?? []) pg.types.setTypeParser(typeId(oid), parseStringArray);
  }

  private trackConnection(conn: PooledConnection): void {
    const uid = conn.__knexUid;
    if (uid === undefined) return;
    this.pooledConnections.set(uid, conn);
    conn.on?.('end', () => this.pooledConnections.delete(uid));
  }

  /**
   * After a client-side deadline the connection may still be waiting on a reply
   * that will never come, so it must not serve the next request. Marking it
   * disposed makes the pool validate it out on the next borrow; destroying its
   * socket keeps the pool's own `end()` from waiting on the dead peer.
   */
  private discardTimedOutConnection(uid: string | undefined): void {
    const conn = uid === undefined ? undefined : this.pooledConnections.get(uid);
    if (!conn) return;
    conn.__knex__disposed = 'Query read timeout';
    conn.connection?.stream?.destroy();
  }

  async disconnect(): Promise<void> {
    if (this.db) {
      await this.db.destroy();
      this.db = null;
      this.pooledConnections.clear();
      this.turkicCasing = undefined;
    }
  }

  private getDb(): Knex {
    if (!this.db) {
      throw new Error('Database not connected. Call connect() first.');
    }
    return this.db;
  }

  /** Every statement sent to the merchant's database goes through here. */
  private read<T>(run: (trx: Knex.Transaction) => PromiseLike<T>): Promise<T> {
    return readInTransaction(
      this.getDb(),
      [`statement_timeout = ${this.config.statementTimeoutMs}`],
      run,
    );
  }

  private applyBaseFilterAndConditions(
    queryBuilder: Knex.QueryBuilder,
    db: Knex,
    conditions: QueryCondition[],
    baseFilter?: string,
    turkicCasing = false,
  ): Knex.QueryBuilder {
    if (baseFilter) {
      queryBuilder = queryBuilder.whereRaw(`(${escapeRawFragmentPlaceholders(baseFilter)})`);
    }

    // Split conditions: ILIKE conditions use OR logic within groups, AND between groups
    const searchConditions = conditions.filter((c) => c.operator === 'ILIKE');
    const filterConditions = conditions.filter((c) => c.operator !== 'ILIKE');

    for (const condition of filterConditions) {
      if (condition.operator === 'IN' || condition.operator === 'NOT IN') {
        const sourceValues = condition.value as string[];
        // Case-insensitive like the `=` branch below (#25604) and like the
        // read-side `resolveInventoryStatus`, which also does
        // trim + `normalizeStatusValue` on both the column value and the
        // configured source values. Without this, a catalogue storing 'Active'
        // is read back as ACTIVE but never matches
        // `WHERE status IN ('ACTIVE', ...)`, so filter.status=ACTIVE returns
        // zero rows for it (residual of #25604 — the IN branch was left
        // exact). `::text` keeps this a no-op for enum/integer status columns.
        // `btrim` with `STATUS_VALUE_BTRIM_CHARS_SQL` matches the read-side
        // `trimStatusValue`: one-arg `btrim` only strips space, so a stored
        // 'active\r', NBSP-padded, or tab-only cell read as ACTIVE (or blank)
        // everywhere else but was silently excluded here (#28392 leftover
        // #35432). `statusValueCaseFoldSql` is the SQL counterpart of
        // `foldStatusCase`: JS `toLowerCase()` of dotted capital I emits a
        // combining dot that PostgreSQL `lower()` does not, so an exact
        // `İLANDA` alias used to miss ACTIVE and leak into DRAFT (#40409).
        // `NOT IN` is the fallback-status form of the same comparison:
        // exclude every source value mapped to a different Kasbly token so
        // unmapped spellings (and unmapped NULL) still match the policy
        // list/detail already published (#38179).
        const normalizedValues = sourceValues.map((value) => normalizeStatusValue(value));
        // `''` is the blank status token. `IN ('')` matches an empty string but
        // never SQL NULL (`btrim(NULL)` is NULL), so a blank mapped to ACTIVE
        // would stay invisible to customer search and Test connection.
        // `NOT IN` inverts that: unmapped NULL must match the fallback, while
        // a blank mapped to another status must stay excluded (`NULL NOT IN`
        // is unknown, so it already fails the WHERE when blank is in the set).
        const matchesBlank = normalizedValues.some((value) => value === '');
        const placeholders = normalizedValues.map(() => '?').join(', ');
        const column = escapeRawFragmentPlaceholders(condition.column);
        const trimmed = trimmedTextSql(column);
        const comparison = `${statusValueCaseFoldSql(trimmed)} ${condition.operator} (${placeholders})`;
        const includeNull = condition.operator === 'IN' ? matchesBlank : !matchesBlank;
        queryBuilder = queryBuilder.whereRaw(
          includeNull ? `(${comparison} OR ${column} IS NULL)` : comparison,
          normalizedValues,
        );
        continue;
      }
      if (condition.operator === 'ANY ILIKE') {
        const text = trimmedTextSql('"__kasbly_any".value');
        queryBuilder = queryBuilder.whereRaw(
          `EXISTS (SELECT 1 FROM (${escapeRawFragmentPlaceholders(condition.column)}) AS "__kasbly_any" ` +
            `WHERE ${foldedIlike(text, String(condition.value), turkicCasing)})`,
          [filterLikePattern(condition.value)],
        );
        continue;
      }
      // String `=` is exact but ignores case and Arabic spelling (ILIKE with no
      // wildcards), so filter.color=white matches a stored 'White' (#25604).
      // Numeric `=` stays a bound equality because its value is a JS number.
      // `::text` mirrors the `IN` branch above: without it, PostgreSQL has no
      // `ILIKE` operator for a non-text column (enum/uuid/date), and any
      // `filterableColumns` entry of `type: string` mapped to one 500s with
      // `42883` (#26694).
      if (condition.operator === '=' && typeof condition.value === 'string') {
        const match = stringFilterMatch(condition.column, condition.value, turkicCasing);
        queryBuilder = queryBuilder.whereRaw(match, [filterLikePattern(condition.value)]);
        continue;
      }
      // A column known not to be text is compared directly: the CASE forms below
      // hide it from the planner, which then cannot use an index (#45123).
      const nativeType =
        condition.columnType !== undefined && !isTextTypeName(condition.columnType)
          ? condition.columnType
          : undefined;
      // ISO `updatedSince` against DATE used to drop the cutoff's time (#38180).
      // Promote DATE and zone-less timestamp to UTC so the comparison uses the
      // same instant field-mapper publishes (#40408). timestamptz keeps the
      // untyped bind. Integer-epoch stays on the numeric `>=` path below.
      if (condition.operator === '>=' && typeof condition.value === 'string') {
        const column = escapeRawFragmentPlaceholders(condition.column);
        if (nativeType !== undefined) {
          // The UTC promotion is applied to the bound, leaving the column bare.
          const bound =
            nativeType === 'date' || nativeType === 'timestamp without time zone'
              ? `(?::timestamptz AT TIME ZONE 'UTC')`
              : '?';
          queryBuilder = queryBuilder.whereRaw(`${column} >= ${bound}`, [condition.value]);
          continue;
        }
        // A text column of ISO timestamps compares by instant (#39099); a value
        // that is not supported ISO text keeps the native comparison.
        queryBuilder = queryBuilder.whereRaw(
          `(CASE WHEN pg_typeof(${column}) IN ('date'::regtype, 'timestamp without time zone'::regtype) THEN (${column}::timestamp AT TIME ZONE 'UTC') >= ?::timestamptz ` +
            `WHEN ${isTextColumnExpression(column)} THEN COALESCE(${isoTextInstantExpression(column)} >= ?::timestamptz, ${column} >= ?) ` +
            `ELSE ${column} >= ? END)`,
          [condition.value, condition.value, condition.value, condition.value],
        );
        continue;
      }
      // Epoch bounds compare numerically. Text columns store those digits as
      // characters, so a native `>=` against a typed integer bind raises 42883
      // and a leftover ISO string misses every row. Guarded `::numeric` skips
      // non-digit placeholders the way year-range filters do. Integer columns
      // keep the native bind; fractional Unix seconds stay `::numeric` so
      // bigint does not 22P02 while decimal/numeric stays inclusive at .500.
      if (
        condition.operator === '>=' &&
        typeof condition.value === 'number' &&
        condition.numericCompare
      ) {
        const column = escapeRawFragmentPlaceholders(condition.column);
        const nativeBound = Number.isInteger(condition.value) ? '?' : '?::numeric';
        if (nativeType !== undefined) {
          // An integer column meets a fractional bound at the next whole number;
          // comparing it as `numeric` would rule out its index.
          const integral = ['smallint', 'integer', 'bigint'].includes(nativeType);
          queryBuilder = queryBuilder.whereRaw(
            `${column} >= ${integral ? '?::bigint' : nativeBound}`,
            [integral ? Math.ceil(condition.value) : condition.value],
          );
          continue;
        }
        queryBuilder = queryBuilder.whereRaw(
          `(CASE WHEN ${isTextColumnExpression(column)} THEN ${safeNumericRangeExpression(column)} >= ?::numeric ELSE ${column} >= ${nativeBound} END)`,
          [condition.value, condition.value],
        );
        continue;
      }
      // A fractional Unix-second bound without `numericCompare` still needs
      // `::numeric` so bigint epoch columns do not 22P02.
      if (
        condition.operator === '>=' &&
        typeof condition.value === 'number' &&
        !Number.isInteger(condition.value)
      ) {
        const column = escapeRawFragmentPlaceholders(condition.column);
        queryBuilder = queryBuilder.whereRaw(`${column} >= ?::numeric`, [condition.value]);
        continue;
      }
      queryBuilder = queryBuilder.where(
        db.raw(escapeRawFragmentPlaceholders(condition.column)),
        condition.operator,
        condition.value,
      );
    }

    if (searchConditions.length > 0) {
      // Group search conditions by their _group key (each group is OR'd internally, AND'd between groups)
      const groups = new Map<string, QueryCondition[]>();
      for (const sc of searchConditions) {
        const groupKey = sc._group ?? '__default';
        const existing = groups.get(groupKey);
        if (existing) {
          existing.push(sc);
        } else {
          groups.set(groupKey, [sc]);
        }
      }

      for (const groupConditions of groups.values()) {
        queryBuilder = queryBuilder.where(function (this: Knex.QueryBuilder) {
          for (let i = 0; i < groupConditions.length; i++) {
            const sc = groupConditions[i]!;
            const method = i === 0 ? 'whereRaw' : 'orWhereRaw';
            this[method](searchableTextMatch(sc.column, String(sc.value), turkicCasing), [
              `%${escapeLikePattern(sc.value)}%`,
            ]);
          }
        });
      }
    }

    return queryBuilder;
  }

  /**
   * Whether the database lowercases `I` to something other than `i`, as Turkish
   * and Azeri locales do. Read once: a database's locale cannot change.
   */
  private async hasTurkicCasing(): Promise<boolean> {
    if (this.turkicCasing === undefined) {
      const result = await this.read((trx) =>
        trx.raw<{ rows: { turkic: boolean }[] }>(`SELECT lower('I') <> 'i' AS "turkic"`),
      );
      this.turkicCasing = result?.rows?.[0]?.turkic === true;
    }
    return this.turkicCasing;
  }

  /**
   * The `pg_typeof` name of a column expression, read once per column without
   * reading a row. `undefined` when the database reports none, which keeps the
   * type-guarded SQL.
   */
  private async columnType(
    table: string,
    column: string,
    schema?: string,
  ): Promise<string | undefined> {
    const source = qualifiedTable(schema, table);
    const key = JSON.stringify([source, column]);
    const cached = this.columnTypes.get(key);
    if (cached !== undefined) return cached;
    const sql = `SELECT pg_typeof((SELECT ${escapeRawFragmentPlaceholders(column)} FROM ${source} LIMIT 0))::text AS "type"`;
    const result = await this.read((trx) => trx.raw<{ rows: { type: string }[] }>(sql));
    const type = result?.rows?.[0]?.type;
    if (type !== undefined) this.columnTypes.set(key, type);
    return type;
  }

  /**
   * Drops the text-only sort keys for a column that is not text. They are NULL
   * on every row there, but the planner cannot know that and so skips the
   * `(column DESC NULLS LAST, id DESC)` index and sorts the whole table (#45123).
   */
  private async nativeSort(
    table: string,
    sort: SortOptions,
    schema?: string,
  ): Promise<SortOptions> {
    // An unsafe column is left for `buildOrderByClause` to refuse.
    if (!(sort.isoTextInstant || sort.epochText) || !isSafeOrderByColumn(sort.column)) return sort;
    const type = await this.columnType(table, sort.column, schema);
    if (type === undefined || isTextTypeName(type)) return sort;
    return { ...sort, isoTextInstant: false, epochText: false };
  }

  /** Attaches the column type to each `updatedSince` condition. */
  private async typedConditions(
    table: string,
    conditions: QueryCondition[],
    schema?: string,
  ): Promise<QueryCondition[]> {
    return Promise.all(
      conditions.map(async (condition) => {
        const isUpdatedSince =
          condition.operator === '>=' &&
          (typeof condition.value === 'string' || condition.numericCompare === true);
        if (!isUpdatedSince) return condition;
        const columnType = await this.columnType(table, condition.column, schema);
        return columnType === undefined ? condition : { ...condition, columnType };
      }),
    );
  }

  async query(
    table: string,
    conditions: QueryCondition[],
    pagination: PaginationOptions,
    sort: SortOptions,
    baseFilter?: string,
    selectColumns?: string[],
    schema?: string,
  ): Promise<QueryResult> {
    const db = this.getDb();
    const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;

    // Build data query with specific columns
    let dataQuery: Knex.QueryBuilder = db.from(db.raw(qualifiedTable(schema, table)));
    if (selectColumns?.length) {
      dataQuery = dataQuery.select(
        selectColumns.map((col) => db.raw(escapeRawFragmentPlaceholders(col))),
      );
    }

    const typed = await this.typedConditions(table, conditions, schema);
    const turkic = typed.some(isTextMatch) && (await this.hasTurkicCasing());
    dataQuery = this.applyBaseFilterAndConditions(dataQuery, db, typed, baseFilter, turkic);

    dataQuery = dataQuery
      .orderByRaw(buildOrderByClause(await this.nativeSort(table, sort, schema)))
      .limit(pagination.pageSize)
      .offset(offset);
    const readRows = (): Promise<Record<string, unknown>[]> =>
      this.read((trx) => dataQuery.transacting(trx));

    // The inventory route's wire-contract backfill (#25984) re-enters `query`
    // with the same conditions/baseFilter purely to pull more raw rows once
    // the first fetch's page came up short after validation — the count is
    // identical (modulo the cap) on every one of those calls. Skip it there
    // instead of paying for a redundant bounded COUNT against the merchant's
    // live database on every extra fetch (#17420 residual, see #27787).
    if (pagination.skipCount) {
      const rows = await readRows();
      return { rows, total: 0, totalIsCapped: false };
    }

    // Build the count query separately, over a LIMITed subquery so Postgres can
    // stop scanning once the cap is reached instead of walking every matching
    // row on the merchant's table (#17420).
    const countLimit = resolveCountLimit(pagination);
    let countRows: Knex.QueryBuilder = db
      .from(db.raw(qualifiedTable(schema, table)))
      .select(db.raw('1'));
    countRows = this.applyBaseFilterAndConditions(countRows, db, typed, baseFilter, turkic);
    const countQuery = db.count('* as count').from(countRows.limit(countLimit).as('bounded_count'));

    // Run count and data queries in parallel, each on its own connection
    const [countResult, rows] = await Promise.all([
      this.read((trx) => countQuery.first().transacting(trx)),
      readRows(),
    ]);

    const total = Number((countResult as Record<string, unknown>)?.count ?? 0);
    return { rows, total, totalIsCapped: total >= countLimit };
  }

  async queryById(
    table: string,
    idColumn: string,
    id: string,
    baseFilter?: string,
    selectColumns?: string[],
    schema?: string,
  ): Promise<Record<string, unknown> | null> {
    const db = this.getDb();
    let queryBuilder: Knex.QueryBuilder = db.from(db.raw(qualifiedTable(schema, table)));

    if (selectColumns?.length) {
      queryBuilder = queryBuilder.select(
        selectColumns.map((col) => db.raw(escapeRawFragmentPlaceholders(col))),
      );
    }

    queryBuilder = queryBuilder.whereRaw(`${escapeRawFragmentPlaceholders(idColumn)} = ?`, [id]);

    if (baseFilter) {
      queryBuilder = queryBuilder.andWhereRaw(`(${escapeRawFragmentPlaceholders(baseFilter)})`);
    }

    const row = (await this.read((trx) => queryBuilder.first().transacting(trx))) as
      Record<string, unknown> | undefined;
    return row ?? null;
  }

  async queryRelation(query: RelationQuery): Promise<Map<string, Record<string, unknown>[]>> {
    const result = new Map<string, Record<string, unknown>[]>();

    // Use a single raw query for maximum performance — avoids Knex builder overhead
    // Column expressions and aliases come from the merchant's config too, so a
    // `?` in a mapped column name (`"Main?"`) needs the same escape (#36834).
    const foreignKey = escapeRawFragmentPlaceholders(query.foreignKey);
    const quoteAlias = (alias: string): string =>
      `"${escapeRawFragmentPlaceholders(alias.replaceAll('"', '""'))}"`;
    const selectParts = Object.entries(query.fields).map(
      ([alias, col]) => `${escapeRawFragmentPlaceholders(col)} as ${quoteAlias(alias)}`,
    );
    selectParts.push(`${foreignKey} as "__fk"`);

    // Relation `filter` is raw merchant SQL, same as `baseFilter` — escape any
    // literal `?` (e.g. a jsonb key-exists operator) so it survives knex's
    // positional-binding rewrite instead of desyncing it (see
    // escapeRawFragmentPlaceholders).
    // A join table's filter is applied inside the joined source.
    const escapedFilter =
      query.filter && !query.through ? escapeRawFragmentPlaceholders(query.filter) : undefined;
    const source = query.through
      ? `${escapeRawFragmentPlaceholders(
          throughRelationSource({
            schema: query.schema ?? 'public',
            table: query.table,
            foreignKey: query.foreignKey,
            fields: Object.values(query.fields),
            through: query.through,
            orderColumn: query.orderBy?.column,
            filter: query.filter,
          }),
        )} AS "__kasbly_through"`
      : qualifiedTable(query.schema, query.table);

    let orderBy: string;
    if (query.orderBy) {
      orderBy = buildOrderByClause(query.orderBy);
      // Join rows often tie or leave the position NULL; the published value
      // keeps the first one the same between requests.
      const [value] = Object.values(query.fields);
      if (query.through && value) {
        orderBy += `, (${escapeRawFragmentPlaceholders(value)})::text ASC NULLS LAST`;
      }
    } else {
      const [firstField] = Object.values(query.fields);
      const fallbackSorts: SortOptions[] = [
        { column: query.foreignKey, direction: 'asc' },
        ...(firstField ? [{ column: firstField, direction: 'asc' } as const] : []),
      ];
      // JSON has no native PostgreSQL ordering operator. The implicit payload
      // sort uses its text representation; explicitly configured sorts retain
      // their native type and the same identifier validation.
      orderBy = fallbackSorts
        .map((sort, index) => {
          const clause = buildOrderByClause(sort);
          return index === 0
            ? clause
            : `(${escapeRawFragmentPlaceholders(sort.column)})::text ASC NULLS LAST`;
        })
        .join(', ');
    }

    // The startup resource probe deliberately calls this with an empty parent ID
    // list when the inventory table has no rows. Still prepare a read-only query
    // so PostgreSQL validates the relation table, fields, foreign key, filter,
    // and orderBy column.
    if (query.parentIds.length === 0) {
      let sql = `SELECT ${selectParts.join(', ')} FROM ${source} WHERE FALSE`;
      if (escapedFilter) {
        sql += ` AND (${escapedFilter})`;
      }
      sql += ` ORDER BY ${orderBy}`;
      await this.read((trx) => trx.raw(sql));
      return result;
    }

    const placeholders = query.parentIds.map(() => '?').join(', ');
    // Number each parent's rows in the relation's order and keep only the first
    // RELATION_ROWS_PER_PARENT_LIMIT, so one parent with a huge child set cannot
    // return (or buffer) the whole child table.
    const boundedSql = (fkExpression: string): string =>
      `SELECT ${[...Object.keys(query.fields), '__fk']
        .map(quoteAlias)
        .join(', ')} FROM (SELECT ${selectParts.join(', ')}, ` +
      `ROW_NUMBER() OVER (PARTITION BY ${fkExpression} ORDER BY ${orderBy}) as "__rn" ` +
      `FROM ${source} WHERE ${fkExpression} IN (${placeholders})` +
      `${escapedFilter ? ` AND (${escapedFilter})` : ''}) AS "__bounded" ` +
      `WHERE "__rn" <= ${RELATION_ROWS_PER_PARENT_LIMIT} ORDER BY "__fk", "__rn"`;

    type RelationResult = {
      rows: Record<string, unknown>[];
      fields?: { name: string; dataTypeID: number }[];
    };
    let rawResult: RelationResult;
    try {
      rawResult = await this.read((trx) =>
        trx.raw<RelationResult>(boundedSql(foreignKey), query.parentIds),
      );
    } catch (error) {
      // A parent id that cannot coerce onto the child FK's type (text SKU
      // "DRAFT-99" against an integer FK, or a bigint against an integer FK)
      // aborts the whole statement with 22P02/22003. Retry comparing as text
      // so the dirty id is simply a miss and clean parents still get their
      // rows. The indexed comparison above stays the fast path (#32165).
      if (!isUncoercibleValueError(error)) throw error;
      // The failed statement aborted its transaction, so the retry opens its own.
      rawResult = await this.read((trx) =>
        trx.raw<RelationResult>(boundedSql(`${foreignKey}::text`), query.parentIds.map(String)),
      );
    }

    // `text` and `varchar` child keys compare exactly, so 'SKU' and 'SKU ' are
    // different parents (#40616). Other key types keep disregarding trailing
    // spaces, as `character(n)` does (#35812). PostgreSQL's row description
    // reports a domain as its base type.
    const keyType = rawResult.fields?.find((field) => field.name === '__fk')?.dataTypeID;
    const matchKey =
      keyType === pg.types.builtins.TEXT || keyType === pg.types.builtins.VARCHAR
        ? String
        : unpaddedRelationKey;

    const rowsByChildKey = new Map<string, Record<string, unknown>[]>();
    for (const row of rawResult.rows) {
      const childKey = matchKey(row['__fk']);
      delete row['__fk'];
      const existing = rowsByChildKey.get(childKey);
      if (existing) {
        existing.push(row);
      } else {
        rowsByChildKey.set(childKey, [row]);
      }
    }

    for (const parentId of query.parentIds) {
      const related = rowsByChildKey.get(matchKey(parentId));
      if (related) result.set(String(parentId), related);
    }

    return result;
  }

  /**
   * Forces PostgreSQL to resolve `ILIKE` against every configured searchable
   * column and `::text ILIKE` against every `type: string` filter column
   * without ever reading a row of the merchant's table.
   *
   * `WHERE FALSE AND (...)` is the same trick {@link queryRelation} uses to
   * validate a relation's shape with no rows: operator resolution happens
   * during parse analysis, before the planner folds the `FALSE` constant, so
   * a non-text column (integer/enum/uuid/date) still raises `42883` here.
   * Previously this ran as a second real page query with a throwaway search
   * term that could never match, so both the page query and its paired bounded
   * count in {@link query} sequential-scanned the whole table every 30s
   * (#26342) — this issues one non-executing statement instead, with no
   * `ORDER BY`, no `LIMIT`/`OFFSET`, and no count query at all.
   */
  async probeSearchableColumns(query: SearchableColumnsProbeQuery): Promise<void> {
    const filterColumns = query.filterColumns ?? [];
    const rangeColumns = query.rangeColumns ?? [];
    if (query.columns.length === 0 && filterColumns.length === 0 && rangeColumns.length === 0)
      return;

    // Same OR-within-the-group shape `applyBaseFilterAndConditions` gives a
    // real search: any configured column may resolve `ILIKE`, so all of them
    // must be checked in one statement rather than short-circuiting on the
    // first. Searchable columns use the live search predicate. String-filter
    // columns use the live `=` predicate, so enum/integer status can pass
    // `/health` (#26694, #27056).
    // Range columns use the same CASE expression as the live path, ensuring
    // placeholders such as `N/A` never reach a numeric cast (#29552).
    const searchClause = [
      ...query.columns.map((column) => searchableTextMatch(column)),
      ...filterColumns.map((column) => stringFilterMatch(column)),
      ...rangeColumns.map(
        (column) =>
          `${escapeRawFragmentPlaceholders(safeNumericRangeExpression(column))} IS NOT NULL`,
      ),
    ].join(' OR ');
    const bindings = [...query.columns, ...filterColumns].map(
      () => `%${escapeLikePattern(query.probeTerm)}%`,
    );

    let sql = `SELECT 1 FROM ${qualifiedTable(query.schema, query.table)} WHERE FALSE AND (${searchClause})`;
    if (query.baseFilter) {
      sql += ` AND (${escapeRawFragmentPlaceholders(query.baseFilter)})`;
    }

    await this.read((trx) => trx.raw(sql, bindings));
  }

  /**
   * De-duplicates one column over a bounded slice of the table.
   *
   * The de-duplication deliberately runs inside a `LIMIT`ed subquery for the
   * same reason the list count does (#17420): a bare `SELECT DISTINCT status
   * FROM cars` has to read every row of the merchant's production table before
   * it can emit its first value. `scanLimit` keeps the diagnostic cheap and
   * predictable — this runs behind the unauthenticated, 30s-cached `/health`
   * probe — while still seeing orders of magnitude more rows than the single
   * sample row the probe maps.
   *
   * `column` and `baseFilter` are column expressions from the merchant's own
   * config file, the same trust level as the select list in {@link query}.
   * The two bounds are bound parameters, never interpolated.
   *
   * Without an explicit `orderBy`, Postgres serves an unordered `LIMIT` in
   * physical heap order, which skews toward old/never-updated rows and can
   * miss a status value that only shows up on recently-changed rows past the
   * scan cap on a large table (#25985). Callers should pass the resource's
   * default sort (recency, falling back to id) so the scan follows the same
   * order the mapping-sample page already uses.
   */
  async distinctValues(query: DistinctValuesQuery): Promise<unknown[]> {
    const where = query.baseFilter
      ? ` WHERE (${escapeRawFragmentPlaceholders(query.baseFilter)})`
      : '';
    const sort = query.orderBy && (await this.nativeSort(query.table, query.orderBy, query.schema));
    const orderBy = sort ? ` ORDER BY ${buildOrderByClause(sort)}` : '';
    const sampled =
      `SELECT ${escapeRawFragmentPlaceholders(query.column)} AS "value" ` +
      `FROM ${qualifiedTable(query.schema, query.table)}${where}${orderBy} LIMIT ?`;
    const result = await this.read((trx) =>
      trx.raw<{ rows: { value: unknown }[] }>(
        `SELECT DISTINCT "value" FROM (${sampled}) AS "sampled_rows" LIMIT ?`,
        [query.scanLimit, query.limit],
      ),
    );

    return (result?.rows ?? []).map((row) => row.value);
  }

  async healthCheck(): Promise<boolean> {
    try {
      // Also picks up a type that a migration created or recreated since start.
      await this.registerStringArrayTypes();
      return true;
    } catch {
      return false;
    }
  }

  async introspect(): Promise<TableInfo[]> {
    const tables: TableInfo[] = [];

    const tableRows = await this.read((trx) =>
      trx.raw<{ rows: { tablename: string }[] }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
      ),
    );

    for (const tableRow of tableRows.rows) {
      const columnRows = await this.read((trx) =>
        trx.raw<{ rows: { column_name: string; data_type: string; is_nullable: string }[] }>(
          `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = ? AND table_schema = 'public' ORDER BY ordinal_position`,
          [tableRow.tablename],
        ),
      );

      const columns: ColumnInfo[] = columnRows.rows.map((col) => ({
        name: col.column_name,
        type: col.data_type,
        nullable: col.is_nullable === 'YES',
      }));

      const countResult = await this.read((trx) =>
        trx.raw<{ rows: { count: string }[] }>(
          `SELECT count(*) as count FROM "${tableRow.tablename}"`,
        ),
      );
      const rowCount = Number(countResult.rows[0]?.count ?? 0);

      tables.push({ name: tableRow.tablename, columns, rowCount });
    }

    return tables;
  }
}
