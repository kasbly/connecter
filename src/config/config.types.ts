export interface ServerConfig {
  port: number;
  host: string;
  trustedProxies?: string;
}

export interface AuthKeyConfig {
  key: string;
  label: string;
}

export interface AuthConfig {
  apiKeys: AuthKeyConfig[];
}

export interface DatabasePoolConfig {
  min: number;
  max: number;
}

export interface DatabaseConfig {
  type: 'postgres';
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  ssl: boolean;
  sslCa?: string;
  sslRejectUnauthorized?: boolean;
  statementTimeoutMs: number;
  pool: DatabasePoolConfig;
}

export interface RateLimitConfig {
  maxRequests: number;
  windowSeconds: number;
}

export interface AuditConfig {
  enabled: boolean;
  filePath: string;
  maxFileSizeMB: number;
  maxFiles: number;
  retentionDays: number;
}

export interface FilterableColumnConfig {
  column: string;
  type: 'string' | 'number' | 'gte' | 'lte';
}

export const INVENTORY_STATUSES = ['ACTIVE', 'DRAFT', 'RESERVED', 'SOLD', 'EXPIRED'] as const;

export type InventoryStatus = (typeof INVENTORY_STATUSES)[number];

/** A safe fallback for source statuses which have not been explicitly mapped. */
export type UnknownStatusPolicy = Exclude<InventoryStatus, 'ACTIVE'>;

export type StatusValuesConfig = Partial<Record<InventoryStatus, string[]>>;

export interface RelationFieldsConfig {
  [mappedName: string]: string;
}

export interface RelationOrderByConfig {
  column: string;
  direction: 'asc' | 'desc';
}

/** The far side of a relation whose `table` is a join table. */
export interface RelationThroughConfig {
  /** The table that holds the published columns, in the relation's schema. */
  table: string;
  /** Join table column pointing at it. */
  column: string;
  /** Its column that `column` references. */
  key: string;
}

export interface RelationConfig {
  /** PostgreSQL schema containing this relation. Defaults to the inventory resource's schema. */
  schema?: string;
  table: string;
  foreignKey: string;
  referenceKey: string;
  fields: RelationFieldsConfig;
  imageUrlField?: string;
  filter?: string;
  flatten?: string;
  /**
   * Include the flattened child value in free-text inventory search. Defaults
   * to true for flattened relations so feature tables created by older setup
   * runs become searchable when the connector is upgraded.
   */
  searchable?: boolean;
  orderBy?: RelationOrderByConfig;
  /**
   * Customer-facing attribute key for a `flatten`/generic relation's output.
   * The map key this config lives under is a disambiguated `table__foreignKey`
   * key (#26144), which keeps two FKs onto the same child table from colliding
   * internally — it is not meant to double as the published name. When set,
   * `attributes[...]` is written under this name instead of the map key.
   */
  publishAs?: string;
  /**
   * The listing row points at this table (`products.brand_id` -> `brands.id`):
   * `foreignKey` is the lookup table's key and `referenceKey` the listing
   * column. The one `flatten` value is published as text, not a list, under
   * `publishAs` (`category` fills the listing's category), and
   * `filter.<publishAs>` compares it.
   */
  lookup?: boolean;
  /**
   * `table` is a join table (`product_categories`): `foreignKey`, `filter` and
   * `orderBy` are its columns, while `fields` are columns of `through.table`.
   * A `flatten` value is published as a list and `filter.<publishAs>` matches
   * any entry; `category` also fills the listing's category with the first.
   */
  through?: RelationThroughConfig;
  /** The `flatten` column is a translation object; see `publishLanguage`. */
  translated?: boolean;
}

/**
 * How the mapped price column stores money: `whole` currency (499) or the
 * currency's smallest unit (49900 cents or halalas for 499).
 */
export type PriceUnit = 'whole' | 'minor';

export interface InventoryResourceConfig {
  /** PostgreSQL schema containing the inventory table. Defaults to the public schema. */
  schema?: string;
  table: string;
  baseFilter?: string;
  idColumn: string;
  updatedAtColumn?: string;
  /** Units for a numeric Unix timestamp column; omitted for SQL timestamps. */
  updatedAtEpoch?: 's' | 'ms';
  /** Public http(s) address, with any folder, used to resolve relative image paths. */
  imageUrlPrefix?: string;
  /**
   * Public http(s) address for relative listing links, with any folder a bare
   * slug belongs under; defaults to the origin of imageUrlPrefix.
   */
  listingUrlOrigin?: string;
  fields: Record<string, string>;
  /** Unit of the `fields.price` column; omitted means the number is published as it is. */
  priceUnit?: PriceUnit;
  /**
   * Regular-price column behind a sale column in `fields.price`, used when the
   * sale price is empty, 0 or negative. `false` records that setup offered it
   * and the merchant declined.
   */
  priceFallback?: string | false;
  /** Values used by the source system for each Kasbly inventory status. */
  statusValues?: StatusValuesConfig;
  /** Source values setup was told to leave unmapped; only a setup rerun reads them. */
  unmappedStatusValues?: string[];
  /** Non-sellable status assigned when a source value is not in statusValues. */
  unknownStatusPolicy?: UnknownStatusPolicy;
  attributes?: Record<string, string>;
  searchableColumns?: string[];
  /**
   * Listing columns holding one JSON object per value, keyed by language code.
   * `publishLanguage` is published and filtered; search matches every language.
   */
  translatedColumns?: string[];
  publishLanguage?: string;
  filterableColumns?: Record<string, FilterableColumnConfig>;
  relations?: Record<string, RelationConfig>;
  /** Listing columns whose lookup the merchant declined, so a setup rerun keeps that answer. */
  skippedLookups?: string[];
  /** Join tables whose far side the merchant declined, as `table__column`. */
  skippedJoins?: string[];
  /** Photo tables the merchant declined, as `table__foreignKey` (plus the listing column). */
  skippedRelations?: string[];
}

export interface ResourcesConfig {
  inventory: InventoryResourceConfig;
}

export interface ConnectorConfig {
  version: number;
  server: ServerConfig;
  auth: AuthConfig;
  database: DatabaseConfig;
  rateLimit: RateLimitConfig;
  audit: AuditConfig;
  resources: ResourcesConfig;
}
