import type { RelationThroughConfig } from '../config/config.types.js';

export interface QueryCondition {
  column: string;
  /**
   * `ANY ILIKE` is a filter over a list: `column` is a correlated SELECT that
   * yields `value` rows, and any one of them may match.
   */
  operator: '=' | '>' | '<' | '>=' | '<=' | 'ILIKE' | 'ANY ILIKE' | 'IN' | 'NOT IN';
  value: string | number | string[];
  /** Optional group key — search conditions with the same group are OR'd, different groups are AND'd */
  _group?: string;
  /**
   * Compare a numeric `updatedSince` bound as numbers, including when the
   * last-updated column is text holding Unix epoch digits. Generic `>=`
   * filters keep the native comparison.
   */
  numericCompare?: boolean;
  /**
   * The column's `pg_typeof` name, filled in by the adapter for `updatedSince`
   * so a non-text column is compared directly and can use its index.
   */
  columnType?: string;
}

export interface PaginationOptions {
  page: number;
  pageSize: number;
  /**
   * Explicit raw row offset. When present, adapters must use it verbatim
   * instead of deriving the offset from `page` — `page` becomes informational
   * only. This lets a caller resume a raw scan mid-page, which the inventory
   * route's wire-contract backfill needs: once withheld rows push a page's
   * served window past a whole-page boundary, the next page must start
   * exactly where the previous one's raw scan stopped rather than at
   * `(page - 1) * pageSize`, or the two pages serve overlapping rows (#26344).
   */
  rawOffset?: number;
  /**
   * Skip the bounded `COUNT` query entirely and return `{ total: 0,
   * totalIsCapped: false }` instead. The inventory route's wire-contract
   * backfill (#25984) re-enters `query` with the same conditions and
   * `baseFilter` as the page's first fetch purely to pull more raw rows —
   * the count is identical (modulo the cap) on every one of those calls, so
   * paying for it beyond the first fetch is pure waste against the
   * merchant's live database (#17420 residual, see #27787).
   */
  skipCount?: boolean;
}

export interface SortOptions {
  column: string;
  direction: 'asc' | 'desc';
  /**
   * Order by the column's numeric value instead of its native type. Mapped
   * prices are often `text`/`varchar`, which sort lexicographically (`'100'`
   * before `'9'`) while the response serves them as numbers. Values that are
   * not numeric sort last, like NULL.
   */
  numeric?: boolean;
  /**
   * Set with `numeric` when the column holds prices in the currency's smallest
   * unit: order by the whole-currency amount. The value is the
   * `fields.currency` mapping (a column or a quoted literal).
   */
  minorUnitCurrency?: string;
  /**
   * Set with `numeric` when `column` is a sale price: the column whose amount
   * orders the rows that are not on sale.
   */
  priceFallbackColumn?: string;
  /**
   * Order a `text`/`varchar` column of ISO-8601 timestamps by the instant it
   * represents instead of its characters (`13:00+03:00` is 10:00 UTC, before
   * `11:30Z`). Rows that are not supported ISO text sort after those that are,
   * in native order. Native date/time columns are unaffected (#39099).
   */
  isoTextInstant?: boolean;
  /**
   * Order a `text`/`varchar` column of Unix epoch digits by its numeric value
   * instead of its characters (`'001765000000'` is newer than `'1764000000'`).
   * Values that are not numeric sort after those that are, in native order.
   * Native numeric columns are unaffected.
   */
  epochText?: boolean;
  /**
   * Unique column appended as a final `DESC` sort key so a page is taken from a
   * totally ordered result set. Without it, rows sharing the `column` value have
   * no defined order between two `LIMIT`/`OFFSET` requests, so page 2 can repeat
   * page 1's rows and leave others unreachable (#24914). Ignored when it is the
   * sort column itself, which is already unique.
   */
  tiebreaker?: string;
  /** The column holds translation objects; sort by the text this language publishes. */
  translationLanguage?: string;
}

