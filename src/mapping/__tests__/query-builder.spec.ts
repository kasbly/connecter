import { describe, it, expect } from 'vitest';
import {
  buildQuery,
  excludeRelationFromSearch,
  getDefaultSort,
  getSearchableColumns,
  getUnsearchableRelationNames,
  splitConditions,
} from '../query-builder.js';
import { arabicFoldFor } from '../search-fold.js';
import { STATUS_VALUE_BTRIM_CHARS_SQL as BTRIM_CHARS } from '../field-mapper.js';
import { fallbackPriceExpression, safeNumericRangeExpression } from '../numeric-range.js';
import { buildOrderByClause } from '../../db/postgres.adapter.js';
import { connectorConfigSchema } from '../../config/config.schema.js';
import type { InventoryResourceConfig } from '../../config/config.types.js';

const baseConfig: InventoryResourceConfig = {
  table: 'Car',
  idColumn: 'id',
  updatedAtColumn: 'updatedAt',
  fields: { title: 'title', price: 'price' },
  searchableColumns: ['title', '"makeEn"'],
  filterableColumns: {
    year: { column: 'year', type: 'number' },
    make: { column: '"makeEn"', type: 'string' },
    minPrice: { column: 'price', type: 'gte' },
    maxPrice: { column: 'price', type: 'lte' },
    minYear: { column: 'year', type: 'gte' },
    maxYear: { column: 'year', type: 'lte' },
  },
};

describe('getDefaultSort', () => {
  it('uses updatedAt DESC when configured', () => {
    expect(getDefaultSort(baseConfig)).toEqual({
      column: 'updatedAt',
      direction: 'desc',
      tiebreaker: 'id',
      isoTextInstant: true,
    });
  });

  it('uses id DESC when updatedAt is not configured', () => {
    // No tiebreaker: the id column is already the sort column, and unique.
    expect(getDefaultSort({ ...baseConfig, updatedAtColumn: undefined })).toEqual({
      column: 'id',
      direction: 'desc',
    });
  });

  it('omits the tiebreaker when the id column is quoted but still the sort column', () => {
    expect(getDefaultSort({ ...baseConfig, idColumn: '"id"', updatedAtColumn: undefined })).toEqual(
      { column: '"id"', direction: 'desc' },
    );
  });

  it('omits the tiebreaker when the id column is not a plain column expression', () => {
    // An id mapped to an expression works for SELECT and lookup-by-id, so it
    // must not start failing the raw ORDER BY guard on every list request.
    expect(getDefaultSort({ ...baseConfig, idColumn: 'CAST(id AS text)' })).toEqual({
      column: 'updatedAt',
      direction: 'desc',
      isoTextInstant: true,
    });
  });

  it('orders an epoch updatedAt numerically, not as ISO text (#39099)', () => {
    expect(getDefaultSort({ ...baseConfig, updatedAtEpoch: 's' })).toEqual({
      column: 'updatedAt',
      direction: 'desc',
      tiebreaker: 'id',
      epochText: true,
    });
  });
});

