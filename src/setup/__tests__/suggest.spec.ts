import { describe, it, expect, vi } from 'vitest';

const { knexMock } = vi.hoisted(() => ({ knexMock: vi.fn() }));

// Reads run inside a transaction; send them all to the pool's `raw` mock.
vi.mock('knex', () => ({
  default: () => {
    const db = knexMock() as { raw: (sql: string, bindings?: unknown) => unknown };
    return {
      ...db,
      transaction: async (run: (trx: unknown) => unknown) =>
        run({
          raw: (sql: string, bindings?: unknown) =>
            sql.startsWith('SET LOCAL') ? undefined : db.raw(sql, bindings),
        }),
    };
  },
}));

import { introspectDatabase } from '../introspect.js';
import {
  assignAttributeKeys,
  suggestFieldMappings,
  suggestPriceFallback,
  suggestIdColumn,
  suggestUpdatedAtColumn,
  suggestPublishedColumns,
  suggestInStockFilter,
  suggestStockTables,
  suggestSoftDeleteColumns,
  suggestRelations,
  suggestLookups,
  suggestJoins,
  statusIdColumns,
  findStatusLookup,
  statusFromName,
  statusFromFlag,
  suggestSoldColumn,
  suggestSearchableColumns,
  getSearchableColumnDefault,
  getInStockFilterDefault,
  suggestFilterableColumns,
  isAttributeEligibleColumn,
  isTagListColumn,
  isTextColumn,
  classifyRelationType,
  suggestJoinColumn,
  suggestReferenceColumn,
  isListingUrlColumn,
  isMinorUnitColumnName,
} from '../suggest.js';
import type { IntrospectedColumn, IntrospectedTable, ForeignKeyInfo } from '../introspect.js';
import { pickImageUrlColumn } from '../relation-columns.js';

function col(name: string, type = 'text', isPrimaryKey = false): IntrospectedColumn {
  return { name, type, nullable: true, isPrimaryKey };
}

describe('suggestFieldMappings', () => {
  it('maps common column names to standard fields', () => {
    const columns = [
      col('id', 'integer', true),
      col('title', 'text'),
      col('price', 'numeric'),
      col('description', 'text'),
      col('category', 'text'),
    ];

    const suggestions = suggestFieldMappings(columns);
    const mapped = new Map(suggestions.map((s) => [s.suggestedMapping, s.columnName]));

    expect(mapped.get('title')).toBe('title');
    expect(mapped.get('price')).toBe('price');
    expect(mapped.get('description')).toBe('description');
    expect(mapped.get('category')).toBe('category');
  });

  it('still suggests a text column named price (#38635)', () => {
    const suggestions = suggestFieldMappings([
      col('id', 'integer', true),
      col('title', 'text'),
      col('price', 'text'),
      col('currency', 'text'),
    ]);

    expect(suggestions).toContainEqual(
      expect.objectContaining({ columnName: 'price', suggestedMapping: 'price' }),
    );
  });

  it('prefers the selling price over an earlier acquisition cost column (#39097)', () => {
    const suggestions = suggestFieldMappings([
      col('id', 'integer', true),
      col('title', 'text'),
      col('cost', 'numeric'),
      col('price', 'numeric'),
    ]);

    const priceMappings = suggestions.filter((s) => s.suggestedMapping === 'price');
    expect(priceMappings).toHaveLength(1);
    expect(priceMappings[0]?.columnName).toBe('price');
  });

  it('still falls back to cost when no selling-price column exists', () => {
    const suggestions = suggestFieldMappings([
      col('id', 'integer', true),
      col('title', 'text'),
      col('cost', 'numeric'),
    ]);

    expect(suggestions).toContainEqual(
      expect.objectContaining({ columnName: 'cost', suggestedMapping: 'price' }),
    );
  });

  it.each([
    'selling_price',
    'sellingPrice',
    'regular_price',
    'unit_price',
    'retail_price',
    'list_price',
    'current_price',
    'final_price',
    'price_sar',
    'selling_price_aed',
    'regularPriceUsd',
  ])('suggests %s as the price over stock and an acquisition cost (#43656)', (name) => {
    const suggestions = suggestFieldMappings([
      col('id', 'integer', true),
      col('stock', 'integer'),
      col('cost', 'numeric'),
      col(name, 'numeric'),
    ]);

    expect(suggestions.find((s) => s.suggestedMapping === 'price')?.columnName).toBe(name);
  });

  it('prefers the price charged over a list price, whatever the column order', () => {
    for (const [listed, charged] of [
      ['regular_price', 'sale_price'],
      ['list_price', 'selling_price_sar'],
      ['price_usd', 'price'],
    ] as const) {
      const suggestions = suggestFieldMappings([col(listed, 'numeric'), col(charged, 'numeric')]);

      expect(suggestions.find((s) => s.suggestedMapping === 'price')?.columnName).toBe(charged);
    }
  });

  it('preselects the published language of title, description and category', () => {
    const columns = ['name_en', 'name_ar', 'description_en', 'description_ar', 'category_en'].map(
      (name) => col(name),
    );
    const mapped = (language: string) =>
      Object.fromEntries(
        suggestFieldMappings([...columns, col('category_ar')], language).map((s) => [
          s.suggestedMapping,
          s.columnName,
        ]),
      );

    for (const language of ['ar', 'en']) {
      expect(mapped(language)).toEqual({
        title: `name_${language}`,
        description: `description_${language}`,
        category: `category_${language}`,
      });
    }
    const plain = suggestFieldMappings([...columns, col('description'), col('category')], 'ar');
    expect(plain.map((s) => s.columnName)).toEqual(
      expect.arrayContaining(['name_ar', 'description', 'category']),
    );
  });

  it.each(['product_title', 'listingTitle', 'item_name', 'product_title_ar'])(
    'suggests %s as the title over the SKU (#43656)',
    (name) => {
      const suggestions = suggestFieldMappings([col('sku'), col(name)]);

      expect(suggestions.find((s) => s.suggestedMapping === 'title')?.columnName).toBe(name);
    },
  );

  it('does not treat stock, year or formatted_price as a price', () => {
    const suggestions = suggestFieldMappings([
      col('stock', 'integer'),
      col('year', 'integer'),
      col('formatted_price', 'text'),
    ]);

    expect(suggestions.some((s) => s.suggestedMapping === 'price')).toBe(false);
  });

  it('suggests a row-level image column as the images field', () => {
    const suggestions = suggestFieldMappings([col('id', 'integer', true), col('image_urls')]);

    expect(suggestions).toContainEqual(
      expect.objectContaining({ columnName: 'image_urls', suggestedMapping: 'images' }),
    );
  });

  it('maps attribute columns', () => {
    const columns = [
      col('id', 'integer', true),
      col('makeEn', 'text'),
      col('year', 'integer'),
      col('color', 'text'),
      col('kilometers', 'integer'),
      col('transmission', 'text'),
    ];

    const suggestions = suggestFieldMappings(columns);
    const attrs = suggestions.filter((s) => s.mappingType === 'attribute');

    expect(attrs.some((a) => a.suggestedMapping === 'year')).toBe(true);
    expect(attrs.some((a) => a.suggestedMapping === 'color')).toBe(true);
    expect(attrs.some((a) => a.suggestedMapping === 'kilometers')).toBe(true);
    expect(attrs.some((a) => a.suggestedMapping === 'mileage')).toBe(false);
    expect(attrs.some((a) => a.suggestedMapping === 'transmission')).toBe(true);
  });

  it.each(['kilometers', 'km', 'odometer', 'mileage'])(
    'maps odometer column %s onto kilometers, not mileage',
    (columnName) => {
      const suggestions = suggestFieldMappings([
        col('id', 'integer', true),
        col(columnName, 'integer'),
      ]);

      expect(suggestions).toContainEqual(
        expect.objectContaining({
          columnName,
          suggestedMapping: 'kilometers',
          mappingType: 'attribute',
        }),
      );
      expect(suggestions.some((suggestion) => suggestion.suggestedMapping === 'mileage')).toBe(
        false,
      );
    },
  );

  it('keeps the first matching column for each attribute target', () => {
    const columns = [
      col('id', 'integer', true),
      col('makeEn', 'text'),
      col('makeAr', 'text'),
      col('engineSize', 'numeric'),
      col('engineType', 'text'),
    ];

    const attributes = suggestFieldMappings(columns).filter(
      (suggestion) => suggestion.mappingType === 'attribute',
    );

    expect(attributes).toEqual([
      expect.objectContaining({ columnName: 'makeEn', suggestedMapping: 'make' }),
      expect.objectContaining({ columnName: 'engineSize', suggestedMapping: 'enginePower' }),
    ]);
  });

  it.each([
    ['fuelType', 'fuel_type', [col('fuel_economy', 'numeric'), col('fuel_type')]],
    ['fuelType', 'fuel', [col('fuel_card'), col('fuel')]],
    ['make', 'make', [col('brand'), col('make')]],
    ['make', 'brand', [col('make_notes'), col('brand')]],
    ['model', 'model', [col('model_code'), col('model')]],
    ['color', 'color', [col('colour'), col('color')]],
    ['kilometers', 'kilometers', [col('mileage', 'integer'), col('kilometers', 'integer')]],
    [
      'enginePower',
      'engine_power',
      [col('engine_size', 'numeric'), col('engine_power', 'numeric')],
    ],
  ])(
    'gives %s to the exact column %s over an earlier loose match (#44052)',
    (target, name, cols) => {
      const suggestions = suggestFieldMappings(cols);

      expect(
        suggestions.filter((s) => s.suggestedMapping === target).map((s) => s.columnName),
      ).toEqual([name]);
    },
  );

  it('never claims a numeric column as the fuel type (#44052)', () => {
    const suggestions = suggestFieldMappings([
      col('fuel_economy', 'numeric'),
      col('fuel_type', 'integer'),
    ]);

    expect(suggestions.some((s) => s.suggestedMapping === 'fuelType')).toBe(false);
  });

  it.each(['powerWatts', 'power_watts', 'powerVolts', 'power_amps', 'powerBtu'])(
    'leaves the non-automotive power column %s unmapped instead of renaming it to enginePower (#39100)',
    (columnName) => {
      const suggestions = suggestFieldMappings([
        col('id', 'integer', true),
        col(columnName, 'numeric'),
      ]);

      expect(suggestions.some((s) => s.columnName === columnName)).toBe(false);
    },
  );

  it.each(['power', 'enginePower', 'engine_size', 'horsepower', 'hp', 'power_kw'])(
    'still maps the automotive column %s onto enginePower (#39100)',
    (columnName) => {
      const suggestions = suggestFieldMappings([
        col('id', 'integer', true),
        col(columnName, 'numeric'),
      ]);

      expect(suggestions).toContainEqual(
        expect.objectContaining({ columnName, suggestedMapping: 'enginePower' }),
      );
    },
  );

  it('maps a `model_year` column to the `year` attribute and a plain `model` column to `model`, instead of `model` claiming both (#28985)', () => {
    // Regression test: `model` used to be checked before `year` in
    // ATTRIBUTE_PATTERNS, and its pattern (`/model/i`) is unanchored, so it
    // claimed `model_year` before `year`'s own `^model_?year$` pattern ever
    // got a turn — leaving the real `model` text column unmapped and no
    // minYear/maxYear filter ever produced.
    const columns = [
      col('id', 'integer', true),
      col('title', 'text'),
      col('price', 'numeric'),
      col('make', 'text'),
      col('model_year', 'integer'),
      col('model', 'text'),
    ];

    const suggestions = suggestFieldMappings(columns);
    const attributeMappings = new Map(
      suggestions
        .filter((s) => s.mappingType === 'attribute')
        .map((s) => [s.columnName, s.suggestedMapping]),
    );

    expect(attributeMappings.get('model_year')).toBe('year');
    expect(attributeMappings.get('model')).toBe('model');
  });

  it('suggests a listing-URL column as the `url` attribute, so resolvePublicListingUrl can build a customer link (#25311)', () => {
    for (const columnName of ['url', 'listing_url', 'listingUrl', 'link', 'product_url']) {
      const suggestions = suggestFieldMappings([col('id', 'integer', true), col(columnName)]);

      expect(suggestions).toContainEqual(
        expect.objectContaining({
          columnName,
          suggestedMapping: 'url',
          mappingType: 'attribute',
        }),
      );
    }
  });

  it('suggests a Woo/WordPress-shaped listing-URL column (permalink/href/canonical_url/product_link/page_url) as the `url` attribute too (#28246)', () => {
    for (const columnName of [
      'permalink',
      'href',
      'canonical_url',
      'canonicalUrl',
      'product_link',
      'productLink',
      'page_url',
      'pageUrl',
    ]) {
      const suggestions = suggestFieldMappings([col('id', 'integer', true), col(columnName)]);

      expect(suggestions).toContainEqual(
        expect.objectContaining({
          columnName,
          suggestedMapping: 'url',
          mappingType: 'attribute',
        }),
      );
    }
  });

  it('skips foreign key and timestamp columns for attributes', () => {
    const columns = [
      col('id', 'integer', true),
      col('tenantId', 'text'),
      col('createdAt', 'timestamp'),
      col('updatedAt', 'timestamp'),
    ];

    const suggestions = suggestFieldMappings(columns);
    const attrNames = suggestions.map((s) => s.columnName);
    expect(attrNames).not.toContain('tenantId');
    expect(attrNames).not.toContain('createdAt');
    expect(attrNames).not.toContain('updatedAt');
  });
});

