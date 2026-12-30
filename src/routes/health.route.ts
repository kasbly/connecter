import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { AuditHealth } from '../audit/audit.service.js';
import type { InventoryResourceConfig, UnknownStatusPolicy } from '../config/config.types.js';
import type { DatabaseAdapter, QueryCondition } from '../db/adapter.interface.js';
import {
  getImageValueProblems,
  getSampleListingUrl,
  getUnservableListingUrlValues,
  hasUnreadableUpdatedAtText,
  getMappedImageValues,
  getRelationConfigs,
  getRequiredColumns,
  mapRowToInventoryItem,
  normalizeImageUrls,
  resolveColumnValue,
  resolveInventoryStatus,
  toStatusValueToken,
  validateInventoryItemWireContract,
  type ConnectorInventoryItem,
} from '../mapping/field-mapper.js';
import {
  DEFAULT_PAGE_SIZE,
  getDefaultSort,
  excludeRelationFromSearch,
  getFilterOnlyRelationExpressions,
  getRelationSearchExpressions,
  getSearchableColumns,
  getUnsearchableRelationNames,
  restoreRelationToSearch,
} from '../mapping/query-builder.js';

let cachedVersion: string | null = null;

/**
 * The connector's reported version, read fresh on first call and cached for
 * the life of the process (it cannot change without a restart).
 *
 * `package.json`'s `version` field is not a useful signal on its own: the
 * public mirror (`kasbly/connecter`, synced by `.github/workflows/
 * sync-connector.yml`) never bumps it, so every self-hosted checkout has
 * reported "1.0.0" through every behavior fix that shipped. The sync
 * workflow now stamps a `version.json` alongside `package.json` containing
 * the short tree SHA of the connector source it synced, which does change on every
 * fix — read that when present. A checkout predating this change (or a local
 * `services/connector` dev tree, which the sync step never touches) has no
 * `version.json`, so this falls back to `package.json`'s version exactly as
 * before.
 */
function getVersion(): string {
  if (cachedVersion) return cachedVersion;
  const __dirname = dirname(fileURLToPath(import.meta.url));
  try {
    const versionFile = JSON.parse(
      readFileSync(join(__dirname, '..', '..', 'version.json'), 'utf-8'),
    ) as { version: string };
    if (typeof versionFile.version === 'string' && versionFile.version) {
      cachedVersion = versionFile.version;
      return cachedVersion;
    }
  } catch {
    // No version.json (predates this change, or a local dev checkout) — fall
    // through to package.json below.
  }
  try {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')) as {
      version: string;
    };
    cachedVersion = pkg.version;
  } catch {
    cachedVersion = 'unknown';
  }
  return cachedVersion;
}

const startTime = Date.now();
const RESOURCE_PROBE_TTL_MS = 30_000;
/**
 * TTL for a *failed* probe result, deliberately far shorter than
 * `RESOURCE_PROBE_TTL_MS`. A one-off driver hiccup (a statement timeout, a
 * dropped connection) used to be cached on the same 30s slot as a success, so
 * `GET /inventory/:id` — an indexed single-row lookup with nothing to do with
 * the failing probe query — inherited a 30s outage from it. Keeping this
 * short still debounces a burst of concurrent requests into one re-probe
 * instead of a stampede, without pinning a transient error in place (#28391).
 */
const RESOURCE_PROBE_FAILURE_TTL_MS = 1_000;

/**
 * PostgreSQL SQLSTATEs and Node/driver-level codes that describe a one-off
 * database hiccup — a statement timeout, an exhausted connection pool, a
 * dropped or refused connection — rather than a broken table/column mapping.
 * `probeInventoryResource` throwing one of these says nothing about whether
 * the configured mapping is correct, so it must never be classified the same
 * way as a genuine mapping error (#28391).
 */
const TRANSIENT_PROBE_ERROR_CODES = new Set([
  '57014', // query_canceled (statement_timeout)
  '53300', // too_many_connections
  '53400', // configuration_limit_exceeded
  '08000', // connection_exception
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08003', // connection_does_not_exist
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '08006', // connection_failure
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
]);

export function isTransientProbeError(error: unknown): boolean {
  const visited = new Set<object>();
  let candidate = error;

  while (typeof candidate === 'object' && candidate !== null && !visited.has(candidate)) {
    visited.add(candidate);
    const code = Reflect.get(candidate, 'code');
    const name = Reflect.get(candidate, 'name');
    const message = Reflect.get(candidate, 'message');

    if (
      (typeof code === 'string' && TRANSIENT_PROBE_ERROR_CODES.has(code)) ||
      name === 'KnexTimeoutError' ||
      name === 'TimeoutError' ||
      (typeof message === 'string' && /connection terminated|query read timeout/i.test(message))
    ) {
      return true;
    }

    candidate = Reflect.get(candidate, 'cause');
  }

  return false;
}

/** Most distinct source status values one probe reports (#23293). */
export const UNKNOWN_STATUS_VALUE_LIMIT = 50;

