import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter.interface.js';
import { buildQuery } from '../../mapping/query-builder.js';
import {
  SEARCHABLE_COLUMN_PROBE_TERM,
  UNKNOWN_STATUS_SCAN_LIMIT,
  UNKNOWN_STATUS_VALUE_LIMIT,
  createResourceHealthCheck,
  formatUnknownStatusWarning,
  formatUnreadableUpdatedAtWarning,
  formatUnsearchableRelationWarning,
  formatUnservableImageWarning,
  formatUnservableListingUrlWarning,
  formatWireContractViolationWarning,
  probeInventoryResource,
  registerHealthRoute,
} from '../health.route.js';

const inventoryResource = {
  table: 'inventory',
  idColumn: 'id',
  fields: { title: 'title', price: 'price', currency: "'SAR'" },
};

function createHealthAdapter(healthy: boolean, resourceHealthy = true): DatabaseAdapter {
  return {
    healthCheck: vi.fn().mockResolvedValue(healthy),
    query: resourceHealthy
      ? vi.fn().mockResolvedValue({ rows: [], total: 0 })
      : vi.fn().mockRejectedValue(new Error('column "price" does not exist')),
  } as unknown as DatabaseAdapter;
}

describe('health route', () => {
  it('returns 200 when the database is connected', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      database: 'connected',
      resources: 'ok',
      audit: 'disabled',
    });
    await app.close();
  });

  it('rejects sampled duplicate IDs instead of certifying ambiguous listing URLs', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValue({
      rows: [
        { tenant_id: 7, sku: 'A', title: 'Chair', price: 50 },
        { tenant_id: 7, sku: 'B', title: 'Desk', price: 100 },
      ],
      total: 2,
    });
    const compositeResource = { ...inventoryResource, idColumn: 'tenant_id' };
    await expect(probeInventoryResource(dbAdapter, compositeResource)).rejects.toThrow(
      'duplicate unique listing id',
    );
    await expect(
      probeInventoryResource(dbAdapter, { ...compositeResource, idColumn: 'sku' }),
    ).resolves.toMatchObject({ wireContractViolationIds: [] });
    const app = Fastify();
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, compositeResource));
    const response = await app.inject({ method: 'GET', url: '/diagnostics' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'misconfigured',
      resourceError: expect.stringContaining('stable unique ID through a view'),
    });
    await app.close();
  });

  it('skips blank listing ids in uniqueness check and reports them as wire-contract violations', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValue({
      rows: [
        { sku: null, title: 'Draft A', price: 50 },
        { sku: null, title: 'Draft B', price: 100 },
        { sku: 'A', title: 'Chair', price: 50 },
        { sku: 'B', title: 'Desk', price: 100 },
      ],
      total: 4,
    });
    const resource = { ...inventoryResource, idColumn: 'sku' };
    await expect(probeInventoryResource(dbAdapter, resource)).resolves.toMatchObject({
      wireContractViolationIds: ['', ''],
    });
    const app = Fastify();
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, resource));
    const response = await app.inject({ method: 'GET', url: '/diagnostics' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      wireContractViolationIds: ['', ''],
    });
    await app.close();
  });

  it('returns 503 when the database is disconnected', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(false);
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      database: 'disconnected',
      resources: 'unavailable',
    });
    await app.close();
  });

  it('returns 503 with a liveness verdict but no diagnostic detail on /health when the inventory mapping is invalid (#26697)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true, false);
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      database: 'connected',
      resources: 'misconfigured',
    });
    // The unauthenticated route must never echo the driver error — it embeds
    // the merchant's generated SQL, schema/table name, and mapped column list.
    expect(response.json()).not.toHaveProperty('resourceError');
    await app.close();
  });

  it('returns 503 with the resource probe detail on /diagnostics when the inventory mapping is invalid', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true, false);
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      database: 'connected',
      resources: 'misconfigured',
      resourceError: expect.stringContaining('column "price" does not exist'),
    });
    await app.close();
  });

  it('returns 503 without the audit error detail on /health when enabled audit logging cannot persist (#26697)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, inventoryResource),
      () => ({ enabled: true, ok: false, error: 'EACCES: permission denied' }),
    );

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: 'degraded', audit: 'degraded' });
    expect(response.json()).not.toHaveProperty('auditError');
    await app.close();
  });

  it('returns 503 with the audit error detail on /diagnostics when enabled audit logging cannot persist', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, inventoryResource),
      () => ({ enabled: true, ok: false, error: 'EACCES: permission denied' }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      audit: 'degraded',
      auditError: 'EACCES: permission denied',
    });
    await app.close();
  });

  it('probes configured columns and every relation before reporting healthy', async () => {
    const dbAdapter = createHealthAdapter(true);
    dbAdapter.queryRelation = vi.fn().mockResolvedValue(new Map());
    dbAdapter.probeSearchableColumns = vi.fn().mockResolvedValue(undefined);
    const resource = {
      ...inventoryResource,
      baseFilter: 'published = true',
      searchableColumns: ['sku'],
      filterableColumns: {
        condition: { column: 'condition', type: 'string' as const },
        year: { column: 'year', type: 'number' as const },
        minYear: { column: 'model_year', type: 'gte' as const },
      },
      relations: {
        images: {
          table: 'images',
          foreignKey: 'inventory_id',
          referenceKey: 'id',
          fields: { url: 'url' },
          orderBy: { column: 'position', direction: 'asc' as const },
        },
      },
    };

    await probeInventoryResource(dbAdapter, resource);

    expect(dbAdapter.query).toHaveBeenCalledTimes(1);
    expect(dbAdapter.query).toHaveBeenNthCalledWith(
      1,
      'inventory',
      [],
      { page: 1, pageSize: 20 },
      { column: 'id', direction: 'desc' },
      'published = true',
      expect.arrayContaining(['id', 'title', 'price', 'sku', 'condition', 'year']),
    );
    // The searchable-column check is a dedicated zero-row probe, not a second
    // real page query — it must never re-enter `dbAdapter.query` (#26342).
    // `sku` stays in uncast `columns` (live search has no `::text`).
    // `condition` (a `type: string` filter) is probed with `::text ILIKE`
    // via `filterColumns`, matching the live `=` branch (#26694, #27056).
    // `year` (`type: number`) never emits `ILIKE`, so it is excluded.
    expect(dbAdapter.probeSearchableColumns).toHaveBeenCalledTimes(1);
    expect(dbAdapter.probeSearchableColumns).toHaveBeenCalledWith({
      table: 'inventory',
      columns: ['sku'],
      filterColumns: ['condition'],
      rangeColumns: ['model_year'],
      probeTerm: SEARCHABLE_COLUMN_PROBE_TERM,
      baseFilter: 'published = true',
    });
    expect(dbAdapter.queryRelation).toHaveBeenCalledWith({
      table: 'images',
      foreignKey: 'inventory_id',
      parentIds: [],
      fields: { url: 'url' },
      filter: undefined,
      orderBy: { column: 'position', direction: 'asc' },
    });
  });

  it('keeps a flattened relation with a table-qualified filter searchable and healthy (#40614)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    dbAdapter.queryRelation = vi.fn().mockResolvedValue(new Map());
    const probeSearchableColumns = vi.fn().mockResolvedValue(undefined);
    dbAdapter.probeSearchableColumns = probeSearchableColumns;
    const filter = '"features".enabled IS TRUE';
    const resource = {
      ...inventoryResource,
      searchableColumns: ['title'],
      relations: {
        features: {
          table: 'features',
          foreignKey: 'listing_id',
          referenceKey: 'id',
          fields: { name: 'name' },
          flatten: 'name',
          filter,
        },
      },
    };
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, resource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', resources: 'ok' });
    expect(response.json()).not.toHaveProperty('unsearchableRelations');
    expect(dbAdapter.queryRelation).toHaveBeenCalledWith({
      table: 'features',
      foreignKey: 'listing_id',
      parentIds: [],
      fields: { name: 'name' },
      filter,
      orderBy: undefined,
    });
    const searchColumns = probeSearchableColumns.mock.calls.flatMap(
      ([query]) => query.columns as string[],
    );
    expect(searchColumns.some((column) => column.includes(filter))).toBe(true);
    expect(
      searchColumns.some((column) =>
        column.includes(
          'FROM (SELECT listing_id, name FROM "public"."features" WHERE ("features".enabled IS TRUE)) AS __kasbly_search_relation',
        ),
      ),
    ).toBe(true);
    expect(
      searchColumns.some((column) =>
        /AS __kasbly_search_relation WHERE .*AND \("features"\.enabled IS TRUE\)/.test(column),
      ),
    ).toBe(false);
    await app.close();
  });

  it('probes a relation with no explicit schema in the resource\'s own non-public schema, not "public" (#28100)', async () => {
    const dbAdapter = createHealthAdapter(true);
    dbAdapter.queryRelation = vi.fn().mockResolvedValue(new Map());
    const resource = {
      ...inventoryResource,
      schema: 'catalog',
      relations: {
        images: {
          // No `schema:` here — must inherit the resource's `catalog` schema,
          // not fall back to 'public'.
          table: 'images',
          foreignKey: 'inventory_id',
          referenceKey: 'id',
          fields: { url: 'url' },
        },
      },
    };

    await probeInventoryResource(dbAdapter, resource);

    expect(dbAdapter.queryRelation).toHaveBeenCalledWith(
      expect.objectContaining({ schema: 'catalog', table: 'images' }),
    );
  });

  it('fails the resource when a searchable column cannot be used with ILIKE, via a non-executing probe (#26342)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    const probeSearchableColumns = vi.fn().mockRejectedValue(
      Object.assign(new Error('operator does not exist: integer ~~* unknown'), {
        code: '42883',
      }),
    );
    dbAdapter.probeSearchableColumns = probeSearchableColumns;
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        searchableColumns: ['name', 'state'],
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // The probe never touches `dbAdapter.query` a second time — it is a
    // dedicated, non-executing statement (no page query, no count query) —
    // yet it still surfaces the operator-resolution error for a non-text
    // column so a `state` (integer) column pointed at as searchable is still
    // caught.
    expect(dbAdapter.query).toHaveBeenCalledTimes(1);
    expect(probeSearchableColumns).toHaveBeenCalledWith({
      table: 'inventory',
      columns: ['name', 'state'],
      probeTerm: SEARCHABLE_COLUMN_PROBE_TERM,
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      database: 'connected',
      resources: 'misconfigured',
      resourceError: expect.stringContaining('operator does not exist'),
    });
    await app.close();
  });

  it('serves inventory and leaves a flattened relation out of search when its join types are incomparable (#36279)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    const mismatch = Object.assign(
      new Error('operator does not exist: character varying = integer'),
      { code: '42883' },
    );
    // Only the combined probe and the isolated `features` expression fail.
    const probeSearchableColumns = vi.fn(
      async ({ columns }: { columns: string[] }): Promise<void> => {
        if (columns.some((column) => column.includes('"CarFeature"'))) throw mismatch;
      },
    );
    dbAdapter.probeSearchableColumns = probeSearchableColumns;
    dbAdapter.queryRelation = vi.fn().mockResolvedValue(new Map());
    const resource = {
      ...inventoryResource,
      searchableColumns: ['title'],
      relations: {
        features: {
          table: 'CarFeature',
          foreignKey: 'carId',
          referenceKey: 'id',
          fields: { name: 'name' },
          flatten: 'name',
        },
      },
    };
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, resource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unsearchableRelations: ['features'],
    });
    // Live search now omits the relation, so it cannot fail the read.
    expect(buildQuery({ search: 'abs' }, resource).conditions.map((c) => c.column)).toEqual([
      'title',
    ]);
    expect(formatUnsearchableRelationWarning(['features'])).toContain('"features"');
    await app.close();
  });

  it('ignores the filter of a `searchable: false` lookup whose join types are incomparable, without a warning (#45337)', async () => {
    const dbAdapter = createHealthAdapter(true);
    dbAdapter.queryRelation = vi.fn().mockResolvedValue(new Map());
    const mismatch = Object.assign(new Error('operator does not exist: text = integer'), {
      code: '42883',
    });
    let probeError: Error | undefined = mismatch;
    dbAdapter.probeSearchableColumns = vi.fn(
      async ({ columns }: { columns: string[] }): Promise<void> => {
        if (probeError && columns.some((column) => column.includes('"brands"'))) throw probeError;
      },
    );
    const resource = {
      ...inventoryResource,
      relations: {
        brand: {
          table: 'brands',
          foreignKey: 'code',
          referenceKey: 'brand_code',
          fields: { name: 'name' },
          flatten: 'name',
          publishAs: 'make',
          lookup: true,
          searchable: false,
        },
      },
    };
    const filterMake = () => buildQuery({ 'filter.make': 'Toyota' }, resource);

    const probe = await probeInventoryResource(dbAdapter, resource);

    expect(filterMake()).toMatchObject({ conditions: [], ignoredFilters: ['make'] });
    expect(probe.unsearchableRelations).toEqual([]);

    // A transient failure proves nothing, so the filter stays out.
    probeError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    await probeInventoryResource(dbAdapter, resource);
    expect(filterMake().ignoredFilters).toEqual(['make']);

    probeError = undefined;
    await probeInventoryResource(dbAdapter, resource);
    expect(filterMake().ignoredFilters).toEqual([]);
    expect(filterMake().conditions).toHaveLength(1);
  });

  it('keeps a rejected relation out of search until a later health refresh proves it repaired (#40220)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    dbAdapter.queryRelation = vi.fn().mockResolvedValue(new Map());
    const relation = { foreignKey: 'carId', referenceKey: 'id', fields: { name: 'name' } };
    const resource = {
      ...inventoryResource,
      searchableColumns: ['title'],
      relations: {
        features: { ...relation, table: 'CarFeature', flatten: 'name' },
        notes: { ...relation, table: 'CarNote', flatten: 'name', searchable: false },
      },
    };
    const mismatch = Object.assign(
      new Error('operator does not exist: character varying = integer'),
      { code: '42883' },
    );
    const timeout = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const missingTable = Object.assign(new Error('relation "CarFeature" does not exist'), {
      code: '42P01',
    });
    let featuresError: Error | undefined = mismatch;
    const usesFeatures = (columns: string[]) =>
      columns.some((column) => column.includes('"CarFeature"'));
    const liveSearchColumns = () =>
      buildQuery({ search: 'oak' }, resource).conditions.map(({ column }) => column);
    // Whether a search request arriving during each probe statement would hit `features`.
    let liveDuringProbe: boolean[] = [];
    const probeSearchableColumns = vi.fn(
      async ({ columns }: { columns: string[] }): Promise<void> => {
        liveDuringProbe.push(usesFeatures(liveSearchColumns()));
        if (featuresError && usesFeatures(columns)) throw featuresError;
      },
    );
    dbAdapter.probeSearchableColumns = probeSearchableColumns;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, resource));
    const nowSpy = vi.spyOn(performance, 'now');
    let now = 1_000;
    const refresh = async () => {
      now += 31_000;
      nowSpy.mockReturnValue(now);
      liveDuringProbe = [];
      return app.inject({ method: 'GET', url: '/diagnostics' });
    };

    try {
      expect((await refresh()).json()).toMatchObject({ unsearchableRelations: ['features'] });

      // Still broken, a transient failure, and an unrelated error: none is
      // proof of repair, and none may take the catalogue offline.
      for (const error of [mismatch, timeout, missingTable]) {
        featuresError = error;
        const response = await refresh();
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ unsearchableRelations: ['features'] });
        expect(liveDuringProbe).not.toContain(true);
        expect(liveSearchColumns()).toEqual(['title']);
      }

      featuresError = undefined;
      const repaired = await refresh();
      expect(repaired.statusCode).toBe(200);
      expect(repaired.json()).not.toHaveProperty('unsearchableRelations');
      expect(liveSearchColumns()).toEqual(['title', expect.stringContaining('"CarFeature"')]);

      featuresError = mismatch;
      expect((await refresh()).json()).toMatchObject({ unsearchableRelations: ['features'] });
      expect(liveSearchColumns()).toEqual(['title']);

      // `searchable: false` is never probed, let alone searched.
      expect(
        probeSearchableColumns.mock.calls.flatMap(([query]) => query.columns).join(),
      ).not.toContain('"CarNote"');
    } finally {
      nowSpy.mockRestore();
      await app.close();
    }
  });

  it('still fails the resource when 42883 comes from a plain searchable column, not a relation (#36279)', async () => {
    const dbAdapter = createHealthAdapter(true);
    dbAdapter.probeSearchableColumns = vi.fn().mockRejectedValue(
      Object.assign(new Error('operator does not exist: integer ~~* unknown'), {
        code: '42883',
      }),
    );

    await expect(
      probeInventoryResource(dbAdapter, {
        ...inventoryResource,
        searchableColumns: ['state'],
        relations: {
          features: {
            table: 'CarFeature',
            foreignKey: 'carId',
            referenceKey: 'id',
            fields: { name: 'name' },
            flatten: 'name',
          },
        },
      }),
    ).rejects.toThrow('operator does not exist');
  });

  it('reports a healthy resource when a `type: string` filter column is mapped to an enum column (#27056)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    const probeSearchableColumns = vi.fn().mockResolvedValue(undefined);
    dbAdapter.probeSearchableColumns = probeSearchableColumns;
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        filterableColumns: { fuelType: { column: 'fuel', type: 'string' as const } },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // Live `filter.fuelType=petrol` casts with `::text ILIKE`, so an enum
    // column is a supported mapping. The probe must use the same cast
    // (`filterColumns`) rather than uncast `ILIKE`, which would 503 a
    // catalog the query path can serve (#26694 leftover, #27056).
    expect(dbAdapter.query).toHaveBeenCalledTimes(1);
    expect(probeSearchableColumns).toHaveBeenCalledWith({
      table: 'inventory',
      columns: [],
      filterColumns: ['fuel'],
      probeTerm: SEARCHABLE_COLUMN_PROBE_TERM,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      database: 'connected',
      resources: 'ok',
    });
    await app.close();
  });

  it('reports an observed source status that has not been mapped', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, availability: 'discontinued' }],
      total: 1,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, status: 'availability' },
        statusValues: { ACTIVE: ['for_sale'], SOLD: ['sold_out'] },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      unknownStatusValues: ['discontinued'],
    });
    await app.close();
  });

  it('reports unmapped statuses the sampled row never carried', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    // The one row the mapping probe samples is mapped; the bulk of the
    // catalogue is not (#23293).
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, availability: 'for_sale' }],
      total: 10_000,
    });
    dbAdapter.distinctValues = vi
      .fn()
      .mockResolvedValue(['for_sale', 'sold_out', 'under_offer', null, '  ']);
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        baseFilter: 'published = true',
        fields: { ...inventoryResource.fields, status: 'availability' },
        statusValues: { ACTIVE: ['for_sale'], SOLD: ['sold_out'] },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(dbAdapter.distinctValues).toHaveBeenCalledWith({
      table: 'inventory',
      column: 'availability',
      limit: UNKNOWN_STATUS_VALUE_LIMIT,
      scanLimit: UNKNOWN_STATUS_SCAN_LIMIT,
      baseFilter: 'published = true',
      // No updatedAtColumn configured on `inventoryResource`, so the scan
      // falls back to id-descending (#25985).
      orderBy: { column: 'id', direction: 'desc' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unknownStatusValues: ['', 'under_offer'],
    });
    await app.close();
  });

  it('orders the distinct-status scan by recency when an updatedAtColumn is configured, so a status that only landed on a mid-catalogue row is not hidden behind heap order (#25985)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    // The sampled page (the newest rows) never carries `under_offer` — it
    // only shows up on a row that was updated after the scan cap would have
    // been reached in unordered (heap) order. Ordering the scan by
    // `updatedAt DESC` — the same recency order the sampled page uses — is
    // what lets the diagnostic see it on a large catalogue.
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, availability: 'for_sale' }],
      total: 10_000,
    });
    dbAdapter.distinctValues = vi.fn().mockResolvedValue(['for_sale', 'under_offer']);
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        updatedAtColumn: 'updated_at',
        fields: { ...inventoryResource.fields, status: 'availability' },
        statusValues: { ACTIVE: ['for_sale'], SOLD: ['sold_out'] },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(dbAdapter.distinctValues).toHaveBeenCalledWith({
      table: 'inventory',
      column: 'availability',
      limit: UNKNOWN_STATUS_VALUE_LIMIT,
      scanLimit: UNKNOWN_STATUS_SCAN_LIMIT,
      orderBy: { column: 'updated_at', direction: 'desc', tiebreaker: 'id', isoTextInstant: true },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      unknownStatusValues: ['under_offer'],
    });
    await app.close();
  });

  it('stays healthy when the distinct-status diagnostic fails', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, availability: 'discontinued' }],
      total: 1,
    });
    dbAdapter.distinctValues = vi.fn().mockRejectedValue(new Error('statement timeout'));

    const result = await probeInventoryResource(dbAdapter, {
      ...inventoryResource,
      fields: { ...inventoryResource.fields, status: 'availability' },
      statusValues: { ACTIVE: ['for_sale'] },
    });

    expect(result.unknownStatusValues).toEqual(['discontinued']);
    expect(result.wireContractViolationIds).toEqual([]);
  });

  it('samples a full default inventory page using the same sort as GET /inventory', async () => {
    const dbAdapter = createHealthAdapter(true);
    const resource = { ...inventoryResource, updatedAtColumn: 'updated_at' };

    await probeInventoryResource(dbAdapter, resource);

    const listSort = buildQuery({ page: '1', pageSize: '1' }, resource).sort;
    // Includes the id tiebreaker (#24914): the probe must read the same
    // deterministic first page GET /inventory serves.
    expect(listSort).toEqual({
      column: 'updated_at',
      direction: 'desc',
      tiebreaker: 'id',
      isoTextInstant: true,
    });
    expect(dbAdapter.query).toHaveBeenCalledWith(
      'inventory',
      [],
      { page: 1, pageSize: 20 },
      listSort,
      undefined,
      expect.any(Array),
    );
  });

  it('withholds a wire-contract-violating row and stays healthy when other sampled rows are valid', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Valid listing', price: 1250 },
        { id: '2', title: 'Invalid listing', price: 'SAR 1,250' },
      ],
      total: 2,
    });
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      wireContractViolationIds: ['2'],
    });
    await app.close();
  });

  it('fails the resource when every sampled row violates the wire contract', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Invalid listing', price: 'SAR 1,250' },
        { id: '2', title: 'Also invalid', price: null },
      ],
      total: 2,
    });
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'misconfigured',
      resourceError: expect.stringContaining('price'),
    });
    await app.close();
  });

  it('stays healthy when the newest rows are fully invalid but the other end of the catalog is valid (#44910)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query)
      .mockResolvedValueOnce({
        rows: [
          { id: '1', title: 'Bad import row', price: 'SAR 1,250' },
          { id: '2', title: 'Also bad import row', price: null },
        ],
        total: 20_002,
      })
      .mockResolvedValueOnce({
        rows: [
          // Small catalogs overlap the two samples; counted once.
          { id: '2', title: 'Also bad import row', price: null },
          { id: '3', title: 'Valid listing', price: 999 },
          { id: '4', title: 'Another bad row', price: 'SAR 50' },
        ],
        total: 20_002,
      });
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // A bad import batch of any size fills the newest end of `updatedAt DESC`
    // while the rest of a large catalog is fine — that must not take
    // GET /inventory offline for every listing (#25983, #44910).
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      wireContractViolationIds: ['1', '2', '4'],
    });
    expect(dbAdapter.query).toHaveBeenNthCalledWith(
      2,
      'inventory',
      [],
      { page: 1, pageSize: 20 },
      { column: 'id', direction: 'asc' },
      undefined,
      expect.any(Array),
    );
    await app.close();
  });

  it('fails the resource when the samples from both ends are fully invalid', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query)
      .mockResolvedValueOnce({
        rows: [{ id: '1', title: 'Invalid listing', price: 'SAR 1,250' }],
        total: 40,
      })
      .mockResolvedValueOnce({
        rows: [{ id: '21', title: 'Also invalid', price: 'SAR 999' }],
        total: 40,
      });
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // Every row in both samples fails the same way — a systematic mapping
    // break (e.g. price pointed at a text column) — so the resource must
    // still be reported misconfigured rather than served as healthy.
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'misconfigured',
      resourceError: expect.stringContaining('price'),
    });
    await app.close();
  });

  it('fails the resource when every sampled row in both samples carries a malformed relation image value', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query)
      .mockResolvedValueOnce({
        rows: [
          { id: '1', title: 'Listing 1', price: 100 },
          { id: '2', title: 'Listing 2', price: 200 },
        ],
        total: 4,
      })
      .mockResolvedValueOnce({
        rows: [
          { id: '3', title: 'Listing 3', price: 300 },
          { id: '4', title: 'Listing 4', price: 400 },
        ],
        total: 4,
      });
    dbAdapter.queryRelation = vi
      .fn()
      .mockResolvedValueOnce(
        new Map([
          ['1', [{ image_url: '[not json' }]],
          ['2', [{ image_url: '[not json' }]],
        ]),
      )
      .mockResolvedValueOnce(
        new Map([
          ['3', [{ image_url: '[not json' }]],
          ['4', [{ image_url: '[not json' }]],
        ]),
      );
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        relations: {
          photos: {
            table: 'images',
            foreignKey: 'inventory_id',
            referenceKey: 'id',
            fields: { image_url: 'image_url' },
            imageUrlField: 'image_url',
          },
        },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // Every row in both samples has a relation image value whose shape the
    // mapper cannot interpret (a broken JSON array string), which the wire
    // contract rejects as malformed (a numeric id or object shape would
    // instead be advisory-unservable, see #28747 / #27421). Evaluating the second
    // sample against the first one's relation data (keyed by ids "1"/"2") would resolve
    // every one of its lookups to no relation rows, hide the malformed value, and
    // let the probe fail open exactly where this second sample exists to
    // catch it (residual of #25983).
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'misconfigured',
      resourceError: expect.stringContaining('images'),
    });
    expect(dbAdapter.queryRelation).toHaveBeenCalledTimes(2);
    expect(dbAdapter.queryRelation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ parentIds: ['3', '4'] }),
    );
    await app.close();
  });

  it('reports malformed configured image values from a sample row', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, image_urls: '[not json' }],
      total: 1,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, images: 'image_urls' },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ resourceError: expect.stringContaining('images') });
    await app.close();
  });

  it('keeps the resource healthy when every sampled row stores numeric image ids (#28747)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Test', price: 100, image_urls: [101, 102] },
        { id: '2', title: 'Also test', price: 200, image_urls: '[103,104]' },
      ],
      total: 3,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, images: 'image_urls' },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // A gallery of attachment ids (jsonb int array or pg int[]) cannot be
    // served as photos, but title/price/currency are still valid. Classifying
    // those scalars as malformed 503'd the whole resource (#28747).
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unservableImageIds: ['1', '2'],
    });
    expect(response.json()).not.toHaveProperty('resourceError');
    expect(response.json()).not.toHaveProperty('wireContractViolationIds');
    await app.close();
  });

  it('keeps the resource healthy when a sample row mixes a URL with a leftover numeric id (#28747)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Test', price: 100, image_urls: '["https://example.com/a.jpg", 102]' },
      ],
      total: 1,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, images: 'image_urls' },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unservableImageIds: ['1'],
    });
    expect(response.json()).not.toHaveProperty('resourceError');
    expect(response.json()).not.toHaveProperty('wireContractViolationIds');
    await app.close();
  });

  it('keeps the resource healthy and advises when the last-updated column is DD/MM/YYYY text (#36440)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    // Text DESC order puts day 13-31 first, so every row on page 1 is day-first.
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Test', price: 100, updated_at: '31/10/2026' },
        { id: '2', title: 'Also test', price: 200, updated_at: '25/12/2026' },
      ],
      total: 2,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, { ...inventoryResource, updatedAtColumn: 'updated_at' }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unreadableUpdatedAtIds: ['1', '2'],
    });
    expect(response.json()).not.toHaveProperty('resourceError');
    expect(response.json()).not.toHaveProperty('wireContractViolationIds');
    expect(dbAdapter.query).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('names the column and the fix in the unreadable updatedAt warning (#36440)', () => {
    expect(formatUnreadableUpdatedAtWarning([])).toBeNull();
    expect(formatUnreadableUpdatedAtWarning(['1', '2'])).toMatch(
      /not an ISO date.*"1", "2".*to_timestamp.*updatedAtColumn/s,
    );
  });

  it('keeps the resource healthy when every sampled row stores a jsonb images column of objects (#27421)', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Test', price: 100, image_urls: [{ attachmentId: 7, alt: 'a' }] },
        {
          id: '2',
          title: 'Also test',
          price: 200,
          image_urls: [{ attachmentId: 8, alt: 'b' }],
        },
        // `{src}` objects are served, so they are not flagged (#32982).
        {
          id: '3',
          title: 'Served',
          price: 300,
          image_urls: [{ src: 'https://example.com/c.jpg', alt: 'c' }],
        },
      ],
      total: 2,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, images: 'image_urls' },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // A jsonb images column shaped as objects instead of plain strings fails
    // identically on every sampled row, same as a relative path (#25790).
    // `normalizeImageUrls` already drops each unusable entry, so the listing
    // itself (title/price/currency) is still valid - this must stay an
    // advisory, not flip the whole resource to misconfigured/503 (#27421).
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unservableImageIds: ['1', '2'],
    });
    expect(response.json()).not.toHaveProperty('resourceError');
    expect(response.json()).not.toHaveProperty('wireContractViolationIds');
    await app.close();
  });

  it('keeps the resource healthy when every sampled row stores a relative image path', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        {
          id: '1',
          title: 'Test',
          price: 100,
          image_urls: '/wp-content/uploads/2026/03/car-123.jpg',
        },
        { id: '2', title: 'Also test', price: 200, image_urls: 'car-456.jpg' },
      ],
      total: 2,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, images: 'image_urls' },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    // The WordPress/Magento shape: the photos cannot be served, but the
    // listings can. Failing the resource here 503s the whole catalog and
    // blocks setup for the most common self-hosted store (#25790).
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      resources: 'ok',
      unservableImageIds: ['1', '2'],
    });
    expect(response.json()).not.toHaveProperty('resourceError');
    expect(response.json()).not.toHaveProperty('wireContractViolationIds');
    await app.close();
  });

  it('resolves relative image paths with imageUrlPrefix without diagnostics warnings', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        {
          id: '1',
          title: 'Test',
          price: 100,
          image_urls: '/wp-content/uploads/2026/03/car-123.jpg',
        },
        { id: '2', title: 'Also test', price: 200, image_urls: 'car-456.jpg' },
      ],
      total: 2,
    });
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        imageUrlPrefix: 'https://shop.example.com',
        fields: { ...inventoryResource.fields, images: 'image_urls' },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty('unservableImageIds');
    await app.close();
  });

  it('names the listings whose image values cannot be served', () => {
    const warning = formatUnservableImageWarning(['car-123']);

    expect(warning).toContain('"car-123"');
    expect(warning).toContain('absolute http(s) URLs');
    expect(warning).toContain('If the values are relative paths or bare filenames');
    expect(warning).toContain('A prefix cannot help numeric ids or objects');
    expect(warning).toContain('set resources.inventory.imageUrlPrefix to the public address');
    expect(warning).toContain('rerun `npm run setup`');
    expect(warning).not.toContain('Store absolute https URLs');
    expect(formatUnservableImageWarning([])).toBeNull();
  });

  it('returns a sample photo address, preferring one joined to the configured base (#44261)', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Test', price: 100, image: 'https://other.example/a.jpg' },
        { id: '2', title: 'Test', price: 100, image: 'products/pegasus.jpg' },
      ],
      total: 2,
    });

    await expect(
      probeInventoryResource(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, images: 'image' },
        imageUrlPrefix: 'https://shop.example.com/media/',
      }),
    ).resolves.toMatchObject({
      sampleImageUrl: 'https://shop.example.com/media/products/pegasus.jpg',
    });
  });

  it('returns a sample product link, preferring one joined to the link address (#45531)', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [
        { id: '1', title: 'Test', price: 100, slug: 'https://other.example/a' },
        { id: '2', title: 'Test', price: 100, slug: 'blue-shirt' },
      ],
      total: 2,
    });

    await expect(
      probeInventoryResource(dbAdapter, {
        ...inventoryResource,
        attributes: { url: 'slug' },
        listingUrlOrigin: 'https://shop.example.com/products/',
      }),
    ).resolves.toMatchObject({
      sampleListingUrl: 'https://shop.example.com/products/blue-shirt',
      unservableListingUrlIds: [],
    });
  });

  it('reports relative listing URLs without an origin and clears the advisory once configured', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, permalink: '/product/honda-civic/' }],
      total: 1,
    });
    await expect(
      probeInventoryResource(dbAdapter, {
        ...inventoryResource,
        attributes: { url: 'permalink' },
      }),
    ).resolves.toMatchObject({ unservableListingUrlIds: ['1'] });

    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, permalink: '/product/honda-civic/' }],
      total: 1,
    });
    await expect(
      probeInventoryResource(dbAdapter, {
        ...inventoryResource,
        imageUrlPrefix: 'https://shop.example.com',
        attributes: { url: 'permalink' },
      }),
    ).resolves.toMatchObject({ unservableListingUrlIds: [] });

    expect(formatUnservableListingUrlWarning(['1'])).toContain('public site origin');
  });

  it('names the unmapped values and the status they are reported as', () => {
    expect(formatUnknownStatusWarning(['under_offer'], 'RESERVED')).toContain('"under_offer"');
    expect(formatUnknownStatusWarning(['under_offer'], 'RESERVED')).toContain('RESERVED');
    expect(formatUnknownStatusWarning(['under_offer'], undefined)).toContain('DRAFT');
    expect(formatUnknownStatusWarning([], 'DRAFT')).toBeNull();
    expect(formatUnknownStatusWarning([''], 'DRAFT')).toContain('blank');
    expect(formatUnknownStatusWarning([''], 'DRAFT')).toContain('DRAFT');
    expect(formatUnknownStatusWarning(['', 'under_offer'], 'DRAFT')).toContain('"under_offer"');
  });

  it('names blank rows on /diagnostics instead of looking like an empty catalog', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, availability: null }],
      total: 4,
    });
    dbAdapter.distinctValues = vi.fn().mockResolvedValue([null, '', '   ']);
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, status: 'availability' },
        statusValues: { ACTIVE: ['for_sale'] },
      }),
    );

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: 'ok',
      unknownStatusValues: [''],
    });
    await app.close();
  });

  it('omits blank from unknown statuses once the merchant mapped it to ACTIVE', async () => {
    const dbAdapter = createHealthAdapter(true);
    vi.mocked(dbAdapter.query).mockResolvedValueOnce({
      rows: [{ id: '1', title: 'Test', price: 100, availability: null }],
      total: 4,
    });
    dbAdapter.distinctValues = vi.fn().mockResolvedValue([null, '   ']);

    await expect(
      probeInventoryResource(dbAdapter, {
        ...inventoryResource,
        fields: { ...inventoryResource.fields, status: 'availability' },
        statusValues: { ACTIVE: [''] },
      }),
    ).resolves.toMatchObject({ unknownStatusValues: [] });
  });

  it('names the withheld listings for a wire-contract-violation warning', () => {
    expect(formatWireContractViolationWarning(['42'])).toContain('"42"');
    expect(formatWireContractViolationWarning([])).toBeNull();
  });

  it('caches a successful resource probe across health checks', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/health' });

    expect(dbAdapter.query).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it('shares the cached resource probe between /health and /diagnostics', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true);
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    await app.inject({ method: 'GET', url: '/health' });
    await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(dbAdapter.query).toHaveBeenCalledTimes(1);
    await app.close();
  });

  // #28391: a failed probe used to share the same 30s TTL as a success, so a
  // single one-off timeout kept every request 503ing — via
  // requireReadyInventoryResource — for the next 30s. The failure slot must
  // expire much sooner so the next request re-probes instead of inheriting it.
  it('does not cache a failed resource probe for the full success TTL (#28391)', async () => {
    const app = Fastify();
    const timeoutError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const dbAdapter: DatabaseAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query: vi.fn().mockRejectedValue(timeoutError),
    } as unknown as DatabaseAdapter;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const nowSpy = vi.spyOn(performance, 'now');
    const start = 1_000;
    try {
      nowSpy.mockReturnValue(start);
      await app.inject({ method: 'GET', url: '/health' });

      // Well past a short negative-cache window, well short of the 30s
      // success TTL a `resources: 'ok'` result is entitled to.
      nowSpy.mockReturnValue(start + 5_000);
      await app.inject({ method: 'GET', url: '/health' });
    } finally {
      nowSpy.mockRestore();
    }

    expect(dbAdapter.query).toHaveBeenCalledTimes(2);
    await app.close();
  });

  // #28391: `probeInventoryResource` throwing a statement-timeout or a
  // dropped-connection error says nothing about whether the mapping is
  // correct. `diagnoseConnectorHealth` (apps/api) reads `resources:
  // 'misconfigured'` as "will never heal on its own" — a one-off driver
  // hiccup must never be reported that way.
  it('reports a statement-timeout probe failure as "transient", not "misconfigured" (#28391)', async () => {
    const app = Fastify();
    const timeoutError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const dbAdapter: DatabaseAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query: vi.fn().mockRejectedValue(timeoutError),
    } as unknown as DatabaseAdapter;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      status: 'degraded',
      database: 'connected',
      resources: 'transient',
      resourceError: expect.stringContaining('statement timeout'),
    });
    await app.close();
  });

  it('reports a statement-timeout relation probe failure as "transient" (#31280)', async () => {
    const app = Fastify();
    const timeoutError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const dbAdapter: DatabaseAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query: vi.fn().mockResolvedValue({
        rows: [{ id: '1', title: 'Test', price: 100 }],
        total: 1,
      }),
      queryRelation: vi.fn().mockRejectedValue(timeoutError),
    } as unknown as DatabaseAdapter;
    const resource = {
      ...inventoryResource,
      relations: {
        images: {
          table: 'images',
          foreignKey: 'inventory_id',
          referenceKey: 'id',
          fields: { url: 'url' },
        },
      },
    };
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, resource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'transient',
      resourceError: expect.stringContaining('Inventory relation "images" probe failed'),
    });
    await app.close();
  });

  it('reports a statement-timeout second-sample probe failure as "transient" (#31280)', async () => {
    const app = Fastify();
    const timeoutError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const dbAdapter: DatabaseAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [{ id: '1', title: 'Test', price: 'not-a-number' }],
          total: 2,
        })
        .mockRejectedValueOnce(timeoutError),
    } as unknown as DatabaseAdapter;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'transient',
      resourceError: expect.stringContaining('statement timeout'),
    });
    await app.close();
  });

  it('reports a dropped-connection probe failure as "transient" too (#28391)', async () => {
    const app = Fastify();
    const resetError = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
    const dbAdapter: DatabaseAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query: vi.fn().mockRejectedValue(resetError),
    } as unknown as DatabaseAdapter;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      resources: 'transient',
      resourceError: expect.stringContaining('ECONNRESET'),
    });
    await app.close();
  });

  it.each([
    new Error('Connection terminated unexpectedly'),
    Object.assign(new Error('pool exhausted'), { name: 'KnexTimeoutError' }),
    // The client-side deadline for a reply that never arrives (#43246).
    new Error('select "id" from "inventory" limit ? - Query read timeout'),
  ])('reports uncoded transient probe failures as "transient" (#31857)', async (probeError) => {
    const app = Fastify();
    const dbAdapter: DatabaseAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query: vi.fn().mockRejectedValue(probeError),
    } as unknown as DatabaseAdapter;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const response = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({
      database: 'connected',
      resources: 'transient',
    });
    await app.close();
  });

  // #43246: a database reply that never arrives used to leave the shared probe
  // promise pending, so every endpoint hung. The adapter now rejects it after a
  // client-side deadline; the probe must settle as transient and the next
  // request, once the short failure window passes, must re-probe and recover.
  it('answers 503 for a probe whose reply never came, then recovers on the next probe (#43246)', async () => {
    const app = Fastify();
    const deadlineError = new Error('select 1 - Query read timeout');
    const query = vi
      .fn()
      .mockRejectedValueOnce(deadlineError)
      .mockResolvedValue({ rows: [], total: 0 });
    const dbAdapter = {
      healthCheck: vi.fn().mockResolvedValue(true),
      query,
    } as unknown as DatabaseAdapter;
    registerHealthRoute(app, dbAdapter, createResourceHealthCheck(dbAdapter, inventoryResource));

    const nowSpy = vi.spyOn(performance, 'now');
    try {
      nowSpy.mockReturnValue(1_000);
      const failed = await app.inject({ method: 'GET', url: '/diagnostics' });
      expect(failed.statusCode).toBe(503);
      expect(failed.json()).toMatchObject({ database: 'connected', resources: 'transient' });

      nowSpy.mockReturnValue(5_000);
      const recovered = await app.inject({ method: 'GET', url: '/diagnostics' });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json()).toMatchObject({ resources: 'ok' });
    } finally {
      nowSpy.mockRestore();
    }
    await app.close();
  });

  // #28989: the public mirror (`kasbly/connecter`) never bumped
  // `package.json`'s version through 56 syncs, so `/health.version` reported
  // "1.0.0" no matter how many real fixes shipped. `sync-connector.yml` now
  // stamps a `version.json` with the short SHA of the synced commit;
  // `getVersion()` must prefer that file when present and fall back to
  // `package.json` for a checkout (or local dev tree) that predates it.
  // Each case reloads the module fresh (`vi.resetModules` + a mocked
  // `node:fs`) because `getVersion()` deliberately caches its result for the
  // life of the process.
  describe('connector version', () => {
    afterEach(() => {
      vi.doUnmock('node:fs');
      vi.resetModules();
    });

    it("reports version.json's stamped SHA when the sync workflow wrote one", async () => {
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        return {
          ...actual,
          readFileSync: vi.fn(
            (path: Parameters<typeof actual.readFileSync>[0], encoding?: never) => {
              if (String(path).endsWith('version.json')) {
                return JSON.stringify({ version: 'a1b2c3d' });
              }
              return actual.readFileSync(path, encoding);
            },
          ),
        };
      });

      const {
        registerHealthRoute: freshRegisterHealthRoute,
        createResourceHealthCheck: freshCreateResourceHealthCheck,
      } = await import('../health.route.js');
      const app = Fastify();
      const dbAdapter = createHealthAdapter(true);
      freshRegisterHealthRoute(
        app,
        dbAdapter,
        freshCreateResourceHealthCheck(dbAdapter, inventoryResource),
      );

      const response = await app.inject({ method: 'GET', url: '/health' });

      expect(response.json()).toMatchObject({ version: 'a1b2c3d' });
      await app.close();
    });

    it("falls back to package.json's version when no version.json exists (a checkout predating this change, or a local dev tree)", async () => {
      vi.resetModules();
      vi.doMock('node:fs', async (importOriginal) => {
        const actual = await importOriginal<typeof import('node:fs')>();
        return {
          ...actual,
          readFileSync: vi.fn(
            (path: Parameters<typeof actual.readFileSync>[0], encoding?: never) => {
              if (String(path).endsWith('version.json')) {
                throw Object.assign(new Error('ENOENT: no such file or directory'), {
                  code: 'ENOENT',
                });
              }
              return actual.readFileSync(path, encoding);
            },
          ),
        };
      });

      const {
        registerHealthRoute: freshRegisterHealthRoute,
        createResourceHealthCheck: freshCreateResourceHealthCheck,
      } = await import('../health.route.js');
      const app = Fastify();
      const dbAdapter = createHealthAdapter(true);
      freshRegisterHealthRoute(
        app,
        dbAdapter,
        freshCreateResourceHealthCheck(dbAdapter, inventoryResource),
      );

      const response = await app.inject({ method: 'GET', url: '/health' });

      // The real services/connector/package.json in this checkout.
      expect(response.json()).toMatchObject({ version: '1.0.0' });
      await app.close();
    });
  });

  it('re-probes a failed result after one monotonic second even when the wall clock steps back', async () => {
    let monotonicMs = 10_000;
    let wallMs = 1_700_000_000_000;
    vi.spyOn(performance, 'now').mockImplementation(() => monotonicMs);
    vi.spyOn(Date, 'now').mockImplementation(() => wallMs);
    try {
      const dbAdapter: DatabaseAdapter = {
        healthCheck: vi.fn().mockResolvedValue(true),
        query: vi
          .fn()
          .mockRejectedValueOnce(
            Object.assign(new Error('canceling statement due to statement timeout'), {
              code: '57014',
            }),
          )
          .mockResolvedValue({ rows: [{ id: '1', title: 'Chair', price: 50 }], total: 1 }),
      } as unknown as DatabaseAdapter;
      const check = createResourceHealthCheck(dbAdapter, inventoryResource);

      const failed = await check();
      expect(failed.ok).toBe(false);
      const probeQueries = vi.mocked(dbAdapter.query).mock.calls.length;

      // The wall clock is corrected five minutes backward; 500 ms of monotonic
      // time is still inside the failure TTL, so the failure stays cached.
      wallMs -= 300_000;
      monotonicMs += 500;
      expect(await check()).toBe(failed);
      expect(dbAdapter.query).toHaveBeenCalledTimes(probeQueries);

      // After one monotonic second the probe retries and sees the repaired row,
      // regardless of where the wall clock sits.
      monotonicMs += 501;
      const [first, second] = await Promise.all([check(), check()]);
      expect(first.ok).toBe(true);
      expect(second).toBe(first);
      const retryQueries = vi.mocked(dbAdapter.query).mock.calls.length;
      expect(retryQueries).toBeGreaterThan(probeQueries);

      // Single in-flight probe: the concurrent callers shared one retry, and the
      // success is now cached for its own (longer) TTL.
      monotonicMs += 5_000;
      expect(await check()).toBe(first);
      expect(dbAdapter.query).toHaveBeenCalledTimes(retryQueries);
    } finally {
      vi.restoreAllMocks();
    }
  });

  // #26697: `/health` has no API key, so it must stay a bare liveness verdict
  // no matter what fails; `/diagnostics` carries the same verdict plus the
  // detail. This is the contract every test above already exercises
  // case-by-case — this test states it once, directly, for every diagnostic
  // field at once.
  it('never leaks any diagnostic field on /health while /diagnostics reports all of them, for the same underlying failure', async () => {
    const app = Fastify();
    const dbAdapter = createHealthAdapter(true, false);
    registerHealthRoute(
      app,
      dbAdapter,
      createResourceHealthCheck(dbAdapter, inventoryResource),
      () => ({ enabled: true, ok: false, error: 'EACCES: permission denied' }),
    );

    const healthResponse = await app.inject({ method: 'GET', url: '/health' });
    const diagnosticsResponse = await app.inject({ method: 'GET', url: '/diagnostics' });

    expect(healthResponse.statusCode).toBe(503);
    const healthBody = healthResponse.json();
    expect(healthBody).toMatchObject({
      status: 'degraded',
      database: 'connected',
      resources: 'misconfigured',
      audit: 'degraded',
    });
    for (const diagnosticField of [
      'resourceError',
      'auditError',
      'auditLastSuccessfulAppendAt',
      'unknownStatusValues',
      'wireContractViolationIds',
      'unservableImageIds',
    ]) {
      expect(healthBody).not.toHaveProperty(diagnosticField);
    }

    expect(diagnosticsResponse.statusCode).toBe(503);
    const diagnosticsBody = diagnosticsResponse.json();
    // Same liveness verdict, plus the detail /health withheld. `uptime` is
    // whole seconds since module load, so it can tick between the two
    // requests; it is not a diagnostic field and not what this compares.
    expect(diagnosticsBody).toMatchObject({
      ...healthBody,
      uptime: expect.any(Number),
      resourceError: expect.stringContaining('column "price" does not exist'),
      auditError: 'EACCES: permission denied',
    });
    await app.close();
  });
});
