import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForeignKeyInfo, IntrospectedTable } from '../introspect.js';
import {
  adviseVariantLayout,
  buildVariantViewSql,
  detectVariantLayout,
  variantViewName,
} from '../variants.js';
import { quoteIfNeeded } from '../wizard.js';

const promptMocks = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock('@inquirer/prompts', () => promptMocks);

/** `id:integer title price:numeric` — a column with no type is text. */
const table = (name: string, columns: string, kind: 'table' | 'view' = 'table') =>
  ({
    name,
    kind,
    rowCount: 1,
    columns: columns.split(' ').map((column) => {
      const [columnName, type = 'text'] = column.split(':');
      return {
        name: columnName!,
        type: type.replaceAll('_', ' '),
        nullable: true,
        isPrimaryKey: columnName === 'id',
      };
    }),
  }) satisfies IntrospectedTable;

const fk = (fromTable: string, fromColumn: string, toTable: string): ForeignKeyInfo => ({
  constraintName: `${fromTable}_${fromColumn}_fkey`,
  fromTable,
  fromColumn,
  toTable,
  toColumn: 'id',
});

const products = table(
  'products',
  'id:integer title description status updated_at:timestamp_with_time_zone',
);
const variants = table(
  'product_variants',
  'id:integer product_id:integer title sku price:numeric inventory_quantity:integer ' +
    'updated_at:timestamp_with_time_zone deleted_at:timestamp_with_time_zone',
);
const link = fk('product_variants', 'product_id', 'products');

const sqlFor = (parent: IntrospectedTable, child: IntrospectedTable, key = 'product_id') =>
  buildVariantViewSql({
    layout: detectVariantLayout(child.name, [parent, child], [fk(child.name, key, parent.name)])!,
    schema: 'public',
    viewName: `${parent.name}_listings`,
    dbUser: 'reader',
    quote: quoteIfNeeded,
  });

describe('detectVariantLayout (#44692)', () => {
  it('finds the layout from either table', () => {
    for (const selected of ['products', 'product_variants']) {
      expect(detectVariantLayout(selected, [products, variants], [link])).toMatchObject({
        parent: { name: 'products' },
        child: { name: 'product_variants' },
        foreignKey: 'product_id',
        parentKey: 'id',
        titleColumn: 'title',
        priceColumn: 'price',
      });
    }
  });

  it.each([
    ['product_variants', 'products'],
    ['ProductVariants', 'Products'],
    ['product_skus', 'shop_products'],
    ['car_variations', 'cars'],
    ['variants', 'items'],
    ['category_sizes', 'categories'],
  ])('takes %s as the variants of %s', (child, parent) => {
    expect(
      detectVariantLayout(
        child,
        [table(parent, 'id:integer name'), table(child, 'id:integer ref price:numeric')],
        [fk(child, 'ref', parent)],
      ),
    ).not.toBeNull();
  });

  it.each(['order_items', 'cart_lines', 'product_reviews', 'price_history'])(
    'leaves %s alone, though it has a price and points at a product',
    (name) => {
      const lines = table(name, 'id:integer product_id:integer price:numeric');
      expect(
        detectVariantLayout('products', [products, lines], [fk(name, 'product_id', 'products')]),
      ).toBeNull();
    },
  );

  it('picks the parent the variants table is named after, not another lookup', () => {
    const colors = table('colors', 'id:integer name');
    const keys = [fk('product_variants', 'color_id', 'colors'), link];
    expect(
      detectVariantLayout('product_variants', [colors, products, variants], keys)?.parent.name,
    ).toBe('products');
    expect(detectVariantLayout('colors', [colors, products, variants], keys)).toBeNull();
  });

  it.each([
    [
      'the product has its own price',
      table('products', 'id:integer title price:numeric'),
      variants,
    ],
    [
      'the product is priced in cents',
      table('products', 'id:integer title price_cents:integer'),
      variants,
    ],
    ['the product has no title', table('products', 'id:integer handle'), variants],
    ['the variants have no price', products, table('product_variants', 'id:integer product_id')],
    [
      'the variant price is text',
      products,
      table('product_variants', 'id:integer product_id price'),
    ],
    [
      'the variants only hold a cost',
      products,
      table('product_variants', 'id:integer product_id cost:numeric'),
    ],
  ])('finds nothing when %s', (_case, parent, child) => {
    expect(detectVariantLayout('product_variants', [parent, child], [link])).toBeNull();
  });

  it("does not read the product's cost as its price, or join on part of a composite key", () => {
    const costed = table('products', 'id:integer title cost:numeric');
    expect(detectVariantLayout('products', [costed, variants], [link])).not.toBeNull();
    const composite = [link, { ...link, fromColumn: 'shop_id', toColumn: 'shop_id' }];
    expect(detectVariantLayout('products', [products, variants], composite)).toBeNull();
  });
});

describe('variantViewName', () => {
  it('steps past a taken name and stays within the identifier limit', () => {
    expect(variantViewName('products', [])).toBe('products_listings');
    expect(variantViewName('products', [table('products_listings', 'id', 'view')])).toBe(
      'products_listings_2',
    );
    const long = variantViewName('م'.repeat(40), []);
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(63);
    expect(long.endsWith('_listings')).toBe(true);
  });
});