/**
 * Most rows the distinct-status probe may read. The probe runs behind the
 * unauthenticated, 30s-cached `/health` endpoint, so it stays a bounded sample
 * rather than a full scan of the merchant's production table — but a sample
 * this wide answers "which source values are unmapped" independently of row
 * order, which reading the single mapped sample row never could.
 */
export const UNKNOWN_STATUS_SCAN_LIMIT = 5_000;

/**
 * Throwaway `ILIKE` term for the searchable-column probe. It is wrapped as
 * `%…%` by the adapter, matches nothing in a real catalog, and still forces
 * PostgreSQL to resolve `ILIKE` against each configured column (#25115).
 */
export const SEARCHABLE_COLUMN_PROBE_TERM = '\\0probe';

export interface ResourceHealth {
  ok: boolean;
  error?: string;
  /**
   * Set when `error` is a one-off database hiccup (see
   * `TRANSIENT_PROBE_ERROR_CODES`) rather than an actual mapping problem.
   * `buildLivenessBody` renders this as `resources: 'transient'` instead of
   * `'misconfigured'` so callers know a retry can help (#28391).
   */
  transient?: boolean;
  /** Source statuses seen by the probe that need an explicit mapping. */
  unknownStatusValues?: string[];
  /**
   * externalIds of sampled rows that fail the JSON wire contract (e.g. a NULL
   * price) and are withheld from customers rather than served. The resource
   * stays `ok: true` as long as at least one sampled row is valid — GET
   * /inventory already skips exactly these rows and serves the rest (#24913).
   */
  wireContractViolationIds?: string[];
  /**
   * externalIds of sampled rows carrying an image value that is not an
   * absolute http(s) URL - a site-relative path, a bare filename. The value is
   * dropped, so the listing is served with fewer (or no) photos. It is never a
   * reason to withhold the listing or take the resource offline (#25790).
   */
  unservableImageIds?: string[];
  /** externalIds of sampled rows with a listing URL that needs a public origin. */
  unservableListingUrlIds?: string[];
  /**
   * externalIds of sampled rows whose text last-updated value is not
   * ISO-shaped (e.g. DD/MM/YYYY). They are served with `updatedAt: null`; the
   * fix is a real timestamp column, not withholding the listing (#36440).
   */
  unreadableUpdatedAtIds?: string[];
  /**
   * Flattened relations left out of free-text search because their join
   * columns have incomparable types. Their values are still served (#36279).
   */
  unsearchableRelations?: string[];
}

export interface InventoryResourceProbeResult {
  /** Source statuses seen by the probe that need an explicit mapping. */
  unknownStatusValues: string[];
  /** externalIds of sampled rows withheld for violating the wire contract. */
  wireContractViolationIds: string[];
  /** externalIds of sampled rows served without an unusable image value. */
  unservableImageIds: string[];
  /** externalIds of sampled rows served without a customer-facing listing URL. */
  unservableListingUrlIds: string[];
  /** externalIds of sampled rows served with `updatedAt: null` for an unreadable text date. */
  unreadableUpdatedAtIds: string[];
  /** Flattened relations served but left out of search (join types incomparable). */
  unsearchableRelations: string[];
  /** One resolved photo address from the sampled rows, for setup to show. */
  sampleImageUrl?: string;
  /** One resolved product link from the sampled rows, for setup to show. */
  sampleListingUrl?: string;
  /**
   * The first sampled listing that passes the wire contract, as customers would
   * see it. Setup prints it; health responses never include it.
   */
  sampleListing?: ConnectorInventoryItem;
}

export type ResourceHealthCheck = () => Promise<ResourceHealth>;
export type AuditHealthCheck = () => AuditHealth;

function errorCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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

/**
 * Runs a bounded read-only query that exercises the configured inventory
 * mapping. It is shared by startup validation and `/health` so a ready
 * connector has proved it can read a normal inventory page from the merchant.
 */