describe('assignAttributeKeys (#44052)', () => {
  it('skips a later column, with a note, when its own name is already the key of another', () => {
    const { keyByColumn, notes } = assignAttributeKeys({
      selectedColumns: ['permalink', 'url'],
      suggestedAttributes: new Map([['permalink', 'url']]),
      listingUrlColumn: undefined,
    });

    expect([...keyByColumn]).toEqual([['permalink', 'url']]);
    expect(notes).toEqual([expect.stringContaining('column "url" was not published')]);
  });
});

describe('isListingUrlColumn', () => {
  it('matches every listing-URL naming convention, including the Woo/WordPress-shaped ones (#28246)', () => {
    for (const columnName of [
      'url',
      'listing_url',
      'listingUrl',
      'link',
      'product_url',
      'permalink',
      'href',
      'canonical_url',
      'product_link',
      'page_url',
    ]) {
      expect(isListingUrlColumn(columnName)).toBe(true);
    }
  });

  it('does not match unrelated column names', () => {
    for (const columnName of ['title', 'price', 'image_urls', 'handle', 'sku']) {
      expect(isListingUrlColumn(columnName)).toBe(false);
    }
  });
});

describe('suggestIdColumn', () => {
  it('prefers primary key', () => {
    const columns = [col('uuid', 'uuid', true), col('id', 'integer')];
    expect(suggestIdColumn(columns)).toBe('uuid');
  });

  it('does not infer uniqueness from an id column name', () => {
    const columns = [col('id', 'integer'), col('name', 'text')];
    expect(suggestIdColumn(columns)).toBeNull();
  });

  it('does not suggest one member of a composite key, even when named id', () => {
    expect(
      suggestIdColumn([col('tenant_id', 'integer', true), col('sku', 'text', true)]),
    ).toBeNull();
    expect(
      suggestIdColumn([col('tenant_id', 'integer', true), col('id', 'text', true)]),
    ).toBeNull();
  });

  it('returns null when no id-like column', () => {
    const columns = [col('foo', 'text'), col('bar', 'text')];
    expect(suggestIdColumn(columns)).toBeNull();
  });
});

describe('suggestUpdatedAtColumn', () => {
  it('finds updatedAt', () => {
    const columns = [col('id'), col('updatedAt', 'timestamp'), col('createdAt', 'timestamp')];
    expect(suggestUpdatedAtColumn(columns)).toBe('updatedAt');
  });

  it('finds modified_at', () => {
    const columns = [col('id'), col('modified_at', 'timestamp')];
    expect(suggestUpdatedAtColumn(columns)).toBe('modified_at');
  });

  it('returns null when none found', () => {
    const columns = [col('id'), col('name')];
    expect(suggestUpdatedAtColumn(columns)).toBeNull();
  });
});

/** The clauses a list of row filters would save, without the question text. */
const expressions = (suggested: Array<{ expression: string }>) =>
  suggested.map((filter) => filter.expression);

describe('suggestPublishedColumns', () => {
  it.each([
    'published',
    'is_active',
    'active',
    'is_published',
    'visible',
    'is_visible',
    'enabled',
    'is_enabled',
    'isVisible',
  ])('uses a boolean predicate for %s', (column) => {
    expect(expressions(suggestPublishedColumns([col(column, 'boolean')]))).toEqual([
      `${column} = true`,
    ]);
  });

  it.each(['smallint', 'integer', 'bigint', 'numeric'])(
    'uses a nonzero predicate for a %s published flag',
    (type) => {
      expect(expressions(suggestPublishedColumns([col('is_active', type)]))).toEqual([
        'is_active <> 0',
      ]);
    },
  );

  it.each(['date', 'timestamp without time zone', 'timestamp with time zone', 'timestamptz'])(
    'offers a %s published_at as published on or before now (#45528)',
    (type) => {
      const column = { ...col('published_at', type), nullable: false };

      expect(suggestPublishedColumns([column])).toEqual([
        {
          column: 'published_at',
          expression: 'published_at <= now()',
          question: 'Only expose items published on or before now? (detected column: published_at)',
        },
      ]);
    },
  );

  it('asks about every published column, not only the first (#45528)', () => {
    const columns = [
      col('is_active', 'boolean'),
      col('publishedAt', 'timestamp'),
      col('enabled', 'boolean'),
    ];

    expect(expressions(suggestPublishedColumns(columns))).toEqual([
      'is_active = true',
      'publishedAt <= now()',
      'enabled = true',
    ]);
  });

  it('says that an empty value hides the row when the column can be empty (#45528)', () => {
    const [filter] = suggestPublishedColumns([{ ...col('is_visible', 'boolean'), nullable: true }]);

    expect(filter?.question).toContain('rows where it is empty are hidden');
  });

  it('skips text flags and times of day without guessing', () => {
    expect(suggestPublishedColumns([col('is_active', 'text')])).toEqual([]);
    expect(suggestPublishedColumns([col('published_at', 'text')])).toEqual([]);
    expect(suggestPublishedColumns([col('published_at', 'time without time zone')])).toEqual([]);
    expect(suggestPublishedColumns([col('name')])).toEqual([]);
  });
});

