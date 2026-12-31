import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import type { DatabaseAdapter, QueryCondition, QueryResult } from '../../db/adapter.interface.js';
import type { InventoryResourceConfig } from '../../config/config.types.js';
import { normalizeStatusValue } from '../../mapping/field-mapper.js';
import { registerInventoryRoutes } from '../inventory.route.js';
import { suggestFilterableColumns } from '../../setup/suggest.js';
import { parseZoneLessTimestampAsUtc, PostgresAdapter } from '../../db/postgres.adapter.js';

function createMockDbAdapter(overrides: Partial<DatabaseAdapter> = {}): DatabaseAdapter {
  return {
    connect: vi.fn(),
    disconnect: vi.fn(),
    query: vi.fn().mockResolvedValue({ rows: [], total: 0 } satisfies QueryResult),
    queryById: vi.fn().mockResolvedValue(null),
    queryRelation: vi.fn().mockResolvedValue(new Map()),
    probeSearchableColumns: vi.fn().mockResolvedValue(undefined),
    healthCheck: vi.fn().mockResolvedValue(true),
    introspect: vi.fn().mockResolvedValue([]),
    ...overrides,
  };
}

const testConfig: InventoryResourceConfig = {
  table: 'Product',
  idColumn: 'id',
  updatedAtColumn: 'updatedAt',
  fields: {
    externalId: 'id',
    title: 'name',
    price: 'price',
    currency: "'USD'",
    category: "'item'",
  },
  searchableColumns: ['name'],
  filterableColumns: {
    category: { column: 'category', type: 'string' },
    year: { column: 'year', type: 'number' },
  },
};

const connectorInventoryFixturePath = fileURLToPath(
  new URL(
    '../../../../../packages/ai/src/tools/connectors/__contracts__/inventory-response.json',
    import.meta.url,
  ),
);
const connectorInventoryFixture = JSON.parse(readFileSync(connectorInventoryFixturePath, 'utf8'));