export async function probeInventoryResource(
  dbAdapter: DatabaseAdapter,
  resourceConfig: InventoryResourceConfig,
): Promise<InventoryResourceProbeResult> {
  // Search and configured filters do not need to be selected for a normal
  // inventory response, but they are column expressions the resource can use.
  // Include them in the probe so startup catches those latent mapping errors.
  let searchableColumns = getSearchableColumns(resourceConfig);
  // `type: string` filters compile to `${column}::text ILIKE` on the live
  // `=` branch (`applyBaseFilterAndConditions`). Probe them the same way so
  // an enum/integer status mapping the query path can serve is not classified
  // as a broken resource (#26694, #27056).
  const stringFilterColumns = Array.from(
    new Set(
      Object.values(resourceConfig.filterableColumns ?? {})
        .filter((filterConfig) => filterConfig.type === 'string')
        .map(({ column }) => column),
    ),
  ).filter((column) => !searchableColumns.includes(column));
  const rangeFilterColumns = Array.from(
    new Set(
      Object.values(resourceConfig.filterableColumns ?? {})
        .filter((filterConfig) => filterConfig.type === 'gte' || filterConfig.type === 'lte')
        .map(({ column }) => column),
    ),
  );
  const selectColumns = Array.from(
    new Set([
      ...getRequiredColumns(resourceConfig),
      ...(resourceConfig.searchableColumns ?? []),
      ...Object.values(resourceConfig.filterableColumns ?? {}).map(({ column }) => column),
    ]),
  );
  let rows: Record<string, unknown>[];
  // Same default sort as GET /inventory so /health and Kasbly Test connection
  // inspect the same listing (#23588).
  const sampleSort = getDefaultSort(resourceConfig);

  const runProbeQuery = (conditions: QueryCondition[], pageSize: number, sort = sampleSort) =>
    resourceConfig.schema
      ? dbAdapter.query(
          resourceConfig.table,
          conditions,
          { page: 1, pageSize },
          sort,
          resourceConfig.baseFilter,
          selectColumns,
          resourceConfig.schema,
        )
      : dbAdapter.query(
          resourceConfig.table,
          conditions,
          { page: 1, pageSize },
          sort,
          resourceConfig.baseFilter,
          selectColumns,
        );

  const wrapProbeError = (error: unknown, message: string) => {
    const wrapped = new Error(message, { cause: error });
    // Keep a transient database failure distinguishable from a genuine mapping
    // error after adding probe context to its message (#28391, #31280).
    const code =
      typeof error === 'object' && error !== null ? Reflect.get(error, 'code') : undefined;
    const name =
      typeof error === 'object' && error !== null ? Reflect.get(error, 'name') : undefined;
    if (typeof code === 'string') {
      Object.assign(wrapped, { code });
    }
    if (typeof name === 'string') {
      Object.assign(wrapped, { name });
    }
    return wrapped;
  };

  const probeRelationSearch = (expression: string) =>
    dbAdapter.probeSearchableColumns({
      ...(resourceConfig.schema ? { schema: resourceConfig.schema } : {}),
      table: resourceConfig.table,
      columns: [expression],
      probeTerm: SEARCHABLE_COLUMN_PROBE_TERM,
      ...(resourceConfig.baseFilter ? { baseFilter: resourceConfig.baseFilter } : {}),
    });

  // Tests each relation an earlier probe excluded, on its own so it can never
  // fail the resource, and puts it back into search only once it compiles
  // (#40220). Until then, and after any error (a transient one proves nothing),
  // live search keeps leaving it out.
  const restoreRepairedSearchRelations = async () => {
    const excluded = getRelationSearchExpressions(resourceConfig, { excluded: true });
    for (const { name, expression } of excluded) {
      try {
        await probeRelationSearch(expression);
        restoreRelationToSearch(resourceConfig, name);
      } catch {
        // Stays excluded; the next health refresh tries again.
      }
    }
  };

  // `searchable: false` keeps a relation out of the search probe, but its filter
  // runs the same join, so each one is tested alone and left out on `42883`.
  const probeFilterOnlyRelations = async () => {
    for (const { name, expression } of getFilterOnlyRelationExpressions(resourceConfig)) {
      try {
        await probeRelationSearch(expression);
        restoreRelationToSearch(resourceConfig, name);
      } catch (error) {
        if (errorCode(error) === '42883') excludeRelationFromSearch(resourceConfig, name);
      }
    }
  };

  // Re-probes each flattened relation's search subquery alone after the
  // combined probe failed with `42883`, and removes the ones that fail the
  // same way. Returns false when no relation was at fault, so the original
  // error still takes the resource offline.
  const excludeUncomparableSearchRelations = async (error: unknown): Promise<boolean> => {
    if (errorCode(error) !== '42883') return false;
    let excluded = false;
    for (const { name, expression } of getRelationSearchExpressions(resourceConfig)) {
      try {
        await probeRelationSearch(expression);
      } catch (relationError) {
        if (errorCode(relationError) !== '42883') continue;
        excludeRelationFromSearch(resourceConfig, name);
        excluded = true;
      }
    }
    return excluded;
  };

  try {
    ({ rows } = await runProbeQuery([], DEFAULT_PAGE_SIZE));
    await restoreRepairedSearchRelations();
    await probeFilterOnlyRelations();
    searchableColumns = getSearchableColumns(resourceConfig);
    // Selecting a searchable or filter column only proves it exists. Real
    // search and string filters emit `::text ILIKE`, and range filters use a
    // guarded numeric CASE expression. This forces those expressions through a zero-row
    // `WHERE FALSE` check — never a real query over the merchant's table
    // (#26342) — rather than emptying the mapping sample.
    const runSearchProbe = async () => {
      if (
        searchableColumns.length === 0 &&
        stringFilterColumns.length === 0 &&
        rangeFilterColumns.length === 0
      ) {
        return;
      }
      await dbAdapter.probeSearchableColumns({
        ...(resourceConfig.schema ? { schema: resourceConfig.schema } : {}),
        table: resourceConfig.table,
        columns: searchableColumns,
        ...(stringFilterColumns.length > 0 ? { filterColumns: stringFilterColumns } : {}),
        ...(rangeFilterColumns.length > 0 ? { rangeColumns: rangeFilterColumns } : {}),
        probeTerm: SEARCHABLE_COLUMN_PROBE_TERM,
        ...(resourceConfig.baseFilter ? { baseFilter: resourceConfig.baseFilter } : {}),
      });
    };
    try {
      await runSearchProbe();
    } catch (error) {
      // A flattened relation's search subquery compares the child join column
      // with the parent key directly, so incomparable types raise `42883` at
      // parse time. Free-text search over features is optional: serve the
      // catalogue and drop only that relation from search (#36279).
      if (!(await excludeUncomparableSearchRelations(error))) throw error;
      searchableColumns = getSearchableColumns(resourceConfig);
      await runSearchProbe();
    }
  } catch (error) {
    throw wrapProbeError(
      error,
      `Inventory resource probe failed for table "${resourceConfig.table}" ` +
        `(columns: ${selectColumns.join(', ')}): ${errorMessage(error)}`,
    );
  }

  // Loads relation rows keyed by relationName -> parent reference value for a
  // given row batch. Called once for the first sample below and, when that one
  // is fully invalid, again for the second: relation data fetched for one
  // sample's parent ids is empty for another's rows, which makes every
  // relation-sourced value there resolve to nothing and pass a check it should
  // fail (residual of #25983).
  const loadRelationData = async (
    batch: Record<string, unknown>[],
  ): Promise<Map<string, Map<string, Record<string, unknown>[]>>> => {
    const relationEntries = await Promise.all(
      getRelationConfigs(resourceConfig).map(async ([relationName, relationConfig]) => {
        try {
          const relationRows = await dbAdapter.queryRelation({
            ...((relationConfig.schema ?? resourceConfig.schema)
              ? { schema: relationConfig.schema ?? resourceConfig.schema }
              : {}),
            table: relationConfig.table,
            foreignKey: relationConfig.foreignKey,
            parentIds: getReferenceValues(batch, relationConfig.referenceKey),
            fields: relationConfig.fields,
            filter: relationConfig.filter,
            orderBy: relationConfig.orderBy,
            ...(relationConfig.through ? { through: relationConfig.through } : {}),
          });
          return [relationName, relationRows] as const;
        } catch (error) {
          throw wrapProbeError(
            error,
            `Inventory relation "${relationName}" probe failed for table ` +
              `"${relationConfig.table}": ${errorMessage(error)}`,
          );
        }
      }),
    );
    return new Map(relationEntries);
  };

  // An individually valid row can still identify another listing when the
  // configured ID is only one component of a composite key. Reject that mapping
  // rather than certifying it as ready and publishing ambiguous detail URLs.
  const assertUniqueSampleIds = (sampleRows: Record<string, unknown>[]) => {
    const ids = new Set<string>();
    for (const row of sampleRows) {
      const id = String(resolveColumnValue(row, resourceConfig.idColumn) ?? '');
      // Blank ids (SQL NULL or '') already fail the wire contract and are
      // withheld from GET /inventory. Treating two of them as a duplicate
      // unique listing id took the whole catalogue offline (#35431).
      if (!id.trim()) continue;
      if (ids.has(id)) {
        throw new Error(
          `Inventory resource probe failed: duplicate unique listing id in column ${resourceConfig.idColumn}. Choose a unique column or expose a stable unique ID through a view.`,
        );
      }
      ids.add(id);
    }
  };
  assertUniqueSampleIds(rows);

  const relationData = await loadRelationData(rows);

  // An empty catalog is valid. A sampled page where every row fails the exact
  // mapping and JSON wire contract signals a broken mapping (e.g. price
  // pointed at a text column) and fails the resource. A page where only some
  // rows fail is a data problem with those specific listings — GET /inventory
  // already skips them and serves the rest, so the probe reports them as an
  // advisory instead of taking the whole resource offline (#24913).
  let wireContractViolationIds: string[] = [];
  const unservableImageIds: string[] = [];
  // A photo joined to the configured base shows the merchant whether it is right,
  // so it replaces an already-absolute sample.
  let sampleImage: { url: string; joined: boolean } | undefined;
  // A link joined to the configured address replaces an already-absolute one too.
  let sampleLink: { url: string; joined: boolean } | undefined;
  const unservableListingUrlIds: string[] = [];
  const unreadableUpdatedAtIds: string[] = [];
  let sampleListing: ConnectorInventoryItem | undefined;
  if (rows.length > 0) {
    const evaluateRows = (
      sampleRows: Record<string, unknown>[],
      sampleRelationData: Map<string, Map<string, Record<string, unknown>[]>>,
    ) => {
      const pageViolations: { externalId: string; error: string }[] = [];
      for (const row of sampleRows) {
        const externalId = String(resolveColumnValue(row, resourceConfig.idColumn) ?? '');
        const mappedImageValues = getMappedImageValues(row, resourceConfig, sampleRelationData);
        try {
          const item = mapRowToInventoryItem(row, resourceConfig, sampleRelationData);
          validateInventoryItemWireContract(item, mappedImageValues, resourceConfig.imageUrlPrefix);
          sampleListing ??= item;
        } catch (error) {
          pageViolations.push({ externalId, error: errorMessage(error) });
          continue;
        }
        // A relative path or bare filename in the image column is a data
        // advisory, not a broken mapping: the listing is served, just without
        // that photo. Counting it as a violation took the whole catalog offline
        // for every WordPress-shaped store (#25790).
        if (
          getImageValueProblems(mappedImageValues, resourceConfig.imageUrlPrefix).unservable
            .length > 0
        ) {
          unservableImageIds.push(externalId);
        }
        if (!sampleImage?.joined) {
          const absolute = normalizeImageUrls(mappedImageValues);
          const resolved = normalizeImageUrls(mappedImageValues, resourceConfig.imageUrlPrefix);
          const joined = resolved.find((url) => !absolute.includes(url));
          const url = joined ?? sampleImage?.url ?? resolved[0];
          if (url) sampleImage = { url, joined: joined !== undefined };
        }
        if (!sampleLink?.joined) {
          const link = getSampleListingUrl(row, resourceConfig);
          if (link && (link.joined || !sampleLink)) sampleLink = link;
        }
        if (getUnservableListingUrlValues(row, resourceConfig).length > 0) {
          unservableListingUrlIds.push(externalId);
        }
        if (hasUnreadableUpdatedAtText(row, resourceConfig)) {
          unreadableUpdatedAtIds.push(externalId);
        }
      }
      return pageViolations;
    };

    let violations = evaluateRows(rows, relationData);

    if (violations.length === rows.length) {
      // One fully-invalid page is not enough evidence on its own: a bad import
      // batch of any size fills the newest end of the default sort while the
      // rest of the catalog is fine (#25983, #44910). Take the second sample
      // from the other end, by id: reversing the recency sort would return the
      // same rows when every timestamp is tied or NULL. Only a second
      // fully-invalid sample proves a systematic mapping break (e.g. price
      // pointed at a text column). Judge it against its own relation rows, or a
      // broken relation-sourced value silently passes (#26345).
      let nextRows: Record<string, unknown>[];
      try {
        ({ rows: nextRows } = await runProbeQuery([], DEFAULT_PAGE_SIZE, {
          column: resourceConfig.idColumn,
          direction: 'asc',
        }));
      } catch (error) {
        throw wrapProbeError(
          error,
          `Inventory resource probe failed for table "${resourceConfig.table}" ` +
            `(columns: ${selectColumns.join(', ')}): ${errorMessage(error)}`,
        );
      }
      assertUniqueSampleIds(nextRows);
      // The two samples overlap in a small catalog; count each listing once.
      const rowId = (row: Record<string, unknown>) =>
        String(resolveColumnValue(row, resourceConfig.idColumn) ?? '');
      const sampledIds = new Set(rows.map(rowId));
      nextRows = nextRows.filter((row) => !sampledIds.has(rowId(row)));
      const nextViolations =
        nextRows.length > 0 ? evaluateRows(nextRows, await loadRelationData(nextRows)) : [];

      if (nextRows.length === 0 || nextViolations.length === nextRows.length) {
        throw new Error(`Inventory resource probe failed for sample row: ${violations[0]!.error}`);
      }

      violations = [...violations, ...nextViolations];
    }

    wireContractViolationIds = violations.map((violation) => violation.externalId);
  }

  const statusColumn = resourceConfig.fields['status'];
  if (!statusColumn)
    return {
      unknownStatusValues: [],
      wireContractViolationIds,
      unservableImageIds,
      unservableListingUrlIds,
      unreadableUpdatedAtIds,
      unsearchableRelations: getUnsearchableRelationNames(resourceConfig),
      ...(sampleImage ? { sampleImageUrl: sampleImage.url } : {}),
      ...(sampleLink ? { sampleListingUrl: sampleLink.url } : {}),
      ...(sampleListing ? { sampleListing } : {}),
    };

  const observedStatuses = await probeStatusValues(dbAdapter, resourceConfig, statusColumn, rows);

  const unknownStatusValues = Array.from(
    new Set(
      observedStatuses.flatMap((value) => {
        if (resolveInventoryStatus(value, resourceConfig.statusValues)) return [];
        // NULL and trim-empty cells are the blank token. Dropping `''` hid an
        // all-blank column from `/diagnostics`, so it looked like an empty catalog.
        return [toStatusValueToken(value).trim()];
      }),
    ),
  )
    .sort()
    .slice(0, UNKNOWN_STATUS_VALUE_LIMIT);

  return {
    unknownStatusValues,
    wireContractViolationIds,
    unservableImageIds,
    unservableListingUrlIds,
    unreadableUpdatedAtIds,
    unsearchableRelations: getUnsearchableRelationNames(resourceConfig),
    ...(sampleImage ? { sampleImageUrl: sampleImage.url } : {}),
    ...(sampleLink ? { sampleListingUrl: sampleLink.url } : {}),
    ...(sampleListing ? { sampleListing } : {}),
  };
}