describe('suggestInStockFilter', () => {
  it('finds boolean availability columns and numeric stock columns', () => {
    expect(suggestInStockFilter([col('in_stock', 'boolean')])).toEqual({
      column: 'in_stock',
      expression: 'in_stock = true',
    });
    expect(suggestInStockFilter([col('quantity', 'integer')])).toEqual({
      column: 'quantity',
      expression: 'quantity > 0',
    });
  });

  it.each([
    ['is_in_stock', 'boolean', 'is_in_stock = true'],
    ['isInStock', 'boolean', 'isInStock = true'],
    ['stock_quantity', 'integer', 'stock_quantity > 0'],
    ['stockQuantity', 'integer', 'stockQuantity > 0'],
    ['qty', 'integer', 'qty > 0'],
    ['inventory_quantity', 'integer', 'inventory_quantity > 0'],
    ['inventoryQuantity', 'integer', 'inventoryQuantity > 0'],
  ])('finds %s platform availability columns', (column, type, expression) => {
    expect(suggestInStockFilter([col(column, type)])).toEqual({ column, expression });
  });

  it('skips stock-shaped columns with unsupported types', () => {
    expect(suggestInStockFilter([col('stock', 'text')])).toBeNull();
  });
});

describe('getSearchableColumnDefault', () => {
  it('pre-checks identifier columns an older file never listed, but keeps other unchecked choices', () => {
    for (const name of ['sku', 'barcode', 'vin', 'ean', 'upc']) {
      expect(getSearchableColumnDefault(name, `"${name}"`, ['"title"'], false)).toBe(true);
    }
    expect(getSearchableColumnDefault('notes', '"notes"', ['"title"'], true)).toBe(false);
    expect(getSearchableColumnDefault('title', '"title"', ['"title"'], false)).toBe(true);
  });

  it('treats a saved bare identifier as the same column as its quoted form', () => {
    expect(getSearchableColumnDefault('title', '"title"', ['title'], false)).toBe(true);
    expect(getSearchableColumnDefault('title', '"title"', ['TITLE'], false)).toBe(true);
  });

  it('uses the fresh suggestion when there is no existing list', () => {
    expect(getSearchableColumnDefault('notes', '"notes"', undefined, true)).toBe(true);
    expect(getSearchableColumnDefault('notes', '"notes"', undefined, false)).toBe(false);
  });

  it('keeps all columns unchecked when the saved list is empty', () => {
    expect(getSearchableColumnDefault('title', '"title"', [], true)).toBe(false);
    expect(getSearchableColumnDefault('sku', '"sku"', [], true)).toBe(false);
  });
});

describe('getInStockFilterDefault', () => {
  it('defaults to Yes when the existing filter has no stock predicate', () => {
    expect(getInStockFilterDefault(undefined, '"qty"', '"qty" > 0')).toBe(true);
    expect(
      getInStockFilterDefault('"published" = true AND "deletedAt" IS NULL', '"qty"', '"qty" > 0'),
    ).toBe(true);
  });

  it('stays Yes when the stock predicate is already there and No when the operator filtered the column differently', () => {
    expect(getInStockFilterDefault('"qty" > 0 AND "deletedAt" IS NULL', '"qty"', '"qty" > 0')).toBe(
      true,
    );
    expect(getInStockFilterDefault('"qty" >= 5', '"qty"', '"qty" > 0')).toBe(false);
  });

  it.each([
    '("stock" > 0 OR "backorder" = true) AND "published" = true',
    '"stock" > 0 OR "backorder" = true',
    'published = true AND (stock > 0 OR backorder = true)',
    'STOCK >= 5',
    '"stock" > 0 AND "published" = true OR "backorder" = true',
    "note <> 'it''s gone' AND (stock > 0 OR backorder = true)",
    "-- merchant's rule\n(stock > 0 OR backorder = true)",
  ])('defaults to No when the column is used outside a top-level AND clause: %s', (filter) => {
    expect(getInStockFilterDefault(filter, '"stock"', '"stock" > 0')).toBe(false);
  });

  it.each([
    'published = true AND stock > 0',
    "note <> 'out of stock'",
    '"stock_status" = 1 AND backorder_stock > 0',
    '-- stock rules live in the view\npublished = true',
  ])('defaults to Yes for a top-level clause or an unmentioned column: %s', (filter) => {
    expect(getInStockFilterDefault(filter, '"stock"', '"stock" > 0')).toBe(true);
  });
});

describe('suggestSoftDeleteColumns', () => {
  it.each(['deletedAt', 'deleted_at', 'removed_at', 'archived_at'])('finds %s', (column) => {
    expect(expressions(suggestSoftDeleteColumns([col(column, 'timestamp')]))).toEqual([
      `${column} IS NULL`,
    ]);
  });

  it.each([
    'is_deleted',
    'deleted',
    'isDeleted',
    'is_removed',
    'is_archived',
    'archived',
    'disabled',
    'is_disabled',
    'hidden',
    'is_hidden',
  ])('keeps rows where the yes/no %s flag is not true, empty ones too (#45528)', (column) => {
    expect(expressions(suggestSoftDeleteColumns([col(column, 'boolean')]))).toEqual([
      `${column} IS NOT TRUE`,
    ]);
  });

  it('keeps rows where a 0/1 flag is 0 or empty (#45528)', () => {
    expect(expressions(suggestSoftDeleteColumns([col('is_deleted', 'smallint')]))).toEqual([
      'COALESCE(is_deleted, 0) = 0',
    ]);
  });

  it('asks about every column and names what it excludes (#45528)', () => {
    const suggested = suggestSoftDeleteColumns([
      col('deleted_at', 'timestamp'),
      { ...col('archived', 'boolean'), nullable: true },
      { ...col('is_hidden', 'boolean'), nullable: false },
    ]);

    expect(suggested.map((filter) => filter.question)).toEqual([
      'Exclude soft-deleted items? (detected column: deleted_at)',
      'Exclude archived items? (detected column: archived; rows where it is empty stay listed)',
      'Exclude hidden items? (detected column: is_hidden)',
    ]);
  });

  it('skips text flags and look-alike names', () => {
    const columns = [col('hidden', 'text'), col('deleted_by', 'integer'), col('undeleted', 'bool')];

    expect(suggestSoftDeleteColumns(columns)).toEqual([]);
  });
});

