import { confirm } from '@inquirer/prompts';
import type { ForeignKeyInfo, IntrospectedColumn, IntrospectedTable } from './introspect.js';
import {
  isMinorUnitColumnName,
  isTextColumn,
  suggestFieldMappings,
  suggestInStockFilter,
  suggestPriceFallback,
  suggestPublishedColumn,
  suggestSoftDeleteColumn,
  suggestUpdatedAtColumn,
} from './suggest.js';

/** Prices in a variants table, listing titles in the table it points at. */
export interface VariantLayout {
  parent: IntrospectedTable;
  child: IntrospectedTable;
  /** The variants column holding the parent's key, and the key it references. */
  foreignKey: string;
  parentKey: string;
  titleColumn: string;
  priceColumn: string;
}

// Order, cart and invoice lines also carry a price and point at a titled
// product, so only a table named like a list of variants counts.
const VARIANT_TABLE_SUFFIX = /(variants?|variations?|skus?|_sizes|_options)$/i;
// What a table called just `variants` or `skus` belongs to.
const CATALOG_TABLE_NAME = /(product|item|listing)s?$/i;
const NUMERIC_TYPE = /^(smallint|integer|bigint|numeric|decimal|real|double precision)$/;
// A variant's own label. The keys are the names the view publishes them under.
const OPTION_COLUMNS: [string, RegExp][] = [
  ['options', /^(title|name|option|options|variant_?(name|title))$/i],
  ['sizes', /^size$/i],
  ['colors', /^colou?r$/i],
];
const POSTGRES_NAME_BYTES = 63;

/** `product_variants` belongs to `products`, not to a `colors` table it also points at. */
function isVariantsOf(child: string, parent: string): boolean {
  const suffix = VARIANT_TABLE_SUFFIX.exec(child);
  if (!suffix) return false;
  const normalize = (name: string) => name.replaceAll('_', '').toLowerCase();
  const owner = normalize(child.slice(0, suffix.index));
  if (!owner) return CATALOG_TABLE_NAME.test(parent);
  return normalize(parent.replace(/ies$/i, 'y').replace(/s$/i, '')).endsWith(owner);
}

function isNumeric(columns: IntrospectedColumn[], name: string | undefined): boolean {
  return columns.some((column) => column.name === name && NUMERIC_TYPE.test(column.type));
}

function fieldColumn(columns: IntrospectedColumn[], field: string): string | undefined {
  return suggestFieldMappings(columns).find(
    (suggestion) => suggestion.mappingType === 'field' && suggestion.suggestedMapping === field,
  )?.columnName;
}

/** The selling price; `cost` is what the merchant paid, so it does not count. */
function sellingPriceColumn(columns: IntrospectedColumn[]): string | undefined {
  const price = fieldColumn(columns, 'price');
  if (price !== undefined && !/^cost$/i.test(price)) return price;
  // `price_cents` is not preselected by setup, but it is still the price.
  return columns.find(
    (column) => /^(unit_?)?(price|amount)/i.test(column.name) && isMinorUnitColumnName(column.name),
  )?.name;
}

/**
 * The variants layout the selected table is one half of. Null when the parent
 * has its own price, since setup works on the parent then.
 */
export function detectVariantLayout(
  selectedTable: string,
  tables: IntrospectedTable[],
  foreignKeys: ForeignKeyInfo[],
): VariantLayout | null {
  for (const fk of foreignKeys) {
    if (fk.fromTable !== selectedTable && fk.toTable !== selectedTable) continue;
    if (fk.fromTable === fk.toTable || !isVariantsOf(fk.fromTable, fk.toTable)) continue;
    if (
      foreignKeys
        .filter((other) => other.fromTable === fk.fromTable && other !== fk)
        .some((other) => other.constraintName === fk.constraintName)
    )
      continue;
    const child = tables.find((table) => table.name === fk.fromTable);
    const parent = tables.find((table) => table.name === fk.toTable);
    if (!child || !parent || sellingPriceColumn(parent.columns)) continue;
    const titleColumn = fieldColumn(parent.columns, 'title');
    const priceColumn = sellingPriceColumn(child.columns);
    if (!titleColumn || !priceColumn || !isNumeric(child.columns, priceColumn)) continue;
    return {
      parent,
      child,
      foreignKey: fk.fromColumn,
      parentKey: fk.toColumn,
      titleColumn,
      priceColumn,
    };
  }
  return null;
}