/**
 * Collects the source status values the merchant's catalog actually uses.
 *
 * The sampled row alone is not evidence: a catalog where 8,000 of 10,000 rows
 * carry a newly introduced `under_offer` reports nothing unless the single
 * sampled row happens to carry it (#23293). Ask the adapter for the distinct
 * values instead, and keep the sampled row's value in the answer so this is
 * always a superset of what the previous behaviour saw.
 *
 * The scan follows the resource's default sort (recency, falling back to id)
 * rather than running unordered: an unordered `LIMIT` is served in physical
 * heap order, which skews toward old/never-updated rows and can miss a status
 * that only shows up on rows changed after the scan cap on a large catalog
 * (#25985).
 */
async function probeStatusValues(
  dbAdapter: DatabaseAdapter,
  resourceConfig: InventoryResourceConfig,
  statusColumn: string,
  sampledRows: Record<string, unknown>[],
): Promise<unknown[]> {
  const sampledStatuses = sampledRows.map((row) => resolveColumnValue(row, statusColumn));
  if (!dbAdapter.distinctValues) return sampledStatuses;

  try {
    const distinctStatuses = await dbAdapter.distinctValues({
      ...(resourceConfig.schema ? { schema: resourceConfig.schema } : {}),
      table: resourceConfig.table,
      column: statusColumn,
      limit: UNKNOWN_STATUS_VALUE_LIMIT,
      scanLimit: UNKNOWN_STATUS_SCAN_LIMIT,
      ...(resourceConfig.baseFilter ? { baseFilter: resourceConfig.baseFilter } : {}),
      orderBy: getDefaultSort(resourceConfig),
    });
    return [...sampledStatuses, ...distinctStatuses];
  } catch {
    // This query is a diagnostic, not a health signal — the status column
    // itself is already exercised by the sample query above, which does fail
    // the probe. Never turn a healthy resource unhealthy over the diagnostic.
    return sampledStatuses;
  }
}