describe('suggestRelations', () => {
  it.each(['catalog', 'archive'])(
    'only suggests photos when their products FK targets the selected catalog schema (%s)',
    async (targetSchema) => {
      const photoKey = {
        constraint_name: 'photos_product_id_fkey',
        from_table: 'photos',
        from_column: 'product_id',
        to_table: 'products',
        to_column: 'id',
      };
      const db = {
        raw: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce({ rows: [] })
          .mockImplementationOnce(async (sql: string) => ({
            // Model the namespace predicate over catalog.photos -> {schema}.products.
            rows:
              /fcl\.relnamespace\s*=\s*cl\.relnamespace/.test(sql) && targetSchema !== 'catalog'
                ? []
                : [photoKey],
          })),
      };
      knexMock.mockReturnValueOnce(db);
      const { result } = await introspectDatabase({
        type: 'postgres',
        host: 'database.example.com',
        port: 5432,
        database: 'inventory',
        user: 'connector',
        password: 'secret',
        ssl: false,
        schema: 'catalog',
      });
      const tables: IntrospectedTable[] = [
        { name: 'products', kind: 'table', rowCount: 1, columns: [col('id', 'integer', true)] },
        {
          name: 'photos',
          kind: 'table',
          rowCount: 1,
          columns: [col('product_id', 'integer'), col('url')],
        },
      ];

      const suggestions = suggestRelations('products', tables, result.foreignKeys);

      expect(suggestions).toEqual(
        targetSchema === 'catalog'
          ? [
              {
                table: 'photos',
                foreignKeyColumn: 'product_id',
                toColumn: 'id',
                relationType: 'images',
                confidence: 'high',
              },
            ]
          : [],
      );
    },
  );

  it('identifies image tables', () => {
    const tables: IntrospectedTable[] = [
      { name: 'Car', kind: 'table', rowCount: 100, columns: [col('id', 'integer', true)] },
      {
        name: 'Image',
        kind: 'table',
        rowCount: 1000,
        columns: [col('id', 'integer', true), col('carId', 'integer'), col('url', 'text')],
      },
    ];
    const fks: ForeignKeyInfo[] = [
      {
        constraintName: 'image_car_id_fkey',
        fromTable: 'Image',
        fromColumn: 'carId',
        toTable: 'Car',
        toColumn: 'id',
      },
    ];

    const suggestions = suggestRelations('Car', tables, fks);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({ foreignKeyColumn: 'carId', toColumn: 'id' });
    expect(suggestions[0]!.relationType).toBe('images');
    expect(suggestions[0]!.confidence).toBe('high');
  });

  it('identifies small feature tables', () => {
    const tables: IntrospectedTable[] = [
      { name: 'Car', kind: 'table', rowCount: 100, columns: [col('id', 'integer', true)] },
      {
        name: 'CarFeature',
        kind: 'table',
        rowCount: 500,
        columns: [col('id', 'integer', true), col('carId', 'integer'), col('name', 'text')],
      },
    ];
    const fks: ForeignKeyInfo[] = [
      {
        constraintName: 'car_feature_car_id_fkey',
        fromTable: 'CarFeature',
        fromColumn: 'carId',
        toTable: 'Car',
        toColumn: 'id',
      },
    ];

    const suggestions = suggestRelations('Car', tables, fks);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]!.relationType).toBe('features');
    expect(suggestions[0]!.confidence).toBe('low');
  });

  it('returns empty when no foreign keys point to table', () => {
    const tables: IntrospectedTable[] = [
      { name: 'Car', kind: 'table', rowCount: 100, columns: [col('id')] },
    ];
    const suggestions = suggestRelations('Car', tables, []);
    expect(suggestions).toEqual([]);
  });

  it('picks the non-tenant column of a composite foreign key instead of skipping the relation (#27057)', () => {
    const tables: IntrospectedTable[] = [
      {
        name: 'Cat',
        kind: 'table',
        rowCount: 100,
        columns: [col('tenantId', 'integer', true), col('sku', 'text', true)],
      },
      {
        name: 'CatPhotos',
        kind: 'table',
        rowCount: 1000,
        columns: [col('sku', 'text'), col('tenantId', 'integer'), col('url', 'text')],
      },
    ];
    // introspectForeignKeys reports one row per column pair for a composite key:
    // FOREIGN KEY (tenantId, sku) REFERENCES Cat(tenantId, sku).
    const fks: ForeignKeyInfo[] = [
      {
        constraintName: 'cat_photos_cat_fkey',
        fromTable: 'CatPhotos',
        fromColumn: 'sku',
        toTable: 'Cat',
        toColumn: 'sku',
      },
      {
        constraintName: 'cat_photos_cat_fkey',
        fromTable: 'CatPhotos',
        fromColumn: 'tenantId',
        toTable: 'Cat',
        toColumn: 'tenantId',
      },
    ];

    // tenantId is a shared discriminator across every row of a single-tenant
    // deployment; sku alone still identifies the specific parent Cat, so the
    // relation should be offered keyed on sku rather than dropped entirely.
    const suggestions = suggestRelations('Cat', tables, fks);
    expect(suggestions).toHaveLength(1);
    expect(suggestions[0]).toMatchObject({
      table: 'CatPhotos',
      foreignKeyColumn: 'sku',
      toColumn: 'sku',
      relationType: 'images',
    });
  });

  it('skips a composite foreign key when no column pair can be identified as the non-tenant one (#27057)', () => {
    const tables: IntrospectedTable[] = [
      {
        name: 'Cat',
        kind: 'table',
        rowCount: 100,
        columns: [col('regionId', 'integer', true), col('branchId', 'integer', true)],
      },
      {
        name: 'CatPhotos',
        kind: 'table',
        rowCount: 1000,
        columns: [col('regionId', 'integer'), col('branchId', 'integer'), col('url', 'text')],
      },
    ];
    // Neither column pair matches a known tenant-style pattern, so there's no
    // safe way to guess which half of the composite key the operator wants —
    // keep skipping rather than joining on the wrong column.
    const fks: ForeignKeyInfo[] = [
      {
        constraintName: 'cat_photos_cat_fkey',
        fromTable: 'CatPhotos',
        fromColumn: 'regionId',
        toTable: 'Cat',
        toColumn: 'regionId',
      },
      {
        constraintName: 'cat_photos_cat_fkey',
        fromTable: 'CatPhotos',
        fromColumn: 'branchId',
        toTable: 'Cat',
        toColumn: 'branchId',
      },
    ];

    const suggestions = suggestRelations('Cat', tables, fks);
    expect(suggestions).toEqual([]);
  });

  it('keeps two tables that share a hand-written FK constraint name independent (#25986)', () => {
    const tables: IntrospectedTable[] = [
      { name: 'Products', kind: 'table', rowCount: 100, columns: [col('id', 'integer', true)] },
      {
        name: 'CChild',
        kind: 'table',
        rowCount: 10,
        columns: [col('id', 'integer', true), col('listingRef', 'integer')],
      },
      {
        name: 'DChild',
        kind: 'table',
        rowCount: 10,
        columns: [col('id', 'integer', true), col('ownerRef', 'integer')],
      },
    ];
    // PostgreSQL only enforces FK constraint-name uniqueness per table, so two
    // unrelated tables can both use CONSTRAINT fk_dup.
    const fks: ForeignKeyInfo[] = [
      {
        constraintName: 'fk_dup',
        fromTable: 'CChild',
        fromColumn: 'listingRef',
        toTable: 'Products',
        toColumn: 'id',
      },
      {
        constraintName: 'fk_dup',
        fromTable: 'DChild',
        fromColumn: 'ownerRef',
        toTable: 'Products',
        toColumn: 'id',
      },
    ];

    const suggestions = suggestRelations('Products', tables, fks);
    expect(suggestions).toHaveLength(2);
    expect(suggestions).toContainEqual(
      expect.objectContaining({ table: 'CChild', foreignKeyColumn: 'listingRef' }),
    );
    expect(suggestions).toContainEqual(
      expect.objectContaining({ table: 'DChild', foreignKeyColumn: 'ownerRef' }),
    );
  });
});

describe('classifyRelationType', () => {
  it('classifies a table with a URL column as images', () => {
    expect(
      classifyRelationType({
        name: 'product_images',
        kind: 'table',
        rowCount: 200,
        columns: [col('id', 'uuid', true), col('product_id', 'uuid'), col('url', 'text')],
      }),
    ).toBe('images');
  });

  it('classifies a small child table as features', () => {
    expect(
      classifyRelationType({
        name: 'CarFeature',
        kind: 'table',
        rowCount: 500,
        columns: [col('id', 'integer', true), col('carId', 'integer'), col('name', 'text')],
      }),
    ).toBe('features');
  });
});

describe('suggestLookups (#44260)', () => {
  const table = (name: string, columns: string[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 2,
    columns: columns.map((column) => ({
      name: column,
      type: column === 'id' || /_id$/.test(column) ? 'integer' : 'text',
      nullable: true,
      isPrimaryKey: column === 'id',
    })),
  });
  const fk = (fromColumn: string, toTable: string, constraintName = fromColumn) => ({
    constraintName,
    fromTable: 'products',
    fromColumn,
    toTable,
    toColumn: 'id',
  });
  const lookups = (columns: string[], tables: IntrospectedTable[], fks: ForeignKeyInfo[]) =>
    suggestLookups('products', 'id', [table('products', ['id', ...columns]), ...tables], fks);

  it('names each lookup after what its column holds, in listing column order', () => {
    const result = lookups(
      ['brand_id', 'category_id', 'supplier_id'],
      [
        table('brands', ['id', 'name']),
        table('categories', ['id', 'category_name']),
        table('suppliers', ['id', 'name_en']),
      ],
      [fk('supplier_id', 'suppliers'), fk('category_id', 'categories'), fk('brand_id', 'brands')],
    );

    expect(result.map((l) => [l.column, l.publishAs, l.nameColumn, l.recommended])).toEqual([
      ['brand_id', 'make', 'name', true],
      ['category_id', 'category', 'category_name', true],
      ['supplier_id', 'supplier', 'name_en', false],
    ]);
  });

  it('gives the canonical name to one column only', () => {
    const result = lookups(
      ['subcategory_id', 'category_id'],
      [table('categories', ['id', 'name'])],
      [fk('subcategory_id', 'categories'), fk('category_id', 'categories')],
    );

    expect(result.map((l) => l.publishAs)).toEqual(['subcategory', 'category']);
  });

  it('falls back to the table name for an abbreviated column', () => {
    expect(
      lookups(['cat_id'], [table('categories', ['id', 'title'])], [fk('cat_id', 'categories')])[0]
        ?.publishAs,
    ).toBe('category');
  });

  it('skips composite keys, self references, status tables and tables without a name', () => {
    expect(
      lookups(
        ['tenant_id', 'brand_id', 'parent_id', 'status_id', 'warehouse_id'],
        [
          table('brands', ['id', 'name']),
          table('statuses', ['id', 'name']),
          table('warehouses', ['id', 'address', 'notes']),
        ],
        [
          fk('tenant_id', 'brands', 'composite'),
          fk('brand_id', 'brands', 'composite'),
          fk('parent_id', 'products'),
          fk('status_id', 'statuses'),
          fk('warehouse_id', 'warehouses'),
        ],
      ),
    ).toEqual([]);
  });
});

