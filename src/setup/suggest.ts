import type { InventoryStatus } from '../config/config.types.js';
import type { IntrospectedColumn, IntrospectedTable, ForeignKeyInfo } from './introspect.js';

export interface FieldSuggestion {
  columnName: string;
  suggestedMapping: string;
  confidence: 'high' | 'medium' | 'low';
  mappingType: 'field' | 'attribute';
}

export interface RelationSuggestion {
  table: string;
  foreignKeyColumn: string;
  toColumn: string;
  relationType: 'images' | 'features' | 'generic';
  confidence: 'high' | 'medium' | 'low';
  /** The listing holds the key: `toColumn` (`products.image_id`) points at `foreignKeyColumn`. */
  fromListing?: true;
}

// Currency-suffixed price columns (`price_sar`, `sellingPriceUsd`).
const CURRENCY_SUFFIX = '_?(sar|aed|usd|eur|gbp|kwd|qar|bhd|omr|egp|jod)';

// Words that name a currency's smallest unit (`price_cents`, `amount_minor`).
const MINOR_UNIT_WORDS = new Set(
  'cent cents minor halala halalas fils baisa baisas penny pennies pence paisa paise piastre piastres centavo centavos kurus qirsh'.split(
    ' ',
  ),
);

/**
 * Whether a column name says it stores money in the smallest unit. Matched by
 * whole word, so `percent` and `cost_center` do not count.
 */
export function isMinorUnitColumnName(name: string): boolean {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z]+/);
  return words.some(
    (word) => MINOR_UNIT_WORDS.has(word) || /^(price|amount)(cents|halalas|fils|minor)$/.test(word),
  );
}

// `sale_price` is filled only while an item is on sale.
const SALE_PRICE_PATTERN = new RegExp(`^sale_?price(?:${CURRENCY_SUFFIX})?$`, 'i');
// Names of the price behind a sale price, most specific first.
const REGULAR_PRICE_NAMES = [
  'regular_?price',
  'price',
  'list_?price',
  'retail_?price',
  'unit_?price',
  'amount',
];

function findPriceColumn(columns: IntrospectedColumn[], name: string, currency?: string) {
  const pattern = new RegExp(`^${name}${currency ? `_?${currency}` : ''}$`, 'i');
  return columns.find(
    (column) =>
      (NUMERIC_TYPES.has(column.type.trim().toLowerCase()) || isTextColumn(column)) &&
      pattern.test(column.name),
  )?.name;
}

/** The regular-price column behind a sale column, in the same currency. */
export function suggestPriceFallback(
  columns: IntrospectedColumn[],
  priceColumn: string,
): string | undefined {
  const sale = SALE_PRICE_PATTERN.exec(priceColumn);
  if (!sale) return undefined;
  for (const name of REGULAR_PRICE_NAMES) {
    const regular = findPriceColumn(columns, name, sale[1]);
    if (regular) return regular;
  }
  return undefined;
}

/**
 * The price to preselect on a table with a sale price, whatever the column
 * order. A column that already holds what is charged wins; otherwise the sale
 * price, when a regular price can stand in for it.
 */
function pickPriceBesideSalePrice(columns: IntrospectedColumn[]): string | undefined {
  // A plain `sale_price` sorts ahead of its currency-suffixed spellings.
  const saleColumns = columns
    .filter((column) => SALE_PRICE_PATTERN.test(column.name))
    .map((column) => column.name)
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const sale of saleColumns) {
    const currency = SALE_PRICE_PATTERN.exec(sale)![1];
    // A suffixed pair never displaces a price column without a currency.
    if (currency && findPriceColumn(columns, '(price|amount|(selling|current|final)_?price)')) {
      continue;
    }
    // `price` beside `regular_price` is the price charged now.
    const charged =
      findPriceColumn(columns, '(selling|current|final)_?price', currency) ??
      (findPriceColumn(columns, 'regular_?price', currency)
        ? findPriceColumn(columns, 'price', currency)
        : undefined);
    if (charged) return charged;
    if (suggestPriceFallback(columns, sale)) return sale;
  }
  return undefined;
}

// `name_ar`, `titleEn`, `description_english`.
const LANGUAGE_SUFFIX = '_?(ar|en|arabic|english)';

/** `name_ar` is `name` in `ar`; a name without a language suffix is its own stem. */
export function splitColumnLanguage(name: string): { stem: string; language?: 'ar' | 'en' } {
  const suffix = new RegExp(`${LANGUAGE_SUFFIX}$`, 'i').exec(name);
  if (!suffix) return { stem: name.toLowerCase() };
  return {
    stem: name.slice(0, suffix.index).toLowerCase(),
    language: suffix[1]!.toLowerCase().startsWith('a') ? 'ar' : 'en',
  };
}

function languageColumn(stems: string): RegExp {
  return new RegExp(`^(${stems})${LANGUAGE_SUFFIX}$`, 'i');
}

// Standard field mappings — ordered by priority
const FIELD_PATTERNS: {
  target: string;
  patterns: RegExp[];
  // Each stage is tried only when no column matched an earlier one, so a plain
  // `title` column still beats a localised one regardless of column order.
  fallbackStages?: RegExp[][];
  // May come in one column per language; the published one is tried first.
  localized?: boolean;
  type: 'field' | 'attribute';
}[] = [
  {
    target: 'title',
    patterns: [/^title$/i, /^name$/i, /^(product|listing|item)_?(name|title)$/i],
    // Bilingual catalogs (title_ar/title_en/name_ar/name_en, ...) have no plain
    // `title`, which left the required title unmapped on Enter (#32814).
    fallbackStages: [[languageColumn('title|name|(product|listing|item)_?(name|title)')]],
    localized: true,
    type: 'field',
  },
  {
    target: 'price',
    patterns: [/^price$/i, /^amount$/i, /^(sale|selling|current|final)_?price$/i],
    // `cost` is usually the merchant's acquisition cost, not the selling price,
    // so it only applies when no selling-price column exists, whatever the
    // physical column order (a `cost` declared before `price` published the
    // 40 SAR cost instead of the 95 SAR price, #39097).
    fallbackStages: [
      [new RegExp(`^(price|(sale|selling|current|final)_?price)${CURRENCY_SUFFIX}$`, 'i')],
      // A list price can sit above what is actually charged, so it yields to the above.
      [new RegExp(`^(regular|unit|retail|list)_?price(${CURRENCY_SUFFIX})?$`, 'i')],
      [/^cost$/i],
    ],
    type: 'field',
  },
  { target: 'currency', patterns: [/^currency$/i, /^currency_?code$/i], type: 'field' },
  {
    target: 'category',
    patterns: [/^category$/i, /^type$/i, /^product_?type$/i],
    fallbackStages: [[languageColumn('category|type|product_?type')]],
    localized: true,
    type: 'field',
  },
  { target: 'status', patterns: [/^status$/i, /^state$/i, /^listing_?status$/i], type: 'field' },
  {
    target: 'description',
    patterns: [/^description$/i, /^desc$/i, /^details$/i, /^body$/i],
    fallbackStages: [[languageColumn('description|desc|details|body')]],
    localized: true,
    type: 'field',
  },
  {
    target: 'images',
    patterns: [/^images?$/i, /^image_?urls?$/i, /^photos?$/i, /^photo_?urls?$/i],
    type: 'field',
  },
];