describe('buildQuery', () => {
  it('returns default pagination and sort', () => {
    const result = buildQuery({}, baseConfig);
    expect(result.pagination).toEqual({ page: 1, pageSize: 20 });
    expect(result.sort).toEqual({
      column: 'updatedAt',
      direction: 'desc',
      tiebreaker: 'id',
      isoTextInstant: true,
    });
    expect(result.sort).toEqual(getDefaultSort(baseConfig));
    expect(result.conditions).toEqual([]);
  });

  it('parses page and pageSize', () => {
    const result = buildQuery({ page: '3', pageSize: '50' }, baseConfig);
    expect(result.pagination).toEqual({ page: 3, pageSize: 50 });
  });

  it('caps pageSize at 100', () => {
    const result = buildQuery({ pageSize: '200' }, baseConfig);
    expect(result.pagination.pageSize).toBe(100);
  });

  it('floors page at 1', () => {
    const result = buildQuery({ page: '-5' }, baseConfig);
    expect(result.pagination.page).toBe(1);
  });

  it('allows a page whose offset is exactly 100,000 rows', () => {
    const result = buildQuery({ page: '1001', pageSize: '100' }, baseConfig);
    expect(result.pagination).toEqual({ page: 1001, pageSize: 100 });
  });

  it.each([{ page: '1002', pageSize: '100' }, { page: '9999999999999999999' }])(
    'rejects pagination beyond the maximum row offset: %j',
    (params) => {
      expect(() => buildQuery(params, baseConfig)).toThrow(
        expect.objectContaining({
          statusCode: 400,
          message: 'Query parameter "page" must not exceed an offset of 100000 rows',
        }),
      );
    },
  );

  it('generates search conditions', () => {
    const result = buildQuery({ search: 'Hyundai' }, baseConfig);
    const { searchConditions } = splitConditions(result.conditions);
    expect(searchConditions).toHaveLength(2);
    expect(searchConditions[0]!.operator).toBe('ILIKE');
    expect(searchConditions[0]!.value).toBe('Hyundai');
  });

  // Folding happens in SQL on both sides, so a database that cannot fold still
  // receives the customer's own spelling (#44693).
  it('hands Arabic search terms to the adapter as typed', () => {
    const { conditions } = buildQuery({ search: 'ساعه ابل ١٥' }, baseConfig);

    expect(splitConditions(conditions).searchConditions.map(({ value }) => value)).toEqual([
      'ساعه',
      'ساعه',
      'ابل',
      'ابل',
      '١٥',
      '١٥',
    ]);
  });

  it.each([
    ['أبل', 'ابل'],
    ['إطار', 'اطار'],
    ['ساعة', 'ساعه'],
    ['مستوى', 'مستوي'],
    ['١٥', '15'],
  ])('folds %s and %s with the same SQL (#44693)', (typed, variant) => {
    const sql = arabicFoldFor(typed)?.('title');

    expect(sql).toBeDefined();
    expect(arabicFoldFor(variant)?.('title')).toBe(sql);
  });

  it('leaves a Latin word without an Arabic fold (#44693)', () => {
    expect(arabicFoldFor('Hyundai')).toBeUndefined();
  });

  it('searches flattened relation values alongside main-table columns (#30073)', () => {
    const result = buildQuery(
      { search: 'leather' },
      {
        ...baseConfig,
        relations: {
          features: {
            schema: 'catalog',
            table: 'CarFeature',
            foreignKey: 'carId',
            referenceKey: 'id',
            // Wizard-created child tables have their own id; the correlated
            // reference must therefore remain bound to the outer Car table.
            fields: { id: 'id', name: 'name' },
            flatten: 'name',
          },
        },
      },
    );

    expect(result.conditions).toContainEqual({
      column:
        'COALESCE((SELECT string_agg(__kasbly_search_relation_bounded.value, \' \') FROM (SELECT __kasbly_search_relation.name::text AS value FROM "catalog"."CarFeature" AS __kasbly_search_relation WHERE __kasbly_search_relation.carId = "public"."Car".id ORDER BY __kasbly_search_relation.carId ASC NULLS LAST, (__kasbly_search_relation.name)::text ASC NULLS LAST LIMIT 100) AS __kasbly_search_relation_bounded), \'\')',
      operator: 'ILIKE',
      value: 'leather',
      _group: 'leather',
    });
  });

  it('orders flattened feature search by the foreign key then the flatten column before the row cap (#34301)', () => {
    const result = buildQuery(
      { search: 'leather' },
      {
        ...baseConfig,
        relations: {
          features: {
            table: 'CarFeature',
            foreignKey: '"carId"',
            referenceKey: 'id',
            fields: { id: 'id', name: '"featureName"' },
            flatten: 'name',
          },
        },
      },
    );
    const column = result.conditions.find((condition) =>
      condition.column.includes('CarFeature'),
    )?.column;

    expect(column).toBeDefined();
    expect(column!.indexOf('ORDER BY')).toBeGreaterThan(-1);
    expect(column!.indexOf('ORDER BY')).toBeLessThan(column!.indexOf('LIMIT 100'));
    expect(column).toContain(
      'ORDER BY __kasbly_search_relation."carId" ASC NULLS LAST, (__kasbly_search_relation."featureName")::text ASC NULLS LAST LIMIT 100',
    );
  });

  it.each([
    ['asc', 'ASC'],
    ['desc', 'DESC'],
  ] as const)(
    'orders flattened feature search by configured orderBy %s before the row cap (#34301)',
    (direction, sqlDirection) => {
      const result = buildQuery(
        { search: 'leather' },
        {
          ...baseConfig,
          relations: {
            features: {
              table: 'CarFeature',
              foreignKey: 'carId',
              referenceKey: 'id',
              fields: { name: 'name' },
              flatten: 'name',
              orderBy: { column: '"position"', direction },
            },
          },
        },
      );
      const column = result.conditions.find((condition) =>
        condition.column.includes('CarFeature'),
      )?.column;

      expect(column).toBeDefined();
      expect(column!.indexOf('ORDER BY')).toBeGreaterThan(-1);
      expect(column!.indexOf('ORDER BY')).toBeLessThan(column!.indexOf('LIMIT 100'));
      expect(column).toContain(
        `ORDER BY __kasbly_search_relation."position" ${sqlDirection} NULLS LAST LIMIT 100`,
      );
      expect(column).not.toContain('NULLS LAST,');
    },
  );

  it('does not interpolate an unsafe relation orderBy into flattened feature search (#34301)', () => {
    const result = buildQuery(
      { search: 'leather' },
      {
        ...baseConfig,
        relations: {
          features: {
            table: 'CarFeature',
            foreignKey: 'carId',
            referenceKey: 'id',
            fields: { name: 'name' },
            flatten: 'name',
            orderBy: { column: 'position; DROP TABLE "Car"', direction: 'asc' },
          },
        },
      },
    );
    const column = result.conditions.find((condition) =>
      condition.column.includes('CarFeature'),
    )?.column;

    expect(column).toContain(
      'ORDER BY __kasbly_search_relation.carId ASC NULLS LAST, (__kasbly_search_relation.name)::text ASC NULLS LAST LIMIT 100',
    );
    expect(column).not.toContain('DROP');
  });

  it('evaluates a table-qualified relation filter before aliasing the search subquery (#40614)', () => {
    const result = buildQuery(
      { search: 'waterproof' },
      {
        ...baseConfig,
        searchableColumns: undefined,
        relations: {
          features: {
            table: 'features',
            foreignKey: 'listing_id',
            referenceKey: 'id',
            fields: { name: 'name' },
            flatten: 'name',
            filter: '"features".enabled IS TRUE',
          },
        },
      },
    );
    const column = result.conditions.find((condition) =>
      condition.column.includes('features'),
    )?.column;

    expect(column).toBeDefined();
    expect(column).toContain(
      'FROM (SELECT listing_id, name FROM "public"."features" WHERE ("features".enabled IS TRUE)) AS __kasbly_search_relation',
    );
    expect(column).toContain('WHERE __kasbly_search_relation.listing_id = "public"."Car".id');
    expect(column).not.toMatch(
      /AS __kasbly_search_relation WHERE .*AND \("features"\.enabled IS TRUE\)/,
    );
  });

  it('projects only the columns the outer query reads from a filtered relation (#42543)', () => {
    const searchColumn = (relation: Record<string, unknown>) =>
      buildQuery(
        { search: 'battery' },
        {
          ...baseConfig,
          searchableColumns: undefined,
          relations: {
            features: {
              table: 'features',
              foreignKey: 'product_id',
              referenceKey: 'id',
              fields: { label: 'label' },
              flatten: 'label',
              filter: 'features.enabled = TRUE',
              ...relation,
            },
          },
        },
      ).conditions.find((condition) => condition.column.includes('features'))?.column;

    // A role with column-level grants cannot SELECT * from the table.
    const plain = searchColumn({});
    expect(plain).toContain(
      'FROM (SELECT product_id, label FROM "public"."features" WHERE (features.enabled = TRUE)) AS __kasbly_search_relation',
    );
    expect(plain).not.toContain('SELECT *');

    expect(searchColumn({ orderBy: { column: 'position', direction: 'asc' } })).toContain(
      '(SELECT product_id, label, position FROM "public"."features"',
    );
    // A sort column that is already projected, or quotes the same name, is listed once.
    expect(searchColumn({ orderBy: { column: '"label"', direction: 'desc' } })).toContain(
      '(SELECT product_id, label FROM "public"."features"',
    );
    expect(searchColumn({ foreignKey: 'label' })).toContain(
      '(SELECT label FROM "public"."features"',
    );
    // The unfiltered relation still reads the table directly.
    expect(searchColumn({ filter: undefined })).toContain(
      'FROM "public"."features" AS __kasbly_search_relation',
    );
  });

  it('searches flattened relations with quoted schema and table names', () => {
    const result = buildQuery(
      { search: 'leather' },
      {
        ...baseConfig,
        schema: 'merchant-data',
        table: 'Inventory Items',
        relations: {
          features: {
            schema: 'المنتجات',
            table: 'prodüct"features',
            foreignKey: 'carId',
            referenceKey: 'id',
            fields: { name: 'name' },
            flatten: 'name',
          },
        },
      },
    );
    expect(result.conditions).toContainEqual(
      expect.objectContaining({
        column: expect.stringContaining(
          'FROM "المنتجات"."prodüct""features" AS __kasbly_search_relation ' +
            'WHERE __kasbly_search_relation.carId = "merchant-data"."Inventory Items".id',
        ),
        operator: 'ILIKE',
        value: 'leather',
      }),
    );
  });

  it('leaves a relation the probe excluded out of search (#36279)', () => {
    const config = {
      ...baseConfig,
      searchableColumns: undefined,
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
    expect(getSearchableColumns(config)).toHaveLength(1);

    excludeRelationFromSearch(config, 'features');

    expect(getSearchableColumns(config)).toEqual([]);
    expect(getUnsearchableRelationNames(config)).toEqual(['features']);
    expect(buildQuery({ search: 'leather' }, config).ignoredFilters).toEqual(['search']);
  });

  it('lets an operator opt a flattened relation out of search', () => {
    const result = buildQuery(
      { search: 'leather' },
      {
        ...baseConfig,
        searchableColumns: undefined,
        relations: {
          features: {
            table: 'CarFeature',
            foreignKey: 'carId',
            referenceKey: 'id',
            fields: { name: 'name' },
            flatten: 'name',
            searchable: false,
          },
        },
      },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).toEqual(['search']);
  });

  it('reports a non-empty search when no searchable columns are configured', () => {
    const result = buildQuery(
      { search: 'iPhone' },
      { ...baseConfig, searchableColumns: undefined },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).toEqual(['search']);
  });

  it('rejects search values longer than 200 characters', () => {
    expect(() => buildQuery({ search: 'a'.repeat(201) }, baseConfig)).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: 'Query parameter "search" must not exceed 200 characters',
      }),
    );
  });

  it.each(['\0', 'Hyundai\0Sonata'])(
    'rejects a search value containing a NUL byte before it reaches the database: %j',
    (search) => {
      expect(() => buildQuery({ search }, baseConfig)).toThrow(
        expect.objectContaining({
          statusCode: 400,
          message: 'Query parameter "search" must not contain a NUL byte',
        }),
      );
    },
  );

  it('limits search expansion to the first 10 terms', () => {
    const result = buildQuery(
      { search: Array.from({ length: 11 }, (_, index) => `term${index + 1}`).join(' ') },
      baseConfig,
    );
    const { searchConditions } = splitConditions(result.conditions);

    expect(searchConditions).toHaveLength(20);
    expect(searchConditions.some((condition) => condition.value === 'term10')).toBe(true);
    expect(searchConditions.some((condition) => condition.value === 'term11')).toBe(false);
  });

  it('rejects repeated scalar query parameters', () => {
    expect(() => buildQuery({ search: ['Hyundai', 'Toyota'] }, baseConfig)).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: 'Query parameter "search" must be provided only once',
      }),
    );
  });

  it('generates filter conditions for string type', () => {
    const result = buildQuery({ 'filter.make': 'Toyota' }, baseConfig);
    expect(result.conditions).toContainEqual({
      column: '"makeEn"',
      operator: '=',
      value: 'Toyota',
    });
  });

  it.each(['\0', 'Toyota\0'])(
    'rejects a string filter value containing a NUL byte before it reaches the database: %j',
    (value) => {
      expect(() => buildQuery({ 'filter.make': value }, baseConfig)).toThrow(
        expect.objectContaining({
          statusCode: 400,
          message: 'Query parameter "filter.make" must not contain a NUL byte',
        }),
      );
    },
  );

  it('passes filter.color=white through as string equality for the adapter to match case-insensitively', () => {
    const result = buildQuery(
      { 'filter.color': 'white' },
      {
        ...baseConfig,
        filterableColumns: {
          ...baseConfig.filterableColumns,
          color: { column: 'color', type: 'string' },
        },
      },
    );

    expect(result.conditions).toContainEqual({
      column: 'color',
      operator: '=',
      value: 'white',
    });
    expect(result.ignoredFilters).not.toContain('color');
  });

  it('translates Kasbly status filters to the configured source values', () => {
    const result = buildQuery(
      { 'filter.status': 'SOLD' },
      {
        ...baseConfig,
        filterableColumns: {
          ...baseConfig.filterableColumns,
          status: { column: 'availability', type: 'string' },
        },
        statusValues: { SOLD: ['sold', 'closed'] },
      },
    );

    expect(result.conditions).toContainEqual({
      column: 'availability',
      operator: 'IN',
      value: ['sold', 'closed'],
    });
  });

  it('returns no rows for a status the merchant mapped no source values for', () => {
    // The wizard prompts for every distinct value in the status column, so a
    // key it left out has nothing behind it. Sending 'RESERVED' to the column
    // instead aborts an enum or integer status column with 22P02 (#25114).
    const result = buildQuery(
      { 'filter.status': 'RESERVED' },
      {
        ...baseConfig,
        filterableColumns: {
          ...baseConfig.filterableColumns,
          status: { column: 'availability', type: 'string' },
        },
        statusValues: { ACTIVE: ['active'], SOLD: ['sold'], DRAFT: ['draft'] },
      },
    );

    expect(result.conditions).toContainEqual({ column: '1', operator: '=', value: 0 });
    expect(result.conditions).not.toContainEqual(
      expect.objectContaining({ column: 'availability' }),
    );
    expect(result.ignoredFilters).not.toContain('status');
  });

  it('includes fallback-mapped statuses in the operator Reserved filter (#38179)', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, status: 'availability' },
      filterableColumns: {
        ...baseConfig.filterableColumns,
        status: { column: 'availability', type: 'string' },
      },
      statusValues: { ACTIVE: ['available'], RESERVED: ['held'] },
      unknownStatusPolicy: 'RESERVED',
    };

    const reserved = buildQuery({ 'filter.status': 'RESERVED' }, config);
    expect(reserved.conditions).toContainEqual({
      column: 'availability',
      operator: 'NOT IN',
      value: ['available'],
    });
    expect(reserved.conditions).not.toContainEqual({ column: '1', operator: '=', value: 0 });

    const active = buildQuery({ 'filter.status': 'ACTIVE' }, config);
    expect(active.conditions).toContainEqual({
      column: 'availability',
      operator: 'IN',
      value: ['available'],
    });
  });

  it('matches every row when the fallback status has no other mapped source values', () => {
    const result = buildQuery(
      { 'filter.status': 'DRAFT' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, status: 'availability' },
        statusValues: {},
        unknownStatusPolicy: 'DRAFT',
      },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).not.toContain('status');
  });

  it('includes unmapped source values in an explicit DRAFT fallback filter', () => {
    const result = buildQuery(
      { 'filter.status': 'DRAFT' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, status: 'availability' },
        statusValues: { ACTIVE: ['available'], DRAFT: ['draft'] },
        unknownStatusPolicy: 'DRAFT',
      },
    );

    expect(result.conditions).toContainEqual({
      column: 'availability',
      operator: 'NOT IN',
      value: ['available'],
    });
  });

  it('keeps a mapped status filterable when the wizard left filterableColumns.status out (#32903)', () => {
    const result = buildQuery(
      { 'filter.status': 'ACTIVE' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, status: 'availability' },
        statusValues: { ACTIVE: ['active', 'live'] },
      },
    );

    expect(result.conditions).toContainEqual({
      column: 'availability',
      operator: 'IN',
      value: ['active', 'live'],
    });
    expect(result.ignoredFilters).not.toContain('status');
  });

  it('still prefers an explicit filterableColumns.status over the mapped status field', () => {
    const result = buildQuery(
      { 'filter.status': 'ACTIVE' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, status: 'availability' },
        filterableColumns: {
          ...baseConfig.filterableColumns,
          status: { column: '"stateCode"', type: 'string' },
        },
        statusValues: { ACTIVE: ['1'] },
      },
    );

    expect(result.conditions).toContainEqual({
      column: '"stateCode"',
      operator: 'IN',
      value: ['1'],
    });
  });

  it('keeps a mapped blank status in the ACTIVE filter', () => {
    const result = buildQuery(
      { 'filter.status': 'ACTIVE' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, status: 'availability' },
        statusValues: { ACTIVE: ['', 'for_sale'] },
      },
    );

    expect(result.conditions).toContainEqual({
      column: 'availability',
      operator: 'IN',
      value: ['', 'for_sale'],
    });
    expect(result.conditions).not.toContainEqual({ column: '1', operator: '=', value: 0 });
  });

  it('enforces ACTIVE without ignoring it when every listing is implicitly active', () => {
    const result = buildQuery(
      { 'filter.status': 'ACTIVE' },
      { ...baseConfig, fields: { title: 'title', price: 'price' } },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).not.toContain('status');
  });

  it('returns no rows for a non-ACTIVE filter on an implicitly active catalogue', () => {
    const result = buildQuery(
      { 'filter.status': 'SOLD' },
      { ...baseConfig, fields: { title: 'title', price: 'price' } },
    );

    expect(result.conditions).toContainEqual({ column: '1', operator: '=', value: 0 });
    expect(result.ignoredFilters).not.toContain('status');
  });

  it('treats a literal ACTIVE status mapping as an enforced fixed status', () => {
    const result = buildQuery(
      { 'filter.status': 'ACTIVE' },
      { ...baseConfig, fields: { ...baseConfig.fields, status: "'ACTIVE'" } },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).not.toContain('status');
  });

  it.each(['ACTIVE', 'SOLD', 'RESERVED', 'DRAFT', 'EXPIRED'] as const)(
    'enforces a literal %s status against the status the listing emits (#39569)',
    (fixed) => {
      const config = { ...baseConfig, fields: { ...baseConfig.fields, status: `'${fixed}'` } };

      const matching = buildQuery({ 'filter.status': fixed }, config);
      expect(matching.conditions).toEqual([]);
      expect(matching.ignoredFilters).not.toContain('status');

      const other = buildQuery({ 'filter.status': fixed === 'SOLD' ? 'ACTIVE' : 'SOLD' }, config);
      expect(other.conditions).toContainEqual({ column: '1', operator: '=', value: 0 });
      expect(other.ignoredFilters).not.toContain('status');
    },
  );

  it('reads a literal status through statusValues like the listing mapper (#39569)', () => {
    const config = {
      ...baseConfig,
      fields: { ...baseConfig.fields, status: "'closed'" },
      statusValues: { SOLD: ['sold', 'closed'] },
    };

    expect(buildQuery({ 'filter.status': 'SOLD' }, config).conditions).toEqual([]);
    expect(buildQuery({ 'filter.status': 'ACTIVE' }, config).conditions).toContainEqual({
      column: '1',
      operator: '=',
      value: 0,
    });
  });

  it('answers a literal status without comparing against its literal column (#39569)', () => {
    const result = buildQuery(
      { 'filter.status': 'SOLD' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, status: "'SOLD'" },
        filterableColumns: {
          ...baseConfig.filterableColumns,
          status: { column: "'SOLD'", type: 'string' },
        },
      },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).not.toContain('status');
  });

  it('generates filter conditions for number type', () => {
    const result = buildQuery({ 'filter.year': '2024' }, baseConfig);
    expect(result.conditions).toContainEqual({
      column: 'year',
      operator: '=',
      value: 2024,
    });
  });

  it('generates guarded gte/lte conditions so dirty text values are skipped (#29552)', () => {
    const result = buildQuery(
      { 'filter.minPrice': '10000', 'filter.maxPrice': '50000' },
      baseConfig,
    );
    expect(result.conditions).toContainEqual({
      column: `CASE WHEN btrim(price::text COLLATE "default", ${BTRIM_CHARS}) ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN btrim(price::text COLLATE "default", ${BTRIM_CHARS})::numeric END`,
      operator: '>=',
      value: 10000,
    });
    expect(result.conditions).toContainEqual({
      column: `CASE WHEN btrim(price::text COLLATE "default", ${BTRIM_CHARS}) ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN btrim(price::text COLLATE "default", ${BTRIM_CHARS})::numeric END`,
      operator: '<=',
      value: 50000,
    });
  });

  it('generates guarded year range conditions (#29552)', () => {
    const result = buildQuery({ 'filter.minYear': '2020', 'filter.maxYear': '2022' }, baseConfig);
    expect(result.conditions).toContainEqual({
      column: `CASE WHEN btrim(year::text COLLATE "default", ${BTRIM_CHARS}) ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN btrim(year::text COLLATE "default", ${BTRIM_CHARS})::numeric END`,
      operator: '>=',
      value: 2020,
    });
    expect(result.conditions).toContainEqual({
      column: `CASE WHEN btrim(year::text COLLATE "default", ${BTRIM_CHARS}) ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN btrim(year::text COLLATE "default", ${BTRIM_CHARS})::numeric END`,
      operator: '<=',
      value: 2022,
    });
  });

  it.each([
    ['mileageMin', 'minKilometers', 'gte'],
    ['mileageMax', 'maxKilometers', 'lte'],
    ['kilometersMin', 'minKilometers', 'gte'],
    ['kilometersMax', 'maxKilometers', 'lte'],
    ['wattageMin', 'minWattage', 'gte'],
    ['wattageMax', 'maxWattage', 'lte'],
    ['yearMin', 'minYear', 'gte'],
    ['yearMax', 'maxYear', 'lte'],
  ] as const)('applies schema range %s through configured %s', (alias, canonical, type) => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      filterableColumns: { [canonical]: { column: 'reading', type } },
    };

    const result = buildQuery({ [`filter.${alias}`]: '50000' }, config);

    expect(result.conditions).toEqual(
      buildQuery({ [`filter.${canonical}`]: '50000' }, config).conditions,
    );
    expect(result.conditions).toHaveLength(1);
    expect(result.conditions[0]).toMatchObject({
      operator: type === 'gte' ? '>=' : '<=',
      value: 50000,
    });
    expect(result.ignoredFilters).toEqual([]);
    expect(Object.keys(config.filterableColumns!)).toEqual([canonical]);
    expect(() => buildQuery({ [`filter.${alias}`]: 'not-a-number' }, config)).toThrow(
      `Query parameter "filter.${alias}" must be a finite number`,
    );
    expect(() => buildQuery({ [`filter.${alias}`]: ['1', '2'] }, config)).toThrow(
      `Query parameter "filter.${alias}" must be provided only once`,
    );
  });

  it('applies fuel through the setup fuelType mapping', () => {
    const result = buildQuery(
      { 'filter.fuel': 'diesel' },
      {
        ...baseConfig,
        filterableColumns: { fuelType: { column: 'fuel_source', type: 'string' } },
      },
    );

    expect(result.conditions).toEqual([{ column: 'fuel_source', operator: '=', value: 'diesel' }]);
    expect(result.ignoredFilters).toEqual([]);
  });

  it('preserves explicit schema filter mappings instead of replacing them with aliases', () => {
    const result = buildQuery(
      { 'filter.mileageMin': '100', 'filter.fuel': 'diesel' },
      {
        ...baseConfig,
        filterableColumns: {
          minKilometers: { column: 'kilometers', type: 'gte' },
          mileageMin: { column: 'custom_mileage', type: 'number' },
          fuelType: { column: 'fuel_type', type: 'string' },
          fuel: { column: 'custom_fuel', type: 'string' },
        },
      },
    );

    expect(result.conditions).toEqual([
      { column: 'custom_mileage', operator: '=', value: 100 },
      { column: 'custom_fuel', operator: '=', value: 'diesel' },
    ]);
    expect(result.ignoredFilters).toEqual([]);
  });

  it('reports filter parameters that are not declared in the config without rejecting the query', () => {
    const result = buildQuery(
      { 'filter.minMileage': '10000', 'filter.color': 'blue', 'filter.make': 'Toyota' },
      baseConfig,
    );

    expect(result.ignoredFilters).toEqual(['minMileage', 'color']);
    expect(result.conditions).toContainEqual({
      column: '"makeEn"',
      operator: '=',
      value: 'Toyota',
    });
  });

  it.each(['filter.year', 'filter.minPrice', 'filter.maxPrice'])(
    'rejects a non-numeric %s value before it reaches the database',
    (paramKey) => {
      expect(() => buildQuery({ [paramKey]: 'not-a-number' }, baseConfig)).toThrow(
        expect.objectContaining({
          statusCode: 400,
          message: `Query parameter "${paramKey}" must be a finite number`,
        }),
      );
    },
  );

  it.each([
    ['2026-01-01T00:00:00Z', '2026-01-01T00:00:00.000Z'],
    ['2026-10-03T12:00:00Z', '2026-10-03T12:00:00.000Z'],
    ['2020', '2020-01-01T00:00:00.000Z'],
    ['Sat Aug 01 2026 10:00:00 GMT+0300 (Arabia Standard Time)', '2026-08-01T07:00:00.000Z'],
  ])('normalizes updatedSince %j before building the condition', (updatedSince, expected) => {
    const result = buildQuery({ updatedSince }, baseConfig);
    expect(result.conditions).toContainEqual({
      column: 'updatedAt',
      operator: '>=',
      value: expected,
    });
  });

  it.each([
    ['s', '2024-03-09T16:00:00.000Z', 1710000000],
    ['s', '2024-03-09T16:00:00.123Z', 1710000000.123],
    ['s', '2024-03-09T16:00:00.250Z', 1710000000.25],
    ['s', '2024-03-09T16:00:00.500Z', 1710000000.5],
    ['s', '2024-03-09T16:00:00.750Z', 1710000000.75],
    ['ms', '2024-03-09T16:00:00.123Z', 1710000000123],
    ['ms', '2024-03-09T16:00:00.500Z', 1710000000500],
  ] as const)('binds a %s epoch for updatedSince %s', (updatedAtEpoch, updatedSince, expected) => {
    const result = buildQuery({ updatedSince }, { ...baseConfig, updatedAtEpoch });
    expect(result.conditions).toContainEqual({
      column: 'updatedAt',
      operator: '>=',
      value: expected,
      numericCompare: true,
    });
  });

  it('rejects an invalid updatedSince value before it reaches the database', () => {
    expect(() => buildQuery({ updatedSince: 'not-a-date' }, baseConfig)).toThrow(
      expect.objectContaining({
        statusCode: 400,
        message: 'Query parameter "updatedSince" must be a valid date or timestamp',
      }),
    );
  });

  it('reports updatedSince as ignored when no updatedAtColumn is configured', () => {
    const result = buildQuery(
      { updatedSince: '2026-01-01T00:00:00Z' },
      { ...baseConfig, updatedAtColumn: undefined },
    );

    expect(result.conditions).toEqual([]);
    expect(result.ignoredFilters).toEqual(['updatedSince']);
  });

  it('uses custom sort', () => {
    const result = buildQuery({ sortBy: 'price', sortDirection: 'asc' }, baseConfig);
    expect(result.sort).toEqual({
      column: 'price',
      direction: 'asc',
      numeric: true,
      tiebreaker: 'id',
    });
  });

  describe('sortBy allowlisting (#14461)', () => {
    it('accepts a sortBy matching a configured field column', () => {
      const result = buildQuery({ sortBy: 'title' }, baseConfig);
      expect(result.sort).toEqual({ column: 'title', direction: 'desc', tiebreaker: 'id' });
    });

    it('accepts a sortBy matching the id column', () => {
      const result = buildQuery({ sortBy: 'id' }, baseConfig);
      // Already unique — no second sort key is added on top of it (#24914).
      expect(result.sort).toEqual({ column: 'id', direction: 'desc' });
    });

    it('accepts a sortBy matching a configured attribute column', () => {
      const configWithAttributes: InventoryResourceConfig = {
        ...baseConfig,
        attributes: { make: '"makeEn"' },
      };
      const result = buildQuery({ sortBy: '"makeEn"' }, configWithAttributes);
      expect(result.sort).toEqual({ column: '"makeEn"', direction: 'desc', tiebreaker: 'id' });
    });

    it('accepts a bare sortBy for a quoted configured column', () => {
      const wizardGeneratedConfig: InventoryResourceConfig = {
        ...baseConfig,
        idColumn: '"id"',
        updatedAtColumn: '"updatedAt"',
        fields: { title: '"title"', price: '"price"' },
      };

      const result = buildQuery({ sortBy: 'price', sortDirection: 'asc' }, wizardGeneratedConfig);

      expect(result.sort).toEqual({
        column: '"price"',
        direction: 'asc',
        numeric: true,
        tiebreaker: '"id"',
      });
    });

    describe('canonical Kasbly sort fields (#35913)', () => {
      it('sorts sortBy=price by the mapped quoted price column', () => {
        const config: InventoryResourceConfig = {
          ...baseConfig,
          fields: { title: 'title', price: '"salePrice"' },
        };
        const result = buildQuery({ sortBy: 'price', sortDirection: 'asc' }, config);
        expect(result.sort).toEqual({
          column: '"salePrice"',
          direction: 'asc',
          numeric: true,
          tiebreaker: 'id',
        });
        expect(result.ignoredFilters).toEqual([]);
      });

      it('sorts sortBy=price by a differently named column', () => {
        const config: InventoryResourceConfig = {
          ...baseConfig,
          fields: { title: 'name', price: 'sale_price' },
        };
        expect(buildQuery({ sortBy: 'price' }, config).sort.column).toBe('sale_price');
        expect(buildQuery({ sortBy: 'title' }, config).sort.column).toBe('name');
      });

      it('sorts price numerically but leaves other canonical sorts native', () => {
        expect(buildQuery({ sortBy: 'price' }, baseConfig).sort.numeric).toBe(true);
        expect(buildQuery({ sortBy: 'title' }, baseConfig).sort.numeric).toBeUndefined();
        expect(buildQuery({ sortBy: 'updatedAt' }, baseConfig).sort.numeric).toBeUndefined();
        expect(buildQuery({}, baseConfig).sort.numeric).toBeUndefined();
      });

      it('resolves sortBy=updatedAt to updatedAtColumn', () => {
        const config: InventoryResourceConfig = { ...baseConfig, updatedAtColumn: '"modified_at"' };
        const result = buildQuery({ sortBy: 'updatedAt', sortDirection: 'asc' }, config);
        expect(result.sort).toEqual({
          column: '"modified_at"',
          direction: 'asc',
          tiebreaker: 'id',
          isoTextInstant: true,
        });
        expect(result.ignoredFilters).toEqual([]);
      });

      it('compares ISO text timestamps by instant only for the updatedAt sort (#39099)', () => {
        expect(buildQuery({ sortBy: 'updatedAt' }, baseConfig).sort.isoTextInstant).toBe(true);
        expect(buildQuery({ sortBy: 'price' }, baseConfig).sort.isoTextInstant).toBeUndefined();
        expect(
          buildQuery({ sortBy: 'updatedAt' }, { ...baseConfig, updatedAtEpoch: 'ms' }).sort
            .isoTextInstant,
        ).toBeUndefined();
      });

      it.each(['s', 'ms'] as const)(
        'orders a mapped epoch (%s) update column numerically in the default and explicit sorts',
        (updatedAtEpoch) => {
          const config: InventoryResourceConfig = { ...baseConfig, updatedAtEpoch };
          const expected = {
            column: 'updatedAt',
            direction: 'desc',
            tiebreaker: 'id',
            epochText: true,
          };
          expect(buildQuery({}, config).sort).toEqual(expected);
          expect(buildQuery({ sortBy: 'updatedAt', sortDirection: 'desc' }, config).sort).toEqual(
            expected,
          );
          expect(buildQuery({ sortBy: 'updatedAt', sortDirection: 'asc' }, config).sort).toEqual({
            ...expected,
            direction: 'asc',
          });
          expect(getDefaultSort(config)).toEqual(expected);
        },
      );

      it('does not order epoch text for other sorts or without epoch units', () => {
        const config: InventoryResourceConfig = { ...baseConfig, updatedAtEpoch: 's' };
        expect(buildQuery({ sortBy: 'price' }, config).sort.epochText).toBeUndefined();
        expect(buildQuery({ sortBy: 'updatedAt' }, baseConfig).sort.epochText).toBeUndefined();
      });

      it('reports sortBy as ignored when price is a literal', () => {
        const config: InventoryResourceConfig = {
          ...baseConfig,
          fields: { title: 'title', price: "'0'" },
        };
        const result = buildQuery({ sortBy: 'price' }, config);
        expect(result.sort).toEqual({
          column: 'updatedAt',
          direction: 'desc',
          tiebreaker: 'id',
          isoTextInstant: true,
        });
        expect(result.ignoredFilters).toEqual(['sortBy']);
      });

      it('reports sortBy as ignored when updatedAt is not mapped', () => {
        const config: InventoryResourceConfig = { ...baseConfig, updatedAtColumn: undefined };
        const result = buildQuery({ sortBy: 'updatedAt' }, config);
        expect(result.sort).toEqual({ column: 'id', direction: 'desc' });
        expect(result.ignoredFilters).toEqual(['sortBy']);
      });

      it('reports sortBy as ignored for an unknown column and not when absent or empty', () => {
        expect(buildQuery({ sortBy: 'nonexistentColumn' }, baseConfig).ignoredFilters).toEqual([
          'sortBy',
        ]);
        expect(buildQuery({}, baseConfig).ignoredFilters).toEqual([]);
        expect(buildQuery({ sortBy: '' }, baseConfig).ignoredFilters).toEqual([]);
      });

      it('does not forward an unsafe mapped price expression into ORDER BY', () => {
        const config: InventoryResourceConfig = {
          ...baseConfig,
          fields: { title: 'title', price: 'CAST(amount AS numeric)' },
        };
        const result = buildQuery({ sortBy: 'price' }, config);
        expect(result.sort.column).toBe('updatedAt');
        expect(result.ignoredFilters).toEqual(['sortBy']);
      });
    });

    it('falls back to the default sort column when sortBy is not a known column', () => {
      const result = buildQuery({ sortBy: 'nonexistentColumn' }, baseConfig);
      expect(result.sort).toEqual({
        column: 'updatedAt',
        direction: 'desc',
        tiebreaker: 'id',
        isoTextInstant: true,
      });
    });

    it('falls back to the default sort column when sortBy is empty', () => {
      const result = buildQuery({ sortBy: '' }, baseConfig);
      expect(result.sort).toEqual({
        column: 'updatedAt',
        direction: 'desc',
        tiebreaker: 'id',
        isoTextInstant: true,
      });
    });

    it.each([
      '(CASE WHEN (SELECT 1)=1 THEN price ELSE 1/0 END)',
      'price; DROP TABLE "Car"; --',
      'price, (SELECT pg_sleep(5))',
      '(SELECT pg_sleep(5))',
      "price' OR '1'='1",
      'price/**/OR/**/1=1',
      'price ASC; SELECT pg_sleep(5)',
    ])(
      'falls back to the default sort column instead of forwarding the SQL injection payload %j',
      (payload) => {
        const result = buildQuery({ sortBy: payload }, baseConfig);
        expect(result.sort).toEqual({
          column: 'updatedAt',
          direction: 'desc',
          tiebreaker: 'id',
          isoTextInstant: true,
        });
      },
    );

    it('falls back to the idColumn when there is no updatedAtColumn and sortBy is malicious', () => {
      const configNoUpdatedAt: InventoryResourceConfig = {
        ...baseConfig,
        updatedAtColumn: undefined,
      };
      const result = buildQuery({ sortBy: '(SELECT pg_sleep(5))' }, configNoUpdatedAt);
      expect(result.sort).toEqual({ column: 'id', direction: 'desc' });
    });
  });
});