describe('status lookup tables (#44474)', () => {
  const table = (name: string, columns: [string, string][]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 3,
    columns: columns.map(([column, type]) => ({
      name: column,
      type,
      nullable: true,
      isPrimaryKey: column === 'id',
    })),
  });
  const fk = (fromColumn: string, toTable: string, constraintName = fromColumn) => ({
    constraintName,
    fromTable: 'products',
    fromColumn,
    toTable,
    toColumn: 'id',
  });
  const named = (name: string, nameColumn: string) =>
    table(name, [
      ['id', 'integer'],
      [nameColumn, 'text'],
    ]);

  it('finds id columns named like a status, a place-like state last', () => {
    const products = table('products', [
      ['state_id', 'integer'],
      ['listing_status_id', 'integer'],
      ['statusId', 'integer'],
      ['status', 'text'],
      ['brand_id', 'integer'],
    ]);

    expect(statusIdColumns(products.columns)).toEqual([
      'statusId',
      'listing_status_id',
      'state_id',
    ]);
  });

  it.each(['name', 'status_name', 'status', 'label'])(
    'reads the %s column of the table the key points at',
    (nameColumn) => {
      expect(
        findStatusLookup(
          'products',
          'status_id',
          [named('statuses', nameColumn)],
          [fk('status_id', 'statuses')],
        ),
      ).toEqual({ table: 'statuses', keyColumn: 'id', nameColumn });
    },
  );

  it('ignores composite keys, self references and tables without a name', () => {
    const tables = [named('statuses', 'name'), named('flags', 'value')];
    const find = (fks: ForeignKeyInfo[]) => findStatusLookup('products', 'status_id', tables, fks);

    expect(find([])).toBeUndefined();
    expect(
      find([fk('status_id', 'statuses', 'both'), fk('tenant_id', 'statuses', 'both')]),
    ).toBeUndefined();
    expect(find([fk('status_id', 'products')])).toBeUndefined();
    expect(find([fk('status_id', 'flags')])).toBeUndefined();
  });

  it('reads common status names and leaves the rest to the merchant', () => {
    expect(
      ['Available', ' for_sale ', 'In-Stock', 'SOLD OUT', 'Draft', 'On hold'].map(statusFromName),
    ).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'SOLD', 'DRAFT', 'RESERVED']);
    expect(
      ['متاح', 'متوفرة', 'منشور', 'مسودة', 'محجوز', 'مُباع', 'تم_البيع', 'منتهي'].map(
        statusFromName,
      ),
    ).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'DRAFT', 'RESERVED', 'SOLD', 'SOLD', 'EXPIRED']);
    expect(statusFromName('غير متاح')).toBeUndefined();
    expect(statusFromName('Unavailable')).toBeUndefined();
    expect(statusFromName('California')).toBeUndefined();
  });
});

describe('yes/no status columns (#44475)', () => {
  it.each([
    ['is_sold', 'SOLD', 'ACTIVE'],
    ['sold', 'SOLD', 'ACTIVE'],
    ['isSoldOut', 'SOLD', 'ACTIVE'],
    ['is_archived', 'DRAFT', 'ACTIVE'],
    ['disabled', 'DRAFT', 'ACTIVE'],
    ['hidden', 'DRAFT', 'ACTIVE'],
    ['in_stock', 'ACTIVE', 'SOLD'],
    ['is_published', 'ACTIVE', 'SOLD'],
  ])('reads %s as true = %s, false = %s', (column, yes, no) => {
    expect([statusFromFlag(column, 'true'), statusFromFlag(column, 'false')]).toEqual([yes, no]);
  });

  it('guesses nothing from another column name or another value', () => {
    for (const column of ['flag', 'status', 'unsold', 'not_sold', 'sold_individually']) {
      expect(statusFromFlag(column, 'true')).toBeUndefined();
      expect(statusFromFlag(column, 'false')).toBeUndefined();
    }
    expect(statusFromFlag('is_sold', '')).toBeUndefined();
  });

  it('suggests only a yes/no sold column', () => {
    expect(suggestSoldColumn([col('id'), col('is_sold', 'boolean')])).toBe('is_sold');
    expect(suggestSoldColumn([col('sold', 'bool')])).toBe('sold');
    expect(
      suggestSoldColumn([col('sold', 'integer'), col('is_hidden', 'boolean')]),
    ).toBeUndefined();
  });
});

describe('a listing that points at its photo (#44690)', () => {
  const table = (name: string, columns: string[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 1,
    columns: columns.map((column) => col(column, 'text', column === 'id')),
  });
  const keyTo = (toTable: string, fromColumn: string): ForeignKeyInfo => ({
    constraintName: `products_${fromColumn}_fkey`,
    fromTable: 'products',
    fromColumn,
    toTable,
    toColumn: 'id',
  });
  const suggest = (parent: IntrospectedTable, column: string) =>
    suggestRelations('products', [parent], [keyTo(parent.name, column)]);

  it('offers products.image_id -> media.url as photos joined on that key', () => {
    expect(suggest(table('media', ['id', 'url']), 'image_id')).toEqual([
      {
        table: 'media',
        foreignKeyColumn: 'id',
        toColumn: 'image_id',
        relationType: 'images',
        confidence: 'high',
        fromListing: true,
      },
    ]);
  });

  it('does not accept by default a key that is not named for photos', () => {
    expect(suggest(table('categories', ['id', 'image_url']), 'category_id')).toMatchObject([
      { confidence: 'low' },
    ]);
  });

  it.each(['website_url', 'logo_url'])('does not offer brands.%s as photos', (column) => {
    expect(suggest(table('brands', ['id', 'name', column]), 'brand_id')).toEqual([]);
  });

  it('never defaults to a surrogate primary key as the join column', () => {
    expect(
      suggestJoinColumn('products', 'id', [col('media_id', 'integer', true), col('url')]),
    ).toBeNull();
    expect(
      suggestJoinColumn('products', 'uuid', [col('uuid', 'uuid', true), col('url')]),
    ).toBeNull();
    // A one-to-one table keyed by the listing is still a join.
    expect(
      suggestJoinColumn('products', 'id', [col('product_id', 'integer', true), col('url')]),
    ).toBe('product_id');
  });

  it('matches a child primary key only to a listing column that points at it', () => {
    const reference = (parentColumns: string[], child: IntrospectedTable) =>
      suggestReferenceColumn({
        parentColumns: parentColumns.map((column) => col(column)),
        childColumn: 'id',
        idColumn: 'id',
        mainTable: 'variants',
        childTable: child,
      });

    expect(reference(['id', 'product_id'], table('products', ['id', 'image_url']))).toBe(
      'product_id',
    );
    expect(reference(['id', 'image_id'], table('media', ['id', 'url']))).toBe('image_id');
    expect(reference(['id', 'title'], table('media', ['id', 'url']))).toBeNull();
    expect(reference(['id', 'image_id', 'photo_id'], table('media', ['id', 'url']))).toBeNull();
  });
});

describe('suggestJoinColumn', () => {
  it('matches <table>_id on a plural inventory table', () => {
    expect(
      suggestJoinColumn('products', 'id', [
        col('id', 'uuid', true),
        col('product_id', 'uuid'),
        col('url', 'text'),
      ]),
    ).toBe('product_id');
  });

  it('matches camelCase <table>Id', () => {
    expect(
      suggestJoinColumn('Car', 'id', [
        col('id', 'integer', true),
        col('carId', 'integer'),
        col('url', 'text'),
      ]),
    ).toBe('carId');
  });

  it('matches a shared non-PK id column name such as sku', () => {
    expect(
      suggestJoinColumn('products', 'sku', [
        col('id', 'uuid', true),
        col('sku', 'text'),
        col('url', 'text'),
      ]),
    ).toBe('sku');
  });

  it('falls back to the unique *_id column when the inventory object is a view with a different name', () => {
    expect(
      suggestJoinColumn('available_products', 'id', [
        col('id', 'uuid', true),
        col('product_id', 'uuid'),
        col('url', 'text'),
      ]),
    ).toBe('product_id');
  });

  it('does not pick the child primary key named id', () => {
    expect(
      suggestJoinColumn('products', 'id', [col('id', 'uuid', true), col('url', 'text')]),
    ).toBeNull();
  });

  it('joins FK-less photos to vehicles by listing_id instead of the photo primary key', () => {
    expect(
      suggestJoinColumn('vehicles', 'id', [
        col('id', 'integer', true),
        col('listing_id', 'integer'),
        col('url', 'text'),
      ]),
    ).toBe('listing_id');
  });

  it('does not guess when two *_id columns are equally plausible', () => {
    expect(
      suggestJoinColumn('available_products', 'id', [
        col('id', 'uuid', true),
        col('product_id', 'uuid'),
        col('variant_id', 'uuid'),
        col('url', 'text'),
      ]),
    ).toBeNull();
  });
});

