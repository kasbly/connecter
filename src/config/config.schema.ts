import { z } from 'zod';
import { findStatusValueConflicts } from '../mapping/field-mapper.js';
import { isPlainColumn } from '../mapping/through-relation.js';
import { LANGUAGE_CODE_PATTERN, TRANSLATED_COLUMN_PATTERN } from '../mapping/translated-text.js';

const defaultStatusValues = {
  ACTIVE: ['ACTIVE', 'active'],
  DRAFT: ['DRAFT', 'draft'],
  RESERVED: ['RESERVED', 'reserved'],
  SOLD: ['SOLD', 'sold'],
  EXPIRED: ['EXPIRED', 'expired'],
};

const serverSchema = z.object({
  port: z.number().int().min(1).max(65535).default(4000),
  host: z.string().default('0.0.0.0'),
  // SECURITY: comma-separated list of trusted reverse-proxy IPs/CIDRs (e.g.
  // '10.0.0.0/8,203.0.113.5'). Left unset by default because the connector is
  // merchant-self-hosted with no guaranteed proxy in front of it — the
  // deployment ships listening on 0.0.0.0 with no bundled reverse proxy
  // (see docker-compose.yml). Forwarded headers (X-Forwarded-For, X-Real-IP)
  // are only trusted when the direct socket peer matches this allowlist;
  // otherwise the raw socket peer IP is used, fail-closed against spoofing.
  trustedProxies: z.string().min(1).optional(),
});

const authKeySchema = z.object({
  key: z.string().min(1),
  label: z.string().min(1),
});

const authSchema = z.object({
  apiKeys: z.array(authKeySchema).min(1),
});

const databasePoolSchema = z
  .object({
    min: z.number().int().min(0).default(2),
    max: z.number().int().min(1).default(10),
  })
  .refine((pool) => pool.min <= pool.max, {
    message: 'must be greater than or equal to pool.min',
    path: ['max'],
  });

const databaseSchema = z.object({
  type: z.literal('postgres'),
  host: z.string().min(1),
  port: z.number().int().min(1).max(65535).default(5432),
  database: z.string().min(1),
  user: z.string().min(1),
  password: z.string(),
  ssl: z.boolean().default(false),
  sslCa: z.string().min(1).optional(),
  sslRejectUnauthorized: z.boolean().default(true),
  statementTimeoutMs: z.number().int().min(100).max(120_000).default(10_000),
  pool: databasePoolSchema.default({ min: 2, max: 10 }),
});

const rateLimitSchema = z.object({
  maxRequests: z.number().int().min(1).default(100),
  windowSeconds: z.number().int().min(1).default(60),
});

const auditSchema = z.object({
  enabled: z.boolean().default(true),
  filePath: z.string().default('./logs/audit.log'),
  maxFileSizeMB: z.number().min(1).max(500).default(50),
  maxFiles: z.number().int().min(1).default(10),
  retentionDays: z.number().int().min(1).default(90),
});

const filterableColumnSchema = z.object({
  column: z.string().min(1),
  type: z.enum(['string', 'number', 'gte', 'lte']),
});

// PostgreSQL identifiers are passed to Knex as identifiers rather than SQL fragments.
// Keep schemas and tables as separate values so a qualified name can never be treated as
// one table identifier (for example, `catalog.products`).
export function isPostgresIdentifier(name: string): boolean {
  return name.length > 0 && !name.includes('\0');
}

/** An absolute http(s) address that relative paths can be appended to. */
export function isUrlBase(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      (url.protocol === 'http:' || url.protocol === 'https:') &&
      url.username === '' &&
      url.password === '' &&
      url.search === '' &&
      url.hash === ''
    );
  } catch {
    return false;
  }
}

/** A URL base with no path. */
export function isSiteOrigin(value: string): boolean {
  return isUrlBase(value) && new URL(value).pathname === '/';
}

const postgresIdentifierSchema = z
  .string()
  .refine(isPostgresIdentifier, 'must be a nonempty PostgreSQL identifier without a NUL byte');

const relationSchema = z.object({
  schema: postgresIdentifierSchema.optional(),
  table: postgresIdentifierSchema,
  foreignKey: z.string().min(1),
  referenceKey: z.string().min(1),
  fields: z.record(z.string(), z.string()),
  imageUrlField: z.string().optional(),
  filter: z.string().optional(),
  flatten: z.string().optional(),
  searchable: z.boolean().optional(),
  publishAs: z.string().optional(),
  lookup: z.boolean().optional(),
  translated: z.boolean().optional(),
  through: z
    .object({
      table: postgresIdentifierSchema,
      column: z.string().min(1),
      key: z.string().min(1),
    })
    .optional(),
  orderBy: z
    .object({
      column: z.string().min(1),
      direction: z.enum(['asc', 'desc']),
    })
    .optional(),
});