/**
 * One operator-facing line naming the unmapped source status values and what
 * the connector does with them, or `null` when every value is mapped. Shared
 * by `npm run validate` and the startup log so neither can stay silent while
 * listings are quietly withheld from customers.
 */
export function formatUnknownStatusWarning(
  unknownStatusValues: readonly string[],
  unknownStatusPolicy: UnknownStatusPolicy | undefined,
): string | null {
  if (unknownStatusValues.length === 0) return null;

  const values = unknownStatusValues
    .map((value) => (value === '' ? 'blank' : JSON.stringify(value)))
    .join(', ');
  return (
    `Unmapped inventory status values found in the source: ${values}. ` +
    `Every listing carrying one of them is reported as ${unknownStatusPolicy ?? 'DRAFT'} ` +
    'and is never offered to customers. ' +
    'Map them under resources.inventory.statusValues.'
  );
}

/**
 * One operator-facing line naming the sampled listings withheld for violating
 * the wire contract, or `null` when every sampled row is valid. Shared by the
 * setup wizard's pre-save probe and `npm run validate` so a bad row is a
 * visible warning rather than a silent block (#24913).
 */
export function formatWireContractViolationWarning(
  wireContractViolationIds: readonly string[],
): string | null {
  if (wireContractViolationIds.length === 0) return null;

  const ids = wireContractViolationIds.map((id) => JSON.stringify(id)).join(', ');
  return (
    `Inventory sample rows violate the wire contract and are withheld from customers: ${ids}. ` +
    'Fix the source data for these listings (e.g. a missing price); ' +
    'the rest of the catalog is served normally.'
  );
}