export interface QueryResult {
  rows: Record<string, unknown>[];
  /**
   * Number of matching rows. Exact unless `totalIsCapped` is true, in which
   * case it is a lower bound — the adapter stopped counting at its cap instead
   * of scanning the whole merchant table (#17420).
   */
  total: number;
  /** True when `total` is a lower bound rather than an exact count. */
  totalIsCapped?: boolean;
}

export interface RelationQuery {
  schema?: string;
  table: string;
  foreignKey: string;
  parentIds: (string | number)[];
  fields: Record<string, string>;
  filter?: string;
  orderBy?: SortOptions;
  /** Set when `table` is a join table and `fields` come from the far table. */
  through?: RelationThroughConfig;
}

export interface SearchableColumnsProbeQuery {
  schema?: string;
  table: string;
  /** Column expressions from the resource's `searchableColumns` config. */
  columns: string[];
  /**
   * `type: string` filter columns. Probed with `${column}::text ILIKE` to
   * match the live `=` branch (#26694).
   */
  filterColumns?: string[];
  /**
   * `type: gte` / `type: lte` filter columns. Probed with the same guarded
   * numeric expression as live range filters.
   */
  rangeColumns?: string[];
  /** Throwaway term guaranteed to match nothing; only its operator resolution matters. */
  probeTerm: string;
  baseFilter?: string;
}

export interface DistinctValuesQuery {
  schema?: string;
  table: string;
  /** Column expression from the resource mapping, e.g. `status` or `"listingStatus"`. */
  column: string;
  /** Hard ceiling on how many distinct values are returned. */
  limit: number;
  /** Hard ceiling on how many rows the scan may read before de-duplicating. */
  scanLimit: number;
  baseFilter?: string;
  /**
   * Order the bounded scan follows before the `scanLimit` cuts it off. Without
   * this, an unordered `LIMIT` returns rows in physical heap order, which is
   * biased toward old/never-updated rows — an `UPDATE` writes its new tuple
   * version at the heap tail, so a status that just changed on a mid-catalog
   * row is exactly the kind of value an unordered scan misses (#25985).
   */
  orderBy?: SortOptions;
}

export interface TableInfo {
  name: string;
  columns: ColumnInfo[];
  rowCount: number;
}

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
}

export interface DatabaseAdapter {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  query(
    table: string,
    conditions: QueryCondition[],
    pagination: PaginationOptions,
    sort: SortOptions,
    baseFilter?: string,
    selectColumns?: string[],
    schema?: string,
  ): Promise<QueryResult>;
  queryById(
    table: string,
    idColumn: string,
    id: string,
    baseFilter?: string,
    selectColumns?: string[],
    schema?: string,
  ): Promise<Record<string, unknown> | null>;
  /**
   * Related rows keyed by `String(parentId)` for each requested parent that
   * matched any. Callers look a parent up by that exact string: only the
   * adapter knows how the child key type compares (#40616).
   */
  queryRelation(query: RelationQuery): Promise<Map<string, Record<string, unknown>[]>>;
  /**
   * Zero-row check that the database can resolve `ILIKE` against every
   * configured searchable column, `::text ILIKE` against every `type: string`
   * filter column, and the guarded numeric expression for every range column,
   * without reading a single row of the
   * merchant's table. Mirrors {@link queryRelation}'s `WHERE FALSE` pattern:
   * operator resolution happens during parse analysis, before the planner
   * folds the `WHERE FALSE` constant. Searchable and filter columns use the
   * same `::text` casts as live search and the live `=` branch (#26694,
   * #27056). Never costs a sequential scan of a large production
   * table (#26342).
   */
  probeSearchableColumns(query: SearchableColumnsProbeQuery): Promise<void>;
  /**
   * Bounded `SELECT DISTINCT` over one column, used by the inventory resource
   * probe to report source status values the merchant has not mapped
   * (#23293). Optional: a caller must fall back to the rows it already sampled
   * when an adapter cannot answer it.
   */
  distinctValues?(query: DistinctValuesQuery): Promise<unknown[]>;
  healthCheck(): Promise<boolean>;
  introspect(): Promise<TableInfo[]>;
}