/** A name for the view that no table or view in the schema already has. */
export function variantViewName(parent: string, tables: IntrospectedTable[]): string {
  const taken = new Set(tables.map((table) => table.name));
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? '_listings' : `_listings_${attempt}`;
    const stem = Array.from(parent);
    // PostgreSQL silently truncates longer names, which could clash.
    while (Buffer.byteLength(stem.join('') + suffix) > POSTGRES_NAME_BYTES) stem.pop();
    const name = stem.join('') + suffix;
    if (!taken.has(name)) return name;
  }
}

/**
 * One row per product that has a priced variant: the lowest price of a variant
 * in stock, or of any variant when none is, so the in-stock question decides
 * whether a sold-out product is listed.
 */
export function buildVariantViewSql(options: {
  layout: VariantLayout;
  schema: string;
  viewName: string;
  dbUser: string;
  quote: (name: string) => string;
}): string {
  const { layout, quote } = options;
  const { parent, child, foreignKey, parentKey, titleColumn, priceColumn } = layout;
  const qualified = (table: string) => `${quote(options.schema)}.${quote(table)}`;
  const has = (columns: IntrospectedColumn[], name: string) =>
    columns.some((column) => column.name === name);

  // Read a sale price the way the connector does: it applies when above 0.
  const listPrice = suggestPriceFallback(child.columns, priceColumn);
  const salePrice = `sale_${priceColumn}`;
  // A text column beside a numeric one would not compare in SQL.
  const [charged, regular] = isNumeric(child.columns, listPrice)
    ? [priceColumn, listPrice]
    : isNumeric(child.columns, salePrice)
      ? [salePrice, priceColumn]
      : [priceColumn, undefined];
  const price = regular
    ? `CASE WHEN ${quote(charged)} > 0 THEN ${quote(charged)} ELSE ${quote(regular)} END`
    : quote(priceColumn);
  const priceName = regular ?? priceColumn;

  const stock = suggestInStockFilter(child.columns);
  const inStock = stock && stock.expression.replace(stock.column, () => quote(stock.column));
  const onlyInStock = inStock ? ` FILTER (WHERE ${inStock})` : '';

  /** Output name to the aggregate over one product's variants. */
  const aggregates = new Map<string, string>();
  aggregates.set(
    priceName,
    inStock ? `COALESCE(MIN(${price})${onlyInStock}, MIN(${price}))` : `MIN(${price})`,
  );
  if (inStock) aggregates.set('in_stock', `COALESCE(BOOL_OR(${inStock}), FALSE)`);

  const currency = fieldColumn(child.columns, 'currency');
  if (currency) {
    const cheapestFirst = [...(inStock ? [`(${inStock}) DESC NULLS LAST`] : []), price].join(', ');
    aggregates.set(
      'currency',
      `(ARRAY_AGG(${quote(currency)}::text ORDER BY ${cheapestFirst}))[1]`,
    );
  }

  const optionNames: string[] = [];
  for (const [key, pattern] of OPTION_COLUMNS) {
    const column = child.columns.find(
      (candidate) =>
        pattern.test(candidate.name) && (isTextColumn(candidate) || candidate.isEnum === true),
    );
    if (!column) continue;
    const name = has(parent.columns, key) ? `variant_${key}` : key;
    aggregates.set(name, `ARRAY_AGG(DISTINCT ${quote(column.name)}::text)${onlyInStock}`);
    optionNames.push(name);
  }

  // A price change on a variant has to move the listing's last-updated time.
  const parentUpdated = suggestUpdatedAtColumn(parent.columns);
  const childUpdated = suggestUpdatedAtColumn(child.columns);
  const updatedType = (table: IntrospectedTable, name: string | null) =>
    table.columns.find((column) => column.name === name)?.type;
  const variantUpdated =
    parentUpdated &&
    childUpdated &&
    updatedType(parent, parentUpdated)?.startsWith('timestamp') &&
    updatedType(parent, parentUpdated) === updatedType(child, childUpdated)
      ? 'variant_updated_at'
      : undefined;
  if (variantUpdated) aggregates.set(variantUpdated, `MAX(${quote(childUpdated!)})`);

  const fromParent = (name: string) => `p.${quote(name)}`;
  const fromVariants = (name: string) => `v.${quote(name)}`;
  const computed = (name: string) => {
    if (name === 'currency' && has(parent.columns, name)) {
      return `COALESCE(${fromVariants(name)}, ${fromParent(name)}::text) AS ${quote(name)}`;
    }
    return fromVariants(name);
  };
  // The key, title, price and stock come first so setup preselects them.
  const leading = [parentKey, titleColumn];
  const select = [
    ...leading.map(fromParent),
    ...[priceName, 'in_stock', 'currency'].filter((name) => aggregates.has(name)).map(computed),
    ...parent.columns
      .map((column) => column.name)
      .filter((name) => !leading.includes(name) && !aggregates.has(name))
      .map((name) =>
        name === parentUpdated && variantUpdated
          ? `GREATEST(${fromParent(name)}, ${fromVariants(variantUpdated)}) AS ${quote(name)}`
          : fromParent(name),
      ),
    ...optionNames.map(fromVariants),
  ];

  const softDelete = suggestSoftDeleteColumn(child.columns);
  const published = suggestPublishedColumn(child.columns);
  const where = [
    `${regular ? `(${price})` : price} IS NOT NULL`,
    ...(softDelete ? [`${quote(softDelete)} IS NULL`] : []),
    ...(published
      ? [published.expression.replace(published.column, () => quote(published.column))]
      : []),
  ];

  return [
    `CREATE VIEW ${qualified(options.viewName)} AS`,
    'SELECT',
    select.map((expression) => `  ${expression}`).join(',\n'),
    `FROM ${qualified(parent.name)} AS p`,
    'JOIN (',
    '  SELECT',
    [
      `    ${quote(foreignKey)}`,
      ...[...aggregates].map(([name, expression]) => `    ${expression} AS ${quote(name)}`),
    ].join(',\n'),
    `  FROM ${qualified(child.name)}`,
    `  WHERE ${where.join(' AND ')}`,
    `  GROUP BY ${quote(foreignKey)}`,
    `) AS v ON v.${quote(foreignKey)} = p.${quote(parentKey)};`,
    '',
    `GRANT SELECT ON ${qualified(options.viewName)} TO ${quote(options.dbUser)};`,
  ].join('\n');
}

