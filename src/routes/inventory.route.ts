import type { FastifyBaseLogger, FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import type { InventoryResourceConfig, RelationConfig } from '../config/config.types.js';
import type {
  DatabaseAdapter,
  QueryCondition,
  PaginationOptions,
  SortOptions,
  QueryResult,
} from '../db/adapter.interface.js';
import {
  buildQuery,
  MAX_PAGE_OFFSET,
  MAX_PAGE_SIZE,
  QueryValidationError,
  splitConditions,
  type RawQueryParams,
} from '../mapping/query-builder.js';
import {
  mapRowToInventoryItem,
  getMappedImageValues,
  getRelationConfigs,
  getRequiredColumns,
  resolveColumnValue,
  validateInventoryItemWireContract,
  type ConnectorInventoryItem,
} from '../mapping/field-mapper.js';
import type { ResourceHealthCheck } from './health.route.js';

interface InventoryDeps {
  dbAdapter: DatabaseAdapter;
  resourceConfig: InventoryResourceConfig;
  getResourceHealth?: ResourceHealthCheck;
}

function isUncoercibleValueError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code = Reflect.get(error, 'code');
  return code === '22P02' || code === '22003';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function mapValidatedInventoryItem(
  row: Record<string, unknown>,
  resourceConfig: InventoryResourceConfig,
  relationData: Map<string, Map<string, Record<string, unknown>[]>>,
): ConnectorInventoryItem {
  const item = mapRowToInventoryItem(row, resourceConfig, relationData);
  validateInventoryItemWireContract(
    item,
    getMappedImageValues(row, resourceConfig, relationData),
    resourceConfig.imageUrlPrefix,
  );
  return item;
}

/**
 * Bounded number of additional fetches `GET /inventory` may issue when
 * wire-contract validation drops rows off the requested page (#25984).
 *
 * Each one reads `MAX_PAGE_SIZE` rows whatever the requested `pageSize`, so a
 * one-item request skips the same run of invalid rows
 * (`MAX_BACKFILL_FETCHES * MAX_PAGE_SIZE`) as a large page. A budget sized by
 * `pageSize` let a few dozen newly imported, unpriced listings empty a
 * customer search (#45125). The bound still guarantees the loop terminates
 * instead of scanning the whole table when a merchant's feed is mostly broken.
 */
const MAX_BACKFILL_FETCHES = 4;

/**
 * Bound on how many distinct (conditions, sort, pageSize, page) boundaries
 * {@link registerInventoryRoutes} remembers a raw-offset for. Only pages
 * that actually hit a wire-contract backfill ever get an entry, so in
 * practice this caps memory for merchants whose feed keeps producing invalid
 * rows across many distinct searches/filters, not normal traffic.
 */
const MAX_BACKFILL_CURSOR_ENTRIES = 200;

/** Where page `afterPage`'s raw scan for a given query shape left off. */
interface BackfillCursor {
  afterPage: number;
  rawOffset: number;
  /** Wire-contract rows withheld from the start of the scan through `rawOffset`. */
  omittedSoFar: number;
}

/**
 * Bounded match count after wire-contract backfill.
 *
 * The adapter's COUNT ceiling comes from the first raw window, and extra
 * backfill fetches skip counting (#27787). Subtracting every withheld row
 * from that first-window cap can make `totalPages` smaller than the page
 * that just returned valid items. When the count is capped, raise the bound
 * to the raw rows this scan actually read — plus one when more may exist,
 * matching `resolveCountLimit` — and never advertise fewer pages than a
 * populated (or still-full capped) page.
 */
function boundedServableInventoryTotal(input: {
  total: number;
  totalIsCapped: boolean;
  startOffset: number;
  rowsExamined: number;
  exhausted: boolean;
  omittedFromScan: number;
  itemsLength: number;
  page: number;
  pageSize: number;
}): { servableTotal: number; totalPages: number } {
  const scannedBound = input.totalIsCapped
    ? Math.max(input.total, input.startOffset + input.rowsExamined + (input.exhausted ? 0 : 1))
    : input.total;
  let servableTotal = Math.max(scannedBound - input.omittedFromScan, input.itemsLength);
  if (input.itemsLength > 0 && input.pageSize > 0) {
    const minPages =
      input.totalIsCapped && input.itemsLength === input.pageSize && !input.exhausted
        ? input.page + 1
        : input.page;
    servableTotal = Math.max(servableTotal, (minPages - 1) * input.pageSize + 1);
  }
  return {
    servableTotal,
    totalPages: input.pageSize > 0 ? Math.ceil(servableTotal / input.pageSize) : 0,
  };
}

export function registerInventoryRoutes(app: FastifyInstance, deps: InventoryDeps): void {
  const { dbAdapter, resourceConfig, getResourceHealth } = deps;

  // Pre-compute the columns we need — avoids SELECT * on every request
  const selectColumns = getRequiredColumns(resourceConfig);

  // Remembers, per (conditions, sort, pageSize, page) boundary, the raw row
  // offset where that page's scan stopped. Populated only when a page's
  // wire-contract backfill (#25984) pulls rows from beyond its own page-sized
  // raw window, so a later request for the next page — or a retry of that
  // next page after later traffic for the same shape — can resume the raw
  // scan exactly there instead of re-deriving offset from `page` and
  // re-serving rows already handed out (#26344, #26519).
  const backfillCursors = new Map<string, BackfillCursor>();

  const cacheBackfillCursor = (
    cursorKey: string,
    cursor: BackfillCursor,
    naiveOffset: number,
  ): void => {
    const shapePrefix = `${cursorKey}|`;
    const key = `${shapePrefix}${cursor.afterPage}`;
    const previous = backfillCursors.get(key);
    const needsCursor = cursor.rawOffset !== naiveOffset;
    if (
      (previous?.rawOffset ?? naiveOffset) !== cursor.rawOffset ||
      (previous?.omittedSoFar ?? 0) !== (needsCursor ? cursor.omittedSoFar : 0)
    ) {
      // A refreshed boundary changes where every later page begins. Their
      // offsets and omitted counts belong to the old scan (#32742).
      for (const [laterKey, laterCursor] of backfillCursors) {
        if (laterKey.startsWith(shapePrefix) && laterCursor.afterPage > cursor.afterPage) {
          backfillCursors.delete(laterKey);
        }
      }
    }
    backfillCursors.delete(key);
    if (!needsCursor) return;
    backfillCursors.set(key, cursor);
    if (backfillCursors.size > MAX_BACKFILL_CURSOR_ENTRIES) {
      const oldestKey = backfillCursors.keys().next().value;
      if (oldestKey !== undefined) backfillCursors.delete(oldestKey);
    }
  };

  const requireReadyInventoryResource = async (
    _request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    if (!getResourceHealth) return;

    try {
      const dbHealthy = await dbAdapter.healthCheck();
      const resourceHealth = dbHealthy ? await getResourceHealth() : undefined;
      if (dbHealthy && resourceHealth?.ok) return;
    } catch {
      // The diagnostic route reports the underlying failure. Inventory requests
      // only need a stable, retryable readiness response.
    }

    await reply.code(503).send({ error: 'Inventory resource is not ready' });
  };

  // GET /inventory — paginated search with filters
  app.get(
    '/inventory',
    { preHandler: requireReadyInventoryResource },
    async (request: FastifyRequest, _reply: FastifyReply) => {
      const params = request.query as RawQueryParams;
      const { conditions, pagination, sort, ignoredFilters } = buildQuery(params, resourceConfig);
      const { searchConditions, filterConditions } = splitConditions(conditions);
      const relationConfigs = getRelationConfigs(resourceConfig);

      const runQuery = async (pageOptions: PaginationOptions): Promise<QueryResult> => {
        try {
          return await queryWithSearch(
            dbAdapter,
            resourceConfig,
            searchConditions,
            filterConditions,
            pageOptions,
            sort,
            selectColumns,
          );
        } catch (error) {
          if (!isUncoercibleValueError(error)) throw error;
          // Not necessarily a numeric filter: any filter value PostgreSQL cannot
          // coerce to its column's type lands here, so the message must not send
          // the operator hunting for a number they never sent (#25114).
          throw new QueryValidationError(
            'A filter value is invalid for its configured database column',
          );
        }
      };

      // Fetch relations for and wire-contract-validate one raw batch of rows.
      // `validRawIndexes[i]` is the position within `rows` that produced
      // `items[i]`, so a caller can tell exactly how many raw rows a target
      // number of valid rows consumed — needed to compute the backfill cursor
      // below without re-deriving validity from scratch.
      const validateRows = async (
        rows: Record<string, unknown>[],
      ): Promise<{ items: ConnectorInventoryItem[]; validRawIndexes: number[] }> => {
        if (rows.length === 0) return { items: [], validRawIndexes: [] };

        const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
        if (relationConfigs.length > 0) {
          const relationResults = await Promise.all(
            relationConfigs.map(([relationName, relationConfig]) =>
              loadRelation(
                dbAdapter,
                resourceConfig,
                relationName,
                relationConfig,
                getReferenceValues(rows, relationConfig.referenceKey),
                request.log,
              ),
            ),
          );
          for (const [relationName, result] of relationResults) {
            relationData.set(relationName, result);
          }
        }

        const items: ConnectorInventoryItem[] = [];
        const validRawIndexes: number[] = [];
        rows.forEach((row, index) => {
          try {
            items.push(mapValidatedInventoryItem(row, resourceConfig, relationData));
            validRawIndexes.push(index);
          } catch (error) {
            request.log.warn(
              {
                externalId: String(resolveColumnValue(row, resourceConfig.idColumn) ?? ''),
                error: errorMessage(error),
              },
              'Omitting inventory item that violates the wire contract',
            );
          }
        });
        return { items, validRawIndexes };
      };

      // Given the raw batches fetched for this request (in fetch order), find
      // how many raw rows — starting from the first batch — were needed to
      // produce `target` valid rows. Returns the full raw row count fetched
      // if the batches never reach `target` (the result set was exhausted
      // first), which is exactly the boundary the next page must resume
      // after either way.
      const rawRowsConsumedForTarget = (
        batches: { rawLength: number; validRawIndexes: number[] }[],
        target: number,
      ): number => {
        let validSoFar = 0;
        let rawSoFar = 0;
        for (const batch of batches) {
          if (validSoFar + batch.validRawIndexes.length >= target) {
            const neededFromBatch = target - validSoFar;
            if (neededFromBatch <= 0) return rawSoFar;
            const rawIndexWithinBatch = batch.validRawIndexes[neededFromBatch - 1]!;
            return rawSoFar + rawIndexWithinBatch + 1;
          }
          validSoFar += batch.validRawIndexes.length;
          rawSoFar += batch.rawLength;
        }
        return rawSoFar;
      };

      // The requested page's raw window is normally `(page - 1) * pageSize`,
      // but if the previous page's backfill (#25984) had to borrow rows past
      // its own page-sized window, those rows are already served — resuming
      // at the naive offset would serve them again on this page too (#26344).
      // Resume from the remembered (shape, page) boundary (#26519) instead of
      // a single per-shape cursor that later pages would overwrite.
      const cursorKey = JSON.stringify({ conditions, sort, pageSize: pagination.pageSize });
      const boundaryKey = (page: number) => `${cursorKey}|${page}`;
      const previousCursor =
        pagination.page > 1 ? backfillCursors.get(boundaryKey(pagination.page - 1)) : undefined;
      const startOffset = previousCursor?.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      const cursorOmittedSoFar = previousCursor?.omittedSoFar ?? 0;

      const first = await runQuery({ ...pagination, rawOffset: startOffset });
      const { total, totalIsCapped } = first;

      let rowsExamined = first.rows.length;
      const firstValidation = await validateRows(first.rows);
      let validated = firstValidation.items;
      const batches: { rawLength: number; validRawIndexes: number[] }[] = [
        { rawLength: first.rows.length, validRawIndexes: firstValidation.validRawIndexes },
      ];
      // A raw batch shorter than what was asked for means the underlying
      // result set ran out — there is nothing left to page in.
      let exhausted = first.rows.length < pagination.pageSize;

      // A short page must mean the result set genuinely ran out, never that
      // the first N rows in sort order happened to fail wire-contract
      // validation (#25984): keep pulling batches, bounded, until either
      // enough valid rows are collected or the result set is confirmed
      // exhausted.
      for (
        let extraFetch = 0;
        validated.length < pagination.pageSize && !exhausted && extraFetch < MAX_BACKFILL_FETCHES;
        extraFetch++
      ) {
        const backfillPage: PaginationOptions = {
          page: pagination.page,
          pageSize: MAX_PAGE_SIZE,
          // Every earlier batch came back full, so this resumes right after it.
          rawOffset: startOffset + rowsExamined,
          // `total`/`totalIsCapped` are already captured from the first fetch
          // above; every extra backfill fetch shares the same conditions and
          // baseFilter, so its count would be redundant (#27787).
          skipCount: true,
        };
        const backfill = await runQuery(backfillPage);
        rowsExamined += backfill.rows.length;
        const backfillValidation = await validateRows(backfill.rows);
        validated = validated.concat(backfillValidation.items);
        batches.push({
          rawLength: backfill.rows.length,
          validRawIndexes: backfillValidation.validRawIndexes,
        });
        exhausted = backfill.rows.length < MAX_PAGE_SIZE;
      }

      const items = validated.slice(0, pagination.pageSize);

      // Record exactly how many raw rows (from `startOffset`) this page
      // consumed, so a request for the next page resumes right after them
      // instead of re-deriving an offset that overlaps rows already served
      // above (#26344). Cache whenever the page consumed raw rows, whether
      // or not the result set is exhausted: an exhausted page still needs
      // its boundary recorded, otherwise a caller that requests one more
      // page falls back to the naive offset and re-serves rows already
      // handed out (#28743). Nor is a page that never backfilled: if the
      // raw offset it consumed matches the naive `page * pageSize` boundary
      // exactly, the entry would be a no-op indistinguishable from having
      // no cursor at all, and it would still occupy one of the
      // `MAX_BACKFILL_CURSOR_ENTRIES` slots — letting ordinary search
      // traffic evict the one cursor that actually carries information
      // (#26696). A newly clean boundary must also remove any old entry and
      // invalidate later boundaries computed from that old scan (#32742).
      // Empty pages consume the entire scanned run, including zero rows once
      // truly exhausted, so the next page cannot fall back into served rows
      // or re-scan an invalid batch (#28743).
      const consumedRaw =
        items.length > 0 ? rawRowsConsumedForTarget(batches, items.length) : rowsExamined;
      cacheBackfillCursor(
        cursorKey,
        {
          afterPage: pagination.page,
          rawOffset: startOffset + consumedRaw,
          omittedSoFar: cursorOmittedSoFar + (consumedRaw - items.length),
        },
        pagination.page * pagination.pageSize,
      );

      // Rows withheld for a wire-contract violation (#24913) are never served,
      // so they must not be advertised either: callers render `total` as the
      // customer-facing match count ("I found N options") and as the Sources
      // "N listings available" badge. Keeping the raw SQL count promises rows
      // this page — and every later page — will not deliver (#25791). Tallied
      // over every row examined while backfilling this page (#25984) plus
      // withheld rows already recorded on earlier pages of this scan (#26695),
      // not just the rows the initial fetch happened to return. When that
      // subtraction would hide the page just served (or the next page of a
      // still-full capped scan), raise the bound from the raw window the
      // backfill actually read instead of the first-fetch COUNT ceiling.
      const omittedCount = rowsExamined - validated.length;
      const { servableTotal, totalPages } = boundedServableInventoryTotal({
        total,
        totalIsCapped: totalIsCapped === true,
        startOffset,
        rowsExamined,
        exhausted,
        omittedFromScan: cursorOmittedSoFar + omittedCount,
        itemsLength: items.length,
        page: pagination.page,
        pageSize: pagination.pageSize,
      });

      // The bounded offset (MAX_PAGE_OFFSET) makes the next page unreachable
      // once `page * pageSize` passes it, yet the capped count still advertises
      // that page (#42797). On that last reachable page, close the pager and
      // report the browse window - only when matches remain beyond it, so an
      // exhausted catalogue is not mistaken for a truncated one.
      const nextPageUnreachable = pagination.page * pagination.pageSize > MAX_PAGE_OFFSET;
      const listingWindowLimit =
        nextPageUnreachable && totalPages > pagination.page
          ? pagination.page * pagination.pageSize
          : undefined;

      const result = {
        items,
        total: servableTotal,
        // `total` is a lower bound whenever the adapter hit its count cap — the
        // exact COUNT(*) is deliberately not run on every request (#17420).
        totalIsCapped: totalIsCapped === true,
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalPages: listingWindowLimit === undefined ? totalPages : pagination.page,
        ...(listingWindowLimit === undefined ? {} : { listingWindowLimit }),
        ...(ignoredFilters.length > 0 ? { ignoredFilters } : {}),
      };

      (request as FastifyRequest & { auditItems?: number }).auditItems = items.length;

      return result;
    },
  );

  // GET /inventory/:id — single item by ID
  app.get(
    '/inventory/:id',
    { preHandler: requireReadyInventoryResource },
    async (request: FastifyRequest, reply: FastifyReply) => {
      const { id } = request.params as { id: string };

      // PostgreSQL rejects 0x00 in UTF8 bindings (SQLSTATE 22021). No row can
      // store a NUL id, so treat it as absent without querying.
      if (id.includes('\0')) {
        return reply.code(404).send({ error: 'Item not found' });
      }

      let row: Record<string, unknown> | null;
      try {
        row = resourceConfig.schema
          ? await dbAdapter.queryById(
              resourceConfig.table,
              resourceConfig.idColumn,
              id,
              resourceConfig.baseFilter,
              selectColumns,
              resourceConfig.schema,
            )
          : await dbAdapter.queryById(
              resourceConfig.table,
              resourceConfig.idColumn,
              id,
              resourceConfig.baseFilter,
              selectColumns,
            );
      } catch (error) {
        // PostgreSQL reports an ID that cannot be coerced to the configured column
        // type as 22P02 (invalid syntax) or 22003 (numeric value out of range). Treat
        // both exactly like a valid but absent ID while preserving the indexed lookup.
        if (!isUncoercibleValueError(error)) throw error;
        row = null;
      }

      if (!row) {
        return reply.code(404).send({ error: 'Item not found' });
      }

      const relationConfigs = getRelationConfigs(resourceConfig);
      const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();

      // Fetch all relations in parallel
      if (relationConfigs.length > 0) {
        const relationResults = await Promise.all(
          relationConfigs.map(([relationName, relationConfig]) =>
            loadRelation(
              dbAdapter,
              resourceConfig,
              relationName,
              relationConfig,
              getReferenceValues([row], relationConfig.referenceKey),
              request.log,
            ),
          ),
        );
        for (const [relationName, result] of relationResults) {
          relationData.set(relationName, result);
        }
      }

      try {
        const item = mapValidatedInventoryItem(row, resourceConfig, relationData);
        (request as FastifyRequest & { auditItems?: number }).auditItems = 1;
        return item;
      } catch (error) {
        // Keep detail semantics aligned with the list endpoint: a row that
        // violates the public wire contract is withheld, not an upstream outage.
        return reply.code(404).send({ error: errorMessage(error) });
      }
    },
  );
}

// Loads one relation for the given parent ids. A value PostgreSQL cannot coerce
// onto the child FK's type (22P02/22003) must not 500 the whole request: the
// relation is treated as empty for this request, so listings are still served
// without their related rows (#32165).
async function loadRelation(
  dbAdapter: DatabaseAdapter,
  resourceConfig: InventoryResourceConfig,
  relationName: string,
  relationConfig: RelationConfig,
  parentIds: (string | number)[],
  log: FastifyBaseLogger,
): Promise<readonly [string, Map<string, Record<string, unknown>[]>]> {
  try {
    const result = await dbAdapter.queryRelation({
      ...((relationConfig.schema ?? resourceConfig.schema)
        ? { schema: relationConfig.schema ?? resourceConfig.schema }
        : {}),
      table: relationConfig.table,
      foreignKey: relationConfig.foreignKey,
      parentIds,
      fields: relationConfig.fields,
      filter: relationConfig.filter,
      orderBy: relationConfig.orderBy,
      ...(relationConfig.through ? { through: relationConfig.through } : {}),
    });
    return [relationName, result] as const;
  } catch (error) {
    if (!isUncoercibleValueError(error)) throw error;
    log.warn(
      { relation: relationName, error: errorMessage(error) },
      'Omitting relation rows: a parent id cannot be coerced to the relation foreign key type',
    );
    return [relationName, new Map()] as const;
  }
}

function getReferenceValues(
  rows: Record<string, unknown>[],
  referenceKey: string,
): (string | number)[] {
  return rows
    .map((row) => resolveColumnValue(row, referenceKey))
    .filter((value): value is string | number => {
      return typeof value === 'string' || typeof value === 'number';
    });
}

async function queryWithSearch(
  dbAdapter: DatabaseAdapter,
  config: InventoryResourceConfig,
  searchConditions: QueryCondition[],
  filterConditions: QueryCondition[],
  pagination: PaginationOptions,
  sort: SortOptions,
  selectColumns: string[],
): Promise<QueryResult> {
  const conditions = [...filterConditions, ...searchConditions];
  return config.schema
    ? dbAdapter.query(
        config.table,
        conditions,
        pagination,
        sort,
        config.baseFilter,
        selectColumns,
        config.schema,
      )
    : dbAdapter.query(config.table, conditions, pagination, sort, config.baseFilter, selectColumns);
}