describe('buildVariantViewSql', () => {
  it('gives one row per product at the lowest in-stock price', () => {
    expect(sqlFor(products, variants)).toBe(
      [
        'CREATE VIEW "public"."products_listings" AS',
        'SELECT',
        '  p."id",',
        '  p."title",',
        '  v."price",',
        '  v."in_stock",',
        '  p."description",',
        '  p."status",',
        '  GREATEST(p."updated_at", v."variant_updated_at") AS "updated_at",',
        '  v."options"',
        'FROM "public"."products" AS p',
        'JOIN (',
        '  SELECT',
        '    "product_id",',
        '    COALESCE(MIN("price") FILTER (WHERE "inventory_quantity" > 0), MIN("price")) AS "price",',
        '    COALESCE(BOOL_OR("inventory_quantity" > 0), FALSE) AS "in_stock",',
        '    ARRAY_AGG(DISTINCT "title"::text) FILTER (WHERE "inventory_quantity" > 0) AS "options",',
        '    MAX("updated_at") AS "variant_updated_at"',
        '  FROM "public"."product_variants"',
        '  WHERE "price" IS NOT NULL AND "deleted_at" IS NULL',
        '  GROUP BY "product_id"',
        ') AS v ON v."product_id" = p."id";',
        '',
        'GRANT SELECT ON "public"."products_listings" TO "reader";',
      ].join('\n'),
    );
  });

  it('quotes every identifier and keeps sale prices, currency and hidden variants', () => {
    const parent = table('Products', 'id:integer name currency options we"ird');
    const child = table(
      'ProductVariants',
      'id:integer product"ref size Colour price:numeric sale_price:numeric currency ' +
        'available:boolean is_active:boolean',
    );
    const sql = sqlFor(parent, child, 'product"ref');

    const charged = 'CASE WHEN "sale_price" > 0 THEN "sale_price" ELSE "price" END';
    expect(sql).toContain(`MIN(${charged}) FILTER (WHERE "available" = true)`);
    expect(sql).toContain(`WHERE (${charged}) IS NOT NULL AND "is_active" = true`);
    expect(sql).toContain('COALESCE(v."currency", p."currency"::text) AS "currency"');
    expect(sql).toContain(
      `(ARRAY_AGG("currency"::text ORDER BY ("available" = true) DESC NULLS LAST, ${charged}))[1]`,
    );
    expect(sql).toContain('ARRAY_AGG(DISTINCT "size"::text)');
    expect(sql).toContain('ARRAY_AGG(DISTINCT "Colour"::text)');
    expect(sql).toContain('p."we""ird"');
    expect(sql).toContain('  p."options",');
    expect(sql).toContain('GROUP BY "product""ref"');
    expect(sql).toContain('v."product""ref" = p."id"');
  });

  it('leaves a text price beside the numeric one out of the SQL', () => {
    const child = table('product_variants', 'id:integer product_id sale_price:numeric price');

    expect(sqlFor(products, child)).toContain('MIN("sale_price") AS "sale_price"');
    expect(sqlFor(products, child)).not.toContain('CASE');
  });

  it('reads a sale price in cents, and leaves stock out when variants track none', () => {
    const child = table(
      'product_variants',
      'id:integer product_id price_cents:integer sale_price_cents:integer',
    );
    const sql = sqlFor(products, child);

    expect(sql).toContain(
      'MIN(CASE WHEN "sale_price_cents" > 0 THEN "sale_price_cents" ELSE "price_cents" END) AS "price_cents"',
    );
    expect(sql).not.toContain('in_stock');
    expect(sql).not.toContain('FILTER');
    expect(sql).not.toContain('GREATEST');
  });
});

describe('adviseVariantLayout', () => {
  const advise = async (selectedTable: string, savedTable?: string, extra = [] as string[]) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stop = await adviseVariantLayout({
      selectedTable,
      tables: [products, variants, ...extra.map((name) => table(name, 'id', 'view'))],
      foreignKeys: [link],
      schema: 'public',
      dbUser: 'reader',
      savedTable,
      quote: quoteIfNeeded,
    });
    const printed = log.mock.calls.map((call) => String(call[0])).join('\n');
    log.mockRestore();
    return { stop, printed };
  };

  beforeEach(() => {
    promptMocks.confirm.mockReset();
    promptMocks.confirm.mockImplementation(({ default: value }) => Promise.resolve(value));
  });

  it.each(['products', 'product_variants'])(
    'says why %s does not work alone and stops',
    async (selected) => {
      const { stop, printed } = await advise(selected);

      expect(printed).toContain('Neither table works alone');
      expect(printed).toContain('one listing per variant');
      expect(printed).toContain('products has no price column');
      expect(printed).toContain('CREATE VIEW "public"."products_listings" AS');
      expect(stop).toContain('Create the view products_listings');
    },
  );

  it('carries on by default on a rerun of the saved table', async () => {
    expect((await advise('product_variants', 'product_variants')).stop).toBeNull();
  });

  it('points at a view made earlier', async () => {
    const { printed } = await advise('products', undefined, ['products_listings']);

    expect(printed).toContain('The view products_listings already exists');
    expect(printed).toContain('CREATE VIEW "public"."products_listings_2" AS');
  });

  it('asks nothing about any other table', async () => {
    expect(await advise('customers')).toEqual({ stop: null, printed: '' });
    expect(promptMocks.confirm).not.toHaveBeenCalled();
  });
});