describe('lookup relations (#44260)', () => {
  const config: InventoryResourceConfig = {
    ...baseConfig,
    table: 'products',
    searchableColumns: ['title'],
    filterableColumns: {},
    relations: {
      brands__brand_id: {
        table: 'brands',
        foreignKey: '"id"',
        referenceKey: '"brand_id"',
        fields: { make: '"name"' },
        flatten: 'make',
        publishAs: 'make',
        lookup: true,
      },
    },
  };

  it('filters on the looked-up value of the listing row', () => {
    const { conditions, ignoredFilters } = buildQuery({ 'filter.make': 'Nike' }, config);

    expect(ignoredFilters).toEqual([]);
    expect(conditions).toEqual([
      {
        column: expect.stringMatching(
          /^\(SELECT .*"name"::text AS value FROM "public"\."brands" .*"id" = "public"\."products"\."brand_id" .* LIMIT 1\)$/,
        ),
        operator: '=',
        value: 'Nike',
      },
    ]);
  });

  it('searches the looked-up value', () => {
    const { conditions } = buildQuery({ search: 'Nike' }, config);

    expect(conditions.map((c) => c.column)).toEqual([
      'title',
      expect.stringContaining('FROM "public"."brands"'),
    ]);
  });

  it('keeps an explicit filter of the same name', () => {
    const { conditions } = buildQuery(
      { 'filter.make': 'Nike' },
      { ...config, filterableColumns: { make: { column: '"maker"', type: 'string' } } },
    );

    expect(conditions.map((c) => c.column)).toEqual(['"maker"']);
  });

  it('adds no filter for a flattened relation that is not a lookup', () => {
    const { ignoredFilters } = buildQuery(
      { 'filter.make': 'Nike' },
      {
        ...config,
        relations: {
          brands__brand_id: { ...config.relations!['brands__brand_id']!, lookup: false },
        },
      },
    );

    expect(ignoredFilters).toEqual(['make']);
  });
});