/**
 * Explains a variants layout and prints the view that solves it. Returns why
 * setup should stop, or null to carry on with the selected table.
 */
export async function adviseVariantLayout(options: {
  selectedTable: string;
  tables: IntrospectedTable[];
  foreignKeys: ForeignKeyInfo[];
  schema: string;
  dbUser: string;
  /** A rerun that already saved this table carries on by default. */
  savedTable: string | undefined;
  quote: (name: string) => string;
}): Promise<string | null> {
  const { selectedTable, tables, schema, dbUser, quote } = options;
  const layout = detectVariantLayout(selectedTable, tables, options.foreignKeys);
  if (!layout) return null;
  const { parent, child, priceColumn, titleColumn } = layout;
  const viewName = variantViewName(parent.name, tables);
  const earlier = `${parent.name}_listings`;
  console.log(
    `\nNote: ${child.name} holds the prices (${priceColumn}) and ${parent.name} holds the ` +
      `listing names (${titleColumn}). Neither table works alone:\n` +
      `  - ${child.name} publishes one listing per variant, without the product's name, ` +
      'description or status.\n' +
      `  - ${parent.name} has no price column.\n` +
      (tables.some((table) => table.name === earlier && table.kind === 'view')
        ? `The view ${earlier} already exists. If it joins the two, choose it instead.\n`
        : '') +
      'This view makes one listing per product at its lowest in-stock variant price. Check it, ' +
      'run it as the owner of these tables, then run setup again and choose ' +
      `${viewName}:\n\n` +
      `${buildVariantViewSql({ layout, schema, viewName, dbUser, quote })}\n\n` +
      'Products without a priced variant are left out. Tick the options, sizes or colors ' +
      'columns when setup asks for attributes. A view has no foreign keys, so join brand or ' +
      'category names into it, and add a photo table at the related-table question.\n',
  );
  const carryOn = await confirm({
    message: `Continue with ${selectedTable} anyway?`,
    default: options.savedTable === selectedTable,
  });
  return carryOn
    ? null
    : `Setup stopped and saved nothing. Create the view ${viewName}, then run setup again.`;
}