describe('inventory routes', () => {
  it('GET /inventory matches the shared standalone connector wire contract', async () => {
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockResolvedValue({
        rows: [
          {
            id: '123',
            name: '2024 Hyundai Sonata',
            description: 'Low-mileage sedan with a full service history',
            price: 15_000_000,
            makeEn: 'Hyundai',
            year: 2024,
            updatedAt: new Date('2026-01-15T10:00:00Z'),
          },
        ],
        total: 1,
        totalIsCapped: false,
      }),
      queryRelation: vi.fn().mockImplementation(({ table }: { table: string }) => {
        if (table === 'Image')
          return Promise.resolve(new Map([['123', [{ url: 'http://img1.jpg' }]]]));
        return Promise.resolve(new Map([['123', [{ name: 'ABS' }, { name: 'Airbag' }]]]));
      }),
    });
    const config: InventoryResourceConfig = {
      ...testConfig,
      fields: {
        ...testConfig.fields,
        description: 'description',
        currency: "'KRW'",
        category: "'car'",
        status: "'ACTIVE'",
      },
      attributes: { makeEn: 'makeEn', year: 'year' },
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'carId',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
        features: {
          table: 'Feature',
          foreignKey: 'carId',
          referenceKey: 'id',
          fields: { name: 'name' },
          flatten: 'name',
        },
      },
    };
    const app = Fastify();
    registerInventoryRoutes(app, { dbAdapter: mockAdapter, resourceConfig: config });

    const response = await app.inject({ method: 'GET', url: '/inventory?pageSize=20' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual(connectorInventoryFixture);
    await app.close();
  });

  it('GET /inventory returns paginated response', async () => {
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockResolvedValue({
        rows: [
          { id: '1', name: 'Widget', price: 9.99, updatedAt: '2026-01-01T00:00:00Z' },
          { id: '2', name: 'Gadget', price: 19.99, updatedAt: '2026-01-02T00:00:00Z' },
        ],
        total: 2,
      }),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload) as { items: unknown[]; total: number; page: number };
    expect(body.total).toBe(2);
    expect(body.items).toHaveLength(2);
    expect(body.page).toBe(1);

    await app.close();
  });

  it.each([
    [
      'an exact total',
      { total: 7, totalIsCapped: false } satisfies Partial<QueryResult>,
      { total: 7, totalPages: 4, totalIsCapped: false },
    ],
    [
      'a total the adapter stopped counting at its cap (#17420)',
      { total: 1000, totalIsCapped: true } satisfies Partial<QueryResult>,
      { total: 1000, totalPages: 500, totalIsCapped: true },
    ],
  ])('GET /inventory reports %s', async (_label, adapterResult, expected) => {
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockResolvedValue({ rows: [], ...adapterResult }),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?pageSize=2' });

    expect(response.statusCode).toBe(200);
    expect(response.json() as Record<string, unknown>).toMatchObject(expected);

    await app.close();
  });

  it.each([
    ['/inventory?search=first&search=second', 'Query parameter "search"'],
    ['/inventory?search=%00', 'Query parameter "search"'],
    ['/inventory?filter.year=not-a-number', 'Query parameter "filter.year"'],
    ['/inventory?filter.category=%00', 'Query parameter "filter.category"'],
    ['/inventory?updatedSince=not-a-date', 'Query parameter "updatedSince"'],
  ])('GET %s returns 400 without querying the database', async (url, expectedMessage) => {
    const mockAdapter = createMockDbAdapter();
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url });

    expect(response.statusCode).toBe(400);
    expect((response.json() as { message: string }).message).toContain(expectedMessage);
    expect(mockAdapter.query).not.toHaveBeenCalled();

    await app.close();
  });

  it('GET /inventory?search= reaches the adapter as ILIKE conditions (#27612)', async () => {
    const mockAdapter = createMockDbAdapter();
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory?search=Hyundai',
    });

    expect(response.statusCode).toBe(200);
    expect(mockAdapter.query).toHaveBeenCalledWith(
      'Product',
      expect.arrayContaining([
        expect.objectContaining({ column: 'name', operator: 'ILIKE', value: 'Hyundai' }),
      ]),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.anything(),
    );

    await app.close();
  });

  it('GET /inventory?search= includes flattened feature values in search conditions (#30073)', async () => {
    const mockAdapter = createMockDbAdapter();
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: {
        ...testConfig,
        relations: {
          features: {
            table: 'ProductFeature',
            foreignKey: 'productId',
            referenceKey: 'id',
            fields: { value: 'value' },
            flatten: 'value',
          },
        },
      },
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?search=leather' });

    expect(response.statusCode).toBe(200);
    expect(mockAdapter.query).toHaveBeenCalledWith(
      'Product',
      expect.arrayContaining([
        expect.objectContaining({
          column: expect.stringContaining('FROM "public"."ProductFeature"'),
          operator: 'ILIKE',
          value: 'leather',
        }),
      ]),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.anything(),
    );
    await app.close();
  });

  it.each(['true', 'false'])(
    'GET /inventory honors a setup-generated boolean filter of %s',
    async (value) => {
      const suggestions = suggestFilterableColumns(
        ['waterproof', 'color', 'wattage'].map((name, index) => ({
          name,
          type: ['boolean', 'text', 'integer'][index]!,
          nullable: false,
          isPrimaryKey: false,
        })),
        [],
        ['waterproof', 'color', 'wattage'],
      );
      const rows = [true, false].map((waterproof) => ({
        id: String(waterproof),
        name: 'Widget',
        price: 9.99,
        waterproof,
        color: 'blue',
        wattage: 100,
      }));
      const mockAdapter = createMockDbAdapter({
        query: vi.fn().mockImplementation(async (_table: string, conditions: QueryCondition[]) => {
          const filter = conditions.find((condition) => condition.column === 'waterproof');
          const matches = filter
            ? rows.filter((row) => String(row.waterproof) === filter.value)
            : rows;
          return { rows: matches, total: matches.length };
        }),
      });
      const app = Fastify();
      registerInventoryRoutes(app, {
        dbAdapter: mockAdapter,
        resourceConfig: {
          ...testConfig,
          attributes: { waterproof: 'waterproof', color: 'color', wattage: 'wattage' },
          filterableColumns: Object.fromEntries(
            suggestions.map((suggestion) => [
              suggestion.filterName,
              { column: suggestion.columnName, type: suggestion.filterType },
            ]),
          ),
        },
      });

      try {
        const response = await app.inject({
          method: 'GET',
          url: `/inventory?filter.waterproof=${value}&filter.color=blue&filter.minWattage=50`,
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({
          total: 1,
          items: [{ attributes: { waterproof: value === 'true' } }],
        });
        expect(response.json()).not.toHaveProperty('ignoredFilters');
        expect(mockAdapter.query).toHaveBeenCalledWith(
          'Product',
          expect.arrayContaining([
            { column: 'waterproof', operator: '=', value },
            { column: 'color', operator: '=', value: 'blue' },
            { column: expect.stringContaining('wattage::text'), operator: '>=', value: 50 },
          ]),
          expect.anything(),
          expect.anything(),
          undefined,
          expect.anything(),
        );
      } finally {
        await app.close();
      }
    },
  );

  it('GET /inventory keeps an exact non-ASCII Active alias visible under ACTIVE and absent under DRAFT (#40409)', async () => {
    const dottedI = 'İLANDA';
    const config: InventoryResourceConfig = {
      ...testConfig,
      fields: { ...testConfig.fields, status: 'availability' },
      filterableColumns: {
        ...testConfig.filterableColumns,
        status: { column: 'availability', type: 'string' },
      },
      statusValues: { ACTIVE: [dottedI, 'ACTIVE'] },
      unknownStatusPolicy: 'DRAFT',
    };
    const rows = [
      {
        id: 'dotted',
        name: 'Dotted I listing',
        price: 10,
        availability: dottedI,
        updatedAt: '2026-01-01T00:00:00Z',
      },
      {
        id: 'ascii',
        name: 'Ascii listing',
        price: 10,
        availability: 'Active',
        updatedAt: '2026-01-01T00:00:00Z',
      },
    ];
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockImplementation(async (_table: string, conditions: QueryCondition[]) => {
        const statusCondition = conditions.find(
          (condition) =>
            condition.column === 'availability' &&
            (condition.operator === 'IN' || condition.operator === 'NOT IN'),
        );
        let matches = rows;
        if (statusCondition) {
          const folded = new Set(
            (statusCondition.value as string[]).map((value) => normalizeStatusValue(value)),
          );
          matches = rows.filter((row) => {
            const key = normalizeStatusValue(row.availability);
            return statusCondition.operator === 'IN' ? folded.has(key) : !folded.has(key);
          });
        }
        return { rows: matches, total: matches.length };
      }),
    });
    const app = Fastify();
    registerInventoryRoutes(app, { dbAdapter: mockAdapter, resourceConfig: config });

    const active = await app.inject({ method: 'GET', url: '/inventory?filter.status=ACTIVE' });
    expect(active.statusCode).toBe(200);
    expect(active.json().items.map((item: { externalId: string }) => item.externalId)).toEqual([
      'dotted',
      'ascii',
    ]);
    expect(active.json().items.every((item: { status: string }) => item.status === 'ACTIVE')).toBe(
      true,
    );
    expect(mockAdapter.query).toHaveBeenCalledWith(
      'Product',
      expect.arrayContaining([
        expect.objectContaining({
          column: 'availability',
          operator: 'IN',
          value: [dottedI, 'ACTIVE'],
        }),
      ]),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.anything(),
    );

    const draft = await app.inject({ method: 'GET', url: '/inventory?filter.status=DRAFT' });
    expect(draft.statusCode).toBe(200);
    expect(draft.json().items).toEqual([]);
    expect(mockAdapter.query).toHaveBeenCalledWith(
      'Product',
      expect.arrayContaining([
        expect.objectContaining({
          column: 'availability',
          operator: 'NOT IN',
          value: [dottedI, 'ACTIVE'],
        }),
      ]),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.anything(),
    );

    await app.close();
  });

  it('GET /inventory reports unsupported filters and still queries configured filters', async () => {
    const mockAdapter = createMockDbAdapter();
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory?filter.minYear=2020&filter.category=item',
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ ignoredFilters: ['minYear'] });
    expect(mockAdapter.query).toHaveBeenCalledWith(
      'Product',
      expect.arrayContaining([
        expect.objectContaining({ column: 'category', operator: '=', value: 'item' }),
      ]),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.anything(),
    );

    await app.close();
  });

  it.each([
    ['/inventory?filter.year=1.5', '22P02'],
    ['/inventory?filter.year=1e300', '22003'],
  ])('GET %s returns 400 when PostgreSQL rejects the numeric filter', async (url, code) => {
    const postgresError = Object.assign(new Error('invalid numeric input'), { code });
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockRejectedValue(postgresError),
    });
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      statusCode: 400,
      error: 'Bad Request',
      message: 'A filter value is invalid for its configured database column',
    });

    await app.close();
  });

  it.each([undefined, 'catalog'])(
    'passes baseFilter to list and item reads (schema %s)',
    async (schema) => {
      const dbAdapter = createMockDbAdapter();
      const app = Fastify();
      const resourceConfig = { ...testConfig, schema, baseFilter: 'published = true' };
      registerInventoryRoutes(app, { dbAdapter, resourceConfig });

      await app.inject({ method: 'GET', url: '/inventory' });
      await app.inject({ method: 'GET', url: '/inventory/1' });

      expect(vi.mocked(dbAdapter.query).mock.calls[0]?.[4]).toBe('published = true');
      expect(vi.mocked(dbAdapter.queryById).mock.calls[0]?.[3]).toBe('published = true');
      await app.close();
    },
  );

  it('GET /inventory does not hide unrelated database errors', async () => {
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockRejectedValue(new Error('connection lost')),
    });
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?filter.year=2026' });

    expect(response.statusCode).toBe(500);

    await app.close();
  });

  it('GET /inventory omits rows that violate the wire contract and keeps valid siblings', async () => {
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockResolvedValue({
        rows: [
          { id: '1', name: 'Widget', price: 9.99, updatedAt: '2026-01-01T00:00:00Z' },
          { id: '2', name: 'Gadget', price: 'TBD', updatedAt: '2026-01-02T00:00:00Z' },
          { id: '3', name: null, price: 19.99, updatedAt: '2026-01-03T00:00:00Z' },
        ],
        total: 3,
      }),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: { externalId: string }[];
      total: number;
      totalPages: number;
    };
    // #25791: withheld rows are never served, so they must not be counted
    // either — callers render `total` as the customer-facing match count and
    // as the "N listings available" badge. 3 rows in, 2 withheld, total 1.
    expect(body.total).toBe(1);
    expect(body.totalPages).toBe(1);
    expect(body.items).toEqual([expect.objectContaining({ externalId: '1', title: 'Widget' })]);

    await app.close();
  });

  it('GET /inventory back-fills the page when the newest rows all violate the wire contract (#25984)', async () => {
    // A customer search asks for 5 rows. The newest 5 rows in `updatedAt DESC`
    // order are all invalid, but the catalogue has plenty of valid listings
    // right behind them — the response must still come back with 5 items
    // instead of an empty page.
    const invalidRows = Array.from({ length: 5 }, (_, i) => ({
      id: String(i + 1),
      name: 'Bad Row',
      price: 'TBD',
      updatedAt: `2026-01-0${i + 1}T00:00:00Z`,
    }));
    const validRows = Array.from({ length: 5 }, (_, i) => ({
      id: String(i + 6),
      name: `Good Row ${i + 6}`,
      price: 9.99,
      updatedAt: `2026-01-1${i}T00:00:00Z`,
    }));
    const rawRows = [...invalidRows, ...validRows];
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const rows = rawRows.slice(pagination.rawOffset, pagination.rawOffset + pagination.pageSize);
      return Promise.resolve({ rows, total: rawRows.length });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?pageSize=5' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: { externalId: string }[];
      total: number;
      page: number;
      pageSize: number;
    };
    expect(body.items).toHaveLength(5);
    expect(body.items.map((item) => item.externalId)).toEqual(['6', '7', '8', '9', '10']);
    expect(body.page).toBe(1);
    expect(body.pageSize).toBe(5);
    // First page (5 invalid) + backfill page (5 valid) both examined: 10 rows
    // examined, 5 servable — matches the #25791 accounting extended over the
    // backfill.
    expect(body.total).toBe(5);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ rawOffset: 5, pageSize: 100 }),
      expect.anything(),
      undefined,
      expect.anything(),
    );

    await app.close();
  });

  it.each([
    { unpriced: 30, pageSize: 5 },
    { unpriced: 5, pageSize: 1 },
    { unpriced: 400, pageSize: 1 },
  ])(
    'GET /inventory skips $unpriced newest unpriced listings at pageSize $pageSize and pages on without repeats or gaps (#45125)',
    async ({ unpriced, pageSize }) => {
      // Scattered unpriced rows behind the newest run keep later page
      // boundaries off multiples of pageSize and inside a refill batch.
      const totalRawRows = unpriced + 130;
      const rawRows = Array.from({ length: totalRawRows }, (_, i) => ({
        id: String(totalRawRows - i),
        name: 'Product',
        price: i < unpriced || i % 7 === 0 ? null : 9.99,
        updatedAt: '2026-01-01T00:00:00Z',
      }));
      const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
        const rows = rawRows.slice(
          pagination.rawOffset,
          pagination.rawOffset + pagination.pageSize,
        );
        return Promise.resolve({ rows, total: totalRawRows });
      });
      const app = Fastify();
      registerInventoryRoutes(app, {
        dbAdapter: createMockDbAdapter({ query }),
        resourceConfig: testConfig,
      });
      const sellableIds = rawRows.filter((row) => row.price !== null).map((row) => row.id);

      const pages: string[][] = [];
      let totalPages = 1;
      for (let page = 1; page <= totalPages; page++) {
        const response = await app.inject({
          method: 'GET',
          url: `/inventory?page=${page}&pageSize=${pageSize}`,
        });
        expect(response.statusCode).toBe(200);
        const body = response.json() as {
          items: { externalId: string }[];
          totalPages: number;
        };
        pages.push(body.items.map((item) => item.externalId));
        totalPages = body.totalPages;
      }

      expect(pages[0]).toEqual(sellableIds.slice(0, pageSize));
      expect(pages.flat()).toEqual(sellableIds);
      await app.close();
    },
  );

  it('GET /inventory does not repeat rows across pages when a mid-page row fails validation (#26344)', async () => {
    // Reproduces the exact failing sequence from the issue: pageSize 20, 100
    // matching rows, three rows in the middle of page 1 (ids 3, 7 and 11) fail
    // the wire contract. The #25984 backfill correctly fills page 1 up to 20
    // items by borrowing raw rows 21-23 — but page 2 must resume after those
    // borrowed rows instead of re-fetching the same raw window and serving
    // rows 21-23 again.
    const totalRawRows = 100;
    const invalidRawIds = new Set(['3', '7', '11']);
    const rawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = String(i + 1);
      return invalidRawIds.has(id)
        ? { id, name: 'Bad Row', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' }
        : { id, name: `Good Row ${id}`, price: 9.99, updatedAt: '2026-01-01T00:00:00Z' };
    });
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      return Promise.resolve({
        rows: rawRows.slice(offset, offset + pagination.pageSize),
        total: totalRawRows,
      });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const page1Response = await app.inject({ method: 'GET', url: '/inventory?page=1&pageSize=20' });
    const page2Response = await app.inject({ method: 'GET', url: '/inventory?page=2&pageSize=20' });
    // A retry of page 2 before any later page must not fall back to the naive
    // offset just because serving page 2 overwrote a single per-shape cursor
    // (#26519).
    const page2RepeatResponse = await app.inject({
      method: 'GET',
      url: '/inventory?page=2&pageSize=20',
    });
    const page3Response = await app.inject({ method: 'GET', url: '/inventory?page=3&pageSize=20' });
    // Back-navigation after page 3 must still resume from page 1's boundary,
    // not the naive offset that would re-serve the rows page 1 borrowed.
    const page2AfterPage3Response = await app.inject({
      method: 'GET',
      url: '/inventory?page=2&pageSize=20',
    });

    expect(page1Response.statusCode).toBe(200);
    expect(page2Response.statusCode).toBe(200);
    expect(page2RepeatResponse.statusCode).toBe(200);
    expect(page3Response.statusCode).toBe(200);
    expect(page2AfterPage3Response.statusCode).toBe(200);

    const itemIds = (payload: string) =>
      (JSON.parse(payload) as { items: { externalId: string }[] }).items.map(
        (item) => item.externalId,
      );
    const page1Ids = itemIds(page1Response.payload);
    const page2Ids = itemIds(page2Response.payload);
    const page2RepeatIds = itemIds(page2RepeatResponse.payload);
    const page3Ids = itemIds(page3Response.payload);
    const page2AfterPage3Ids = itemIds(page2AfterPage3Response.payload);

    expect(page1Ids).toHaveLength(20);
    expect(page2Ids).toHaveLength(20);
    expect(page3Ids).toHaveLength(20);

    // The union of consecutive pages' item ids must contain no duplicates.
    const overlap = page1Ids.filter((id) => page2Ids.includes(id));
    expect(overlap).toEqual([]);
    expect(new Set([...page1Ids, ...page2Ids]).size).toBe(page1Ids.length + page2Ids.length);
    expect(page2Ids.filter((id) => page3Ids.includes(id))).toEqual([]);
    expect(page1Ids.filter((id) => page3Ids.includes(id))).toEqual([]);

    expect(page2RepeatIds).toEqual(page2Ids);
    expect(page2AfterPage3Ids).toEqual(page2Ids);

    await app.close();
  });

  it('GET /inventory clears obsolete backfill boundaries after repaired rows make the first page clean', async () => {
    const rawRows = Array.from({ length: 12 }, (_, i) => ({
      id: String(12 - i),
      name: 'Product',
      price: i < 2 ? null : 10,
    }));
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => ({
      rows: rawRows.slice(pagination.rawOffset, pagination.rawOffset + pagination.pageSize),
      total: rawRows.length,
    }));
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({ query }),
      resourceConfig: testConfig,
    });
    const readPage = async (page: number) => {
      const response = await app.inject({
        method: 'GET',
        url: `/inventory?page=${page}&pageSize=5`,
      });
      expect(response.statusCode).toBe(200);
      const body = response.json();
      return { ids: body.items.map((item: { externalId: string }) => item.externalId), ...body };
    };

    try {
      expect(await readPage(1)).toMatchObject({ ids: ['10', '9', '8', '7', '6'], total: 10 });
      expect(await readPage(2)).toMatchObject({ ids: ['5', '4', '3', '2', '1'], total: 10 });
      rawRows[0]!.price = 10;
      rawRows[1]!.price = 10;
      for (let refresh = 0; refresh < 2; refresh++) {
        expect(await readPage(1)).toMatchObject({ ids: ['12', '11', '10', '9', '8'], total: 12 });
        expect(await readPage(2)).toMatchObject({
          ids: ['7', '6', '5', '4', '3'],
          total: 12,
          totalPages: 3,
        });
      }
    } finally {
      await app.close();
    }
  });

  it.each([1, 2])(
    'GET /inventory invalidates later boundaries only for the changed shape after repairing %i rows',
    async (repairedCount) => {
      const makeRows = () =>
        Array.from({ length: 30 }, (_, i) => ({
          id: String(30 - i),
          name: 'Product',
          price: i < 2 ? null : 10,
        }));
      const primaryRows = makeRows();
      const otherRows = makeRows();
      const query = vi
        .fn()
        .mockImplementation((_table, conditions: QueryCondition[], pagination) => {
          const category = conditions.find((condition) => condition.column === 'category')?.value;
          const rows = category === 'primary' ? primaryRows : otherRows;
          return {
            rows: rows.slice(pagination.rawOffset, pagination.rawOffset + pagination.pageSize),
            total: rows.length,
          };
        });
      const app = Fastify();
      registerInventoryRoutes(app, {
        dbAdapter: createMockDbAdapter({ query }),
        resourceConfig: testConfig,
      });
      const readPage = async (shape: string, page: number) => {
        const response = await app.inject({
          method: 'GET',
          url: `/inventory?filter.category=${shape}&page=${page}&pageSize=5`,
        });
        expect(response.statusCode).toBe(200);
        return response.json();
      };

      try {
        for (const shape of ['primary', 'other']) {
          await readPage(shape, 1);
          await readPage(shape, 2);
          await readPage(shape, 3);
        }
        const unchangedPage3 = await readPage('primary', 3);
        await readPage('primary', 1);
        expect(await readPage('primary', 3)).toEqual(unchangedPage3);

        for (const row of primaryRows.slice(0, repairedCount)) row.price = 10;
        expect((await readPage('primary', 1)).total).toBe(28 + repairedCount);
        // Page 2 has not been refreshed: page 3 must discard its old scan's
        // boundary and fall back to its ordinary raw window, not offset 12.
        const page3 = await readPage('primary', 3);
        expect(page3.items.map((item: { externalId: string }) => item.externalId)).toEqual([
          '20',
          '19',
          '18',
          '17',
          '16',
        ]);
        expect(page3.total).toBe(30);
        expect(await readPage('other', 3)).toEqual(unchangedPage3);
      } finally {
        await app.close();
      }
    },
  );

  it('GET /inventory does not cache a backfill cursor for a page that never backfilled, so unrelated search traffic cannot evict a genuine one (#26696)', async () => {
    // Primary shape: pageSize 20, three invalid raw rows (3, 7, 11) inside
    // page 1's raw window force a genuine backfill that borrows rows 21-23 —
    // rawOffset 23, not the naive 20 — exactly like the #26344 scenario above.
    const totalRawRows = 100;
    const invalidRawIds = new Set(['3', '7', '11']);
    const primaryRawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = String(i + 1);
      return invalidRawIds.has(id)
        ? { id, name: 'Bad Row', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' }
        : { id, name: `Good Row ${id}`, price: 9.99, updatedAt: '2026-01-01T00:00:00Z' };
    });

    const query = vi.fn().mockImplementation((_table, conditions: QueryCondition[], pagination) => {
      const category = conditions.find((condition) => condition.column === 'category')?.value;
      if (category === 'primary') {
        const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
        return Promise.resolve({
          rows: primaryRawRows.slice(offset, offset + pagination.pageSize),
          total: totalRawRows,
        });
      }
      // Noise shape: a clean, entirely-valid full page that never backfills —
      // per the fix, this must never occupy a `backfillCursors` slot.
      return Promise.resolve({
        rows: Array.from({ length: pagination.pageSize }, (_, i) => ({
          id: `${String(category)}-${i}`,
          name: 'Clean Row',
          price: 9.99,
          updatedAt: '2026-01-01T00:00:00Z',
        })),
        total: 1000,
      });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const itemIds = (payload: string) =>
      (JSON.parse(payload) as { items: { externalId: string }[] }).items.map(
        (item) => item.externalId,
      );

    const page1Response = await app.inject({
      method: 'GET',
      url: '/inventory?filter.category=primary&page=1&pageSize=20',
    });
    const page1Ids = itemIds(page1Response.payload);
    expect(page1Ids).toHaveLength(20);

    // 250 unrelated, non-backfilling full-page requests — comfortably past
    // the 200-entry cap. Before #26696's fix, each of these occupied a
    // `backfillCursors` slot as a no-op entry and would have evicted the
    // primary shape's genuine cursor long before this loop finishes.
    for (let i = 0; i < 250; i++) {
      const noiseResponse = await app.inject({
        method: 'GET',
        url: `/inventory?filter.category=noise-${i}&page=1&pageSize=20`,
      });
      expect(noiseResponse.statusCode).toBe(200);
    }

    const page2Response = await app.inject({
      method: 'GET',
      url: '/inventory?filter.category=primary&page=2&pageSize=20',
    });
    const page2Ids = itemIds(page2Response.payload);

    expect(page2Ids).toHaveLength(20);
    // If the primary shape's genuine cursor had been evicted by the noise
    // traffic, page 2 would fall back to the naive offset (20) and re-serve
    // the raw rows (21-23) that page 1's backfill already borrowed.
    expect(page1Ids.filter((id) => page2Ids.includes(id))).toEqual([]);

    await app.close();
  });

  it('GET /inventory does not re-serve a short page when the backfill budget is exhausted (#27419)', async () => {
    // 440 listings, newest 402 fail the wire contract. Customer search uses
    // pageSize 5, so the backfill budget is 405 raw rows — enough to reach
    // listings 38-36 but not to fill the page. That short non-exhausted
    // page must still cache a cursor; otherwise page 2 falls back to the
    // naive offset and re-serves 38-36.
    const totalRawRows = 440;
    const pageSize = 5;
    const invalidCount = 402;
    const firstValidId = totalRawRows - invalidCount;
    const rawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = totalRawRows - i;
      return id > firstValidId
        ? { id: String(id), name: 'Bad Row', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' }
        : {
            id: String(id),
            name: `Good Row ${id}`,
            price: 9.99,
            updatedAt: '2026-01-01T00:00:00Z',
          };
    });
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      return Promise.resolve({
        rows: rawRows.slice(offset, offset + pagination.pageSize),
        total: totalRawRows,
      });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const itemIds = (payload: string) =>
      (JSON.parse(payload) as { items: { externalId: string }[] }).items.map(
        (item) => item.externalId,
      );

    const page1Response = await app.inject({
      method: 'GET',
      url: `/inventory?page=1&pageSize=${pageSize}`,
    });
    const page2Response = await app.inject({
      method: 'GET',
      url: `/inventory?page=2&pageSize=${pageSize}`,
    });

    expect(page1Response.statusCode).toBe(200);
    expect(page2Response.statusCode).toBe(200);

    const page1Ids = itemIds(page1Response.payload);
    const page2Ids = itemIds(page2Response.payload);

    expect(page1Ids).toEqual(['38', '37', '36']);
    expect(page2Ids).toEqual(['35', '34', '33', '32', '31']);
    expect(page1Ids.filter((id) => page2Ids.includes(id))).toEqual([]);

    await app.close();
  });

  it('GET /inventory keeps subtracting withheld rows from total on later pages (#26695)', async () => {
    // 60 raw listings, newest-first. Ids 45-60 fail the wire contract (the
    // #25984 "bad import at the top of updated_at DESC" case). Page 1
    // back-fills past them and correctly advertises 44/9; later pages must
    // keep that servable total instead of snapping back to the raw SQL 60/12.
    // A caller that walks the advertised totalPages would otherwise re-serve
    // already-returned items once the short last real page has no cursor.
    const totalRawRows = 60;
    const pageSize = 5;
    const servableTotal = 44;
    const rawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = totalRawRows - i;
      return id >= 45
        ? { id: String(id), name: 'Bad Row', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' }
        : {
            id: String(id),
            name: `Good Row ${id}`,
            price: 9.99,
            updatedAt: '2026-01-01T00:00:00Z',
          };
    });
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      return Promise.resolve({
        rows: rawRows.slice(offset, offset + pagination.pageSize),
        total: totalRawRows,
      });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const servedIds: string[] = [];
    let page = 1;
    let advertisedPages = 1;
    do {
      const response = await app.inject({
        method: 'GET',
        url: `/inventory?page=${page}&pageSize=${pageSize}`,
      });
      expect(response.statusCode).toBe(200);
      const body = response.json() as {
        items: { externalId: string }[];
        total: number;
        totalPages: number;
      };
      expect(body.total).toBe(servableTotal);
      expect(body.totalPages).toBe(Math.ceil(servableTotal / pageSize));
      servedIds.push(...body.items.map((item) => item.externalId));
      advertisedPages = body.totalPages;
      page += 1;
    } while (page <= advertisedPages);

    expect(servedIds).toHaveLength(servableTotal);
    expect(new Set(servedIds).size).toBe(servableTotal);
    expect(servedIds).toEqual(
      Array.from({ length: servableTotal }, (_, i) => String(servableTotal - i)),
    );

    await app.close();
  });

  it('GET /inventory keeps a capped backfill from advertising fewer pages than it just served (page 48–50)', async () => {
    // 1,200 rows, ID desc, NULL prices on 161–240. Page 48 is a full valid
    // window under the 1,000-row COUNT cap; page 49 backfills and must still
    // advertise page 50 (140–121) rather than snapping totalPages below 49.
    const totalRawRows = 1200;
    const pageSize = 20;
    const rawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = totalRawRows - i;
      return id >= 161 && id <= 240
        ? { id: String(id), name: 'Bad Row', price: null, updatedAt: '2026-01-01T00:00:00Z' }
        : {
            id: String(id),
            name: `Good Row ${id}`,
            price: 9.99,
            updatedAt: '2026-01-01T00:00:00Z',
          };
    });
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      const countLimit = Math.max(1000, offset + pagination.pageSize + 1);
      const counted = Math.min(totalRawRows, countLimit);
      return Promise.resolve({
        rows: rawRows.slice(offset, offset + pagination.pageSize),
        total: pagination.skipCount ? 0 : counted,
        totalIsCapped: pagination.skipCount ? false : counted >= countLimit,
      });
    });
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({ query }),
      resourceConfig: testConfig,
    });
    const ids = (body: { items: { externalId: string }[] }) =>
      body.items.map((item) => item.externalId);
    const desc = (from: number, to: number) =>
      Array.from({ length: from - to + 1 }, (_, i) => String(from - i));
    const getPage = (page: number) =>
      app.inject({ method: 'GET', url: `/inventory?page=${page}&pageSize=${pageSize}` });

    const body48 = (await getPage(48)).json() as {
      items: { externalId: string }[];
      totalPages: number;
      totalIsCapped: boolean;
    };
    expect(ids(body48)).toEqual(desc(260, 241));
    expect(body48.totalPages).toBe(50);
    expect(body48.totalIsCapped).toBe(true);

    const body49 = (await getPage(49)).json() as {
      items: { externalId: string }[];
      totalPages: number;
      totalIsCapped: boolean;
    };
    expect(ids(body49)).toEqual(desc(160, 141));
    expect(body49.items).toHaveLength(pageSize);
    expect(body49.totalIsCapped).toBe(true);
    expect(body49.totalPages).toBeGreaterThanOrEqual(50);

    const body50 = (await getPage(50)).json() as {
      items: { externalId: string }[];
      totalPages: number;
    };
    expect(ids(body50)).toEqual(desc(140, 121));
    expect(body50.items).toHaveLength(pageSize);
    expect(body50.totalPages).toBeGreaterThanOrEqual(50);
    await app.close();
  });

  it('GET /inventory closes the pager at the last reachable page and reports the browse window (#42797)', async () => {
    const pageSize = 20;
    const buildApp = (totalRows: number) => {
      const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
        const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
        const countLimit = Math.max(1000, offset + pagination.pageSize + 1);
        const counted = Math.min(totalRows, countLimit);
        const count = Math.max(0, Math.min(pagination.pageSize, totalRows - offset));
        return Promise.resolve({
          rows: Array.from({ length: count }, (_, i) => ({
            id: String(offset + i + 1),
            name: `Row ${offset + i + 1}`,
            price: 9.99,
            updatedAt: '2026-01-01T00:00:00Z',
          })),
          total: pagination.skipCount ? 0 : counted,
          totalIsCapped: pagination.skipCount
            ? false
            : counted >= countLimit && counted < totalRows,
        });
      });
      const app = Fastify();
      registerInventoryRoutes(app, {
        dbAdapter: createMockDbAdapter({ query }),
        resourceConfig: testConfig,
      });
      return app;
    };
    type PageBody = {
      items: unknown[];
      total: number;
      totalIsCapped: boolean;
      totalPages: number;
      listingWindowLimit?: number;
    };
    const getPage = async (app: ReturnType<typeof Fastify>, page: number) => {
      const response = await app.inject({
        method: 'GET',
        url: `/inventory?page=${page}&pageSize=${pageSize}`,
      });
      return { status: response.statusCode, body: response.json() as PageBody };
    };

    // More matches than the browse window: page 5001 (offset 100,000) is the
    // last the bounded offset allows, so it must not advertise page 5002.
    const large = buildApp(100_105);
    const preceding = await getPage(large, 5000);
    expect(preceding.status).toBe(200);
    expect(preceding.body.totalPages).toBeGreaterThanOrEqual(5001);
    expect(preceding.body.listingWindowLimit).toBeUndefined();

    const last = await getPage(large, 5001);
    expect(last.status).toBe(200);
    expect(last.body.items).toHaveLength(pageSize);
    expect(last.body.totalPages).toBe(5001);
    expect(last.body.listingWindowLimit).toBe(100_020);
    expect(last.body.total).toBeGreaterThan(100_020);
    await large.close();

    // Catalogue ends exactly at the window: exhausted, not truncated.
    const exact = buildApp(100_020);
    const exhausted = await getPage(exact, 5001);
    expect(exhausted.status).toBe(200);
    expect(exhausted.body.items).toHaveLength(pageSize);
    expect(exhausted.body.totalPages).toBe(5001);
    expect(exhausted.body.totalIsCapped).toBe(false);
    expect(exhausted.body.listingWindowLimit).toBeUndefined();
    await exact.close();
  });

  it('GET /inventory does not serve an empty page mid-result-set when a withheld run exceeds the backfill budget (#28743)', async () => {
    // 430 listings, newest-first. Raw offsets 5-409 (405 rows, ids 425-21) fail
    // the wire contract — a run as big as the pageSize + MAX_BACKFILL_FETCHES *
    // 100 == 405 row budget at pageSize 5, so one page's backfill cannot
    // reach a single valid row. Before the fix, that page cached no cursor,
    // so it came back empty even though 20 more sellable listings (ids 20-1)
    // sit past it, and the next page re-scanned the same withheld run from
    // the naive offset.
    const totalRawRows = 430;
    const pageSize = 5;
    const rawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = totalRawRows - i;
      return i >= 5 && i <= 409
        ? { id: String(id), name: 'Bad Row', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' }
        : {
            id: String(id),
            name: `Good Row ${id}`,
            price: 9.99,
            updatedAt: '2026-01-01T00:00:00Z',
          };
    });
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      return Promise.resolve({
        rows: rawRows.slice(offset, offset + pagination.pageSize),
        total: totalRawRows,
      });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const itemIds = (payload: string) =>
      (JSON.parse(payload) as { items: { externalId: string }[] }).items.map(
        (item) => item.externalId,
      );

    // Walk a fixed range of pages (rather than stopping once `page` exceeds
    // the advertised `totalPages`): the empty page 2 below legitimately
    // consumes a page slot without any items in it, so `totalPages` cannot
    // fully "catch up" mid-scan — that's a documented, accepted side effect
    // of `total`/`totalPages` being a lower-bound estimate, same as an
    // adapter's capped count. What must not happen is losing the cursor:
    // every sellable id must still be reachable, without duplicates, by
    // continuing to walk pages, and one page past the genuinely exhausted
    // scan must come back empty and stay that way.
    const responses = [];
    for (let page = 1; page <= 7; page++) {
      const response = await app.inject({
        method: 'GET',
        url: `/inventory?page=${page}&pageSize=${pageSize}`,
      });
      expect(response.statusCode).toBe(200);
      responses.push(response);
    }

    expect(responses.map((r) => itemIds(r.payload))).toEqual([
      ['430', '429', '428', '427', '426'],
      [],
      ['20', '19', '18', '17', '16'],
      ['15', '14', '13', '12', '11'],
      ['10', '9', '8', '7', '6'],
      ['5', '4', '3', '2', '1'],
      [],
    ]);

    const servedIds = responses.flatMap((r) => itemIds(r.payload));
    expect(servedIds).toHaveLength(25);
    expect(new Set(servedIds).size).toBe(25);

    // The last (exhausted) page must not advertise more pages than exist.
    const lastBody = responses[6]!.json() as { total: number; totalPages: number };
    expect(lastBody.total).toBe(25);
    expect(lastBody.totalPages).toBe(5);

    await app.close();
  });

  it('GET /inventory does not re-serve rows or advertise extra pages once the scan is exhausted (#28743)', async () => {
    // 50 listings, newest-first, with 10 scattered rows withheld (ids 49, 44,
    // 39, 34, 29, 24, 19, 14, 9, 4 — every fifth row from the top) — 40
    // sellable. Before the fix, the exhausted page that closed out the scan
    // cached no cursor, so a caller requesting one page past it fell back to
    // the naive offset, re-served already-delivered rows, and made `total`
    // climb back up.
    const totalRawRows = 50;
    const pageSize = 5;
    const withheldIds = new Set(['49', '44', '39', '34', '29', '24', '19', '14', '9', '4']);
    const rawRows = Array.from({ length: totalRawRows }, (_, i) => {
      const id = String(totalRawRows - i);
      return withheldIds.has(id)
        ? { id, name: 'Bad Row', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' }
        : { id, name: `Good Row ${id}`, price: 9.99, updatedAt: '2026-01-01T00:00:00Z' };
    });
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) => {
      const offset = pagination.rawOffset ?? (pagination.page - 1) * pagination.pageSize;
      return Promise.resolve({
        rows: rawRows.slice(offset, offset + pagination.pageSize),
        total: totalRawRows,
      });
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const itemIds = (payload: string) =>
      (JSON.parse(payload) as { items: { externalId: string }[] }).items.map(
        (item) => item.externalId,
      );

    const responses = [];
    for (let page = 1; page <= 8; page++) {
      const response = await app.inject({
        method: 'GET',
        url: `/inventory?page=${page}&pageSize=${pageSize}`,
      });
      expect(response.statusCode).toBe(200);
      responses.push(response);
    }

    const servedIds = responses.flatMap((r) => itemIds(r.payload));
    expect(servedIds).toHaveLength(40);
    expect(new Set(servedIds).size).toBe(40);

    const lastBody = responses[7]!.json() as { total: number; totalPages: number };
    expect(lastBody.total).toBe(40);
    expect(lastBody.totalPages).toBe(8);

    // One page past the last real page must come back empty, not with
    // duplicates, and must not let `total`/`totalPages` climb back up now
    // that the scan is confirmed exhausted.
    const pastEndResponse = await app.inject({
      method: 'GET',
      url: `/inventory?page=${lastBody.totalPages + 1}&pageSize=${pageSize}`,
    });
    expect(pastEndResponse.statusCode).toBe(200);
    const pastEndBody = pastEndResponse.json() as {
      items: { externalId: string }[];
      total: number;
      totalPages: number;
    };
    expect(pastEndBody.items).toEqual([]);
    expect(pastEndBody.total).toBe(40);
    expect(pastEndBody.totalPages).toBe(8);

    await app.close();
  });

  it('GET /inventory does not loop past a genuinely exhausted result set', async () => {
    // The raw page comes back shorter than requested — the catalogue itself
    // ran out, which must return a short page rather than triggering a
    // backfill fetch.
    const query = vi.fn().mockResolvedValue({
      rows: [
        { id: '1', name: 'Widget', price: 9.99, updatedAt: '2026-01-01T00:00:00Z' },
        { id: '2', name: 'Gadget', price: 'TBD', updatedAt: '2026-01-02T00:00:00Z' },
      ],
      total: 2,
    });
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?pageSize=5' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { items: { externalId: string }[]; total: number };
    expect(body.items).toEqual([expect.objectContaining({ externalId: '1' })]);
    expect(body.total).toBe(1);
    // Only the single fetch — a short raw batch already proves exhaustion, so
    // no backfill fetch is issued.
    expect(query).toHaveBeenCalledTimes(1);

    await app.close();
  });

  it('GET /inventory bounds the backfill loop instead of fetching indefinitely', async () => {
    // Every page the adapter can serve is a full, entirely-invalid page — the
    // loop must give up after a bounded number of extra fetches rather than
    // walking the whole table.
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) =>
      Promise.resolve({
        rows: Array.from({ length: pagination.pageSize }, (_, i) => ({
          id: `bad-${i}`,
          name: 'Bad Row',
          price: 'TBD',
          updatedAt: '2026-01-01T00:00:00Z',
        })),
        total: 1000,
      }),
    );
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?pageSize=5' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as { items: unknown[] };
    expect(body.items).toEqual([]);
    // 1 initial fetch + MAX_BACKFILL_FETCHES (4) extra fetches, never more,
    // each resuming where the one before it stopped.
    expect(query.mock.calls.map((call) => [call[2].rawOffset, call[2].pageSize])).toEqual([
      [0, 5],
      [5, 100],
      [105, 100],
      [205, 100],
      [305, 100],
    ]);

    await app.close();
  });

  it('GET /inventory only counts once across a backfill, skipping the count on every extra fetch (#27787)', async () => {
    // Same bounded-backfill shape as above (every page is full and entirely
    // invalid), but this test pins the count-dedup contract itself: `total`/
    // `totalIsCapped` are only ever needed from the first fetch, so every
    // fetch after it must ask the adapter to skip its bounded COUNT query —
    // otherwise the adapter runs (and discards) that count up to
    // MAX_BACKFILL_FETCHES extra times per request (#17420 residual).
    const query = vi.fn().mockImplementation((_table, _conditions, pagination) =>
      Promise.resolve({
        rows: Array.from({ length: pagination.pageSize }, (_, i) => ({
          id: `bad-${i}`,
          name: 'Bad Row',
          price: 'TBD',
          updatedAt: '2026-01-01T00:00:00Z',
        })),
        total: 1000,
      }),
    );
    const mockAdapter = createMockDbAdapter({ query });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory?pageSize=5' });

    expect(response.statusCode).toBe(200);
    expect(query).toHaveBeenCalledTimes(5);

    const pageOptionsPerCall = query.mock.calls.map((call) => call[2] as { skipCount?: boolean });
    // Exactly one call — the first, whose `total`/`totalIsCapped` are the
    // ones actually served to the caller — is allowed to run the count.
    const countingCalls = pageOptionsPerCall.filter((options) => options.skipCount !== true);
    expect(countingCalls).toHaveLength(1);
    expect(pageOptionsPerCall[0]?.skipCount).not.toBe(true);
    // Every backfill fetch after the first must opt out of the count.
    expect(pageOptionsPerCall.slice(1).every((options) => options.skipCount === true)).toBe(true);

    await app.close();
  });

  it('GET /inventory reports total 0 when every row on the page violates the wire contract', async () => {
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockResolvedValue({
        rows: [
          { id: '1', name: 'Widget', price: 'TBD', updatedAt: '2026-01-01T00:00:00Z' },
          { id: '2', name: 'Gadget', price: 'TBD', updatedAt: '2026-01-02T00:00:00Z' },
        ],
        total: 2,
      }),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({ method: 'GET', url: '/inventory' });

    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      items: unknown[];
      total: number;
      totalPages: number;
    };
    expect(body.items).toEqual([]);
    expect(body.total).toBe(0);
    expect(body.totalPages).toBe(0);

    await app.close();
  });

  it('GET /inventory/:id returns 404 when the mapped item violates the wire contract', async () => {
    const mockAdapter = createMockDbAdapter({
      queryById: vi.fn().mockResolvedValue({
        id: '42',
        name: 'Test Item',
        price: 'TBD',
        updatedAt: '2026-02-01T00:00:00Z',
      }),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory/42',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: expect.stringContaining('price'),
    });

    await app.close();
  });

  it('GET /inventory/:id returns 404 for missing item', async () => {
    const mockAdapter = createMockDbAdapter({
      queryById: vi.fn().mockResolvedValue(null),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory/999',
    });

    expect(response.statusCode).toBe(404);
    const body = JSON.parse(response.payload) as { error: string };
    expect(body.error).toBe('Item not found');

    await app.close();
  });

  it('GET /inventory/:id returns 404 without querying when the id contains a NUL byte', async () => {
    const mockAdapter = createMockDbAdapter();
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory/AB%0012',
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Item not found' });
    expect(mockAdapter.queryById).not.toHaveBeenCalled();

    await app.close();
  });

  it.each([
    ['/inventory/not-a-number', '22P02'],
    ['/inventory/99999999999', '22003'],
  ])('GET %s returns 404 when PostgreSQL rejects the ID value', async (url, code) => {
    const postgresError = Object.assign(new Error('invalid input value for integer'), { code });
    const mockAdapter = createMockDbAdapter({
      queryById: vi.fn().mockRejectedValue(postgresError),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ error: 'Item not found' });

    await app.close();
  });

  it('GET /inventory/:id does not hide unrelated database errors', async () => {
    const mockAdapter = createMockDbAdapter({
      queryById: vi.fn().mockRejectedValue(new Error('connection lost')),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory/42',
    });

    expect(response.statusCode).toBe(500);

    await app.close();
  });

  it('GET /inventory/:id returns item when found', async () => {
    const mockAdapter = createMockDbAdapter({
      queryById: vi.fn().mockResolvedValue({
        id: '42',
        name: 'Test Item',
        price: 99.99,
        updatedAt: '2026-02-01T00:00:00Z',
      }),
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: testConfig,
    });

    const response = await app.inject({
      method: 'GET',
      url: '/inventory/42',
    });

    expect(response.statusCode).toBe(200);
    const body = JSON.parse(response.payload) as { externalId: string; title: string };
    expect(body.externalId).toBe('42');
    expect(body.title).toBe('Test Item');

    await app.close();
  });

  it('unwraps a quoted ID column when loading relations for list and item routes', async () => {
    const quotedConfig: InventoryResourceConfig = {
      ...testConfig,
      idColumn: '"externalId"',
      fields: { ...testConfig.fields, externalId: '"externalId"' },
      relations: {
        images: {
          table: 'Image',
          foreignKey: '"productId"',
          referenceKey: '"externalId"',
          fields: { url: 'url' },
          imageUrlField: 'url',
          orderBy: { column: 'position', direction: 'asc' },
        },
      },
    };
    const queryRelation = vi.fn().mockResolvedValue(new Map());
    const row = {
      externalId: 'quoted-42',
      name: 'Test Item',
      price: 99.99,
      updatedAt: '2026-02-01T00:00:00Z',
    };
    const mockAdapter = createMockDbAdapter({
      query: vi.fn().mockResolvedValue({ rows: [row], total: 1 }),
      queryById: vi.fn().mockResolvedValue(row),
      queryRelation,
    });

    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: mockAdapter,
      resourceConfig: quotedConfig,
    });

    expect((await app.inject({ method: 'GET', url: '/inventory' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/inventory/quoted-42' })).statusCode).toBe(200);
    expect(queryRelation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        parentIds: ['quoted-42'],
        orderBy: { column: 'position', direction: 'asc' },
      }),
    );
    expect(queryRelation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        parentIds: ['quoted-42'],
        orderBy: { column: 'position', direction: 'asc' },
      }),
    );

    await app.close();
  });

  it('loads and maps relations using their configured parent reference columns', async () => {
    const relationConfig: InventoryResourceConfig = {
      ...testConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'productSlug',
          referenceKey: '"slug"',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const row = {
      id: '42',
      slug: 'test-item',
      name: 'Test Item',
      price: 99.99,
      updatedAt: '2026-02-01T00:00:00Z',
    };
    const queryRelation = vi
      .fn()
      .mockResolvedValue(new Map([['test-item', [{ url: 'https://example.com/image.jpg' }]]]));
    const query = vi.fn().mockResolvedValue({ rows: [row], total: 1 });
    const queryById = vi.fn().mockResolvedValue(row);
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({ query, queryById, queryRelation }),
      resourceConfig: relationConfig,
    });

    const listResponse = await app.inject({ method: 'GET', url: '/inventory' });
    const itemResponse = await app.inject({ method: 'GET', url: '/inventory/42' });

    expect(query).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.arrayContaining(['"slug"']),
    );
    expect(queryById).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      undefined,
      expect.arrayContaining(['"slug"']),
    );
    expect(queryRelation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ parentIds: ['test-item'] }),
    );
    expect(queryRelation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ parentIds: ['test-item'] }),
    );
    expect(listResponse.json().items[0].images).toEqual(['https://example.com/image.jpg']);
    expect(itemResponse.json().images).toEqual(['https://example.com/image.jpg']);

    await app.close();
  });

  // #40616: text keys differing only by a trailing space are two parents.
  it('keeps photos and attributes of "SKU" and "SKU " apart on one page (#40616)', async () => {
    const rows = ['SKU', 'SKU '].map((sku, index) => ({
      id: String(index + 1),
      sku,
      name: 'Item',
      price: 10,
    }));
    // The real adapter over a stub driver that matches `text` keys exactly.
    const adapter = new PostgresAdapter({} as ConstructorParameters<typeof PostgresAdapter>[0]);
    const driver = {
      raw: async (_sql: string, parentIds?: string[]) => ({
        rows: rows
          .filter((row) => parentIds?.includes(row.sku))
          .map((row) => ({ url: `https://example.com/${row.id}.jpg`, __fk: row.sku })),
        fields: [{ name: '__fk', dataTypeID: 25 }],
      }),
    };
    Object.assign(adapter, {
      config: { statementTimeoutMs: 10_000 },
      db: { transaction: async (run: (trx: typeof driver) => unknown) => run(driver) },
    });
    const relation = {
      table: 'Image',
      foreignKey: 'sku',
      referenceKey: 'sku',
      fields: { url: 'url' },
    };
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({
        query: vi.fn().mockResolvedValue({ rows, total: 2 }),
        queryById: vi.fn().mockImplementation(async (_table, _column, id: string) => {
          return rows.find((row) => row.id === id) ?? null;
        }),
        queryRelation: adapter.queryRelation.bind(adapter),
      }),
      resourceConfig: {
        ...testConfig,
        relations: {
          images: { ...relation, imageUrlField: 'url' },
          flat: { ...relation, flatten: 'url' },
          generic: relation,
        },
      },
    });

    const list = await app.inject({ method: 'GET', url: '/inventory' });
    const details = await Promise.all(
      rows.map((row) => app.inject({ method: 'GET', url: `/inventory/${row.id}` })),
    );

    const own = rows.map((row) => `https://example.com/${row.id}.jpg`);
    expect(list.json().items).toMatchObject(
      own.map((url) => ({ images: [url], attributes: { flat: [url], generic: [{ url }] } })),
    );
    expect(details.map((detail) => detail.json())).toEqual(list.json().items);

    await app.close();
  });

  // #32165: a parent id that cannot coerce onto the child FK type (22P02/22003)
  // must not 500 the page — the relation is just empty for that request.
  it.each(['22P02', '22003'])(
    'serves listings with empty images when queryRelation rejects with %s (#32165)',
    async (code) => {
      const relationConfig: InventoryResourceConfig = {
        ...testConfig,
        relations: {
          images: {
            table: 'Image',
            foreignKey: 'productId',
            referenceKey: 'id',
            fields: { url: 'url' },
            imageUrlField: 'url',
          },
        },
      };
      const row = {
        id: 'DRAFT-99',
        name: 'Test Item',
        price: 99.99,
        updatedAt: '2026-02-01T00:00:00Z',
      };
      const queryRelation = vi
        .fn()
        .mockRejectedValue(Object.assign(new Error('invalid input syntax'), { code }));
      const app = Fastify();
      registerInventoryRoutes(app, {
        dbAdapter: createMockDbAdapter({
          query: vi.fn().mockResolvedValue({ rows: [row], total: 1 }),
          queryById: vi.fn().mockResolvedValue(row),
          queryRelation,
        }),
        resourceConfig: relationConfig,
      });

      const listResponse = await app.inject({ method: 'GET', url: '/inventory' });
      const itemResponse = await app.inject({ method: 'GET', url: '/inventory/DRAFT-99' });

      expect(listResponse.statusCode).toBe(200);
      expect(listResponse.json().items).toHaveLength(1);
      expect(listResponse.json().items[0].images ?? []).toEqual([]);
      expect(itemResponse.statusCode).toBe(200);
      expect(itemResponse.json().images ?? []).toEqual([]);
      expect(queryRelation).toHaveBeenCalledTimes(2);

      await app.close();
    },
  );

  it('still surfaces a non-coercion queryRelation failure as a 500 (#32165)', async () => {
    const relationConfig: InventoryResourceConfig = {
      ...testConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'productId',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const row = { id: '42', name: 'Test Item', price: 99.99, updatedAt: '2026-02-01T00:00:00Z' };
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({
        query: vi.fn().mockResolvedValue({ rows: [row], total: 1 }),
        queryById: vi.fn().mockResolvedValue(row),
        queryRelation: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('boom'), { code: '42P01' })),
      }),
      resourceConfig: relationConfig,
    });

    expect((await app.inject({ method: 'GET', url: '/inventory' })).statusCode).toBe(500);
    expect((await app.inject({ method: 'GET', url: '/inventory/42' })).statusCode).toBe(500);

    await app.close();
  });

  it('queries a relation with no explicit schema in the resource\'s own non-public schema, not "public" (#28100)', async () => {
    const relationConfig: InventoryResourceConfig = {
      ...testConfig,
      schema: 'catalog',
      relations: {
        images: {
          // No `schema:` here — must inherit the resource's `catalog` schema,
          // not fall back to 'public'.
          table: 'Image',
          foreignKey: 'productSlug',
          referenceKey: '"slug"',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const row = {
      id: '42',
      slug: 'test-item',
      name: 'Test Item',
      price: 99.99,
      updatedAt: '2026-02-01T00:00:00Z',
    };
    const queryRelation = vi
      .fn()
      .mockResolvedValue(new Map([['test-item', [{ url: 'https://example.com/image.jpg' }]]]));
    const query = vi.fn().mockResolvedValue({ rows: [row], total: 1 });
    const queryById = vi.fn().mockResolvedValue(row);
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({ query, queryById, queryRelation }),
      resourceConfig: relationConfig,
    });

    await app.inject({ method: 'GET', url: '/inventory' });
    await app.inject({ method: 'GET', url: '/inventory/42' });

    expect(queryRelation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ schema: 'catalog' }),
    );
    expect(queryRelation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ schema: 'catalog' }),
    );

    await app.close();
  });

  it("passes a relation's own schema, filter and through on both routes (#45970)", async () => {
    const photo = {
      schema: 'media',
      filter: 'is_public = true',
      through: { table: 'Photo', column: 'photoId', key: 'id' },
    };
    const images = { table: 'ProductPhoto', foreignKey: 'productId', referenceKey: 'id' };
    const row = { id: '1', name: 'Test Item', price: 99.99, updatedAt: '2026-02-01T00:00:00Z' };
    const queryRelation = vi.fn().mockResolvedValue(new Map());
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({
        query: vi.fn().mockResolvedValue({ rows: [row], total: 1 }),
        queryById: vi.fn().mockResolvedValue(row),
        queryRelation,
      }),
      resourceConfig: {
        ...testConfig,
        schema: 'shop',
        relations: { images: { ...images, ...photo, fields: { url: 'url' } } },
      },
    });

    await app.inject({ method: 'GET', url: '/inventory' });
    await app.inject({ method: 'GET', url: '/inventory/1' });

    expect(queryRelation.mock.calls).toMatchObject([[photo], [photo]]);
    await app.close();
  });

  it('serves listings whose image column holds relative paths, with images dropped', async () => {
    // WordPress/WooCommerce/Magento store site-relative paths or bare
    // filenames. The connector cannot resolve them, so it drops them — but the
    // listing itself is sellable and must still be served (#25790).
    const imageConfig: InventoryResourceConfig = {
      ...testConfig,
      fields: { ...testConfig.fields, images: 'image_urls' },
    };
    const rows = [
      {
        id: '42',
        name: 'Test Item',
        price: 99.99,
        image_urls: '/wp-content/uploads/2026/03/car-123.jpg',
        updatedAt: '2026-02-01T00:00:00Z',
      },
      {
        id: '43',
        name: 'Other Item',
        price: 12.5,
        image_urls: 'car-456.jpg',
        updatedAt: '2026-02-01T00:00:00Z',
      },
    ];
    const app = Fastify();
    registerInventoryRoutes(app, {
      dbAdapter: createMockDbAdapter({
        query: vi.fn().mockResolvedValue({ rows, total: 2 }),
        queryById: vi.fn().mockResolvedValue(rows[0]),
      }),
      resourceConfig: imageConfig,
    });

    const listResponse = await app.inject({ method: 'GET', url: '/inventory' });
    const itemResponse = await app.inject({ method: 'GET', url: '/inventory/42' });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json().items).toHaveLength(2);
    expect(
      listResponse.json().items.map((item: { externalId: string }) => item.externalId),
    ).toEqual(['42', '43']);
    expect(listResponse.json().items[0].images).toEqual([]);
    expect(itemResponse.statusCode).toBe(200);
    expect(itemResponse.json().images).toEqual([]);

    await app.close();
  });

  async function withProcessTimeZone<T>(timeZone: string, fn: () => Promise<T> | T): Promise<T> {
    const previous = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      return await fn();
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  }

  function zoneLessUpdatedAt(clock: string): Date {
    const parsed = parseZoneLessTimestampAsUtc(clock);
    if (!(parsed instanceof Date)) {
      throw new Error(`expected Date for zone-less timestamp ${clock}`);
    }
    return parsed;
  }

  it.each(['Asia/Riyadh', 'America/New_York'] as const)(
    'GET /inventory cutoff matches published zone-less updatedAt under TZ=%s (#40408)',
    async (timeZone) => {
      await withProcessTimeZone(timeZone, async () => {
        const rows = [
          {
            id: '11',
            name: 'Before checkpoint',
            price: 1,
            updatedAt: zoneLessUpdatedAt('2026-11-28 11:00:00'),
          },
          {
            id: '12',
            name: 'On checkpoint',
            price: 1,
            updatedAt: zoneLessUpdatedAt('2026-11-28 12:00:00'),
          },
          {
            id: '14',
            name: 'Fourteen',
            price: 1,
            updatedAt: zoneLessUpdatedAt('2026-11-28 14:00:00'),
          },
          {
            id: '16',
            name: 'Sixteen',
            price: 1,
            updatedAt: zoneLessUpdatedAt('2026-11-28 16:00:00'),
          },
        ];
        const query = vi.fn().mockImplementation((_table: string, conditions: QueryCondition[]) => {
          const cutoff = conditions.find(
            (condition) => condition.column === 'updatedAt' && condition.operator === '>=',
          );
          const cutoffValue = cutoff?.value;
          const cutoffMs = typeof cutoffValue === 'string' ? Date.parse(cutoffValue) : Number.NaN;
          const matched = Number.isFinite(cutoffMs)
            ? rows.filter(
                (row) => row.updatedAt instanceof Date && row.updatedAt.getTime() >= cutoffMs,
              )
            : rows;
          return { rows: matched, total: matched.length };
        });
        const app = Fastify();
        registerInventoryRoutes(app, {
          dbAdapter: createMockDbAdapter({ query }),
          resourceConfig: testConfig,
        });

        const published = await app.inject({ method: 'GET', url: '/inventory' });
        expect(published.statusCode).toBe(200);
        expect(
          published.json().items.map((item: { externalId: string; updatedAt: string }) => ({
            externalId: item.externalId,
            updatedAt: item.updatedAt,
          })),
        ).toEqual([
          { externalId: '11', updatedAt: '2026-11-28T11:00:00.000Z' },
          { externalId: '12', updatedAt: '2026-11-28T12:00:00.000Z' },
          { externalId: '14', updatedAt: '2026-11-28T14:00:00.000Z' },
          { externalId: '16', updatedAt: '2026-11-28T16:00:00.000Z' },
        ]);

        const onCheckpoint = published
          .json()
          .items.find((item: { externalId: string }) => item.externalId === '12') as {
          updatedAt: string;
        };
        const atPublishedCheckpoint = await app.inject({
          method: 'GET',
          url: `/inventory?updatedSince=${encodeURIComponent(onCheckpoint.updatedAt)}`,
        });
        expect(atPublishedCheckpoint.statusCode).toBe(200);
        expect(
          atPublishedCheckpoint.json().items.map((item: { externalId: string }) => item.externalId),
        ).toEqual(['12', '14', '16']);

        const noonCutoff = await app.inject({
          method: 'GET',
          url: '/inventory?updatedSince=2026-11-28T12:00:00Z',
        });
        expect(
          noonCutoff.json().items.map((item: { externalId: string }) => item.externalId),
        ).toEqual(['12', '14', '16']);

        const afternoonCutoff = await app.inject({
          method: 'GET',
          url: '/inventory?updatedSince=2026-11-28T15:00:00Z',
        });
        expect(
          afternoonCutoff.json().items.map((item: { externalId: string; updatedAt: string }) => ({
            externalId: item.externalId,
            updatedAt: item.updatedAt,
          })),
        ).toEqual([{ externalId: '16', updatedAt: '2026-11-28T16:00:00.000Z' }]);

        await app.close();
      });
    },
  );
});