// Attribute patterns — more relaxed matching
// `year` is checked before `model`: it's anchored (`^model_?year$`, not
// `/model/i`), so it only ever claims an actual year-shaped column, but the
// one-match-per-target walk in suggestFieldMappings gives a column to
// whichever target reaches it first. With `model` first, a `model_year`
// column was claimed by `model`'s unanchored `/model/i` before `year` ever
// got a turn, so no minYear/maxYear filter was ever produced and the AI's
// `filter.minYear`/`filter.maxYear` were reported as ignored (#28985).
// Ordering `year` first costs `model` nothing: `year`'s patterns never match
// a plain `model` column, so that column is still free for `model` to claim
// right after.
const ATTRIBUTE_PATTERNS: {
  target: string;
  patterns: RegExp[];
  // Loose names, tried only when no column matched an earlier stage, so
  // `fuel_type` beats `fuel_economy` and `make` beats `brand` regardless of
  // column order (#44052).
  fallbackStages?: RegExp[][];
  // The target names a category, so a numeric column is never one.
  nonNumeric?: boolean;
}[] = [
  {
    target: 'make',
    patterns: [/^make$/i],
    fallbackStages: [
      [/^brand$/i, /^manufacturer$/i],
      [/make/i, /brand/i, /manufacturer/i],
    ],
  },
  { target: 'year', patterns: [/^year$/i, /^model_?year$/i, /^production_?year$/i] },
  { target: 'model', patterns: [/^model$/i], fallbackStages: [[/model/i]] },
  { target: 'color', patterns: [/^color$/i], fallbackStages: [[/^colour$/i]] },
  // search_inventory reads attributes.kilometers (mileage is a fallback alias).
  {
    target: 'kilometers',
    patterns: [/^kilometers$/i],
    fallbackStages: [[/^mileage$/i, /^km$/i, /^odometer$/i]],
  },
  {
    target: 'fuelType',
    patterns: [/^fuel_?type$/i],
    fallbackStages: [[/^fuel$/i], [/fuel/i]],
    nonNumeric: true,
  },
  {
    target: 'transmission',
    patterns: [/^transmission(_?type)?$/i, /^gearbox$/i],
    fallbackStages: [[/transmission/i, /gearbox/i]],
  },
  // A bare `power` is ambiguous: an appliance's `powerWatts` / `power_volts` /
  // `powerAmps` / `powerBtu` column is an electrical rating, not engine output.
  // Claiming it renamed the attribute to `enginePower`, so the dashboard's
  // `powerWattsMin` filter no longer matched any schema field and was reported
  // as ignored (#39100). Unambiguous automotive names (`engine`, `horsepower`,
  // `hp`) still map; the generic `power` match skips clearly electrical units.
  {
    target: 'enginePower',
    patterns: [/^engine_?power$/i, /^horse_?power$/i, /^hp$/i],
    fallbackStages: [[/engine/i, /^(?!.*(?:watt|volt|btu|ampere|amps?(?![a-z]))).*power/i, /hp$/i]],
  },
  {
    target: 'drivetrain',
    patterns: [/^drivetrain$/i, /^drive_?type$/i],
    fallbackStages: [[/drivetrain/i, /drive_?type/i, /^4wd$/i, /^awd$/i]],
  },
  // A per-row customer-facing listing page. Written to `attributes.url`
  // (see wizard.ts's `suggestedAttributes` lookup), which
  // `resolvePublicListingUrl` already reads — without this, every default AI
  // card renders a dead 🔗 after a successful connector Test connection
  // (#25311). `permalink`/`href`/`canonical_url`/`product_link`/`page_url`
  // are the same idea under the column names a Woo/WordPress-shaped catalog
  // actually uses (#28246).
  {
    target: 'url',
    patterns: [
      /^url$/i,
      /^listing_?url$/i,
      /^link$/i,
      /^product_?url$/i,
      /^permalink$/i,
      /^href$/i,
      /^canonical_?url$/i,
      /^product_?link$/i,
      /^page_?url$/i,
    ],
  },
];

/**
 * Whether a column name matches the listing-URL naming conventions above,
 * independent of `suggestFieldMappings`' one-match-per-target pass. A second
 * column that also looks like a listing URL (e.g. both `url` and `permalink`
 * exist on the same table) never gets a `suggestedAttributes` entry — the
 * first match already claimed the `url` target — so a manual "additional
 * attribute" selection of that second column needs its own check to still
 * publish under the canonical `attributes.url` key instead of the raw column
 * name (#28246).
 */
export function isListingUrlColumn(columnName: string): boolean {
  const urlPatterns = ATTRIBUTE_PATTERNS.find((entry) => entry.target === 'url')!.patterns;
  return urlPatterns.some((pattern) => pattern.test(columnName));
}

/**
 * The `attributes` key each selected column is published under: its suggested
 * target, `url` for a listing-URL name, otherwise the column name. Two columns
 * can resolve to one key (`fuel` and a numeric `fuelType`, `permalink` and
 * `url`), and the later one must not silently replace the earlier (#44052): it
 * keeps its own name, or is skipped with a note when that name is taken too.
 */
export function assignAttributeKeys(input: {
  selectedColumns: string[];
  suggestedAttributes: ReadonlyMap<string, string>;
  listingUrlColumn: string | undefined;
  /** Keys another source already publishes, such as a lookup table. */
  reservedKeys?: Iterable<string>;
}): { keyByColumn: Map<string, string>; notes: string[] } {
  const { selectedColumns, suggestedAttributes, listingUrlColumn } = input;
  const keyByColumn = new Map<string, string>();
  const notes: string[] = [];
  // The merchant already picked the listing page, so `attributes.url` is
  // reserved for it over a prechecked supplier/other URL column (#39098).
  const usedKeys = new Set<string>(input.reservedKeys);
  if (listingUrlColumn) usedKeys.add('url');
  for (const columnName of selectedColumns) {
    // suggestedAttributes only has one entry per target: suggestFieldMappings
    // stops at the first matching column, so a second URL-shaped column
    // manually checked (e.g. `permalink` alongside an already-suggested `url`)
    // has no entry there and would otherwise publish under its own raw column
    // name instead of the canonical `attributes.url` key that
    // `resolvePublicListingUrl` reads (#28246).
    let key =
      suggestedAttributes.get(columnName) ?? (isListingUrlColumn(columnName) ? 'url' : columnName);
    if (usedKeys.has(key)) {
      if (usedKeys.has(columnName)) {
        notes.push(
          `Note: column "${columnName}" was not published as an attribute because ` +
            (columnName === 'url' && listingUrlColumn
              ? `attributes.url is reserved for the listing page you selected ("${listingUrlColumn}").`
              : `attributes.${columnName} already reads another column.`),
        );
        continue;
      }
      key = columnName;
    }
    usedKeys.add(key);
    keyByColumn.set(columnName, key);
  }
  return { keyByColumn, notes };
}

// Yes/no columns where `true` means the row is for sale.
const PUBLISHED_PATTERNS = [
  /^published$/i,
  /^is_?active$/i,
  /^active$/i,
  /^is_?published$/i,
  /^(is_?)?visible$/i,
  /^(is_?)?enabled$/i,
];
// A date the row goes live on; empty means it is not published yet.
const PUBLISHED_AT_PATTERN = /^published_?at$/i;

const IN_STOCK_PATTERNS = [
  /^is_?in_?stock$/i,
  /^in_?stock$/i,
  /^available$/i,
  /^stock$/i,
  /^quantity$/i,
  /^stock_?quantity$/i,
  /^qty$/i,
  /^inventory_?quantity$/i,
];

// Columns to suggest as soft-delete filter
const SOFT_DELETE_PATTERNS = [/^deleted_?at$/i, /^removed_?at$/i, /^archived_?at$/i];
// Yes/no columns where `true` takes the row off sale.
const OFF_SALE_FLAG = /^(?:is_?)?(deleted|removed|archived|disabled|hidden)$/i;

// Image table indicators
const IMAGE_COLUMN_PATTERNS = [/url$/i, /^image/i, /^photo/i, /^picture/i, /^thumbnail/i, /^src$/i];

// A type/kind/category-like column on an image relation table. When present,
// it discriminates customer-facing gallery/featured photos from thumbnails,
// icons, and invoices the same table also stores (see the README's
// `type = 'gallery' OR type = 'featured'` example).
export const IMAGE_TYPE_COLUMN_PATTERNS = [
  /^type$/i,
  /^kind$/i,
  /^category$/i,
  /^role$/i,
  /^image_?type$/i,
  /^photo_?type$/i,
];

// A composite FK's "from" columns that typically discriminate a shared/multi-tenant
// deployment rather than identify a specific parent row. Excluding these from a
// composite group leaves the column that still uniquely identifies the row in the
// common single-tenant / dedicated-DB deployment this connector targets.
const TENANT_COLUMN_PATTERNS = [
  /^tenant_?id$/i,
  /^org(anization)?_?id$/i,
  /^account_?id$/i,
  /^shop_?id$/i,
  /^store_?id$/i,
  /^merchant_?id$/i,
  /^company_?id$/i,
];

export function suggestFieldMappings(
  columns: IntrospectedColumn[],
  publishLanguage?: string,
): FieldSuggestion[] {
  const suggestions: FieldSuggestion[] = [];
  const usedColumns = new Set<string>();
  const inLanguage = (column: IntrospectedColumn) =>
    Number(splitColumnLanguage(column.name).language === publishLanguage);
  const publishedFirst = publishLanguage
    ? [...columns].sort((a, b) => inLanguage(b) - inLanguage(a))
    : columns;

  // First pass: match standard fields (high-priority)
  for (const { target, patterns, fallbackStages, localized, type } of FIELD_PATTERNS) {
    let matchedTarget = false;
    const besideSale = target === 'price' ? pickPriceBesideSalePrice(columns) : undefined;
    const stages = [patterns, ...(fallbackStages ?? [])];
    // The name matched one of the price patterns, so it is safe in a RegExp.
    if (besideSale) stages.unshift([new RegExp(`^${besideSale}$`)]);
    for (const stage of stages) {
      for (const col of localized ? publishedFirst : columns) {
        if (matchedTarget) break;
        if (usedColumns.has(col.name)) continue;
        for (const pattern of stage) {
          if (pattern.test(col.name)) {
            suggestions.push({
              columnName: col.name,
              suggestedMapping: target,
              confidence: 'high',
              mappingType: type,
            });
            usedColumns.add(col.name);
            matchedTarget = true;
            break;
          }
        }
      }
    }
  }

  // Second pass: match attributes
  for (const { target, patterns, fallbackStages, nonNumeric } of ATTRIBUTE_PATTERNS) {
    let matchedTarget = false;
    for (const stage of [patterns, ...(fallbackStages ?? [])]) {
      for (const col of columns) {
        if (matchedTarget) break;
        if (usedColumns.has(col.name)) continue;
        if (col.isPrimaryKey) continue;
        // Skip foreign keys (end with Id/id)
        if (/Id$/.test(col.name) || /_id$/.test(col.name)) continue;
        // Skip timestamps
        if (/At$/.test(col.name) || /_at$/.test(col.name)) continue;
        // A date is never a make/model/engine: claiming one would preselect it.
        if (isTemporalColumn(col)) continue;
        if (nonNumeric && NUMERIC_TYPES.has(col.type.trim().toLowerCase())) continue;

        for (const pattern of stage) {
          if (pattern.test(col.name)) {
            suggestions.push({
              columnName: col.name,
              suggestedMapping: target,
              confidence: 'medium',
              mappingType: 'attribute',
            });
            usedColumns.add(col.name);
            matchedTarget = true;
            break;
          }
        }
      }
    }
  }

  return suggestions;
}