describe('suggestSearchableColumns', () => {
  it('suggests every language of a text column', () => {
    const names = ['name_ar', 'name_en', 'descriptionAr', 'category_en'];

    expect(suggestSearchableColumns(names.map((n) => col(n))).map((s) => s.columnName)).toEqual(
      names,
    );
  });

  it('suggests text columns matching search patterns', () => {
    const columns = [
      col('id', 'integer', true),
      col('title', 'text'),
      col('makeEn', 'character varying'),
      col('modelEn', 'character varying'),
      col('color', 'character varying'),
      col('fuelType', 'character varying'),
      col('sku', 'text'),
      col('product_sku', 'text'),
      col('barcode', 'text'),
      col('vin', 'text'),
      col('ean', 'text'),
      col('upc', 'text'),
      col('price', 'numeric'),
      col('year', 'integer'),
    ];

    const suggestions = suggestSearchableColumns(columns);
    const names = suggestions.map((s) => s.columnName);

    expect(names).toContain('title');
    expect(names).toContain('makeEn');
    expect(names).toContain('modelEn');
    expect(names).toContain('color');
    expect(names).toContain('fuelType');
    expect(names).toEqual(
      expect.arrayContaining(['sku', 'product_sku', 'barcode', 'vin', 'ean', 'upc']),
    );
    expect(names).not.toContain('price');
    expect(names).not.toContain('year');
    expect(names).not.toContain('id');
  });

  it.each(['category', 'product_type', 'productType', 'type'])(
    'suggests a %s column so free-text search reaches the category (#31603)',
    (name) => {
      const columns = [col('id', 'integer', true), col('title', 'text'), col(name, 'text')];
      expect(suggestSearchableColumns(columns).map((s) => s.columnName)).toEqual(['title', name]);
    },
  );

  it('suggests enum columns by the same names as text, not extension types (#45754)', () => {
    const enumCol = (name: string) => ({ ...col(name, 'USER-DEFINED'), isEnum: true });
    const columns = [
      enumCol('category'),
      enumCol('color'),
      enumCol('mood'),
      col('brand', 'USER-DEFINED'),
    ];

    expect(suggestSearchableColumns(columns).map((s) => s.columnName)).toEqual([
      'category',
      'color',
    ]);
  });

  it('returns empty for table with no text columns', () => {
    const columns = [col('id', 'integer', true), col('price', 'numeric'), col('year', 'integer')];
    expect(suggestSearchableColumns(columns)).toEqual([]);
  });

  it('keeps arbitrary primary-key text columns out but suggests identifier primary keys', () => {
    const columns = [col('id', 'text', true), col('sku', 'text', true), col('title', 'text')];
    const names = suggestSearchableColumns(columns).map((s) => s.columnName);
    expect(names).not.toContain('id');
    expect(names).toContain('sku');
    expect(names).toContain('title');
  });

  it('suggests citext columns reported as user-defined by information_schema', () => {
    const columns = [
      col('id', 'integer', true),
      { ...col('title', 'USER-DEFINED'), udtName: 'citext' },
    ];

    expect(suggestSearchableColumns(columns).map((suggestion) => suggestion.columnName)).toEqual([
      'title',
    ]);
  });
});

describe('isTextColumn', () => {
  it('recognizes the bare type names information_schema.columns reports for tables and views', () => {
    expect(isTextColumn(col('title', 'text'))).toBe(true);
    expect(isTextColumn(col('sku', 'character varying'))).toBe(true);
    expect(isTextColumn(col('code', 'char'))).toBe(true);
    expect(isTextColumn(col('code2', 'character'))).toBe(true);
  });

  // #28745: a materialized view over a `title varchar(255)` column reported
  // `character varying(255)` via `pg_catalog.format_type(a.atttypid,
  // a.atttypmod)`, which TEXT_TYPES never matches because it's an exact set
  // lookup against the bare `information_schema` vocabulary. The fix in
  // introspect.ts passes a NULL typmod so the matview branch reports the same
  // bare `character varying` that tables/views already do — this guards
  // against that modifier ever reaching isTextColumn again.
  it('does not match a type string carrying a length/precision modifier', () => {
    expect(isTextColumn(col('title', 'character varying(255)'))).toBe(false);
    expect(isTextColumn(col('currency', 'character(3)'))).toBe(false);
  });

  it('recognizes citext reported as USER-DEFINED with the citext udtName', () => {
    expect(isTextColumn({ ...col('title', 'USER-DEFINED'), udtName: 'citext' })).toBe(true);
  });
});

describe('isTagListColumn (#43657)', () => {
  it('accepts array and JSON tag/feature columns only', () => {
    expect(isTagListColumn(col('tags', 'ARRAY'))).toBe(true);
    expect(isTagListColumn(col('features', 'jsonb'))).toBe(true);
    expect(isTagListColumn(col('metadata', 'jsonb'))).toBe(false);
    expect(isTagListColumn(col('tags', 'text'))).toBe(false);
    expect(isTagListColumn({ ...col('feature_scans', 'ARRAY'), udtName: '_bytea' })).toBe(false);
  });
});

describe('isAttributeEligibleColumn', () => {
  it('allows text, boolean, numeric, JSON, array, and enum columns', () => {
    expect(isAttributeEligibleColumn(col('title', 'text'))).toBe(true);
    expect(isAttributeEligibleColumn(col('sku', 'character varying'))).toBe(true);
    expect(isAttributeEligibleColumn(col('year', 'integer'))).toBe(true);
    expect(isAttributeEligibleColumn(col('price', 'numeric'))).toBe(true);
    expect(isAttributeEligibleColumn(col('in_stock', 'boolean'))).toBe(true);
    expect(isAttributeEligibleColumn(col('tags', 'ARRAY'))).toBe(true);
    expect(isAttributeEligibleColumn(col('metadata', 'jsonb'))).toBe(true);
    expect(
      isAttributeEligibleColumn({ ...col('color', 'USER-DEFINED'), udtName: 'color_enum' }),
    ).toBe(true);
  });

  it('allows citext columns reported as user-defined', () => {
    expect(isAttributeEligibleColumn({ ...col('title', 'USER-DEFINED'), udtName: 'citext' })).toBe(
      true,
    );
  });

  // #28247: node-postgres returns bytea as a Buffer, and JSON.stringify mangles
  // it into `{"type":"Buffer","data":[...]}` on the wire instead of a photo.
  it('rejects bytea columns', () => {
    expect(isAttributeEligibleColumn(col('photo', 'bytea'))).toBe(false);
  });

  it('rejects tsvector columns', () => {
    expect(isAttributeEligibleColumn(col('search_vector', 'tsvector'))).toBe(false);
  });

  it('rejects PostGIS geometry/geography columns even though they also report as user-defined', () => {
    expect(
      isAttributeEligibleColumn({ ...col('location', 'USER-DEFINED'), udtName: 'geometry' }),
    ).toBe(false);
    expect(
      isAttributeEligibleColumn({ ...col('location', 'USER-DEFINED'), udtName: 'geography' }),
    ).toBe(false);
  });

  it('rejects arrays of opaque values', () => {
    expect(isAttributeEligibleColumn({ ...col('photos', 'ARRAY'), udtName: '_bytea' })).toBe(false);
    expect(isAttributeEligibleColumn({ ...col('areas', 'ARRAY'), udtName: '_geometry' })).toBe(
      false,
    );
  });

  it('accepts date and time columns (#43659)', () => {
    for (const type of [
      'date',
      'timestamp',
      'timestamptz',
      'time',
      'timestamp without time zone',
      'timestamp with time zone',
      'time without time zone',
      'time with time zone',
    ]) {
      expect(isAttributeEligibleColumn(col('available_from', type)), type).toBe(true);
    }
  });
});

describe('date columns are never preselected (#43659)', () => {
  it('leaves the model and make targets to non-date columns', () => {
    const suggestions = suggestFieldMappings([
      col('model_date', 'date'),
      col('make_time', 'timestamp with time zone'),
      col('model'),
      col('make'),
    ]);
    expect(suggestions.map((s) => [s.columnName, s.suggestedMapping])).toEqual([
      ['make', 'make'],
      ['model', 'model'],
    ]);
  });
});

describe('classifyRelationType', () => {
  it('does not classify a date-only photo_date column as an images relation (#43659)', () => {
    expect(
      classifyRelationType({
        name: 'inspections',
        kind: 'table',
        rowCount: 1,
        columns: [col('id', 'uuid', true), col('car_id', 'uuid'), col('photo_date', 'date')],
      }),
    ).toBe('features');
  });

  it('does not classify a binary image-named column as an images relation', () => {
    expect(
      classifyRelationType({
        name: 'images',
        kind: 'table',
        rowCount: 1,
        columns: [col('id', 'uuid', true), col('car_id', 'uuid'), col('image', 'bytea')],
      }),
    ).not.toBe('images');
  });
});