describe('splitConditions', () => {
  it('separates ILIKE from other conditions', () => {
    const conditions = [
      { column: 'title', operator: 'ILIKE' as const, value: 'test' },
      { column: 'year', operator: '=' as const, value: 2024 },
    ];
    const { searchConditions, filterConditions } = splitConditions(conditions);
    expect(searchConditions).toHaveLength(1);
    expect(filterConditions).toHaveLength(1);
  });
});

describe('priceUnit: minor (#44262)', () => {
  const config: InventoryResourceConfig = {
    table: 'products',
    idColumn: 'id',
    fields: { title: 'title', price: '"price_cents"', currency: "'SAR'" },
    priceUnit: 'minor',
    filterableColumns: {
      minPrice: { column: '"price_cents"', type: 'gte' },
      maxPrice: { column: 'price_cents', type: 'lte' },
      price: { column: '"price_cents"', type: 'string' },
      minStock: { column: 'stock', type: 'gte' },
    },
  };
  const perRow: InventoryResourceConfig = {
    ...config,
    fields: { ...config.fields, currency: 'currency' },
  };
  const raw: InventoryResourceConfig = { ...config, priceUnit: undefined };
  const converted = (divisor: string) =>
    `((${safeNumericRangeExpression('"price_cents"')}) / ${divisor})`;

  it.each([
    ['filter.minPrice', '>='],
    ['filter.maxPrice', '<='],
    ['filter.priceMin', '>='],
    ['filter.priceMax', '<='],
    ['filter.price', '='],
  ])('compares %s against the whole-currency amount', (param, operator) => {
    const [condition] = buildQuery({ [param]: '500' }, config).conditions;
    expect(condition).toMatchObject({ operator, value: 500 });
    expect(condition!.column.replaceAll('(price_cents::', '("price_cents"::')).toBe(
      converted('100'),
    );
  });

  it.each([
    ["'KWD'", '1000'],
    ["'JPY'", '1'],
  ])('divides by the fixed currency %s', (currency, divisor) => {
    const [condition] = buildQuery(
      { 'filter.minPrice': '5' },
      { ...config, fields: { ...config.fields, currency } },
    ).conditions;
    expect(condition!.column).toBe(converted(divisor));
  });

  it('picks the divisor per row when the currency is a column', () => {
    const [condition] = buildQuery({ 'filter.minPrice': '5' }, perRow).conditions;
    expect(condition!.column).toContain('upper(btrim(currency::text,');
    expect(condition!.column).toContain("'JPY'");
    expect(condition!.column).toContain("'OMR', 'TND') THEN 1000 ELSE 100 END");
  });

  it('leaves filters on other columns and rejects a non-numeric price', () => {
    expect(buildQuery({ 'filter.minStock': '5' }, config).conditions[0]!.column).toBe(
      safeNumericRangeExpression('stock'),
    );
    expect(() => buildQuery({ 'filter.price': 'cheap' }, config)).toThrow(/finite number/);
  });

  it.each(['price', 'price_cents'])('sorts sortBy=%s by the converted amount', (sortBy) => {
    expect(buildQuery({ sortBy }, perRow).sort).toMatchObject({
      column: '"price_cents"',
      numeric: true,
      minorUnitCurrency: 'currency',
    });
  });

  it('orders the database rows by the whole-currency amount', () => {
    const fixed = { ...config, fields: { ...config.fields, currency: "'KWD'" } };
    const { sort } = buildQuery({ sortBy: 'price', sortDirection: 'asc' }, fixed);
    expect(buildOrderByClause(sort)).toBe(`${converted('1000')} ASC NULLS LAST, id DESC`);
    expect(() => buildOrderByClause({ ...sort, minorUnitCurrency: 'x; DROP TABLE t' })).toThrow(
      /unsafe column expression/,
    );
  });

  it('does not convert another sort', () => {
    expect(buildQuery({ sortBy: 'title' }, config).sort).not.toHaveProperty('minorUnitCurrency');
    expect(buildQuery({}, config).sort).not.toHaveProperty('minorUnitCurrency');
  });

  it('builds the same query as before without an answer or for whole currency', () => {
    for (const unchanged of [raw, { ...config, priceUnit: 'whole' as const }]) {
      const query = buildQuery({ 'filter.minPrice': '5', sortBy: 'price' }, unchanged);
      expect(query.conditions).toEqual([
        { column: safeNumericRangeExpression('"price_cents"'), operator: '>=', value: 5 },
      ]);
      expect(query.sort).toEqual({
        column: '"price_cents"',
        direction: 'desc',
        numeric: true,
        tiebreaker: 'id',
      });
      expect(buildQuery({ 'filter.price': '5' }, unchanged).conditions).toEqual([
        { column: '"price_cents"', operator: '=', value: '5' },
      ]);
    }
  });
});