/** One Step 4 question about which rows are for sale. */
export interface RowFilterSuggestion {
  column: string;
  /** The `baseFilter` clause, naming `column` unquoted. */
  expression: string;
  question: string;
}

/** Says what happens to a row whose column is empty, when the column can be. */
function rowFilterQuestion(lead: string, column: IntrospectedColumn, ifEmpty: string): string {
  const empty = column.nullable ? `; rows where it is empty ${ifEmpty}` : '';
  return `${lead} (detected column: ${column.name}${empty})`;
}

const isBooleanType = (type: string): boolean => type === 'boolean' || type === 'bool';

/** Every column that says whether a row is published: yes/no, 0/1 or `published_at`. */
export function suggestPublishedColumns(columns: IntrospectedColumn[]): RowFilterSuggestion[] {
  return columns.flatMap((column) => {
    const { name } = column;
    const type = column.type.trim().toLowerCase();
    if (PUBLISHED_AT_PATTERN.test(name)) {
      // A time of day has no date to compare with today.
      if (!/^(date$|timestamp)/.test(type)) return [];
      const lead = 'Only expose items published on or before now?';
      const question = rowFilterQuestion(lead, column, 'are hidden');
      return [{ column: name, expression: `${name} <= now()`, question }];
    }
    if (!PUBLISHED_PATTERNS.some((pattern) => pattern.test(name))) return [];
    if (!isBooleanType(type) && !NUMERIC_TYPES.has(type)) return [];
    const expression = isBooleanType(type) ? `${name} = true` : `${name} <> 0`;
    const question = rowFilterQuestion('Only expose published items?', column, 'are hidden');
    return [{ column: name, expression, question }];
  });
}

/**
 * Suggest the column used to hide sold-out inventory. Boolean availability
 * columns use `= true`; numeric stock/quantity columns use `> 0`.
 */
export function suggestInStockFilter(
  columns: IntrospectedColumn[],
): { column: string; expression: string } | null {
  for (const col of columns) {
    if (!IN_STOCK_PATTERNS.some((pattern) => pattern.test(col.name))) continue;

    const type = col.type.trim().toLowerCase();
    if (type === 'boolean' || type === 'bool') {
      return { column: col.name, expression: `${col.name} = true` };
    }
    if (NUMERIC_TYPES.has(type)) {
      return { column: col.name, expression: `${col.name} > 0` };
    }
  }
  return null;
}

// Stock levels held in their own table. A name with more words, such as
// `stock_movements` or `purchase_inventory`, records something else.
const STOCK_TABLE_PATTERN = /^_?(inventory|inventories|stocks?|(stock|inventory)_?levels?)$/i;
// What can still be sold wins over the count in the warehouse.
const SELLABLE_QUANTITY_PATTERN = /^(available_?quantity|quantity_?available)$/i;
const ON_HAND_PATTERN = /^(quantity_?)?on_?hand$/i;

export interface StockTableSuggestion {
  table: string;
  /** The stock column holding the listing's key, and the listing column it references. */
  foreignKeyColumn: string;
  toColumn: string;
  quantityColumn: string;
  /** A boolean in-stock column rather than a count. */
  isFlag: boolean;
}

function pickStockColumn(
  columns: IntrospectedColumn[],
): Pick<StockTableSuggestion, 'quantityColumn' | 'isFlag'> | null {
  const count = (pattern: RegExp) =>
    columns.find(
      (col) => pattern.test(col.name) && NUMERIC_TYPES.has(col.type.trim().toLowerCase()),
    );
  const sellable = count(SELLABLE_QUANTITY_PATTERN);
  if (sellable) return { quantityColumn: sellable.name, isFlag: false };
  const usual = suggestInStockFilter(columns);
  if (usual) return { quantityColumn: usual.column, isFlag: usual.expression.endsWith('= true') };
  const onHand = count(ON_HAND_PATTERN);
  return onHand ? { quantityColumn: onHand.name, isFlag: false } : null;
}

/**
 * Stock tables of the listing table: named like stock levels (also after the
 * listing table, as in `product_stock`), with a single-column foreign key to it
 * and a quantity or in-stock column.
 */
export function suggestStockTables(
  mainTable: string,
  tables: IntrospectedTable[],
  foreignKeys: ForeignKeyInfo[],
): StockTableSuggestion[] {
  const owners = [mainTable, singularName(mainTable)].map((name) => name.toLowerCase());
  return tables.flatMap((table) => {
    const name = table.name.toLowerCase();
    const bareNames = [
      name,
      ...owners.filter((owner) => name.startsWith(owner)).map((owner) => name.slice(owner.length)),
    ];
    if (table.name === mainTable || !bareNames.some((bare) => STOCK_TABLE_PATTERN.test(bare))) {
      return [];
    }
    const own = foreignKeys.filter((fk) => fk.fromTable === table.name);
    const keys = own.filter(
      (fk) =>
        fk.toTable === mainTable &&
        own.filter((other) => other.constraintName === fk.constraintName).length === 1,
    );
    const key = keys.find((fk) => isKeyNamedFor(fk.fromColumn, mainTable)) ?? keys[0];
    const stock = pickStockColumn(table.columns);
    if (!key || !stock) return [];
    return [
      { table: table.name, foreignKeyColumn: key.fromColumn, toColumn: key.toColumn, ...stock },
    ];
  });
}

/**
 * Every column that takes a row off sale: a `deleted_at`-style date, or a yes/no
 * or 0/1 flag. An empty flag keeps the row: `= false` alone would hide it.
 */
export function suggestSoftDeleteColumns(columns: IntrospectedColumn[]): RowFilterSuggestion[] {
  return columns.flatMap((column) => {
    const { name } = column;
    if (SOFT_DELETE_PATTERNS.some((pattern) => pattern.test(name))) {
      const question = `Exclude soft-deleted items? (detected column: ${name})`;
      return [{ column: name, expression: `${name} IS NULL`, question }];
    }
    const word = OFF_SALE_FLAG.exec(name)?.[1]?.toLowerCase();
    const type = column.type.trim().toLowerCase();
    if (word === undefined || (!isBooleanType(type) && !NUMERIC_TYPES.has(type))) return [];
    const expression = isBooleanType(type) ? `${name} IS NOT TRUE` : `COALESCE(${name}, 0) = 0`;
    const kind = word === 'deleted' || word === 'removed' ? 'soft-deleted' : word;
    const question = rowFilterQuestion(`Exclude ${kind} items?`, column, 'stay listed');
    return [{ column: name, expression, question }];
  });
}

/**
 * Find a type/kind/category-like column on an images relation table, used to
 * offer a `filter:` clause that keeps only customer-facing photos. Returns
 * null when no such column exists — plain photo-only tables get no filter,
 * which is not a regression from today's unfiltered behavior.
 */
export function suggestImageTypeColumn(columns: IntrospectedColumn[]): string | null {
  for (const col of columns) {
    if (col.isPrimaryKey) continue;
    for (const pattern of IMAGE_TYPE_COLUMN_PATTERNS) {
      if (pattern.test(col.name)) return col.name;
    }
  }
  return null;
}

/**
 * Pick the single column pair to use for a (possibly composite) FK constraint
 * group. A single-column group is used as-is. For a composite group, prefer
 * the pair whose "from" column doesn't look like a tenant/shared discriminator
 * — that column alone still uniquely identifies the parent row in a
 * single-tenant deployment. Returns null when the heuristic can't identify
 * exactly one such pair (0 or multiple candidates), since guessing wrong would
 * silently join the wrong rows.
 */
function pickRepresentativePair(group: ForeignKeyInfo[]): ForeignKeyInfo | null {
  if (group.length === 1) return group[0]!;

  const nonTenantPairs = group.filter(
    (fk) => !TENANT_COLUMN_PATTERNS.some((p) => p.test(fk.fromColumn)),
  );
  if (nonTenantPairs.length !== 1) return null;
  return nonTenantPairs[0]!;
}