/**
 * One operator-facing line naming the sampled listings whose image values the
 * connector cannot serve, or `null` when every image resolves to an absolute URL. These
 * listings are still sold - they just reach customers with fewer photos - so
 * this must never read like the withheld-listing warning above (#25790).
 */
export function formatUnservableImageWarning(unservableImageIds: readonly string[]): string | null {
  if (unservableImageIds.length === 0) return null;

  const ids = unservableImageIds.map((id) => JSON.stringify(id)).join(', ');
  return (
    `Inventory sample rows have image values that cannot be resolved to absolute http(s) URLs: ${ids}. ` +
    'These listings are still sold but reach customers without those photos. ' +
    'If the values are relative paths or bare filenames, set resources.inventory.imageUrlPrefix to the public address the photos ' +
    'are served from, including any folder, such as https://shop.example.com/media/ (rerun `npm run setup`). ' +
    'A prefix cannot help numeric ids or objects without a src/url/href/path string: ' +
    'map a column of URL strings (or {"src": "..."} objects) to images instead. ' +
    'Several file names in one value must be separated by | or a line break, not a comma.'
  );
}

/**
 * One operator-facing line naming the sampled listings whose text last-updated
 * value cannot be read as a date, or `null` when there are none. They are still
 * sold, with `updatedAt: null` (#36440).
 */