describe('priceFallback (#44473)', () => {
  const config: InventoryResourceConfig = {
    table: 'products',
    idColumn: 'id',
    fields: { title: 'title', price: '"sale_price"', currency: "'SAR'" },
    priceFallback: '"regular_price"',
    filterableColumns: {
      minPrice: { column: '"sale_price"', type: 'gte' },
      maxPrice: { column: 'sale_price', type: 'lte' },
      minRegular: { column: '"regular_price"', type: 'gte' },
    },
  };
  const effective = (sale: string) => fallbackPriceExpression(sale, '"regular_price"');

  it('takes the regular price when the sale price is empty or not above 0', () => {
    expect(effective('"sale_price"')).toBe(
      `CASE WHEN "sale_price" IS NULL OR btrim("sale_price"::text COLLATE "default", ${BTRIM_CHARS}) = '' ` +
        `OR (${safeNumericRangeExpression('"sale_price"')}) <= 0 ` +
        `THEN ${safeNumericRangeExpression('"regular_price"')} ` +
        `ELSE ${safeNumericRangeExpression('"sale_price"')} END`,
    );
  });

  it('compares the price filters against the published price', () => {
    const { conditions } = buildQuery(
      { 'filter.minPrice': '5', 'filter.maxPrice': '9', 'filter.minRegular': '1' },
      config,
    );
    expect(conditions).toEqual([
      { column: effective('"sale_price"'), operator: '>=', value: 5 },
      { column: effective('sale_price'), operator: '<=', value: 9 },
      { column: safeNumericRangeExpression('"regular_price"'), operator: '>=', value: 1 },
    ]);
  });

  it.each(['price', 'sale_price'])('sorts sortBy=%s by the published price', (sortBy) => {
    const { sort } = buildQuery({ sortBy, sortDirection: 'asc' }, config);
    expect(buildOrderByClause(sort)).toBe(`${effective('"sale_price"')} ASC NULLS LAST, id DESC`);
    expect(() => buildOrderByClause({ ...sort, priceFallbackColumn: 'x; DROP TABLE t' })).toThrow(
      /unsafe column expression/,
    );
  });

  it('converts both columns from the smallest unit', () => {
    const minor: InventoryResourceConfig = { ...config, priceUnit: 'minor' };
    const converted = `((${effective('"sale_price"')}) / 100)`;
    const query = buildQuery({ 'filter.minPrice': '5', sortBy: 'price' }, minor);
    expect(query.conditions[0]!.column).toBe(converted);
    expect(buildOrderByClause(query.sort)).toBe(`${converted} DESC NULLS LAST, id DESC`);
  });

  it('leaves a declined fallback on the stored column', () => {
    const query = buildQuery(
      { 'filter.minPrice': '5', sortBy: 'price' },
      { ...config, priceFallback: false },
    );
    expect(query.conditions[0]!.column).toBe(safeNumericRangeExpression('"sale_price"'));
    expect(query.sort).not.toHaveProperty('priceFallbackColumn');
  });
});