function normalizeIdent(name: string): string {
  return name.replaceAll(/[_-]/g, '').toLowerCase();
}

function stemWithoutId(name: string): string {
  return normalizeIdent(name.replace(/_?id$/i, ''));
}

function looksLikeJoinColumn(name: string): boolean {
  return /_id$/i.test(name) || /Id$/.test(name) || /ID$/.test(name);
}

/** Classify a child table the same way FK-discovered relations are typed. */
export function classifyRelationType(table: IntrospectedTable): RelationSuggestion['relationType'] {
  const hasImageColumns = table.columns.some(
    (col) =>
      // A binary column called `image` or `photo` is not an images[] source.
      // Keep this in sync with the relation picker so a bytea/geometry column
      // cannot turn a low-confidence relation into an auto-accepted image one.
      // Nor is a `photo_date`.
      isAttributeEligibleColumn(col) &&
      !isTemporalColumn(col) &&
      IMAGE_COLUMN_PATTERNS.some((p) => p.test(col.name)),
  );
  if (hasImageColumns) return 'images';
  if (table.columns.length <= 5) return 'features';
  return 'generic';
}

// A listing column, table or column name that says it is about photos.
const PHOTO_NAME = /image|img|photo|picture|thumb|cover(?!age)|gallery|media/i;
// Surrogate key names: two tables sharing one says nothing about how they relate.
const SURROGATE_KEY = /^(id|uuid|guid)$/i;

/** Whether a column is named as the key of a table (`product_id` for `products`). */
function isKeyNamedFor(column: string, table: string): boolean {
  const stem = stemWithoutId(column);
  return (
    looksLikeJoinColumn(column) &&
    (stem === normalizeIdent(table) || stem === normalizeIdent(singularName(table)))
  );
}

/** Whether a table has a column named for the listing table, i.e. holds rows about listings. */
export function hasListingKeyColumn(mainTable: string, columns: IntrospectedColumn[]): boolean {
  return columns.some((column) => isKeyNamedFor(column.name, mainTable));
}

/**
 * Default parent column for a manually picked child join column (#32166): the
 * previously saved reference on rerun, then a same-named parent column
 * (sku/sku), then the listing id. When the child column is that table's own
 * primary key, only a listing column that points at it will do
 * (`variants.product_id` -> `products.id`): joining two unrelated keys would
 * attach other listings' rows (#44690).
 */
export function suggestReferenceColumn(input: {
  parentColumns: IntrospectedColumn[];
  childColumn: string;
  idColumn: string;
  savedReference?: string;
  mainTable?: string;
  childTable?: IntrospectedTable;
}): string | null {
  const has = (name: string | undefined): name is string =>
    name !== undefined && input.parentColumns.some((column) => column.name === name);
  if (has(input.savedReference)) return input.savedReference;

  const { childTable, childColumn, mainTable } = input;
  const keys = childTable?.columns.filter((column) => column.isPrimaryKey) ?? [];
  const isOwnKey =
    keys.length === 1 &&
    keys[0]!.name === childColumn &&
    !(mainTable !== undefined && isKeyNamedFor(childColumn, mainTable)) &&
    (SURROGATE_KEY.test(childColumn) || childColumn !== input.idColumn);
  if (!isOwnKey) return has(childColumn) ? childColumn : input.idColumn;

  const named = input.parentColumns.filter((column) =>
    isKeyNamedFor(column.name, childTable!.name),
  );
  const photoKeys =
    classifyRelationType(childTable!) === 'images'
      ? input.parentColumns.filter(
          (column) => looksLikeJoinColumn(column.name) && PHOTO_NAME.test(column.name),
        )
      : [];
  const candidates = named.length > 0 ? named : photoKeys;
  return candidates.length === 1 ? candidates[0]!.name : null;
}

/**
 * Name-match heuristic for a child table that has no FOREIGN KEY pointing at
 * the inventory object (views cannot be FK targets; unconstrained catalogues
 * often store `product_id` / `car_id` without a constraint). Prefers
 * `<table>_id` / `<table>Id` (and the singular form), then a column that
 * shares the inventory id name, then a unique `*_id` column. Never picks the
 * child's own surrogate primary key.
 */
export function suggestJoinColumn(
  mainTable: string,
  mainIdColumn: string,
  childColumns: IntrospectedColumn[],
): string | null {
  const hasSingleKey = childColumns.filter((col) => col.isPrimaryKey).length === 1;

  let tableIdMatch: string | undefined;
  let sharedIdMatch: string | undefined;
  const idLike: string[] = [];

  for (const col of childColumns) {
    if (col.isPrimaryKey && SURROGATE_KEY.test(col.name)) continue;

    if (isKeyNamedFor(col.name, mainTable)) {
      tableIdMatch ??= col.name;
      continue;
    }
    if (col.name === mainIdColumn) {
      sharedIdMatch ??= col.name;
      continue;
    }
    // `media.media_id` identifies the media row, not a listing.
    if (looksLikeJoinColumn(col.name) && !(col.isPrimaryKey && hasSingleKey)) idLike.push(col.name);
  }

  if (tableIdMatch) return tableIdMatch;
  if (sharedIdMatch) return sharedIdMatch;
  return idLike.length === 1 ? idLike[0]! : null;
}

export function suggestRelations(
  mainTable: string,
  tables: IntrospectedTable[],
  foreignKeys: ForeignKeyInfo[],
): RelationSuggestion[] {
  const suggestions: RelationSuggestion[] = [];

  // introspectForeignKeys reports one row per column pair, all sharing a
  // constraintName. Regroup them before doing anything else so a composite
  // foreign key's pairs are considered together instead of as independent
  // single-column relations.
  const byConstraint = new Map<string, ForeignKeyInfo[]>();
  for (const fk of foreignKeys) {
    const key = `${fk.fromTable}::${fk.constraintName}`;
    const group = byConstraint.get(key);
    if (group) group.push(fk);
    else byConstraint.set(key, [fk]);
  }

  // Find tables that have a foreign key pointing to the main table.
  // RelationConfig only models a single foreignKey/referenceKey pair, so a
  // composite foreign key (constraint group with more than one column pair)
  // can't be expressed in full. Rather than dropping the whole relation —
  // which silently ships child rows (e.g. photos) with no way to join them
  // back — pick the one column pair that still identifies a specific parent
  // row (see pickRepresentativePair). If the heuristic can't tell which
  // column that is, fall back to skipping, same as before.
  const relatedFks = [...byConstraint.values()]
    .filter((group) => group[0]!.toTable === mainTable)
    .map((group) => pickRepresentativePair(group))
    .filter((fk): fk is ForeignKeyInfo => fk !== null);

  for (const fk of relatedFks) {
    const relatedTable = tables.find((t) => t.name === fk.fromTable);
    if (!relatedTable) continue;

    const relationType = classifyRelationType(relatedTable);
    suggestions.push({
      table: fk.fromTable,
      foreignKeyColumn: fk.fromColumn,
      toColumn: fk.toColumn,
      relationType,
      confidence: relationType === 'images' ? 'high' : 'low',
    });
  }

  // Photos can also hang off a key on the listing itself
  // (`products.image_id` -> `media.id`). Only a key named for photos is
  // accepted by default; `product_id` -> a table with images is offered.
  for (const group of byConstraint.values()) {
    if (group[0]!.fromTable !== mainTable || group[0]!.toTable === mainTable) continue;
    const fk = pickRepresentativePair(group);
    const photoTable = fk && tables.find((t) => t.name === fk.toTable);
    if (!fk || !photoTable || classifyRelationType(photoTable) !== 'images') continue;

    // `brands.website_url` is a URL column, but nothing here says photo.
    const names = [fk.fromColumn, photoTable.name, ...photoTable.columns.map((c) => c.name)];
    if (!names.some((name) => PHOTO_NAME.test(name))) continue;
    suggestions.push({
      table: photoTable.name,
      foreignKeyColumn: fk.toColumn,
      toColumn: fk.fromColumn,
      relationType: 'images',
      confidence: PHOTO_NAME.test(fk.fromColumn) ? 'high' : 'low',
      fromListing: true,
    });
  }

  return suggestions;
}

// =========================================================================
// Lookup Suggestions
// =========================================================================

export interface LookupSuggestion {
  /** The lookup table and its referenced key. */
  table: string;
  keyColumn: string;
  /** The listing column that holds that key. */
  column: string;
  /** The lookup column with the human-readable value. */
  nameColumn: string;
  publishAs: string;
  /** Catalog facts a customer searches by; anything else defaults to No. */
  recommended: boolean;
}

const LOOKUP_NAMES: [RegExp, string][] = [
  [/^(product_?)?category$/i, 'category'],
  [/^(brand|make|manufacturer)$/i, 'make'],
  [/^model$/i, 'model'],
  [/^colou?r$/i, 'color'],
  [/^fuel(_?type)?$/i, 'fuelType'],
  [/^(transmission(_?type)?|gearbox)$/i, 'transmission'],
  [/^(drivetrain|drive_?type)$/i, 'drivetrain'],
];