const inventoryResourceObjectSchema = z.object({
  schema: postgresIdentifierSchema.default('public'),
  table: postgresIdentifierSchema,
  baseFilter: z.string().optional(),
  idColumn: z.string().min(1),
  updatedAtColumn: z.string().optional(),
  updatedAtEpoch: z.enum(['s', 'ms']).optional(),
  imageUrlPrefix: z
    .string()
    .trim()
    .refine(
      isUrlBase,
      'imageUrlPrefix must be an absolute http(s) address without a query or fragment, such as https://shop.example.com/media/',
    )
    .optional(),
  listingUrlOrigin: z
    .string()
    .trim()
    .refine(
      isSiteOrigin,
      'listingUrlOrigin must be an absolute http(s) origin, such as https://shop.example.com',
    )
    .optional(),
  fields: z
    .object({
      title: z.string().min(1),
      price: z.string().min(1),
      currency: z.string().min(1),
    })
    .catchall(z.string()),
  // Optional with no default: a config without an answer keeps publishing the
  // column's number unchanged.
  priceUnit: z.enum(['whole', 'minor']).optional(),
  // Also read by name in the price filters and sort, so it must be one column.
  priceFallback: z
    .union([
      z.string().regex(/^([A-Za-z_][A-Za-z0-9_]*|"(?:[^"]|"")+")$/, 'must be one column name'),
      z.literal(false),
    ])
    .optional(),
  // Defaulted as a whole object, never per key: an absent block still means
  // "use Kasbly's own vocabulary", but a block the merchant partially filled in
  // is their declaration of which source values exist. Per-key defaults used to
  // invent 'RESERVED'/'EXPIRED' for keys the setup wizard left out, and those
  // words then reached the merchant's status column as literal comparison
  // values (#25114). An empty string inside a list is the blank token
  // (SQL NULL or an empty cell) and must stay storable.
  statusValues: z
    .object({
      ACTIVE: z.array(z.string()).min(1).optional(),
      DRAFT: z.array(z.string()).min(1).optional(),
      RESERVED: z.array(z.string()).min(1).optional(),
      SOLD: z.array(z.string()).min(1).optional(),
      EXPIRED: z.array(z.string()).min(1).optional(),
    })
    .default(defaultStatusValues)
    // The connector compares source values trimmed and case-insensitively, so two
    // spellings of one code under different statuses cannot both be honoured.
    .superRefine((statusValues, ctx) => {
      for (const conflict of findStatusValueConflicts(statusValues)) {
        ctx.addIssue({
          code: 'custom',
          path: [conflict.status],
          message: `"${conflict.value}" (${conflict.status}) and "${conflict.otherValue}" (${conflict.otherStatus}) are the same status code: source values are compared without case or surrounding whitespace. List the code under one status only.`,
        });
      }
    }),
  // New source-system values must never become sellable without an explicit
  // mapping. DRAFT is the conservative default for existing configurations.
  unknownStatusPolicy: z.enum(['DRAFT', 'RESERVED', 'SOLD', 'EXPIRED']).default('DRAFT'),
  attributes: z.record(z.string(), z.string()).optional(),
  searchableColumns: z.array(z.string()).optional(),
  translatedColumns: z
    .array(z.string().regex(TRANSLATED_COLUMN_PATTERN, 'must be one column name'))
    .optional(),
  publishLanguage: z
    .string()
    .regex(LANGUAGE_CODE_PATTERN, 'must be a language code, such as ar, en or pt-BR')
    .optional(),
  filterableColumns: z.record(z.string(), filterableColumnSchema).optional(),
  skippedLookups: z.array(z.string()).optional(),
  skippedJoins: z.array(z.string()).optional(),
  relations: z
    .record(z.string(), relationSchema)
    .superRefine((relations, ctx) => {
      // `fields` maps alias -> physical column, and the rows the mapper reads are keyed by
      // alias, so `imageUrlField` and `flatten` must name an alias, not the column behind it.
      for (const [relationName, relation] of Object.entries(relations)) {
        const aliases = Object.keys(relation.fields);
        if (relation.lookup && (!relation.flatten || relation.imageUrlField)) {
          ctx.addIssue({
            code: 'custom',
            path: [relationName, 'lookup'],
            message: `Relation "${relationName}": a lookup publishes one value, so it needs "flatten" and cannot set "imageUrlField".`,
          });
        }
        if (
          relation.through &&
          (relation.lookup ||
            ![
              relation.foreignKey,
              relation.through.column,
              relation.through.key,
              ...Object.values(relation.fields),
              ...(relation.orderBy ? [relation.orderBy.column] : []),
            ].every(isPlainColumn))
        ) {
          ctx.addIssue({
            code: 'custom',
            path: [relationName, 'through'],
            message: `Relation "${relationName}": a "through" relation cannot be a lookup, and its foreignKey, through columns, fields and orderBy column must each name one column.`,
          });
        }
        for (const selector of ['imageUrlField', 'flatten'] as const) {
          const value = relation[selector];
          if (value === undefined || Object.hasOwn(relation.fields, value)) continue;
          ctx.addIssue({
            code: 'custom',
            path: [relationName, selector],
            message: `Relation "${relationName}": ${selector} "${value}" is not a field alias of this relation. ${selector} must name a key of "fields" (the alias), not the physical column. Available field aliases: ${aliases.length > 0 ? aliases.join(', ') : '(none)'}.`,
          });
        }
      }
    })
    .optional(),
});

const inventoryResourceSchema = inventoryResourceObjectSchema.superRefine((resource, ctx) => {
  const translates =
    Boolean(resource.translatedColumns?.length) ||
    Object.values(resource.relations ?? {}).some((relation) => relation.translated);
  if (translates && !resource.publishLanguage) {
    ctx.addIssue({
      code: 'custom',
      path: ['publishLanguage'],
      message: 'is required to publish translated columns, such as publishLanguage: ar',
    });
  }
});

const resourcesSchema = z.object({
  inventory: inventoryResourceSchema,
});

export const connectorConfigSchema = z.object({
  version: z.number().int().min(1),
  server: serverSchema.default({ port: 4000, host: '0.0.0.0' }),
  auth: authSchema,
  database: databaseSchema,
  rateLimit: rateLimitSchema.default({ maxRequests: 100, windowSeconds: 60 }),
  audit: auditSchema.default({
    enabled: true,
    filePath: './logs/audit.log',
    maxFileSizeMB: 50,
    maxFiles: 10,
    retentionDays: 90,
  }),
  resources: resourcesSchema,
});