describe('lists through a join table (#44472)', () => {
  const relation = {
    table: 'product_categories',
    foreignKey: '"product_id"',
    referenceKey: '"id"',
    fields: { category: '"name"' },
    flatten: 'category',
    publishAs: 'category',
    through: { table: 'categories', column: '"category_id"', key: '"id"' },
    orderBy: { column: '"position"', direction: 'asc' as const },
    filter: 'hidden IS NOT TRUE',
  };
  const config: InventoryResourceConfig = {
    ...baseConfig,
    table: 'products',
    searchableColumns: ['title'],
    filterableColumns: {},
    relations: { product_categories__category_id: relation },
  };
  const source =
    '(SELECT "__kasbly_join"."product_id" AS "product_id", "__kasbly_join"."position" AS "position", ' +
    '"__kasbly_far"."name" AS "name" FROM (SELECT "product_id", "position", "category_id" FROM ' +
    '"public"."product_categories" WHERE (hidden IS NOT TRUE)) AS "__kasbly_join" JOIN ' +
    '"public"."categories" AS "__kasbly_far" ON "__kasbly_far"."id" = "__kasbly_join"."category_id")';

  it('filters on any value in the list, not only the first', () => {
    const { conditions, ignoredFilters } = buildQuery({ 'filter.category': 'Bags' }, config);

    expect(ignoredFilters).toEqual([]);
    expect(conditions).toEqual([
      {
        column:
          'SELECT __kasbly_search_relation."name"::text AS value ' +
          `FROM ${source} AS __kasbly_search_relation ` +
          'WHERE __kasbly_search_relation."product_id" = "public"."products"."id" ' +
          'ORDER BY __kasbly_search_relation."position" ASC NULLS LAST, ' +
          '(__kasbly_search_relation."name")::text ASC NULLS LAST',
        operator: 'ANY ILIKE',
        value: 'Bags',
      },
    ]);
    expect(splitConditions(conditions).filterConditions).toHaveLength(1);
  });

  it('searches the names', () => {
    const { conditions } = buildQuery({ search: 'Shoes' }, config);

    expect(conditions.map((c) => c.column)).toEqual(['title', expect.stringContaining(source)]);
  });

  it('adds no filter once the probe leaves the relation out', () => {
    const excluded = { ...config };
    excludeRelationFromSearch(excluded, 'product_categories__category_id');

    expect(buildQuery({ 'filter.category': 'Bags' }, excluded).ignoredFilters).toEqual([
      'category',
    ]);
  });
});