describe('suggestFilterableColumns', () => {
  it('suggests price as gte/lte pair', () => {
    const columns = [col('id', 'integer', true), col('price', 'numeric')];
    const fieldMappings = [
      {
        columnName: 'price',
        suggestedMapping: 'price',
        confidence: 'high' as const,
        mappingType: 'field' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toContain('minPrice');
    expect(filterNames).toContain('maxPrice');
    expect(suggestions.find((s) => s.filterName === 'minPrice')!.filterType).toBe('gte');
    expect(suggestions.find((s) => s.filterName === 'maxPrice')!.filterType).toBe('lte');
  });

  it('suggests minPrice/maxPrice for a text price column rather than a string filter (#38635)', () => {
    const columns = [col('id', 'integer', true), col('price', 'text')];
    const fieldMappings = [
      {
        columnName: 'price',
        suggestedMapping: 'price',
        confidence: 'high' as const,
        mappingType: 'field' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toContain('minPrice');
    expect(filterNames).toContain('maxPrice');
    expect(filterNames).not.toContain('price');
    expect(suggestions.find((s) => s.filterName === 'minPrice')!.filterType).toBe('gte');
    expect(suggestions.find((s) => s.filterName === 'maxPrice')!.filterType).toBe('lte');
  });

  it('suggests numeric columns as min/max range filters', () => {
    const columns = [col('id', 'integer', true), col('year', 'integer')];
    const fieldMappings = [
      {
        columnName: 'year',
        suggestedMapping: 'year',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    expect(suggestions).toContainEqual(
      expect.objectContaining({ filterName: 'minYear', filterType: 'gte' }),
    );
    expect(suggestions).toContainEqual(
      expect.objectContaining({ filterName: 'maxYear', filterType: 'lte' }),
    );
  });

  it('produces minYear/maxYear and a model filter end-to-end for [id, title, price, make, model_year:int, model:text] (#28985)', () => {
    const columns = [
      col('id', 'integer', true),
      col('title', 'text'),
      col('price', 'numeric'),
      col('make', 'text'),
      col('model_year', 'integer'),
      col('model', 'text'),
    ];

    const fieldMappings = suggestFieldMappings(columns);
    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toContain('minYear');
    expect(filterNames).toContain('maxYear');
    expect(filterNames).toContain('model');
    expect(suggestions.find((s) => s.filterName === 'minYear')).toEqual(
      expect.objectContaining({ columnName: 'model_year', filterType: 'gte' }),
    );
    expect(suggestions.find((s) => s.filterName === 'maxYear')).toEqual(
      expect.objectContaining({ columnName: 'model_year', filterType: 'lte' }),
    );
    expect(suggestions.find((s) => s.filterName === 'model')).toEqual(
      expect.objectContaining({ columnName: 'model', filterType: 'string' }),
    );
  });

  it('suggests minYear/maxYear (gte/lte) for a text/varchar year column too, not a plain `year` string filter the AI never sends (#28985)', () => {
    const columns = [col('id', 'integer', true), col('year', 'character varying')];
    const fieldMappings = [
      {
        columnName: 'year',
        suggestedMapping: 'year',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toContain('minYear');
    expect(filterNames).toContain('maxYear');
    expect(filterNames).not.toContain('year');
    expect(suggestions.find((s) => s.filterName === 'minYear')!.filterType).toBe('gte');
    expect(suggestions.find((s) => s.filterName === 'maxYear')!.filterType).toBe('lte');
  });

  it('suggests text attribute columns as string filters', () => {
    const columns = [col('id', 'integer', true), col('fuelType', 'character varying')];
    const fieldMappings = [
      {
        columnName: 'fuelType',
        suggestedMapping: 'fuelType',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    expect(suggestions).toContainEqual(
      expect.objectContaining({
        filterName: 'fuelType',
        filterType: 'string',
      }),
    );
  });

  it.each(['integer', 'USER-DEFINED'])(
    'suggests a mapped %s status as the status filter',
    (type) => {
      const suggestions = suggestFilterableColumns(
        [col('id', 'integer', true), col('status', type)],
        [
          {
            columnName: 'status',
            suggestedMapping: 'status',
            confidence: 'high' as const,
            mappingType: 'field' as const,
          },
        ],
        [],
      );

      expect(suggestions).toEqual([
        expect.objectContaining({
          columnName: 'status',
          filterName: 'status',
          filterType: 'string',
        }),
      ]);
    },
  );

  it('suggests PostgreSQL enum attributes as string filters (color / fuelType / transmission)', () => {
    const columns = [
      col('id', 'integer', true),
      { ...col('color', 'USER-DEFINED'), udtName: 'car_color' },
      { ...col('fuel_type', 'USER-DEFINED'), udtName: 'fuel_kind' },
      { ...col('transmission', 'USER-DEFINED'), udtName: 'gearbox' },
    ];
    const fieldMappings = [
      {
        columnName: 'color',
        suggestedMapping: 'color',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
      {
        columnName: 'fuel_type',
        suggestedMapping: 'fuelType',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
      {
        columnName: 'transmission',
        suggestedMapping: 'transmission',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toEqual(['color', 'fuelType', 'transmission']);
    expect(suggestions.every((s) => s.filterType === 'string')).toBe(true);
  });

  it('skips free-text columns like title and description', () => {
    const columns = [col('id', 'integer', true), col('title', 'text'), col('description', 'text')];
    const fieldMappings = [
      {
        columnName: 'title',
        suggestedMapping: 'title',
        confidence: 'high' as const,
        mappingType: 'field' as const,
      },
      {
        columnName: 'description',
        suggestedMapping: 'description',
        confidence: 'high' as const,
        mappingType: 'field' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);
    expect(filterNames).not.toContain('title');
    expect(filterNames).not.toContain('description');
  });

  it.each(['boolean', 'bool', ' BOOLEAN '])(
    'suggests selected %s attributes as exact-match filters alongside text and numeric attributes',
    (type) => {
      const columns = [
        col('waterproof', type),
        col('fragile', 'boolean'),
        col('color', 'text'),
        col('wattage', 'integer'),
      ];

      const suggestions = suggestFilterableColumns(columns, [], ['waterproof', 'color', 'wattage']);

      expect(suggestions.map(({ filterName, filterType }) => [filterName, filterType])).toEqual([
        ['waterproof', 'string'],
        ['color', 'string'],
        ['minWattage', 'gte'],
        ['maxWattage', 'lte'],
      ]);
    },
  );

  it('includes additional attributes', () => {
    const columns = [col('id', 'integer', true), col('color', 'character varying')];

    const suggestions = suggestFilterableColumns(columns, [], ['color']);
    expect(suggestions).toContainEqual(
      expect.objectContaining({
        filterName: 'color',
        filterType: 'string',
      }),
    );
  });

  it('prefers the resolved canonical mapping over a raw column name when a column is both field-mapped and pre-checked as an additional attribute', () => {
    // Regression test for a bug where the wizard pre-checks a raw column name
    // (e.g. 'mileage', 'colour') as an "additional attribute" even though a
    // fieldMappings entry already resolved it to the canonical filter key
    // (e.g. 'kilometers', 'color'). The additionalAttributes loop used to
    // unconditionally overwrite the canonical mapping with the raw column
    // name, so the generated filterableColumns keys (minMileage/maxMileage,
    // colour) never matched what the API sends (filter.minKilometers/
    // filter.maxKilometers, filter.color), silently dropping those filters.
    const columns = [
      col('id', 'integer', true),
      col('mileage', 'integer'),
      col('colour', 'character varying'),
    ];
    const fieldMappings = [
      {
        columnName: 'mileage',
        suggestedMapping: 'kilometers',
        confidence: 'high' as const,
        mappingType: 'attribute' as const,
      },
      {
        columnName: 'colour',
        suggestedMapping: 'color',
        confidence: 'high' as const,
        mappingType: 'attribute' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, ['mileage', 'colour']);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toContain('minKilometers');
    expect(filterNames).toContain('maxKilometers');
    expect(filterNames).toContain('color');
    expect(filterNames).not.toContain('minMileage');
    expect(filterNames).not.toContain('maxMileage');
    expect(filterNames).not.toContain('colour');
  });

  it('keeps the first column when mapped names would produce duplicate filters', () => {
    const columns = [col('id', 'integer', true), col('makeEn'), col('makeAr')];
    const fieldMappings = [
      {
        columnName: 'makeEn',
        suggestedMapping: 'make',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
      {
        columnName: 'makeAr',
        suggestedMapping: 'make',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
    ];

    expect(suggestFilterableColumns(columns, fieldMappings, [])).toEqual([
      expect.objectContaining({ columnName: 'makeEn', filterName: 'make' }),
    ]);
  });

  it('skips FK and timestamp columns', () => {
    const columns = [col('id', 'integer', true), col('tenantId', 'text'), col('createdAt', 'text')];

    const suggestions = suggestFilterableColumns(columns, [], []);
    expect(suggestions).toEqual([]);
  });

  // #28745: post-fix, introspectTables reports a materialized view's text and
  // numeric columns with the same bare type names information_schema uses for
  // tables/views (no `(255)` / `(10,2)` modifier), so a matview column flows
  // through isTextColumn / NUMERIC_TYPES.has() the same way a table column does.
  it('suggests filters for a materialized-view fuelType/price pair reported with bare (unmodified) types', () => {
    const columns = [
      col('id', 'uuid', true),
      col('fuelType', 'character varying'),
      col('price', 'numeric'),
    ];
    const fieldMappings = [
      {
        columnName: 'fuelType',
        suggestedMapping: 'fuelType',
        confidence: 'medium' as const,
        mappingType: 'attribute' as const,
      },
      {
        columnName: 'price',
        suggestedMapping: 'price',
        confidence: 'high' as const,
        mappingType: 'field' as const,
      },
    ];

    const suggestions = suggestFilterableColumns(columns, fieldMappings, []);
    const filterNames = suggestions.map((s) => s.filterName);

    expect(filterNames).toEqual(expect.arrayContaining(['fuelType', 'minPrice', 'maxPrice']));
  });
});

describe('isMinorUnitColumnName (#44262)', () => {
  it.each([
    'price_cents',
    'amount_minor',
    'price_halalas',
    'priceCents',
    'PRICE_IN_CENTS',
    'pricecents',
    'unit_amount_minor',
    'price_fils',
  ])('asks about %s', (name) => {
    expect(isMinorUnitColumnName(name)).toBe(true);
  });

  it.each(['price', 'price_sar', 'amount', 'discount_percent', 'cost_center', 'price_minimum'])(
    'does not ask about %s',
    (name) => {
      expect(isMinorUnitColumnName(name)).toBe(false);
    },
  );
});

describe('a sale price beside a regular price (#44473)', () => {
  const suggestedPrice = (names: string[]) =>
    suggestFieldMappings(names.map((name) => col(name, 'numeric'))).find(
      (suggestion) => suggestion.suggestedMapping === 'price',
    )?.columnName;

  it.each([
    [['regular_price', 'sale_price'], 'sale_price', 'regular_price'],
    [['price', 'sale_price'], 'sale_price', 'price'],
    [['list_price', 'salePrice'], 'salePrice', 'list_price'],
    [['amount', 'sale_price'], 'sale_price', 'amount'],
    [['regular_price_sar', 'sale_price_sar'], 'sale_price_sar', 'regular_price_sar'],
    [['price', 'price_sar', 'sale_price'], 'sale_price', 'price'],
  ])('preselects the sale column of %s, whatever the order', (names, sale, regular) => {
    expect(suggestedPrice(names)).toBe(sale);
    expect(suggestedPrice([...names].reverse())).toBe(sale);
    expect(
      suggestPriceFallback(
        names.map((name) => col(name, 'numeric')),
        sale,
      ),
    ).toBe(regular);
  });

  it.each([
    [['price', 'regular_price', 'sale_price'], 'price'],
    [['regular_price', 'sale_price', 'final_price'], 'final_price'],
    [['sale_price', 'selling_price'], 'selling_price'],
    [['price', 'sale_price_sar', 'regular_price_sar'], 'price'],
  ])('preselects what is charged in %s, whatever the order', (names, charged) => {
    expect(suggestedPrice(names)).toBe(charged);
    expect(suggestedPrice([...names].reverse())).toBe(charged);
  });

  it('offers no fallback without a regular price in the same currency', () => {
    const columns = [col('cost', 'numeric'), col('price_usd', 'numeric'), col('price', 'boolean')];
    expect(suggestPriceFallback(columns, 'sale_price')).toBeUndefined();
    expect(suggestPriceFallback(columns, 'sale_price_sar')).toBeUndefined();
    expect(suggestPriceFallback(columns, 'price_usd')).toBeUndefined();
    expect(suggestedPrice(['sale_price', 'cost'])).toBe('sale_price');
  });
});

describe('suggestJoins (#44472)', () => {
  const column = (name: string, type = 'text'): IntrospectedColumn => ({
    name,
    type,
    nullable: true,
    isPrimaryKey: name === 'id',
  });
  const table = (name: string, ...columns: string[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 1,
    columns: columns.map((spec) => {
      const [columnName, type] = spec.split(':');
      return column(columnName!, type ?? (/(^id|_id)$/.test(columnName!) ? 'integer' : 'text'));
    }),
  });
  const fk = (from: string, to: string, constraintName?: string): ForeignKeyInfo => {
    const [fromTable, fromColumn] = from.split('.');
    return {
      constraintName: constraintName ?? from,
      fromTable: fromTable!,
      fromColumn: fromColumn!,
      toTable: to,
      toColumn: 'id',
    };
  };
  const link = (name: string, farColumn: string, farTable: string) => [
    fk(`${name}.product_id`, 'products'),
    fk(`${name}.${farColumn}`, farTable),
  ];
  const suggest = (tables: IntrospectedTable[], foreignKeys: ForeignKeyInfo[]) =>
    suggestJoins(
      'products',
      [table('products', 'id', 'title'), ...tables],
      foreignKeys,
      pickImageUrlColumn,
    );

  it('offers category names, tag names and photos through their join tables', () => {
    const { joins, unsupported } = suggest(
      [
        table('categories', 'id', 'name', 'image_url'),
        table('tags', 'id', 'name'),
        table('media', 'id', 'url', 'name'),
        table('product_categories', 'product_id', 'category_id', 'position:integer', 'is_primary'),
        table('product_tags', 'id', 'product_id', 'tag_id', 'created_at:timestamp with time zone'),
        table('product_media', 'product_id', 'media_id', 'position:integer', 'is_primary'),
      ],
      [
        ...link('product_categories', 'category_id', 'categories'),
        ...link('product_tags', 'tag_id', 'tags'),
        ...link('product_media', 'media_id', 'media'),
      ],
    );

    expect(unsupported).toEqual([]);
    expect(joins).toEqual([
      {
        table: 'product_categories',
        foreignKeyColumn: 'product_id',
        toColumn: 'id',
        farTable: 'categories',
        farColumn: 'category_id',
        farKeyColumn: 'id',
        kind: 'names',
        valueColumn: 'name',
        publishAs: 'category',
        orderBy: { column: 'is_primary', direction: 'desc' },
        recommended: true,
        linkOnly: true,
      },
      expect.objectContaining({ table: 'product_tags', publishAs: 'tags', recommended: true }),
      expect.objectContaining({
        table: 'product_media',
        kind: 'images',
        valueColumn: 'url',
        orderBy: { column: 'position', direction: 'asc' },
        recommended: true,
      }),
    ]);
  });

  it('defaults other far tables to No and ignores a tenant key', () => {
    const { joins } = suggest(
      [
        table('users', 'id', 'name'),
        table('tenants', 'id', 'name'),
        table('wishlists', 'product_id', 'user_id', 'tenant_id'),
      ],
      [...link('wishlists', 'user_id', 'users'), fk('wishlists.tenant_id', 'tenants')],
    );

    expect(joins).toEqual([
      expect.objectContaining({ farTable: 'users', publishAs: 'users', recommended: false }),
    ]);
  });

  it('says why a join table cannot be published', () => {
    const { joins, unsupported } = suggest(
      [
        table('files', 'id', 'path'),
        table('media', 'id', 'url', 'type'),
        table('tags', 'id', 'name'),
        table('users', 'id', 'name'),
        table('product_files', 'product_id', 'file_id'),
        table('product_media', 'product_id', 'media_id'),
        table('product_tags', 'product_id', 'tag_id', 'user_id'),
        table('product_tag_pairs', 'product_id', 'tag_id', 'tag_locale'),
      ],
      [
        ...link('product_files', 'file_id', 'files'),
        ...link('product_media', 'media_id', 'media'),
        ...link('product_tags', 'tag_id', 'tags'),
        fk('product_tags.user_id', 'users'),
        fk('product_tag_pairs.product_id', 'products'),
        fk('product_tag_pairs.tag_id', 'tags', 'pair'),
        fk('product_tag_pairs.tag_locale', 'tags', 'pair'),
      ],
    );

    expect(joins).toEqual([]);
    expect(unsupported.map(({ table: name, reason }) => [name, reason])).toEqual([
      ['product_files', 'files has no name column or photo URL column'],
      ['product_media', expect.stringContaining('its "type" column')],
      ['product_tags', 'it links to more than one other table'],
      ['product_tag_pairs', 'its foreign key spans more than one column'],
    ]);
  });

  it('leaves tables with their own data as ordinary child tables', () => {
    const { joins, unsupported } = suggest(
      [
        table('orders', 'id', 'reference'),
        table('users', 'id', 'name'),
        table('order_items', 'id', 'product_id', 'order_id', 'quantity:integer'),
        table('reviews', 'id', 'product_id', 'user_id', 'body'),
        table('images', 'id', 'product_id', 'url'),
      ],
      [
        ...link('order_items', 'order_id', 'orders'),
        ...link('reviews', 'user_id', 'users'),
        fk('images.product_id', 'products'),
      ],
    );

    expect(joins).toEqual([]);
    expect(unsupported).toEqual([]);
  });
});

describe('suggestStockTables (#45529)', () => {
  const table = (name: string, ...columns: IntrospectedColumn[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 2,
    columns: [col('id', 'integer', true), col('product_id', 'integer'), ...columns],
  });
  const fk = (fromTable: string, fromColumn = 'product_id', constraintName = fromColumn) => ({
    constraintName,
    fromTable,
    fromColumn,
    toTable: 'products',
    toColumn: 'id',
  });
  const suggest = (stock: IntrospectedTable, keys: ForeignKeyInfo[] = [fk(stock.name)]) =>
    suggestStockTables('products', [table('products'), stock], keys);
  const quantity = col('quantity', 'integer');

  it.each([
    'inventory',
    'inventories',
    'stock',
    'Stocks',
    'stock_levels',
    'inventory_levels',
    'product_stock',
    'products_inventory',
    'ProductStockLevel',
  ])('recognises %s', (name) => {
    expect(suggest(table(name, quantity))).toEqual([
      {
        table: name,
        foreignKeyColumn: 'product_id',
        toColumn: 'id',
        quantityColumn: 'quantity',
        isFlag: false,
      },
    ]);
  });

  it.each([
    'order_lines',
    'order_items',
    'stock_movements',
    'inventory_transactions',
    'purchases',
    'purchase_stock',
    'product_purchases',
  ])('leaves %s alone', (name) => {
    expect(suggest(table(name, quantity))).toEqual([]);
  });

  it.each([
    [[col('in_stock', 'boolean')], 'in_stock', true],
    [[col('on_hand', 'integer')], 'on_hand', false],
    [[quantity, col('available_quantity', 'integer')], 'available_quantity', false],
  ])('reads the stock column of %j', (columns, quantityColumn, isFlag) => {
    expect(suggest(table('inventory', ...columns))).toMatchObject([{ quantityColumn, isFlag }]);
  });

  it('needs a stock column and a single-column key to the listing table', () => {
    const stock = table('inventory', quantity);
    expect(suggest(table('inventory', col('note')))).toEqual([]);
    expect(suggest(stock, [])).toEqual([]);
    expect(
      suggest(stock, [
        fk('inventory', 'product_id', 'composite'),
        fk('inventory', 'id', 'composite'),
      ]),
    ).toEqual([]);
  });

  it('joins through the key named for the listing when there are two', () => {
    const stock = table('inventory', col('replaces_id', 'integer'), quantity);

    expect(suggest(stock, [fk('inventory', 'replaces_id'), fk('inventory')])).toMatchObject([
      { foreignKeyColumn: 'product_id' },
    ]);
  });
});