export function formatUnreadableUpdatedAtWarning(
  unreadableUpdatedAtIds: readonly string[] = [],
): string | null {
  if (unreadableUpdatedAtIds.length === 0) return null;

  const ids = unreadableUpdatedAtIds.map((id) => JSON.stringify(id)).join(', ');
  return (
    `Inventory sample rows have a last-updated value that is not an ISO date (for example DD/MM/YYYY text): ${ids}. ` +
    'These listings are still sold but are published without an updatedAt. ' +
    'Sorting by the column and updatedSince need a real timestamp: expose one through a view ' +
    "(e.g. to_timestamp(updated_at, 'DD/MM/YYYY')) or leave resources.inventory.updatedAtColumn unmapped."
  );
}

/** One operator-facing line for relative/malformed mapped listing URLs. */
export function formatUnservableListingUrlWarning(
  unservableListingUrlIds: readonly string[],
): string | null {
  if (unservableListingUrlIds.length === 0) return null;

  const ids = unservableListingUrlIds.map((id) => JSON.stringify(id)).join(', ');
  return (
    `Inventory sample rows have listing URLs that are not absolute http(s) URLs: ${ids}. ` +
    'Those listings get no customer link. For a relative path, set resources.inventory.listingUrlOrigin ' +
    'to the public site origin, or to the product-page folder for bare slugs. A `handle` is never joined to it, so map a permalink column instead ' +
    '(rerun `npm run setup`). Or set a listing URL template in Kasbly.'
  );
}

/**
 * One operator-facing line naming the flattened relations left out of search
 * because their join columns have incomparable types, or `null` when none is.
 * The relation's values are still served on every listing (#36279).
 */
export function formatUnsearchableRelationWarning(
  unsearchableRelations: readonly string[] = [],
): string | null {
  if (unsearchableRelations.length === 0) return null;

  const names = unsearchableRelations.map((name) => JSON.stringify(name)).join(', ');
  return (
    `Flattened relations ${names} are served but not searched: the child join column and the ` +
    'parent key have types PostgreSQL cannot compare. Set `searchable: false` on the relation to ' +
    'silence this, or expose a view that casts one side so both join columns share a type.'
  );
}

export function createResourceHealthCheck(
  dbAdapter: DatabaseAdapter,
  resourceConfig: InventoryResourceConfig,
): ResourceHealthCheck {
  let cachedResourceHealth: ResourceHealth | undefined;
  // Monotonic (`performance.now()`), not wall time: a backward clock correction
  // would make a wall-clock age negative and pin a failed probe in the cache
  // until the wall clock caught up.
  let cachedResourceHealthAt = 0;
  let resourceProbeInFlight: Promise<ResourceHealth> | undefined;

  return async (): Promise<ResourceHealth> => {
    if (cachedResourceHealth) {
      const cacheTtl = cachedResourceHealth.ok
        ? RESOURCE_PROBE_TTL_MS
        : RESOURCE_PROBE_FAILURE_TTL_MS;
      if (performance.now() - cachedResourceHealthAt < cacheTtl) {
        return cachedResourceHealth;
      }
    }

    if (!resourceProbeInFlight) {
      resourceProbeInFlight = probeInventoryResource(dbAdapter, resourceConfig)
        .then(
          ({
            unknownStatusValues,
            wireContractViolationIds,
            unservableImageIds,
            unservableListingUrlIds,
            unreadableUpdatedAtIds,
            unsearchableRelations,
          }) => ({
            ok: true,
            ...(unknownStatusValues.length > 0 ? { unknownStatusValues } : {}),
            ...(wireContractViolationIds.length > 0 ? { wireContractViolationIds } : {}),
            ...(unservableImageIds.length > 0 ? { unservableImageIds } : {}),
            ...(unservableListingUrlIds.length > 0 ? { unservableListingUrlIds } : {}),
            ...(unreadableUpdatedAtIds.length > 0 ? { unreadableUpdatedAtIds } : {}),
            ...(unsearchableRelations.length > 0 ? { unsearchableRelations } : {}),
          }),
        )
        .catch((error: unknown) => ({
          ok: false,
          error: errorMessage(error),
          ...(isTransientProbeError(error) ? { transient: true } : {}),
        }))
        .then((health) => {
          cachedResourceHealth = health;
          cachedResourceHealthAt = performance.now();
          return health;
        })
        .finally(() => {
          resourceProbeInFlight = undefined;
        });
    }

    return resourceProbeInFlight;
  };
}

interface HealthSnapshot {
  dbHealthy: boolean;
  resourceHealth?: ResourceHealth;
  auditHealth: AuditHealth;
}