// Response fields a lookup value must not stand in for.
const LOOKUP_RESERVED_NAMES =
  /^(external_?id|title|price|currency|status|state|description|images?|url)?$/i;

function singularName(name: string): string {
  return name.replace(/ies$/i, 'y').replace(/s$/i, '');
}

function pickLookupNameColumn(table: IntrospectedTable, keyColumn: string): string | undefined {
  const singular = normalizeIdent(singularName(table.name));
  const columns = table.columns.filter(
    (column) =>
      column.name !== keyColumn &&
      (isTextColumn(column) || column.isEnum === true || column.translationLanguages !== undefined),
  );
  const patterns = [
    (name: string) => /^(name|title|label)$/i.test(name),
    (name: string) => [`${singular}name`, singular].includes(normalizeIdent(name)),
    (name: string) => /^(name|title|label)_?(en|ar|english|arabic)$/i.test(name),
  ];
  for (const matches of patterns) {
    const found = columns.find((column) => matches(column.name));
    if (found) return found.name;
  }
  return undefined;
}

/**
 * Single-column foreign keys from the listing table to a table with a name
 * column (`products.brand_id` -> `brands.name`), in listing column order.
 */
export function suggestLookups(
  mainTable: string,
  idColumn: string,
  tables: IntrospectedTable[],
  foreignKeys: ForeignKeyInfo[],
): LookupSuggestion[] {
  const columnsPerConstraint = new Map<string, number>();
  for (const fk of foreignKeys) {
    if (fk.fromTable !== mainTable) continue;
    columnsPerConstraint.set(
      fk.constraintName,
      (columnsPerConstraint.get(fk.constraintName) ?? 0) + 1,
    );
  }
  const order =
    tables.find((table) => table.name === mainTable)?.columns.map((column) => column.name) ?? [];

  const found = foreignKeys
    .filter(
      (fk) =>
        fk.fromTable === mainTable &&
        fk.toTable !== mainTable &&
        fk.fromColumn !== idColumn &&
        columnsPerConstraint.get(fk.constraintName) === 1,
    )
    .flatMap((fk) => {
      const table = tables.find((candidate) => candidate.name === fk.toTable);
      const nameColumn = table && pickLookupNameColumn(table, fk.toColumn);
      return nameColumn ? [{ fk, nameColumn }] : [];
    })
    .sort((a, b) => order.indexOf(a.fk.fromColumn) - order.indexOf(b.fk.fromColumn));

  const stemOf = (column: string) => column.replace(/_?id$/i, '');
  const canonical = (word: string) => LOOKUP_NAMES.find(([pattern]) => pattern.test(word))?.[1];
  const publishAs = new Map<string, string>();
  const used = new Set<string>();
  const claim = (column: string, name: string | undefined) => {
    if (name === undefined || publishAs.has(column) || used.has(name)) return;
    publishAs.set(column, name);
    used.add(name);
  };
  // The column's own name wins over its table's: `category_id` is the category
  // even when `subcategory_id` points at the same table.
  for (const { fk } of found) claim(fk.fromColumn, canonical(stemOf(fk.fromColumn)));
  for (const { fk } of found) claim(fk.fromColumn, canonical(singularName(fk.toTable)));
  for (const { fk } of found) {
    const stem = stemOf(fk.fromColumn);
    if (LOOKUP_RESERVED_NAMES.test(stem)) continue;
    for (let suffix = 1; !publishAs.has(fk.fromColumn); suffix++) {
      claim(fk.fromColumn, suffix === 1 ? stem : `${stem}_${suffix}`);
    }
  }

  return found.flatMap(({ fk, nameColumn }) => {
    const name = publishAs.get(fk.fromColumn);
    if (name === undefined) return [];
    return [
      {
        table: fk.toTable,
        keyColumn: fk.toColumn,
        column: fk.fromColumn,
        nameColumn,
        publishAs: name,
        recommended: LOOKUP_NAMES.some(([, target]) => target === name),
      },
    ];
  });
}

// =========================================================================
// Join Table Suggestions
// =========================================================================

/** The far side of a join table: `product_categories` -> `categories.name`. */
export interface JoinSuggestion {
  /** The join table, its key to the listing, and the listing column it holds. */
  table: string;
  foreignKeyColumn: string;
  toColumn: string;
  /** The far table, the join column pointing at it, and the column that references. */
  farTable: string;
  farColumn: string;
  farKeyColumn: string;
  kind: 'names' | 'images';
  valueColumn: string;
  publishAs: string;
  orderBy?: { column: string; direction: 'asc' | 'desc' };
  recommended: boolean;
  /** The join table holds nothing of its own worth offering as a child table. */
  linkOnly: boolean;
}

export interface UnsupportedJoin {
  table: string;
  reason: string;
  linkOnly: boolean;
}

const JOIN_POSITION_COLUMN = /^(sort_?order|display_?order|position|order|sort|rank|sequence)$/i;
const JOIN_PRIMARY_COLUMN = /^is_?(primary|default|main|cover|featured)$/i;
const MEDIA_TABLE_NAME = /(image|photo|picture|media|galler(y|ie))s?$/i;

function joinOrder(
  columns: IntrospectedColumn[],
  kind: JoinSuggestion['kind'],
): JoinSuggestion['orderBy'] {
  const position = columns.find((column) => JOIN_POSITION_COLUMN.test(column.name));
  const primary = columns.find((column) => JOIN_PRIMARY_COLUMN.test(column.name));
  // Photos follow their position; a single category is best told by the flag.
  const chosen = kind === 'images' ? (position ?? primary) : (primary ?? position);
  if (!chosen) return undefined;
  return { column: chosen.name, direction: chosen === primary ? 'desc' : 'asc' };
}

/**
 * Tables with one single-column foreign key to the listing table and one to
 * another table. A join table setup cannot publish is returned in `unsupported`
 * with the reason. A table with data of its own (order lines, reviews) is only
 * mentioned when its far side is a catalog fact.
 */
export function suggestJoins(
  mainTable: string,
  tables: IntrospectedTable[],
  foreignKeys: ForeignKeyInfo[],
  pickImageColumn: (columns: IntrospectedColumn[]) => IntrospectedColumn | undefined,
): { joins: JoinSuggestion[]; unsupported: UnsupportedJoin[] } {
  const joins: JoinSuggestion[] = [];
  const unsupported: UnsupportedJoin[] = [];
  const isTenant = (fk: ForeignKeyInfo) =>
    TENANT_COLUMN_PATTERNS.some((pattern) => pattern.test(fk.fromColumn));

  for (const table of tables) {
    if (table.name === mainTable) continue;
    const own = foreignKeys.filter((fk) => fk.fromTable === table.name);
    const constraints = [...new Set(own.map((fk) => fk.constraintName))].map((name) =>
      own.filter((fk) => fk.constraintName === name),
    );
    const toMain = constraints.filter((group) => group[0]!.toTable === mainTable);
    let toOther = constraints.filter((group) => group[0]!.toTable !== mainTable);
    // A tenant key on every table is not a second side of the join.
    const sides = toOther.filter((group) => !group.every(isTenant));
    if (sides.length > 0) toOther = sides;
    if (toMain.length !== 1 || toOther.length === 0) continue;

    const keyColumns = new Set(own.map((fk) => fk.fromColumn));
    const linkOnly = table.columns.every(
      (column) =>
        keyColumns.has(column.name) ||
        column.isPrimaryKey ||
        isTemporalColumn(column) ||
        JOIN_POSITION_COLUMN.test(column.name) ||
        JOIN_PRIMARY_COLUMN.test(column.name) ||
        TENANT_COLUMN_PATTERNS.some((pattern) => pattern.test(column.name)),
    );
    const reject = (reason: string, catalogFact = false) => {
      if (linkOnly || catalogFact) unsupported.push({ table: table.name, reason, linkOnly });
    };
    if (toOther.length > 1) {
      reject('it links to more than one other table');
      continue;
    }
    if (toMain[0]!.length > 1 || toOther[0]!.length > 1) {
      reject('its foreign key spans more than one column');
      continue;
    }

    const listingKey = toMain[0]![0]!;
    const farKey = toOther[0]![0]!;
    const far = tables.find((candidate) => candidate.name === farKey.toTable);
    if (!far) continue;

    const canonical = (word: string) =>
      /^(product_?)?tag$/i.test(word)
        ? 'tags'
        : LOOKUP_NAMES.find(([pattern]) => pattern.test(word))?.[1];
    const known =
      canonical(farKey.fromColumn.replace(/_?id$/i, '')) ?? canonical(singularName(far.name));
    const mediaNamed = MEDIA_TABLE_NAME.test(far.name);
    const catalogFact = mediaNamed || known !== undefined;
    const nameColumn = pickLookupNameColumn(far, farKey.toColumn);
    const imageColumn = pickImageColumn(
      far.columns.filter(
        (column) =>
          column.name !== farKey.toColumn &&
          isAttributeEligibleColumn(column) &&
          !isTemporalColumn(column),
      ),
    )?.name;
    const isImages = imageColumn !== undefined && (mediaNamed || nameColumn === undefined);
    const valueColumn = isImages ? imageColumn : nameColumn;
    if (valueColumn === undefined || (mediaNamed && !isImages)) {
      reject(
        `${far.name} has no ${mediaNamed ? '' : 'name column or '}photo URL column`,
        catalogFact,
      );
      continue;
    }
    const typeColumn = isImages
      ? (suggestImageTypeColumn(far.columns) ?? suggestImageTypeColumn(table.columns))
      : null;
    if (typeColumn !== null) {
      reject(
        `its "${typeColumn}" column means setup cannot tell product photos from other files`,
        catalogFact,
      );
      continue;
    }

    const kind = isImages ? 'images' : 'names';
    const recommended = isImages
      ? mediaNamed || /^(image|photo|picture)/i.test(valueColumn)
      : known !== undefined;
    // A table with its own data stays an ordinary child table unless the far side matters.
    if (!linkOnly && !recommended) continue;
    const orderBy = joinOrder(table.columns, kind);
    joins.push({
      table: table.name,
      foreignKeyColumn: listingKey.fromColumn,
      toColumn: listingKey.toColumn,
      farTable: far.name,
      farColumn: farKey.fromColumn,
      farKeyColumn: farKey.toColumn,
      kind,
      valueColumn,
      publishAs: known ?? (LOOKUP_RESERVED_NAMES.test(far.name) ? `${far.name}_list` : far.name),
      ...(orderBy ? { orderBy } : {}),
      recommended,
      linkOnly,
    });
  }

  return { joins, unsupported };
}