describe('translated JSON columns (#44691)', () => {
  const config: InventoryResourceConfig = {
    table: 'products',
    idColumn: 'id',
    publishLanguage: 'ar',
    translatedColumns: ['"name"'],
    fields: { title: '"name"', price: 'price' },
    searchableColumns: ['"name"', 'sku'],
    filterableColumns: { category: { column: '"name"', type: 'string' } },
    relations: {
      brand: {
        table: 'brands',
        foreignKey: 'id',
        referenceKey: 'brand_id',
        fields: { make: '"name"' },
        flatten: 'make',
        publishAs: 'make',
        lookup: true,
        translated: true,
      },
    },
  };
  const query = buildQuery(
    { search: 'x', 'filter.category': 'a', 'filter.make': 'b', sortBy: 'title' },
    config,
  );
  const column = (operator: string, value: string) =>
    query.conditions.find((c) => c.operator === operator && c.value === value)!.column;

  it('searches every stored language of a translated column and lookup', () => {
    const [name, sku, brand] = getSearchableColumns(config);
    expect(name).toContain('string_agg("__kasbly_translation".value');
    expect(name).toContain('jsonb_each(to_jsonb("name"))');
    expect(sku).toBe('sku');
    expect(brand).toContain('jsonb_each(to_jsonb(__kasbly_search_relation."name"))');
    expect(brand).toContain('string_agg("__kasbly_translation".value');
  });

  it('filters and sorts by the published language', () => {
    const published = `ORDER BY "__kasbly_translation".key = 'ar' DESC`;
    expect(column('=', 'a')).toContain(published);
    expect(column('=', 'b')).toContain(published);
    expect(buildOrderByClause(query.sort)).toContain(published);
  });

  it('leaves columns that are not translated as they were', () => {
    const plain = buildQuery(
      { sortBy: 'price' },
      { ...config, translatedColumns: undefined, relations: undefined },
    );
    expect(plain.sort.translationLanguage).toBeUndefined();
    expect(
      getSearchableColumns({ ...config, translatedColumns: [], relations: undefined }),
    ).toEqual(['"name"', 'sku']);
  });

  it('refuses a language code or column that could carry SQL', () => {
    expect(() =>
      buildOrderByClause({
        column: '"name"',
        direction: 'asc',
        translationLanguage: "ar' OR '1'='1",
      }),
    ).toThrow('unsafe language code');
    const parse = (inventory: object) =>
      connectorConfigSchema.shape.resources.shape.inventory.safeParse({
        table: 'products',
        idColumn: 'id',
        fields: { title: '"name"', price: 'price', currency: "'SAR'" },
        ...inventory,
      }).success;
    expect(parse({ publishLanguage: 'pt-BR', translatedColumns: ['"name"'] })).toBe(true);
    expect(parse({ publishLanguage: "ar'; --", translatedColumns: ['"name"'] })).toBe(false);
    expect(parse({ publishLanguage: 'ar', translatedColumns: ['name) --'] })).toBe(false);
    expect(parse({ translatedColumns: ['"name"'] })).toBe(false);
  });
});