async function computeHealthSnapshot(
  dbAdapter: DatabaseAdapter,
  getResourceHealth: ResourceHealthCheck,
  getAuditHealth: AuditHealthCheck,
): Promise<HealthSnapshot> {
  const dbHealthy = await dbAdapter.healthCheck().catch(() => false);
  const resourceHealth = dbHealthy ? await getResourceHealth() : undefined;
  const auditHealth = getAuditHealth();
  return { dbHealthy, resourceHealth, auditHealth };
}

/**
 * The liveness verdict: safe to hand to an anonymous caller. No config, SQL,
 * schema/table name, column list, or catalogue data appears here (#26697).
 */
function buildLivenessBody(snapshot: HealthSnapshot): Record<string, unknown> {
  const { dbHealthy, resourceHealth, auditHealth } = snapshot;
  return {
    status: dbHealthy && resourceHealth?.ok && auditHealth.ok ? 'ok' : 'degraded',
    version: getVersion(),
    database: dbHealthy ? 'connected' : 'disconnected',
    resources: resourceHealth
      ? resourceHealth.ok
        ? 'ok'
        : resourceHealth.transient
          ? 'transient'
          : 'misconfigured'
      : 'unavailable',
    audit: auditHealth.enabled ? (auditHealth.ok ? 'ok' : 'degraded') : 'disabled',
    uptime: Math.floor((Date.now() - startTime) / 1000),
  };
}

/**
 * Everything the liveness body deliberately withholds: the driver error text
 * (which embeds the generated SQL, schema/table name, and full mapped column
 * list — see `probeInventoryResource`), the audit error, and catalogue-derived
 * values (unmapped source statuses, withheld/unservable listing ids). Callable
 * only from a route the API-key guard protects (#26697).
 */
function buildDiagnosticFields(snapshot: HealthSnapshot): Record<string, unknown> {
  const { resourceHealth, auditHealth } = snapshot;
  return {
    ...(resourceHealth?.error ? { resourceError: resourceHealth.error } : {}),
    ...(auditHealth.error ? { auditError: auditHealth.error } : {}),
    ...(auditHealth.lastSuccessfulAppendAt
      ? { auditLastSuccessfulAppendAt: auditHealth.lastSuccessfulAppendAt }
      : {}),
    ...(resourceHealth?.unknownStatusValues?.length
      ? { unknownStatusValues: resourceHealth.unknownStatusValues }
      : {}),
    ...(resourceHealth?.wireContractViolationIds?.length
      ? { wireContractViolationIds: resourceHealth.wireContractViolationIds }
      : {}),
    ...(resourceHealth?.unservableImageIds?.length
      ? { unservableImageIds: resourceHealth.unservableImageIds }
      : {}),
    ...(resourceHealth?.unservableListingUrlIds?.length
      ? { unservableListingUrlIds: resourceHealth.unservableListingUrlIds }
      : {}),
    ...(resourceHealth?.unreadableUpdatedAtIds?.length
      ? { unreadableUpdatedAtIds: resourceHealth.unreadableUpdatedAtIds }
      : {}),
    ...(resourceHealth?.unsearchableRelations?.length
      ? { unsearchableRelations: resourceHealth.unsearchableRelations }
      : {}),
  };
}

function isHealthy(snapshot: HealthSnapshot): boolean {
  const { dbHealthy, resourceHealth, auditHealth } = snapshot;
  return Boolean(dbHealthy && resourceHealth?.ok && auditHealth.ok);
}

/**
 * Registers the connector's two health surfaces.
 *
 * `GET /health` stays unauthenticated (the README promises it, and Docker's
 * healthcheck and the bundled Caddy deployment depend on it answering with no
 * key) but now returns a liveness verdict only. `GET /diagnostics` returns the
 * same verdict plus the operator-facing detail `/health` used to leak to any
 * anonymous caller — it rides the API-key guard already installed as a global
 * `onRequest` hook in `server.ts` (the same mechanism protecting `/inventory`
 * and `/audit-log`), so no auth logic is duplicated here (#26697).
 */
export function registerHealthRoute(
  app: FastifyInstance,
  dbAdapter: DatabaseAdapter,
  getResourceHealth: ResourceHealthCheck,
  getAuditHealth: AuditHealthCheck = () => ({ enabled: false, ok: true }),
): void {
  app.get('/health', async (_request, reply) => {
    const snapshot = await computeHealthSnapshot(dbAdapter, getResourceHealth, getAuditHealth);
    if (!isHealthy(snapshot)) reply.code(503);
    return buildLivenessBody(snapshot);
  });

  app.get('/diagnostics', async (_request, reply) => {
    const snapshot = await computeHealthSnapshot(dbAdapter, getResourceHealth, getAuditHealth);
    if (!isHealthy(snapshot)) reply.code(503);
    return { ...buildLivenessBody(snapshot), ...buildDiagnosticFields(snapshot) };
  });
}