// =========================================================================
// Status Lookup Suggestions
// =========================================================================

/** Id columns named like a status, most specific first. `state` can also mean a place. */
const STATUS_ID_PATTERNS = [/^status_?id$/i, /^listing_?status_?id$/i, /^state_?id$/i];

export function statusIdColumns(columns: IntrospectedColumn[]): string[] {
  return STATUS_ID_PATTERNS.flatMap((pattern) =>
    columns.filter((column) => pattern.test(column.name)).map((column) => column.name),
  );
}

export interface StatusLookup {
  table: string;
  keyColumn: string;
  nameColumn: string;
}

/** The table with a name column that one listing column points at (`status_id` -> `statuses.name`). */
export function findStatusLookup(
  mainTable: string,
  column: string,
  tables: IntrospectedTable[],
  foreignKeys: ForeignKeyInfo[],
): StatusLookup | undefined {
  const own = foreignKeys.filter((fk) => fk.fromTable === mainTable);
  for (const fk of own) {
    if (fk.fromColumn !== column || fk.toTable === mainTable) continue;
    if (own.filter((other) => other.constraintName === fk.constraintName).length !== 1) continue;
    const table = tables.find((candidate) => candidate.name === fk.toTable);
    const nameColumn =
      table &&
      (pickLookupNameColumn(table, fk.toColumn) ??
        table.columns.find(
          (candidate) =>
            /^(status|state)(_?name)?(_?(en|ar|english|arabic))?$/i.test(candidate.name) &&
            (isTextColumn(candidate) || candidate.isEnum === true),
        )?.name);
    if (nameColumn) return { table: fk.toTable, keyColumn: fk.toColumn, nameColumn };
  }
  return undefined;
}

// Names a status column or table commonly uses. Anything else stays unmapped until answered.
const STATUS_NAMES = new Map<string, InventoryStatus>([
  ['active', 'ACTIVE'],
  ['available', 'ACTIVE'],
  ['for sale', 'ACTIVE'],
  ['in stock', 'ACTIVE'],
  ['published', 'ACTIVE'],
  ['draft', 'DRAFT'],
  ['reserved', 'RESERVED'],
  ['on hold', 'RESERVED'],
  ['sold', 'SOLD'],
  ['sold out', 'SOLD'],
  ['expired', 'EXPIRED'],
  ['متاح', 'ACTIVE'],
  ['متاحة', 'ACTIVE'],
  ['متوفر', 'ACTIVE'],
  ['متوفرة', 'ACTIVE'],
  ['متاح للبيع', 'ACTIVE'],
  ['معروض للبيع', 'ACTIVE'],
  ['للبيع', 'ACTIVE'],
  ['منشور', 'ACTIVE'],
  ['منشورة', 'ACTIVE'],
  ['نشط', 'ACTIVE'],
  ['نشطة', 'ACTIVE'],
  ['مسودة', 'DRAFT'],
  ['محجوز', 'RESERVED'],
  ['محجوزة', 'RESERVED'],
  ['مباع', 'SOLD'],
  ['مباعة', 'SOLD'],
  ['تم البيع', 'SOLD'],
  ['نفدت الكمية', 'SOLD'],
  ['منتهي', 'EXPIRED'],
  ['منتهية', 'EXPIRED'],
]);

export function statusFromName(name: string): InventoryStatus | undefined {
  return STATUS_NAMES.get(
    name
      // Arabic vowel marks and elongation do not change the word.
      .replace(/[\u0640\u064B-\u065F\u0670]/g, '')
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, ' '),
  );
}

// Yes/no column names that say what `true` means. Anchored, so
// `sold_individually` or `unsold` are not read as "sold".
const SOLD_FLAG = /^(is_?)?sold(_?out)?$/i;
const HIDDEN_FLAG = /^(is_?)?(archived|disabled|hidden)$/i;
const AVAILABLE_FLAG =
  /^(is_?)?(in_?stock|stock|available|active|published|visible|enabled|for_?sale)$/i;

/** The status a `true`/`false` value stands for, only when the column name says. */
export function statusFromFlag(column: string, value: string): InventoryStatus | undefined {
  const flag = value.toLowerCase();
  if (flag !== 'true' && flag !== 'false') return undefined;
  const yes = flag === 'true';
  if (SOLD_FLAG.test(column)) return yes ? 'SOLD' : 'ACTIVE';
  if (HIDDEN_FLAG.test(column)) return yes ? 'DRAFT' : 'ACTIVE';
  if (AVAILABLE_FLAG.test(column)) return yes ? 'ACTIVE' : 'SOLD';
  return undefined;
}

/** A yes/no `sold` column, for the status question when nothing else holds the status. */
export function suggestSoldColumn(columns: IntrospectedColumn[]): string | undefined {
  return columns.find(
    (column) =>
      ['boolean', 'bool'].includes(column.type.trim().toLowerCase()) && SOLD_FLAG.test(column.name),
  )?.name;
}

// =========================================================================
// Searchable & Filterable Suggestions
// =========================================================================

export interface SearchableColumnSuggestion {
  columnName: string;
  confidence: 'high' | 'medium';
}

export interface FilterableColumnSuggestion {
  columnName: string;
  filterName: string;
  filterType: 'string' | 'number' | 'gte' | 'lte';
  confidence: 'high' | 'medium';
}

// Text-like DB types that make sense for ILIKE search
export const TEXT_TYPES = new Set([
  'text',
  'character varying',
  'varchar',
  'char',
  'character',
  'name',
  'citext',
]);

/**
 * Whether PostgreSQL can safely apply ILIKE to an introspected column. Tables
 * and views report citext as USER-DEFINED, while materialized views report its
 * formatted type directly.
 */
export function isTextColumn(column: Pick<IntrospectedColumn, 'type' | 'udtName'>): boolean {
  const type = column.type.trim().toLowerCase();
  return (
    TEXT_TYPES.has(type) ||
    (type === 'user-defined' && column.udtName?.trim().toLowerCase() === 'citext')
  );
}

const IDENTIFIER_SEARCHABLE_PATTERNS: RegExp[] = [
  /^sku$/i,
  /^product_?sku$/i,
  /^barcode$/i,
  /^vin$/i,
  /^ean$/i,
  /^upc$/i,
];

const QUOTED_POSTGRES_IDENTIFIER = /^"(?:[^"]|"")*"$/;
const BARE_POSTGRES_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/;

export function unquotePostgresIdentifier(value: string): string {
  return value.match(/^"((?:[^"]|"")*)"$/)?.[1]?.replaceAll('""', '"') ?? value;
}

/**
 * Catalog lookup key for a PostgreSQL identifier expression.
 * A quoted identifier keeps its case; a bare one folds to lowercase.
 * Returns null for SQL expressions that are not a single identifier.
 */
export function postgresIdentifierLookup(expression: string): string | null {
  const isQuoted = QUOTED_POSTGRES_IDENTIFIER.test(expression);
  const isBare = BARE_POSTGRES_IDENTIFIER.test(expression);
  if (!isQuoted && !isBare) return null;
  const name = unquotePostgresIdentifier(expression);
  return isBare ? name.toLowerCase() : name;
}

export function postgresIdentifiersEquivalent(left: string, right: string): boolean {
  const leftKey = postgresIdentifierLookup(left);
  const rightKey = postgresIdentifierLookup(right);
  if (leftKey === null || rightKey === null) return left === right;
  return leftKey === rightKey;
}

/**
 * Default for a searchable-column checkbox on a wizard rerun. An explicit empty
 * `searchableColumns` list keeps every column unchecked. A column in a saved list
 * stays checked, matching quoted and bare forms of the same PostgreSQL identifier.
 * Identifier columns (sku, barcode, vin, ...) omitted from an older non-empty list
 * are pre-checked. With no existing list, `freshDefault` applies.
 * `quotedName` is the column as the wizard writes it (`"sku"`).
 */
export function getSearchableColumnDefault(
  columnName: string,
  quotedName: string,
  existingSearchableColumns: string[] | undefined,
  freshDefault: boolean,
): boolean {
  if (!existingSearchableColumns) return freshDefault;
  if (existingSearchableColumns.length === 0) return false;
  if (existingSearchableColumns.some((saved) => postgresIdentifiersEquivalent(saved, quotedName))) {
    return true;
  }
  return IDENTIFIER_SEARCHABLE_PATTERNS.some((p) => p.test(columnName));
}

// String literals and comments are matched first so words inside them are not
// taken for column names.
const FILTER_TOKEN = /'(?:[^']|'')*'|--.*|\/\*[\s\S]*?\*\/|"(?:[^"]|"")*"|[A-Za-z_][A-Za-z0-9_$]*/g;

/**
 * Default for the "only expose in-stock items" confirm. Yes when the stock
 * predicate is a top-level `AND` clause of the existing `baseFilter`, or the filter
 * never names the stock column (a file written before the wizard detected it). No
 * when the column is used any other way, such as inside an `OR`, where adding the
 * predicate would hide rows the saved filter keeps. `quotedColumn` is the column as
 * written in the config.
 */
export function getInStockFilterDefault(
  existingBaseFilter: string | undefined,
  quotedColumn: string,
  stockFilterExpression: string,
): boolean {
  if (existingBaseFilter === undefined) return true;
  const stockKey = normalizeFilterClause(stockFilterExpression);
  const clauses = splitTopLevelAndClauses(existingBaseFilter) ?? [];
  if (clauses.some((clause) => normalizeFilterClause(clause) === stockKey)) return true;
  return !(existingBaseFilter.match(FILTER_TOKEN) ?? []).some((token) =>
    postgresIdentifiersEquivalent(token, quotedColumn),
  );
}

const FILTER_WORD = /[A-Za-z0-9_$]/;

/**
 * Index just past a single-quoted string or double-quoted identifier that
 * starts at `start` (doubled quotes escape), or -1 when it never closes.
 */
function skipQuoted(text: string, start: number): number {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === quote) {
      if (text[index + 1] === quote) {
        index += 2;
        continue;
      }
      return index + 1;
    }
    index += 1;
  }
  return -1;
}

/**
 * Split a hand-written `baseFilter` into its top-level `AND` clauses, ignoring
 * `AND` inside quotes, parentheses, `BETWEEN x AND y` and `CASE ... END`.
 * Returns null when the text cannot be split with certainty (unbalanced
 * quotes or parentheses, comments, dollar quoting, escape strings, or an
 * unparenthesized top-level `OR` mixed with `AND`), so the caller keeps or
 * asks about the whole string instead of mangling it. PostgreSQL binds `AND`
 * tighter than `OR`, so splitting `a OR b AND c` and rejoining with `AND`
 * would regroup it as `(a OR b) AND (c)`.
 */
export function splitTopLevelAndClauses(filter: string): string[] | null {
  const clauses: string[] = [];
  let depth = 0;
  let start = 0;
  let pendingBetween = 0;
  let caseDepth = 0;
  let sawTopLevelOr = false;
  let index = 0;
  while (index < filter.length) {
    const char = filter[index]!;
    const previous = filter[index - 1];
    const previousIsWord = previous !== undefined && FILTER_WORD.test(previous);
    if (char === "'" || char === '"') {
      const end = skipQuoted(filter, index);
      if (end === -1) return null;
      index = end;
      continue;
    }
    if (char === ';') return null;
    if (
      (char === '-' && filter[index + 1] === '-') ||
      (char === '/' && filter[index + 1] === '*')
    ) {
      return null;
    }
    if (char === '$' && !previousIsWord && /^\$[A-Za-z_]*\$/.test(filter.slice(index))) return null;
    if ((char === 'e' || char === 'E') && filter[index + 1] === "'" && !previousIsWord) return null;
    if (char === '(') {
      depth += 1;
    } else if (char === ')') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (depth === 0 && !previousIsWord && /[A-Za-z]/.test(char)) {
      const word = /^[A-Za-z0-9_$]+/.exec(filter.slice(index))![0];
      const keyword = word.toUpperCase();
      if (keyword === 'BETWEEN') {
        pendingBetween += 1;
      } else if (keyword === 'CASE') {
        caseDepth += 1;
      } else if (keyword === 'END' && caseDepth > 0) {
        caseDepth -= 1;
      } else if (keyword === 'OR' && caseDepth === 0) {
        sawTopLevelOr = true;
      } else if (keyword === 'AND' && caseDepth === 0) {
        if (pendingBetween > 0) {
          pendingBetween -= 1;
        } else {
          const clause = filter.slice(start, index).trim();
          if (clause === '') return null;
          clauses.push(clause);
          start = index + word.length;
        }
      }
      index += word.length;
      continue;
    }
    index += 1;
  }
  if (depth !== 0 || pendingBetween !== 0 || caseDepth !== 0) return null;
  const last = filter.slice(start).trim();
  if (last === '') return null;
  clauses.push(last);
  // An unparenthesized top-level OR mixed with AND cannot be split: wrapping
  // each AND fragment and rejoining them would change PostgreSQL precedence.
  if (sawTopLevelOr && clauses.length > 1) return null;
  return clauses;
}

/** True when one pair of parentheses encloses the entire clause. */
function isFullyParenthesized(clause: string): boolean {
  if (!clause.startsWith('(')) return false;
  let depth = 0;
  let index = 0;
  while (index < clause.length) {
    const char = clause[index]!;
    if (char === "'" || char === '"') {
      const end = skipQuoted(clause, index);
      if (end === -1) return false;
      index = end;
      continue;
    }
    if (char === '(') depth += 1;
    if (char === ')') {
      depth -= 1;
      if (depth === 0) return index === clause.length - 1;
    }
    index += 1;
  }
  return false;
}

/**
 * Wrap a carried-forward clause in parentheses so an `OR` inside it cannot
 * widen the filter when joined with `AND` (#19809). Already-enclosed clauses
 * stay as they are, so repeated reruns do not keep nesting parentheses.
 */
export function wrapCustomFilterClause(clause: string): string {
  const trimmed = clause.trim();
  return isFullyParenthesized(trimmed) ? trimmed : `(${trimmed})`;
}

/**
 * Canonical form used only to recognise a wizard-detected clause in an older
 * filter: ignores redundant outer parentheses, whitespace runs, case, and the
 * quotes around plain lowercase identifiers (`published = true` is the same
 * clause as `"published" = true`).
 */
export function normalizeFilterClause(clause: string): string {
  let text = clause.trim();
  while (isFullyParenthesized(text)) text = text.slice(1, -1).trim();
  return text
    .replace(/\s+/g, ' ')
    .replace(/"([a-z_][a-z0-9_]*)"/g, '$1')
    .toLowerCase();
}

// Columns likely useful for text search
const SEARCHABLE_PATTERNS: RegExp[] = [
  /^title$/i,
  /^name$/i,
  /^product_?name$/i,
  /^listing_?name$/i,
  /^description$/i,
  /^desc$/i,
  /^details$/i,
  /^body$/i,
  // The category field the wizard maps by default (see FIELD_PATTERNS): a
  // customer asking for "laptops" must reach rows whose category is 'Laptops'.
  /^category$/i,
  /^type$/i,
  /^product_?type$/i,
  /make/i,
  /model/i,
  /color/i,
  /fuel_?type/i,
  /brand/i,
  /manufacturer/i,
  ...IDENTIFIER_SEARCHABLE_PATTERNS,
];

// Numeric DB types
const NUMERIC_TYPES = new Set([
  'integer',
  'bigint',
  'smallint',
  'numeric',
  'decimal',
  'real',
  'double precision',
  'float',
  'int',
  'int4',
  'int8',
]);

// Date and time types as information_schema / format_type name them, plus aliases.
const TEMPORAL_TYPES = new Set([
  'date',
  'timestamp',
  'timestamptz',
  'timestamp without time zone',
  'timestamp with time zone',
  'time',
  'timetz',
  'time without time zone',
  'time with time zone',
]);

export function isTemporalColumn(column: Pick<IntrospectedColumn, 'type'>): boolean {
  return TEMPORAL_TYPES.has(column.type.trim().toLowerCase());
}

// USER-DEFINED types that report exactly like an enum in information_schema
// (namespace outside pg_catalog) but are actually opaque extension types —
// they cannot be safely rendered as a string attribute either. Extend as
// more of these show up.
const NON_ENUM_EXTENSION_UDT_NAMES = new Set(['geometry', 'geography']);

/**
 * Whether a column is safe to expose as a free-form inventory attribute — the
 * text, booleans, numeric values, dates and times, JSON, arrays, and enums are
 * safe to expose.
 * Excludes binary and other opaque types (bytea, tsvector, geometry/geography,
 * and arrays of those): node-postgres returns those as Buffers or other
 * non-JSON-safe values, and `JSON.stringify` mangles a Buffer into
 * `{"type":"Buffer","data":[...]}` on the wire.
 */
export function isAttributeEligibleColumn(
  column: Pick<IntrospectedColumn, 'type' | 'udtName'>,
): boolean {
  const normalizedType = column.type.trim().toLowerCase();
  if (isTextColumn(column)) return true;
  if (normalizedType === 'boolean' || normalizedType === 'bool') return true;
  if (NUMERIC_TYPES.has(normalizedType)) return true;
  if (isTemporalColumn(column)) return true;
  if (normalizedType === 'json' || normalizedType === 'jsonb') {
    return true;
  }
  if (normalizedType === 'array') {
    const arrayElementType = column.udtName?.trim().toLowerCase().replace(/^_/, '') ?? '';
    return !['bytea', ...NON_ENUM_EXTENSION_UDT_NAMES].includes(arrayElementType);
  }
  if (normalizedType === 'user-defined') {
    const udtName = column.udtName?.trim().toLowerCase() ?? '';
    return !NON_ENUM_EXTENSION_UDT_NAMES.has(udtName);
  }
  return false;
}

/**
 * Array or JSON column on the listing table named for tags or features. Setup
 * offers it as searchable: search compares its text form.
 */
export function isTagListColumn(
  column: Pick<IntrospectedColumn, 'name' | 'type' | 'udtName'>,
): boolean {
  return (
    /(?:tag|feature)/i.test(column.name) &&
    ['array', 'json', 'jsonb'].includes(column.type.trim().toLowerCase()) &&
    isAttributeEligibleColumn(column)
  );
}

/**
 * Suggest columns good for full-text ILIKE search.
 * Prefers text and enum columns whose names match common searchable patterns.
 */
export function suggestSearchableColumns(
  columns: IntrospectedColumn[],
): SearchableColumnSuggestion[] {
  const suggestions: SearchableColumnSuggestion[] = [];

  for (const col of columns) {
    // The live search casts an enum to text. Other USER-DEFINED (extension) types stay out.
    if (!isTextColumn(col) && col.isEnum !== true && !col.translationLanguages) continue;

    const { stem } = splitColumnLanguage(col.name);
    const matchesPattern = SEARCHABLE_PATTERNS.some((p) => p.test(col.name) || p.test(stem));
    const isIdentifier = IDENTIFIER_SEARCHABLE_PATTERNS.some((p) => p.test(col.name));
    if (matchesPattern && (!col.isPrimaryKey || isIdentifier)) {
      suggestions.push({ columnName: col.name, confidence: 'high' });
    }
  }

  return suggestions;
}

/**
 * Suggest columns good for exact-match or range filtering.
 * Uses the already-resolved field/attribute mappings to produce meaningful filter names.
 */
export function suggestFilterableColumns(
  columns: IntrospectedColumn[],
  fieldMappings: FieldSuggestion[],
  additionalAttributes: string[],
): FilterableColumnSuggestion[] {
  const suggestions: FilterableColumnSuggestion[] = [];
  const usedFilterNames = new Set<string>();

  // Build a lookup: columnName → mapped name (field or attribute target)
  const columnToName = new Map<string, string>();
  for (const s of fieldMappings) {
    columnToName.set(s.columnName, s.suggestedMapping);
  }
  for (const attr of additionalAttributes) {
    if (!columnToName.has(attr)) columnToName.set(attr, attr);
  }

  for (const col of columns) {
    if (col.isPrimaryKey) continue;
    // Skip FK and timestamp columns
    if (/Id$/.test(col.name) || /_id$/.test(col.name)) continue;
    if (/At$/.test(col.name) || /_at$/.test(col.name)) continue;

    const mappedName = columnToName.get(col.name);
    if (!mappedName) continue;

    const isNumeric = NUMERIC_TYPES.has(col.type.toLowerCase());
    const isText = isTextColumn(col) || col.translationLanguages !== undefined;
    const isBoolean = ['boolean', 'bool'].includes(col.type.trim().toLowerCase());
    // PostgreSQL reports enums as USER-DEFINED (citext is already `isText`).
    // The live `=` branch casts these with `::text ILIKE`, so color / fuelType
    // / transmission enums should be string-filterable the way status already is.
    const isEnum = col.type.trim().toLowerCase() === 'user-defined';

    // Kasbly always requests ACTIVE inventory. A mapped source-status column
    // must therefore be exposed as the canonical `status` filter, including
    // PostgreSQL enums and integer status codes.
    if (mappedName === 'status') {
      if (!usedFilterNames.has('status')) {
        suggestions.push({
          columnName: col.name,
          filterName: 'status',
          filterType: 'string',
          confidence: 'high',
        });
        usedFilterNames.add('status');
      }
      continue;
    }

    // A `year` attribute always becomes minYear/maxYear (gte/lte), even when
    // the underlying column is text/varchar (a common shape for imported
    // catalogues). The canonical AI filter set has no plain `year` key — only
    // `minYear`/`maxYear` — so a text year column falling through to the
    // string branch below used to publish a `year` string filter the AI
    // never sends, leaving every year-bounded search silently ignored
    // (#28985). The query-builder casts the column to `::numeric` for gte/lte
    // so a text column still compares correctly.
    // Imported catalogues store `price` the same way ('149' as text). Those
    // columns must still publish minPrice/maxPrice rather than a string filter
    // the AI never sends (#38635).
    if (isNumeric || ((mappedName === 'year' || mappedName === 'price') && (isText || isEnum))) {
      const filterNameSuffix = mappedName.charAt(0).toUpperCase() + mappedName.slice(1);
      const minFilterName = `min${filterNameSuffix}`;
      const maxFilterName = `max${filterNameSuffix}`;
      if (!usedFilterNames.has(minFilterName)) {
        suggestions.push({
          columnName: col.name,
          filterName: minFilterName,
          filterType: 'gte',
          confidence: 'high',
        });
        usedFilterNames.add(minFilterName);
      }
      if (!usedFilterNames.has(maxFilterName)) {
        suggestions.push({
          columnName: col.name,
          filterName: maxFilterName,
          filterType: 'lte',
          confidence: 'high',
        });
        usedFilterNames.add(maxFilterName);
      }
    } else if (isText || isEnum || isBoolean) {
      // Only suggest string filters for columns with bounded domains (make, fuelType, etc.)
      // Skip very free-text columns like title, description
      const FREE_TEXT = new Set(['title', 'description', 'desc', 'details', 'body']);
      if (FREE_TEXT.has(mappedName.toLowerCase())) continue;

      if (!usedFilterNames.has(mappedName)) {
        suggestions.push({
          columnName: col.name,
          filterName: mappedName,
          filterType: 'string',
          confidence: 'medium',
        });
        usedFilterNames.add(mappedName);
      }
    }
  }

  return suggestions;
}

export function suggestIdColumn(columns: IntrospectedColumn[]): string | null {
  // Membership in a composite key does not make an individual column unique.
  // The same metadata represents the selected unique index on a materialized view.
  const primaryKeyColumns = columns.filter((column) => column.isPrimaryKey);
  return primaryKeyColumns.length === 1 ? primaryKeyColumns[0]!.name : null;
}

export function suggestUpdatedAtColumn(columns: IntrospectedColumn[]): string | null {
  const patterns = [/^updated_?at$/i, /^modified_?at$/i, /^last_?updated$/i, /^changed_?at$/i];
  for (const col of columns) {
    for (const pattern of patterns) {
      if (pattern.test(col.name)) return col.name;
    }
  }
  return null;
}

const TEXT_JOIN_TYPES = new Set(['text', 'character varying', 'character']);
const NUMERIC_JOIN_TYPES = new Set([
  'smallint',
  'integer',
  'bigint',
  'numeric',
  'real',
  'double precision',
]);

/**
 * Whether PostgreSQL can evaluate `child = parent` for these two join columns.
 * Integer widths and text widths compare with each other; anything else needs
 * the same underlying type. Unknown columns are treated as comparable.
 */
export function areJoinColumnsComparable(
  child: IntrospectedColumn | undefined,
  parent: IntrospectedColumn | undefined,
): boolean {
  if (!child || !parent) return true;
  if (TEXT_JOIN_TYPES.has(child.type) && TEXT_JOIN_TYPES.has(parent.type)) return true;
  if (NUMERIC_JOIN_TYPES.has(child.type) && NUMERIC_JOIN_TYPES.has(parent.type)) return true;
  return (
    child.type === parent.type && (child.udtName ?? child.type) === (parent.udtName ?? parent.type)
  );
}
