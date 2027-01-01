import { describe, expect, it, vi } from 'vitest';
import { parse } from 'dotenv';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as yaml from 'js-yaml';
import {
  FIELD_MAPPING_TARGETS,
  FIXED_VALUE_FIELD_VALUE,
  UNMAPPED_FIELD_VALUE,
  backupPrivateFile,
  derivePublishedRelationName,
  EMPTY_RELATION_FK_HINT,
  extraLabeledApiKeys,
  formatInventoryDiff,
  formatMissingRequiredMappingsError,
  getFieldMappingPrompt,
  CHOOSE_COLUMN_VALUE,
  getIdColumnPrompt,
  getSetupHostDefault,
  getStatusValueDefault,
  getUpdatedAtColumnPrompt,
  mergeUnpromptedStatusValues,
  isPlaceholderApiKey,
  isPlaceholderDomain,
  isPublicHostname,
  loadExistingSetupConfig,
  mergeEnvironmentFile,
  parseComposeNetworkSubnet,
  composeNetworkAddressesFromEnv,
  DEFAULT_COMPOSE_NETWORK_SUBNET,
  DEFAULT_COMPOSE_CADDY_IPV4,
  DEFAULT_COMPOSE_CONNECTOR_IPV4,
  quoteIfNeeded,
  readCaCertificate,
  serializeEnvValue,
  shouldDefaultToTls,
  STATUS_VALUE_PROMPT_LIMIT,
  STATUS_VALUE_SCAN_LIMIT,
  toConfigLiteral,
  validateCaCertificatePath,
  validatePostgresSchemaName,
  writePrivateFile,
  verifyUniqueListingIdColumn,
} from '../wizard.js';
import {
  normalizeFilterClause,
  splitTopLevelAndClauses,
  suggestFieldMappings,
  wrapCustomFilterClause,
} from '../suggest.js';
import { getUpdatedAtEpochPrompt, sampleUpdatedAtValue } from '../updated-at-epoch.js';
import { runWizard } from '../wizard.js';
import { findMatchingKey } from '../../auth/api-key.guard.js';
import { loadConfig } from '../../config/config.loader.js';
import { buildQuery } from '../../mapping/query-builder.js';
import {
  mapRowToInventoryItem,
  validateInventoryItemWireContract,
} from '../../mapping/field-mapper.js';
import {
  introspectDatabase,
  introspectTables,
  type IntrospectedColumn,
  type IntrospectedTable,
} from '../introspect.js';
import { createDatabaseAdapter } from '../../db/adapter.factory.js';
import { probeInventoryResource } from '../../routes/health.route.js';
import type { InventoryResourceConfig, RelationConfig } from '../../config/config.types.js';

const promptMocks = vi.hoisted(() => ({
  checkbox: vi.fn(),
  confirm: vi.fn(),
  input: vi.fn(),
  password: vi.fn(),
  select: vi.fn(),
}));

const introspectionMocks = vi.hoisted(() => ({
  introspectDatabase: vi.fn(),
  introspectTables: vi.fn(),
}));
const resourceProbeMocks = vi.hoisted(() => {
  const adapter = {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
  };
  return {
    adapter,
    createDatabaseAdapter: vi.fn(() => adapter),
    probeInventoryResource: vi.fn().mockResolvedValue({
      unknownStatusValues: [],
      wireContractViolationIds: [],
      unservableImageIds: [],
      unservableListingUrlIds: [],
    }),
  };
});

vi.mock('@inquirer/prompts', () => promptMocks);
vi.mock('../introspect.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../introspect.js')>();
  return {
    ...actual,
    introspectDatabase: introspectionMocks.introspectDatabase,
    introspectTables: introspectionMocks.introspectTables,
  };
});
vi.mock('../../db/adapter.factory.js', () => ({
  createDatabaseAdapter: resourceProbeMocks.createDatabaseAdapter,
}));
vi.mock('../../routes/health.route.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../routes/health.route.js')>();
  return {
    ...actual,
    probeInventoryResource: resourceProbeMocks.probeInventoryResource,
  };
});

function mockWizardProbeFailureSetup(
  tableName = 'available_products',
  port = '5432',
  epoch?: 's' | 'ms',
  compositeKey = false,
  schema = 'merchant_data',
  updatedAtType = 'bigint',
  isoTextUpdatedAt = false,
  relation: Pick<IntrospectedTable, 'kind' | 'partitioned'> = { kind: 'view' },
) {
  const mapUpdatedAt = Boolean(epoch) || isoTextUpdatedAt;
  const db = Object.assign(vi.fn(), {
    destroy: vi.fn().mockResolvedValue(undefined),
    raw: vi.fn().mockResolvedValue({
      rows: epoch
        ? [{ value: epoch === 'ms' ? '1710000000000' : '1710000000' }]
        : isoTextUpdatedAt
          ? [{ value: '2026-03-31T23:33:20.000Z' }]
          : [],
    }),
    withSchema: vi.fn(() => ({
      table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
    })),
  });
  vi.clearAllMocks();
  promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
  promptMocks.select.mockImplementationOnce(() => Promise.resolve(tableName));
  promptMocks.select.mockImplementationOnce(() => Promise.resolve('sku'));
  promptMocks.select.mockImplementationOnce(() =>
    Promise.resolve(mapUpdatedAt ? 'updated_at' : '\0unmapped'),
  );
  if (epoch) {
    promptMocks.select.mockImplementationOnce((prompt: { default: 's' | 'ms' }) =>
      Promise.resolve(prompt.default),
    );
  }
  for (const answer of [
    'title',
    'price',
    'currency',
    '\0unmapped',
    '\0unmapped',
    '\0unmapped',
    '\0unmapped',
  ]) {
    promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
  }
  promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
  promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
  for (const answer of [
    'database.example.com',
    port,
    'catalog',
    'reader',
    schema,
    'connector.merchant.example',
  ]) {
    promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
  }
  promptMocks.password.mockResolvedValueOnce('p@ss#word');
  promptMocks.confirm.mockImplementation(({ message }) =>
    Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
  );
  promptMocks.checkbox.mockImplementation(({ message }) => {
    if (message.startsWith('Select additional')) return Promise.resolve([]);
    if (message.startsWith('Which columns should be searchable')) return Promise.resolve(['title']);
    return Promise.resolve([]);
  });
  vi.mocked(introspectDatabase).mockResolvedValueOnce({
    db: db as never,
    result: {
      tables: [
        {
          name: tableName,
          ...relation,
          rowCount: 40,
          columns: [
            { name: 'sku', type: 'text', nullable: false, isPrimaryKey: compositeKey },
            ...(compositeKey
              ? [{ name: 'tenant_id', type: 'integer', nullable: false, isPrimaryKey: true }]
              : []),
            { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
            { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
            { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ...(mapUpdatedAt
              ? [
                  {
                    name: 'updated_at',
                    type: isoTextUpdatedAt ? 'text' : updatedAtType,
                    nullable: true,
                    isPrimaryKey: false,
                  },
                ]
              : []),
          ],
        },
      ],
      foreignKeys: [],
    },
    retriedWithTls: false,
  });
  return db;
}

describe('getStatusValueDefault', () => {
  it('keeps an existing mapping, then matches by name, and never defaults to ACTIVE', () => {
    // A saved answer wins; otherwise the column name decides what yes/no means (#44475).
    expect(getStatusValueDefault('true', { ACTIVE: ['true'] }, undefined, 'is_sold')).toBe(
      'ACTIVE',
    );
    expect(getStatusValueDefault('true', undefined, undefined, 'is_sold')).toBe('SOLD');
    expect(getStatusValueDefault('sold', { SOLD: ['sold'] })).toBe('SOLD');
    expect(getStatusValueDefault('gone', { EXPIRED: ['gone'] })).toBe('EXPIRED');
    expect(getStatusValueDefault('Reserved')).toBe('RESERVED');
    expect(getStatusValueDefault('draft', { ACTIVE: ['other'] })).toBe('DRAFT');
    expect(getStatusValueDefault('true')).toBe(UNMAPPED_FIELD_VALUE);
    expect(getStatusValueDefault('false')).toBe(UNMAPPED_FIELD_VALUE);
    expect(getStatusValueDefault('mystery')).toBe(UNMAPPED_FIELD_VALUE);
    expect(getStatusValueDefault('')).toBe(UNMAPPED_FIELD_VALUE);
    expect(getStatusValueDefault('', { ACTIVE: [''] })).toBe('ACTIVE');
  });

  it('reads a plain column with the status table name list (#45530)', () => {
    expect(
      ['available', 'published', 'for_sale', 'in stock', 'on hold', 'sold out', 'متاح', 'مباع'].map(
        (value) => getStatusValueDefault(value),
      ),
    ).toEqual(['ACTIVE', 'ACTIVE', 'ACTIVE', 'ACTIVE', 'RESERVED', 'SOLD', 'ACTIVE', 'SOLD']);
    expect(getStatusValueDefault('2', undefined, 'متاح')).toBe('ACTIVE');
    expect(getStatusValueDefault('غير متاح')).toBe(UNMAPPED_FIELD_VALUE);
  });

  it('keeps a saved answer over the name list', () => {
    expect(getStatusValueDefault('Available', { SOLD: ['available'] })).toBe('SOLD');
    expect(getStatusValueDefault('Available', {}, undefined, 'status', ['available'])).toBe(
      UNMAPPED_FIELD_VALUE,
    );
  });
});

describe('mergeUnpromptedStatusValues', () => {
  const saved = { ACTIVE: ['for_sale', 'available'], SOLD: ['sold'] };

  it('carries a saved token this run never offered', () => {
    expect(mergeUnpromptedStatusValues({ ACTIVE: ['available'] }, ['available'], saved)).toEqual({
      ACTIVE: ['available', 'for_sale'],
      SOLD: ['sold'],
    });
  });

  it('does not restore a presented token the merchant left unmapped', () => {
    expect(mergeUnpromptedStatusValues({}, ['for_sale'], saved)).toEqual({
      ACTIVE: ['available'],
      SOLD: ['sold'],
    });
  });

  it('uses the new status for a remapped presented token and drops the old parent', () => {
    expect(mergeUnpromptedStatusValues({ SOLD: ['for_sale'] }, ['for_sale'], saved)).toEqual({
      SOLD: ['for_sale', 'sold'],
      ACTIVE: ['available'],
    });
  });

  it('drops a saved spelling of a code the run just answered under another case', () => {
    expect(
      mergeUnpromptedStatusValues({ SOLD: ['r'] }, ['r'], { ACTIVE: ['R'], SOLD: ['sold'] }),
    ).toEqual({ SOLD: ['r', 'sold'] });
  });

  it('returns the prompted mapping unchanged when nothing was saved', () => {
    expect(mergeUnpromptedStatusValues({ ACTIVE: ['available'] }, ['available'])).toEqual({
      ACTIVE: ['available'],
    });
  });
});

describe('getSetupHostDefault', () => {
  it('uses localhost when a legacy bundled setup stored its container-only host', () => {
    expect(getSetupHostDefault('host.docker.internal')).toBe('localhost');
    expect(getSetupHostDefault('database.example.com')).toBe('database.example.com');
  });
});

describe('formatInventoryDiff', () => {
  const inventory = (
    overrides: Partial<InventoryResourceConfig> = {},
  ): InventoryResourceConfig => ({
    table: 'listings',
    idColumn: 'id',
    fields: { title: 'title', status: 'status' },
    statusValues: { ACTIVE: ['ready'], RESERVED: ['on_hold'] },
    ...overrides,
  });

  it('reports both tokens and their old and new statuses when ACTIVE and RESERVED swap', () => {
    const diff = formatInventoryDiff(
      inventory({ statusValues: { ACTIVE: ['ready'], RESERVED: ['on_hold'] } }),
      inventory({ statusValues: { ACTIVE: ['on_hold'], RESERVED: ['ready'] } }),
    );
    expect(diff).not.toContain('(no changes)');
    expect(diff).toMatch(/- .*ACTIVE.*\bready\b/);
    expect(diff).toMatch(/\+ .*RESERVED.*\bready\b/);
    expect(diff).toMatch(/- .*RESERVED.*on_hold/);
    expect(diff).toMatch(/\+ .*ACTIVE.*on_hold/);
  });

  it('still reports no changes for an identical rerun', () => {
    const current = inventory();
    expect(formatInventoryDiff(current, { ...current })).toBe('  (no changes)');
  });

  it('still surfaces unrelated real changes such as a table rename', () => {
    const diff = formatInventoryDiff(
      inventory({ table: 'listings' }),
      inventory({ table: 'vehicles' }),
    );
    expect(diff).not.toContain('(no changes)');
    expect(diff).toMatch(/- .*listings/);
    expect(diff).toMatch(/\+ .*vehicles/);
  });
});

describe('getFieldMappingPrompt', () => {
  it('keeps an existing fixed value on Enter instead of defaulting to unmapped', () => {
    expect(getFieldMappingPrompt('currency', ['id'], undefined, true).default).toBe(
      FIXED_VALUE_FIELD_VALUE,
    );
    expect(getFieldMappingPrompt('category', ['id']).default).toBe(UNMAPPED_FIELD_VALUE);
  });

  it('keeps a saved fixed currency as the default ahead of a newly suggested column', () => {
    const prompt = getFieldMappingPrompt('currency', ['id', 'currency'], 'currency', true);

    expect(prompt.default).toBe(FIXED_VALUE_FIELD_VALUE);
    expect(prompt.choices).toContainEqual({ name: 'currency (suggested)', value: 'currency' });
    expect(getFieldMappingPrompt('currency', ['id', 'currency'], 'currency').default).toBe(
      'currency',
    );
  });

  it('defaults a first-run currency with no matching column to the fixed-value choice', () => {
    const prompt = getFieldMappingPrompt('currency', ['sku', 'title', 'price']);

    expect(prompt.default).toBe(FIXED_VALUE_FIELD_VALUE);
    expect(prompt.choices.map((choice) => choice.value)).toContain(FIXED_VALUE_FIELD_VALUE);
  });

  it('never offers "Do not map" for title, price or currency when a choice exists', () => {
    const columns = [
      { name: 'title_ar', type: 'text' },
      { name: 'amount', type: 'numeric' },
    ];
    for (const field of ['title', 'price', 'currency'] as const) {
      const prompt = getFieldMappingPrompt(field, columns);

      expect(prompt.choices.map((choice) => choice.value)).not.toContain(UNMAPPED_FIELD_VALUE);
      expect(prompt.choices.map((choice) => choice.value)).toContain(prompt.default);
    }
    expect(getFieldMappingPrompt('title', columns, 'title_ar').default).toBe('title_ar');
    expect(getFieldMappingPrompt('category', columns).choices[0]?.value).toBe(UNMAPPED_FIELD_VALUE);
  });

  it('keeps "Do not map" for a required field with no compatible column at all', () => {
    const prompt = getFieldMappingPrompt('price', [{ name: 'meta', type: 'jsonb' }]);

    expect(prompt.choices).toEqual([
      { name: 'Do not map this field', value: UNMAPPED_FIELD_VALUE },
    ]);
  });

  it('suggests a title for bilingual catalogs but still prefers a plain title column', () => {
    const bilingual = suggestFieldMappings([
      { name: 'title_ar', type: 'text', nullable: false, isPrimaryKey: false },
      { name: 'title_en', type: 'text', nullable: false, isPrimaryKey: false },
      { name: 'name_ar', type: 'text', nullable: false, isPrimaryKey: false },
    ]);
    const plain = suggestFieldMappings([
      { name: 'name_en', type: 'text', nullable: false, isPrimaryKey: false },
      { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
    ]);

    expect(bilingual.find((s) => s.suggestedMapping === 'title')?.columnName).toBe('title_ar');
    expect(plain.find((s) => s.suggestedMapping === 'title')?.columnName).toBe('title');
  });

  it('offers every column and preselects the matching suggestion', () => {
    const prompt = getFieldMappingPrompt(
      'title',
      ['id', 'product_title', 'unit_price'],
      'product_title',
    );

    expect(prompt.default).toBe('product_title');
    expect(prompt.choices).toContainEqual({
      name: 'product_title (suggested)',
      value: 'product_title',
    });
    expect(prompt.choices).toContainEqual({ name: 'unit_price', value: 'unit_price' });
  });

  it.each(['title', 'price'] as const)(
    'preselects no column for an unrecognised %s (#43656)',
    (field) => {
      const prompt = getFieldMappingPrompt(field, [
        { name: 'sku', type: 'text' },
        { name: 'stock', type: 'integer' },
      ]);

      expect(prompt.default).toBe(CHOOSE_COLUMN_VALUE);
      expect(prompt.choices[0]?.value).toBe(CHOOSE_COLUMN_VALUE);
    },
  );

  it('offers numeric and text columns for price mappings', () => {
    const prompt = getFieldMappingPrompt('price', [
      { name: 'name', type: 'text' },
      { name: 'formatted_price', type: 'varchar' },
      { name: 'amount', type: 'numeric' },
      { name: 'legacy_price', type: 'money' },
    ]);

    expect(prompt.choices.map((choice) => choice.value)).toContain('amount');
    expect(prompt.choices.map((choice) => choice.value)).toContain('formatted_price');
    expect(prompt.choices.map((choice) => choice.value)).not.toContain('legacy_price');
  });

  it('offers a text column named price and never defaults the mapping to the listing id (#38635)', () => {
    const prompt = getFieldMappingPrompt(
      'price',
      [
        { name: 'id', type: 'integer', isPrimaryKey: true },
        { name: 'title', type: 'text' },
        { name: 'price', type: 'text' },
        { name: 'currency', type: 'text' },
      ],
      'price',
    );

    expect(prompt.default).toBe('price');
    expect(prompt.choices.map((choice) => choice.value)).toContain('price');
    expect(prompt.choices.map((choice) => choice.value)).not.toContain('id');
  });

  it('does not fall back to the integer primary key when no price column is compatible (#38635)', () => {
    const prompt = getFieldMappingPrompt('price', [
      { name: 'id', type: 'integer', isPrimaryKey: true },
      { name: 'title', type: 'text' },
      { name: 'currency', type: 'varchar' },
    ]);

    expect(prompt.choices.map((choice) => choice.value)).not.toContain('id');
    expect(prompt.default).toBe(CHOOSE_COLUMN_VALUE);
  });

  it('offers boolean columns for status mappings', () => {
    const prompt = getFieldMappingPrompt('status', [
      { name: 'name', type: 'text' },
      { name: 'in_stock', type: 'boolean' },
    ]);

    expect(prompt.choices.map((choice) => choice.value)).toContain('in_stock');
  });

  it('does not offer UUID columns for status mappings', () => {
    const prompt = getFieldMappingPrompt('status', [
      { name: 'id', type: 'uuid' },
      { name: 'availability', type: 'varchar' },
    ]);

    expect(prompt.choices.map((choice) => choice.value)).not.toContain('id');
    expect(prompt.choices.map((choice) => choice.value)).toContain('availability');
  });

  it('offers PostgreSQL enums and integer status codes', () => {
    const prompt = getFieldMappingPrompt('status', [
      { name: 'state', type: 'USER-DEFINED', udtName: 'listing_state', isEnum: true },
      { name: 'status_code', type: 'smallint' },
      { name: 'id', type: 'uuid' },
    ]);

    expect(prompt.choices.map((choice) => choice.value)).toEqual(
      expect.arrayContaining(['state', 'status_code']),
    );
    expect(prompt.choices.map((choice) => choice.value)).not.toContain('id');
  });

  it.each(['title', 'description', 'currency', 'category', 'status'] as const)(
    'offers confirmed PostgreSQL enums for %s and preserves saved selections',
    (field) => {
      const prompt = getFieldMappingPrompt(
        field,
        [
          { name: 'custom_value', type: 'USER-DEFINED', udtName: 'CatalogValue', isEnum: true },
          { name: 'location', type: 'USER-DEFINED', udtName: 'geometry' },
          { name: 'enum_named_extension', type: 'USER-DEFINED', udtName: 'currency_enum' },
        ],
        'custom_value',
      );
      expect(prompt.choices.map((choice) => choice.value)).toContain('custom_value');
      expect(prompt.choices.map((choice) => choice.value)).not.toContain('location');
      expect(prompt.choices.map((choice) => choice.value)).not.toContain('enum_named_extension');
      expect(prompt.default).toBe('custom_value');
    },
  );

  it.each(['price', 'images'] as const)('does not offer scalar enums for %s', (field) => {
    expect(
      getFieldMappingPrompt(field, [
        { name: 'custom_value', type: 'USER-DEFINED', udtName: 'CatalogValue', isEnum: true },
      ]).choices.map((choice) => choice.value),
    ).not.toContain('custom_value');
  });

  it('offers citext columns reported as user-defined for text field mappings', () => {
    const prompt = getFieldMappingPrompt('title', [
      { name: 'title', type: 'USER-DEFINED', udtName: 'citext' },
      { name: 'metadata', type: 'jsonb' },
    ]);

    expect(prompt.choices.map((choice) => choice.value)).toContain('title');
    expect(prompt.choices.map((choice) => choice.value)).not.toContain('metadata');
  });

  it.each(['title', 'description', 'currency', 'category', 'status'] as const)(
    'does not offer JSON columns for %s mappings',
    (field) => {
      const prompt = getFieldMappingPrompt(field, [
        { name: 'localized', type: 'jsonb' },
        { name: 'plain_text', type: 'text' },
      ]);

      expect(prompt.choices.map((choice) => choice.value)).not.toContain('localized');
      expect(prompt.choices.map((choice) => choice.value)).toContain('plain_text');
    },
  );

  it('continues to offer JSON columns for image mappings', () => {
    const prompt = getFieldMappingPrompt('images', [{ name: 'image_urls', type: 'jsonb' }]);

    expect(prompt.choices.map((choice) => choice.value)).toContain('image_urls');
  });

  it.each(['currency', 'category', 'status'] as const)('offers a fixed value for %s', (field) => {
    const prompt = getFieldMappingPrompt(field, ['id'], undefined);

    expect(prompt.choices).toContainEqual({
      name: 'Use a fixed value for every row',
      value: '\0fixed-value',
    });
  });

  it.each(
    FIELD_MAPPING_TARGETS.filter(
      (field) => field !== 'currency' && field !== 'category' && field !== 'status',
    ),
  )('does not offer a fixed value for %s', (field) => {
    expect(getFieldMappingPrompt(field, ['id']).choices.map((choice) => choice.name)).not.toContain(
      'Use a fixed value for every row',
    );
  });

  it('explains the accepted image formats with a sample', () => {
    const prompt = getFieldMappingPrompt('images', ['image_urls']);

    expect(prompt.message).toContain('PostgreSQL text array');
    expect(prompt.message).toContain('https://example.com/photo.jpg');
    expect(prompt.message).toContain('Site-relative paths such as "/uploads/car-123.jpg"');
    expect(prompt.message).toContain('bare filenames such as "car-123.jpg" work');
    expect(prompt.message).toContain('public photo base address in Step 6a');
    expect(prompt.message).not.toContain('are dropped');
  });

  it('preselects the inferred image column on a first run and still offers Do not map', () => {
    const prompt = getFieldMappingPrompt(
      'images',
      [{ name: 'image_url', type: 'text' }],
      'image_url',
    );

    expect(prompt.default).toBe('image_url');
    expect(prompt.choices.map((choice) => choice.value)).toContain('image_url');
    expect(prompt.choices.map((choice) => choice.value)).toContain(UNMAPPED_FIELD_VALUE);
  });

  it('defaults a saved unmapped image field to Do not map while still offering the column', () => {
    const prompt = getFieldMappingPrompt('images', [{ name: 'image_url', type: 'text' }]);

    expect(prompt.default).toBe(UNMAPPED_FIELD_VALUE);
    expect(prompt.choices.map((choice) => choice.value)).toContain('image_url');
    expect(prompt.choices.map((choice) => choice.value)).toContain(UNMAPPED_FIELD_VALUE);
  });
});

describe('formatMissingRequiredMappingsError', () => {
  it('explains how to map a numeric-text price instead of substituting the listing id', () => {
    expect(formatMissingRequiredMappingsError(['price'])).toContain(
      'The listing id cannot be used as the price',
    );
    expect(formatMissingRequiredMappingsError(['price'])).toContain('CAST(price AS numeric)');
    expect(formatMissingRequiredMappingsError(['title', 'currency'])).toBe(
      'Cannot save configuration: map title and currency before continuing.',
    );
  });
});

describe('getIdColumnPrompt', () => {
  it('offers every column and preselects the matching suggestion', () => {
    const prompt = getIdColumnPrompt([{ name: 'sku' }, { name: 'id' }, { name: 'title' }], 'id');

    expect(prompt.message).toBe('Which column is the unique listing id?');
    expect(prompt.default).toBe('id');
    expect(prompt.choices).toEqual([
      { name: 'sku', value: 'sku' },
      { name: 'id (suggested)', value: 'id' },
      { name: 'title', value: 'title' },
    ]);
    expect(prompt.choices.map((choice) => choice.name)).not.toContain('Do not map this field');
  });

  it('does not label a saved composite-key component as suggested and explains the remedy', () => {
    const prompt = getIdColumnPrompt(
      [
        { name: 'tenant_id', isPrimaryKey: true },
        { name: 'sku', isPrimaryKey: true },
      ],
      'tenant_id',
    );
    expect(prompt.default).toBeUndefined();
    expect(prompt.choices).toEqual([
      { name: 'tenant_id', value: 'tenant_id' },
      { name: 'sku', value: 'sku' },
    ]);
    expect(prompt.message).toContain('composite key');
    expect(prompt.message).toContain('stable unique ID through a view');
  });

  it('omits a default when there is no suggested column', () => {
    const prompt = getIdColumnPrompt(
      [{ name: 'sku' }, { name: 'title' }, { name: 'price' }, { name: 'currency' }],
      null,
    );

    expect(prompt.default).toBeUndefined();
    expect(prompt.choices.map((choice) => choice.value)).toEqual([
      'sku',
      'title',
      'price',
      'currency',
    ]);
    expect(prompt.choices.map((choice) => choice.value)).not.toContain('id');
  });

  it('never invents an id choice or default when that column is not on the table', () => {
    const prompt = getIdColumnPrompt([{ name: 'sku' }, { name: 'title' }], 'id');

    expect(prompt.default).toBeUndefined();
    expect(prompt.choices).toEqual([
      { name: 'sku', value: 'sku' },
      { name: 'title', value: 'title' },
    ]);
  });
});

describe('verifyUniqueListingIdColumn', () => {
  it.each([7, null, ''])(
    'rejects a duplicate or blank ID found by the database (%j)',
    async (value) => {
      const db = { raw: vi.fn().mockResolvedValue({ rows: [{ value }] }) };
      await expect(
        verifyUniqueListingIdColumn(db as never, 'catalog', 'products', 'tenant_id'),
      ).rejects.toThrow('duplicate or blank values');
      expect(db.raw).toHaveBeenCalledWith(
        expect.stringMatching(/FROM "catalog"\."products" GROUP BY "tenant_id"\s+HAVING COUNT/),
      );
    },
  );

  it('accepts a verified unique alternative and propagates a verification timeout', async () => {
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockRejectedValueOnce(new Error('statement timeout')),
    };
    await expect(
      verifyUniqueListingIdColumn(db as never, 'catalog', 'products', 'sku'),
    ).resolves.toBeUndefined();
    await expect(
      verifyUniqueListingIdColumn(db as never, 'catalog', 'products', 'sku'),
    ).rejects.toThrow('statement timeout');
  });
});

/** What the pg client sends once knex has expanded bindings and rewritten `?`. */
async function wireSql(call: [string, unknown[]?]): Promise<{ sql: string; count: number }> {
  const { default: realKnex } = await vi.importActual<typeof import('knex')>('knex');
  const db = realKnex({ client: 'pg' });
  const compiled = db.raw(call[0], (call[1] ?? []) as never).toSQL();
  return {
    sql: (db.client as unknown as { positionBindings: (s: string) => string }).positionBindings(
      compiled.sql,
    ),
    count: compiled.bindings.length,
  };
}

describe('setup queries keep each configured name as one identifier (#40410)', () => {
  it.each([
    ['public', 'retail as products', 'listed as of'],
    ['public', 'retail.products', 'id.key'],
    ['shop as archive', 'Retail AS Products', 'ID AS key'],
    ['why?', 'price?list', 'state.code?'],
  ])('reads schema %j, table %j and column %j', async (schema, table, column) => {
    const db = { raw: vi.fn().mockResolvedValue({ rows: [] }) };
    await verifyUniqueListingIdColumn(db as never, schema, table, column);
    await sampleUpdatedAtValue(db as never, schema, table, column);

    for (const call of db.raw.mock.calls as Array<[string, unknown[]?]>) {
      const wire = await wireSql(call);
      expect(wire.count).toBe(0);
      expect(wire.sql).toContain(`SELECT "${column}" AS `);
      expect(wire.sql).toContain(`FROM "${schema}"."${table}" `);
      expect(wire.sql).toContain(`"${column}" IS `);
    }
    expect(db.raw).toHaveBeenCalledTimes(2);
  });
});

describe('a `?` in a column name reaches knex as a literal (#36834)', () => {
  it('keeps the unique-id check on the named column', async () => {
    const db = { raw: vi.fn().mockResolvedValue({ rows: [] }) };
    await verifyUniqueListingIdColumn(db as never, 'catalog', 'products', 'Sku?');

    const wire = await wireSql(db.raw.mock.calls[0] as [string, unknown[]?]);
    expect(wire.count).toBe(0);
    expect(wire.sql).toContain('SELECT "Sku?" AS value FROM "catalog"."products" GROUP BY "Sku?"');
    expect(wire.sql).toContain('HAVING COUNT(*) > 1 OR "Sku?" IS NULL OR BTRIM("Sku?"::text)');
  });

  it('keeps the last-updated sample on the named column', async () => {
    const db = { raw: vi.fn().mockResolvedValue({ rows: [{ value: 1710000000 }] }) };
    await expect(
      sampleUpdatedAtValue(db as never, 'catalog', 'products', 'Updated?'),
    ).resolves.toBe(1710000000);

    const wire = await wireSql(db.raw.mock.calls[0] as [string, unknown[]?]);
    expect(wire.count).toBe(0);
    expect(wire.sql).toContain('SELECT "Updated?" AS "value" FROM "catalog"."products"');
    expect(wire.sql).toContain('WHERE "Updated?" IS NOT NULL LIMIT 1');
  });

  it('reads a digit-string sample from a text last-updated column', async () => {
    const db = { raw: vi.fn().mockResolvedValue({ rows: [{ value: '1775000000000' }] }) };
    await expect(
      sampleUpdatedAtValue(db as never, 'catalog', 'products', 'updated_at'),
    ).resolves.toBe(1775000000000);
  });
});

describe('getUpdatedAtColumnPrompt', () => {
  it('offers every column, preselects the matching suggestion, and allows skipping', () => {
    const prompt = getUpdatedAtColumnPrompt(
      [{ name: 'id' }, { name: 'updated_at' }, { name: 'title' }],
      'updated_at',
    );

    expect(prompt.message).toBe('Which column is the last-updated timestamp?');
    expect(prompt.default).toBe('updated_at');
    expect(prompt.choices).toEqual([
      { name: 'Do not map this field', value: '\0unmapped' },
      { name: 'id', value: 'id' },
      { name: 'updated_at (suggested)', value: 'updated_at' },
      { name: 'title', value: 'title' },
    ]);
  });

  it('defaults to Do not map when there is no suggested column', () => {
    const prompt = getUpdatedAtColumnPrompt(
      [{ name: 'id' }, { name: 'title' }, { name: 'price' }],
      null,
    );

    expect(prompt.default).toBe('\0unmapped');
    expect(prompt.choices.map((choice) => choice.value)).toEqual([
      '\0unmapped',
      'id',
      'title',
      'price',
    ]);
  });

  it('never invents a default when that column is not on the table', () => {
    const prompt = getUpdatedAtColumnPrompt([{ name: 'id' }, { name: 'title' }], 'updated_at');

    expect(prompt.default).toBe('\0unmapped');
    expect(prompt.choices.map((choice) => choice.value)).not.toContain('updated_at');
  });
});

describe('getUpdatedAtEpochPrompt', () => {
  it.each([
    [1710000000, 's'],
    [20261024, 's'],
    [-1, 's'],
    [1e12 - 1, 's'],
    [1e12, 'ms'],
    [1710000000000, 'ms'],
    [-1710000000000, 'ms'],
  ] as const)('defaults %s to %s and shows the sample', (sample, units) => {
    const prompt = getUpdatedAtEpochPrompt(sample, units === 'ms' ? 's' : 'ms');

    expect(prompt.default).toBe(units);
    expect(prompt.message).toContain(`Sampled value: ${sample}.`);
    expect(prompt.choices.map((choice) => choice.value)).toEqual(['s', 'ms']);
  });

  it('keeps the saved unit when the sample is zero', () => {
    expect(getUpdatedAtEpochPrompt(0, 'ms')).toMatchObject({
      default: 'ms',
      message: expect.stringContaining('Sampled value: 0.'),
    });
    expect(getUpdatedAtEpochPrompt(0, 's').default).toBe('s');
    expect(getUpdatedAtEpochPrompt(0).default).toBe('s');
    expect(getUpdatedAtEpochPrompt(0, 'ms').choices.map((choice) => choice.value)).toEqual([
      's',
      'ms',
    ]);
  });

  it('keeps the previous fallback when there is no numeric sample', () => {
    expect(getUpdatedAtEpochPrompt(undefined, 'ms')).toMatchObject({
      default: 'ms',
      message: 'Which Unix timestamp units does the last-updated column use?',
    });
    expect(getUpdatedAtEpochPrompt(undefined).default).toBe('s');
    expect(getUpdatedAtEpochPrompt(Number.NaN, 'ms').default).toBe('ms');
    expect(getUpdatedAtEpochPrompt(Number.POSITIVE_INFINITY).default).toBe('s');
  });
});

describe('derivePublishedRelationName', () => {
  it('strips a singular main-table prefix', () => {
    expect(derivePublishedRelationName('CarFeatures', 'Car')).toBe('features');
  });

  it.each([
    ['CarSpecs', 'Car', 'specs'],
    ['CarSeats', 'Car', 'seats'],
    ['ProductSizes', 'Product', 'sizes'],
    ['ListingSpecs', 'Listing', 'specs'],
    ['carspecs', 'car', 'specs'],
  ])('preserves a noun starting with s in %s', (table, mainTable, expected) => {
    expect(derivePublishedRelationName(table, mainTable)).toBe(expected);
  });

  it('strips a plural main-table prefix when the main table is itself plural', () => {
    expect(derivePublishedRelationName('cars_features', 'cars')).toBe('features');
  });

  it('falls back to the whole table name when the child does not share the main table prefix', () => {
    // `car_features` doesn't start with `cars`, so this is the documented fallback.
    expect(derivePublishedRelationName('car_features', 'cars')).toBe('car_features');
  });

  it('strips a pluralized prefix off a singular main table (#27422)', () => {
    expect(derivePublishedRelationName('cars_features', 'car')).toBe('features');
    expect(derivePublishedRelationName('cars-features', 'car')).toBe('features');
  });

  it('strips a pluralized prefix off a singular main table for another noun (#27422)', () => {
    expect(derivePublishedRelationName('products_attributes', 'product')).toBe('attributes');
  });

  it('falls back to the whole table name lower-cased when the table equals the main table', () => {
    expect(derivePublishedRelationName('Car', 'Car')).toBe('car');
  });

  it('falls back to the whole table name lower-cased when the main table is not a prefix at all', () => {
    expect(derivePublishedRelationName('Inventory', 'Car')).toBe('inventory');
  });
});

describe('toConfigLiteral', () => {
  it('produces the connector config literal form and escapes apostrophes', () => {
    expect(toConfigLiteral('SAR')).toBe("'SAR'");
    expect(toConfigLiteral("Men's")).toBe("'Men''s'");
  });
});

describe('quoteIfNeeded', () => {
  it.each(['desc', 'order', 'user', 'limit', 'group'])(
    'quotes the PostgreSQL reserved word %s',
    (identifier) => {
      expect(quoteIfNeeded(identifier)).toBe(`"${identifier}"`);
    },
  );

  it('quotes ordinary identifiers and escapes embedded quotes', () => {
    expect(quoteIfNeeded('inventory_id')).toBe('"inventory_id"');
    expect(quoteIfNeeded('merchant"sku')).toBe('"merchant""sku"');
  });
});

describe('shouldDefaultToTls', () => {
  it.each(['localhost', 'LOCALHOST', '127.0.0.1', '::1'])(
    'does not default to TLS for %s',
    (host) => {
      expect(shouldDefaultToTls(host)).toBe(false);
    },
  );

  it('defaults to TLS for a remote database host', () => {
    expect(shouldDefaultToTls('postgres.example.com')).toBe(true);
  });
});

describe('isPlaceholderApiKey / isPlaceholderDomain', () => {
  it.each(['kc_change_me_to_a_secure_key', ' kc_change_me_to_a_secure_key ', 'my_CHANGE_ME_key'])(
    'flags %j as a placeholder API key',
    (value) => {
      expect(isPlaceholderApiKey(value)).toBe(true);
    },
  );

  it.each([undefined, '', 'kc_0123456789abcdef'])('keeps %j as a real API key', (value) => {
    expect(isPlaceholderApiKey(value)).toBe(false);
  });

  it('flags only the .env.example domain', () => {
    expect(isPlaceholderDomain('Connector.Example.com ')).toBe(true);
    expect(isPlaceholderDomain('connector.merchant.example')).toBe(false);
    expect(isPlaceholderDomain(undefined)).toBe(false);
  });
});

describe('parseComposeNetworkSubnet', () => {
  it('derives Caddy .2 and connector .3 from an IPv4 /24', () => {
    expect(parseComposeNetworkSubnet('172.31.0.0/24')).toEqual({
      subnet: '172.31.0.0/24',
      caddyIpv4: '172.31.0.2',
      connectorIpv4: '172.31.0.3',
    });
    expect(parseComposeNetworkSubnet(' 10.20.30.0/24 ')).toEqual({
      subnet: '10.20.30.0/24',
      caddyIpv4: '10.20.30.2',
      connectorIpv4: '10.20.30.3',
    });
    expect(parseComposeNetworkSubnet(DEFAULT_COMPOSE_NETWORK_SUBNET)).toEqual({
      subnet: DEFAULT_COMPOSE_NETWORK_SUBNET,
      caddyIpv4: DEFAULT_COMPOSE_CADDY_IPV4,
      connectorIpv4: DEFAULT_COMPOSE_CONNECTOR_IPV4,
    });
  });

  it.each(['172.30.0.0/16', '172.30.0.1/24', '172.30.0.0', '999.0.0.0/24', '', 'reader'])(
    'rejects %j',
    (value) => {
      expect(parseComposeNetworkSubnet(value)).toBeUndefined();
    },
  );

  it('falls back to the shipped subnet when CONNECTOR_NETWORK_SUBNET is unset or invalid', () => {
    expect(composeNetworkAddressesFromEnv({})).toEqual({
      subnet: DEFAULT_COMPOSE_NETWORK_SUBNET,
      caddyIpv4: DEFAULT_COMPOSE_CADDY_IPV4,
      connectorIpv4: DEFAULT_COMPOSE_CONNECTOR_IPV4,
    });
    expect(composeNetworkAddressesFromEnv({ CONNECTOR_NETWORK_SUBNET: 'reader' })).toEqual({
      subnet: DEFAULT_COMPOSE_NETWORK_SUBNET,
      caddyIpv4: DEFAULT_COMPOSE_CADDY_IPV4,
      connectorIpv4: DEFAULT_COMPOSE_CONNECTOR_IPV4,
    });
    expect(composeNetworkAddressesFromEnv({ CONNECTOR_NETWORK_SUBNET: '192.168.50.0/24' })).toEqual(
      {
        subnet: '192.168.50.0/24',
        caddyIpv4: '192.168.50.2',
        connectorIpv4: '192.168.50.3',
      },
    );
  });
});

describe('isPublicHostname', () => {
  it('accepts a bare DNS name', () => {
    expect(isPublicHostname('connector.merchant.example')).toBe(true);
  });

  it.each(['https://connector.merchant.example', 'connector.merchant.example:443', '', '   '])(
    'rejects %j, which Caddy cannot serve a certificate for',
    (value) => {
      expect(isPublicHostname(value)).toBe(false);
    },
  );
});

describe('writePrivateFile', () => {
  it('creates and repairs generated files with owner-only permissions', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const path = join(directory, '.env');
    try {
      writeFileSync(path, 'old', { mode: 0o644 });
      writePrivateFile(path, 'DB_PASSWORD=secret\n');
      expect(statSync(path).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('backupPrivateFile', () => {
  it('creates an owner-only timestamped backup beside the original file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const path = join(directory, '.env');
    try {
      writeFileSync(path, 'CONNECTOR_PORT=4100\n', { mode: 0o644 });
      const backupPath = backupPrivateFile(path, new Date('2026-08-19T12:34:56.789Z'));
      expect(backupPath).toBe(`${path}.2026-08-19T12-34-56-789Z.bak`);
      expect(readFileSync(backupPath, 'utf-8')).toBe('CONNECTOR_PORT=4100\n');
      expect(statSync(backupPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('mergeEnvironmentFile', () => {
  it('updates wizard-owned values without dropping existing operator settings', () => {
    expect(
      mergeEnvironmentFile('CONNECTOR_PORT=4100\nCUSTOM_SETTING=keep\n', {
        DB_HOST: 'database.internal',
        CONNECTOR_API_KEY: 'kc_existing',
      }),
    ).toBe(
      "CONNECTOR_PORT=4100\nCUSTOM_SETTING=keep\nDB_HOST='database.internal'\nCONNECTOR_API_KEY='kc_existing'\n",
    );
  });

  it('removes a retired pending key without changing unrelated operator settings', () => {
    expect(
      mergeEnvironmentFile('CUSTOM_SETTING=keep\nCONNECTOR_API_KEY_PENDING=kc_pending\n', {
        CONNECTOR_API_KEY_PENDING: null,
      }),
    ).toBe('CUSTOM_SETTING=keep\n');
  });

  it('replaces every line of an existing multi-line value', () => {
    const previousCa = '-----BEGIN CERTIFICATE-----\nAAAOLD\n-----END CERTIFICATE-----';
    const nextCa = '-----BEGIN CERTIFICATE-----\nBBBNEW\n-----END CERTIFICATE-----';
    const existing = `DB_HOST='db.example'\nDB_SSL_CA='${previousCa}'\nCONNECTOR_API_KEY='kc_1'\n`;

    const merged = mergeEnvironmentFile(existing, { DB_SSL_CA: nextCa });

    expect(merged).toBe(`DB_HOST='db.example'\nDB_SSL_CA='${nextCa}'\nCONNECTOR_API_KEY='kc_1'\n`);
    expect(merged).not.toContain('AAAOLD');
    expect(parse(merged)).toEqual({
      DB_HOST: 'db.example',
      DB_SSL_CA: nextCa,
      CONNECTOR_API_KEY: 'kc_1',
    });
  });

  it.each([
    ['a plain assignment', 'CONNECTOR_API_KEY=kc_old'],
    ['an export prefix', 'export CONNECTOR_API_KEY=kc_old'],
    ['leading whitespace', ' \t CONNECTOR_API_KEY=kc_old'],
    ['spaces around the equals sign', 'CONNECTOR_API_KEY = kc_old'],
    ['a colon separator', 'CONNECTOR_API_KEY: kc_old'],
    ['an inline comment', "CONNECTOR_API_KEY='kc_old' # manual override"],
    ['a quoted multi-line value', 'CONNECTOR_API_KEY="kc_old\nkc_old_tail"'],
    ['a value on the following line', "CONNECTOR_API_KEY=\n'kc_old'"],
    ['an export prefix on its own line', 'export\nCONNECTOR_API_KEY=kc_old'],
  ])('collapses duplicates written with %s into one assignment (#39828)', (_form, old) => {
    const existing = `A=1\n${old}\n\n# CONNECTOR_API_KEY=kc_commented\nB=2\n${old}\nC=3\n${old}`;
    const rest = '\n# CONNECTOR_API_KEY=kc_commented\nB=2\nC=3\n';

    const updated = mergeEnvironmentFile(existing, { CONNECTOR_API_KEY: 'kc_new' });
    expect(updated).toBe(`A=1\nCONNECTOR_API_KEY='kc_new'\n${rest}`);
    expect(parse(updated)).toEqual({ A: '1', B: '2', C: '3', CONNECTOR_API_KEY: 'kc_new' });

    expect(mergeEnvironmentFile(existing, { CONNECTOR_API_KEY: null })).toBe(`A=1\n${rest}`);
  });

  it.each(['\r\n', '\r'])('keeps unrelated %j line endings while collapsing duplicates', (eol) => {
    const lines = [
      'A=1',
      'CONNECTOR_API_KEY=kc_old',
      'B=2',
      'CONNECTOR_API_KEY="kc',
      'old"',
      'C=3',
    ];

    expect(mergeEnvironmentFile(`${lines.join(eol)}\n`, { CONNECTOR_API_KEY: 'kc_new' })).toBe(
      `A=1${eol}CONNECTOR_API_KEY='kc_new'\nB=2${eol}C=3\n`,
    );
  });

  it('leaves comments, look-alike names and text inside other values untouched', () => {
    const untouched = [
      "NOTE='rotation notes",
      "CONNECTOR_API_KEY=kc_inside_note'",
      '  # export CONNECTOR_API_KEY=kc_commented',
      'OLD_CONNECTOR_API_KEY=kc_other',
      'CONNECTOR_API_KEY_PENDING=kc_pending',
      '',
    ].join('\n');
    // dotenv's match for an empty value also consumes the comment that follows it.
    const existing = `${untouched}CONNECTOR_API_KEY=\n# keep me\n`;

    expect(mergeEnvironmentFile(existing, { CONNECTOR_API_KEY: null })).toBe(
      `${untouched}# keep me\n`,
    );
  });

  it.each(['pa$&ss', 'pa$1ss', 'pa$`ss', 'pa$$ss'])(
    'rewrites value %j as a literal rather than a String.replace pattern',
    (value) => {
      const existing = "DB_HOST=db\nDB_PASSWORD='old'\nAPI_KEY=k\n";
      const merged = mergeEnvironmentFile(existing, { DB_PASSWORD: value });

      expect(merged).toBe(`DB_HOST=db\nDB_PASSWORD=${serializeEnvValue(value)}\nAPI_KEY=k\n`);
      expect(parse(merged)).toEqual({
        DB_HOST: 'db',
        DB_PASSWORD: value,
        API_KEY: 'k',
      });
    },
  );
});

describe('validateCaCertificatePath', () => {
  const withPemFile = (contents: string, assertion: (path: string) => void): void => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-ca-'));
    try {
      const path = join(directory, 'ca.pem');
      writeFileSync(path, contents);
      assertion(path);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  it('accepts a complete PEM file and reads the whole certificate', () => {
    const pem = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n';
    withPemFile(pem, (path) => {
      expect(validateCaCertificatePath(path)).toBe(true);
      expect(readCaCertificate(path)).toBe(pem.trim());
    });
  });

  it('rejects a paste truncated at the certificate header', () => {
    withPemFile('-----BEGIN CERTIFICATE-----', (path) => {
      expect(validateCaCertificatePath(path)).toContain('not a complete PEM certificate');
    });
  });

  it('rejects an empty or unreadable path', () => {
    expect(validateCaCertificatePath('  ')).toContain('required');
    expect(validateCaCertificatePath(join(tmpdir(), 'kasbly-connector-missing-ca.pem'))).toContain(
      'Cannot read',
    );
  });
});

describe('validatePostgresSchemaName', () => {
  it('accepts a hyphenated schema as one identifier and rejects empty, NUL, and schema.table', () => {
    expect(validatePostgresSchemaName('shop-west')).toBe(true);
    expect(validatePostgresSchemaName('  shop-west  ')).toBe(true);
    expect(validatePostgresSchemaName('public')).toBe(true);
    expect(validatePostgresSchemaName('')).not.toBe(true);
    expect(validatePostgresSchemaName('   ')).not.toBe(true);
    expect(validatePostgresSchemaName('invalid\0name')).not.toBe(true);
    expect(validatePostgresSchemaName('catalog.products')).toBe(
      'Schema must be a single identifier, not schema.table.',
    );
  });
});

describe('loadExistingSetupConfig', () => {
  it('loads local .env values and preserves existing trusted proxy configuration', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const configPath = join(directory, 'connector.config.yml');
    const envPath = join(directory, '.env');
    try {
      writeFileSync(envPath, 'DB_HOST=database.internal\nDB_PASSWORD=secret\n');
      writeFileSync(
        configPath,
        [
          'version: 1',
          'server:',
          '  port: 4100',
          '  host: 0.0.0.0',
          '  trustedProxies: 10.0.0.0/8',
          'auth:',
          '  apiKeys:',
          '    - key: key',
          '      label: test',
          'database:',
          '  type: postgres',
          '  host: ${DB_HOST}',
          '  database: inventory',
          '  user: reader',
          '  password: ${DB_PASSWORD}',
          'resources:',
          '  inventory:',
          '    table: products',
          '    idColumn: id',
          '    fields:',
          '      title: title',
          '      price: price',
          '      currency: currency',
          '',
        ].join('\n'),
      );
      const config = loadExistingSetupConfig(configPath, envPath);
      expect(config.database.host).toBe('database.internal');
      expect(config.server.trustedProxies).toBe('10.0.0.0/8');
      expect(process.env['DB_HOST']).toBeUndefined();
      expect(process.env['DB_PASSWORD']).toBeUndefined();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('serializeEnvValue', () => {
  it.each(['p@ss#word', 'my pass ', 'a"b#c', "a'b#c", 'a$b', 'S3cret\\', 'a b"c\\', 'a#$b\\\\'])(
    'round-trips dotenv-significant value %j',
    (value) => {
      expect(parse(`DB_PASSWORD=${serializeEnvValue(value)}\n`).DB_PASSWORD).toBe(value);
    },
  );

  it('double-quotes a value containing a single quote instead of using dotenv-only backticks', () => {
    // Backticks are dotenv-only quoting: Docker Compose's `env_file` parser
    // does not strip them and keeps the literal characters in the value
    // (#26518). Double quotes are the one delimiter both parsers agree on.
    expect(serializeEnvValue("R3ad'Only!")).toBe('"R3ad\'Only!"');
    expect(serializeEnvValue("R3ad'Only!")).not.toContain('`');
  });

  it('leaves a value ending in an unpaired backslash unquoted so Compose can read .env (#44909)', () => {
    expect(mergeEnvironmentFile('', { DB_PASSWORD: 'S3cret\\', API_KEY: 'k' })).toBe(
      "DB_PASSWORD=S3cret\\\nAPI_KEY='k'\n",
    );
  });

  it.each([' a\\', '"a\\', '`a\\', 'a#b\\', 'a$b\\', 'a\nb\\'])(
    'throws for %j, which ends in a backslash and cannot be written unquoted either',
    (value) => {
      expect(() => serializeEnvValue(value)).toThrow(/ends in a backslash/);
    },
  );

  it.each(['a\'b"c', "a'b\\c", "a'b$c", "R3ad'Only$2024"])(
    'throws instead of writing an unparseable value %j when a single quote collides with a double quote, backslash or dollar sign',
    (value) => {
      expect(() => serializeEnvValue(value)).toThrow(
        /single quote.*double quote, backslash or dollar sign/,
      );
    },
  );
});

describe('extraLabeledApiKeys', () => {
  it('keeps independently labeled keys and drops wizard-managed current and pending entries', () => {
    expect(
      extraLabeledApiKeys(
        [
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-production' },
          { key: '${CONNECTOR_API_KEY_PENDING}', label: 'kasbly-pending' },
          { key: 'kc_reporting', label: 'reporting' },
          { key: '${REPORTING_API_KEY}', label: 'bi-export' },
          { key: 'kc_existing', label: 'duplicate-current' },
        ],
        ['kc_existing', 'kc_pending'],
      ),
    ).toEqual([
      { key: 'kc_reporting', label: 'reporting' },
      { key: '${REPORTING_API_KEY}', label: 'bi-export' },
    ]);
  });

  it('returns an empty list when every key is wizard-managed or missing', () => {
    expect(extraLabeledApiKeys(undefined, ['kc_existing'])).toEqual([]);
    expect(
      extraLabeledApiKeys([{ key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' }], []),
    ).toEqual([]);
  });
});

describe('runWizard', () => {
  it('preserves mixed-currency enum mappings through setup and a saved-config rerun', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn().mockResolvedValue({ rows: [] }),
    });
    promptMocks.select.mockImplementation(
      (prompt: { message: string; default?: string; choices: Array<{ value: string }> }) => {
        if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
        if (prompt.message.startsWith('Which table contains')) return Promise.resolve('products');
        if (prompt.message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
        const field = /^Which column contains the (\w+)\?$/.exec(prompt.message)?.[1];
        if (field && ['title', 'price', 'currency', 'category'].includes(field)) {
          expect(prompt.choices.map((choice) => choice.value)).toContain(field);
          expect(prompt.default).toBe(field);
          return Promise.resolve(prompt.default);
        }
        return Promise.resolve(UNMAPPED_FIELD_VALUE);
      },
    );
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('password');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message, choices }) => {
      if (message.startsWith('Which columns should be searchable')) {
        expect(choices).toContainEqual(expect.objectContaining({ value: 'currency' }));
        expect(choices).toContainEqual(expect.objectContaining({ value: 'category' }));
        return Promise.resolve(['title']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValue({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 2,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              {
                name: 'currency',
                type: 'USER-DEFINED',
                udtName: 'Currency',
                isEnum: true,
                nullable: false,
                isPrimaryKey: false,
              },
              {
                name: 'category',
                type: 'USER-DEFINED',
                udtName: 'ProductCategory',
                isEnum: true,
                nullable: false,
                isPrimaryKey: false,
              },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });
    try {
      process.chdir(directory);
      for (let run = 0; run < 2; run++) {
        await runWizard();
        const inventory = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        ).resources.inventory;
        expect(inventory.fields).toMatchObject({ currency: '"currency"', category: '"category"' });
        const products = [
          { id: 1, title: 'Local product', price: 100, currency: 'SAR', category: 'electronics' },
          { id: 2, title: 'Imported product', price: 100, currency: 'USD', category: 'books' },
        ];
        expect(
          products.map((row) => mapRowToInventoryItem(row, inventory, new Map())),
        ).toMatchObject(
          products.map(({ price, currency, category }) => ({ price, currency, category })),
        );
      }
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses an empty schema before showing the inventory-object selector', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = { destroy: vi.fn().mockResolvedValue(undefined) };

    vi.clearAllMocks();
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      throw new Error(`Unexpected select prompt: ${message}`);
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockResolvedValue(false);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: { tables: [], foreignKeys: [] },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow(
        'No tables or views in schema catalog — pick another schema.',
      );
      expect(db.destroy).toHaveBeenCalledOnce();
      expect(promptMocks.select).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Which table contains your products/inventory?' }),
      );
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('finishes setup when discovery’s only catalog is a PostgreSQL foreign table', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn().mockResolvedValue({ rows: [] }),
    });

    let priceAsks = 0;
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(
      (prompt: { message: string; default?: string; choices: Array<{ value: string }> }) => {
        if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
        if (prompt.message.startsWith('Which table contains')) {
          expect(prompt.choices).toEqual([{ name: 'products (table, 2 rows)', value: 'products' }]);
          return Promise.resolve('products');
        }
        if (prompt.message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
        const field = /^Which column contains the (\w+)\?$/.exec(prompt.message)?.[1];
        // Enter on the unselected price prompt must ask again, not save a column.
        if (field === 'price' && priceAsks++ === 0) return Promise.resolve(CHOOSE_COLUMN_VALUE);
        if (field && ['title', 'price', 'currency'].includes(field)) return Promise.resolve(field);
        return Promise.resolve(UNMAPPED_FIELD_VALUE);
      },
    );
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('bridge');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Which columns should be searchable'))
        return Promise.resolve(['title']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 2,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();
      expect(priceAsks).toBe(2);
      const inventory = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources.inventory;
      expect(inventory.schema).toBe('bridge');
      expect(inventory.table).toBe('products');
      expect(inventory.idColumn).toBe('"id"');
      expect(inventory.fields).toMatchObject({
        title: '"title"',
        price: '"price"',
        currency: '"currency"',
      });
      expect(introspectionMocks.introspectDatabase).toHaveBeenCalledWith(
        expect.objectContaining({ schema: 'bridge' }),
      );
    } finally {
      vi.clearAllMocks();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('writes a loadable config from a materialized view whose quoted fields support bare sortBy values', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'headline',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      'description',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    // Step 6 asks which proxy fronts the connector; take the bundled Caddy.
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message, choices }) => {
      if (message.startsWith('Select additional')) return Promise.resolve(['catalog_code']);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(
          choices
            .filter((choice: { checked: boolean }) => choice.checked)
            .map((choice: { value: string }) => choice.value),
        );
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve(['url']);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'materialized view',
            rowCount: null,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'catalog_code', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'headline', type: 'character', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'makeEn', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'year', type: 'integer', nullable: true, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'sort_order', type: 'integer', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'variant_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'product_images_product_sku_fkey',
            fromTable: 'product_images',
            fromColumn: 'product_sku',
            toTable: 'products',
            toColumn: 'sku',
          },
          {
            constraintName: 'variant_images_product_id_fkey',
            fromTable: 'variant_images',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.fields.price).toBe('"price"');
      expect(config.resources.inventory.schema).toBe('merchant_data');
      expect(config.resources.inventory.attributes).toMatchObject({
        catalog_code: '"catalog_code"',
      });
      // The bundled `docker compose up -d` the wizard recommends cannot resolve
      // without CONNECTOR_DOMAIN, and attributes every request to Caddy without
      // trustedProxies, so a fresh run has to emit both.
      expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_DOMAIN']).toBe(
        'connector.merchant.example',
      );
      expect(config.server.trustedProxies).toBe('172.30.0.2');
      // Relation keys are table+foreignKey, not just table name, so two FKs from
      // the same child table can't collide (#26144).
      expect(config.resources.inventory.relations?.['product_images__product_sku']).toMatchObject({
        schema: 'merchant_data',
        imageUrlField: 'url',
        foreignKey: '"product_sku"',
        referenceKey: '"sku"',
      });
      expect(config.resources.inventory.relations?.['variant_images__product_id']).toMatchObject({
        schema: 'merchant_data',
        imageUrlField: 'url',
      });
      expect(
        mapRowToInventoryItem(
          { id: 'product-1', sku: 'sonata-2024', headline: 'Product', price: 100, currency: 'SAR' },
          config.resources.inventory,
          new Map([
            [
              'product_images__product_sku',
              new Map([['sonata-2024', [{ url: 'https://example.com/product.jpg' }]]]),
            ],
            [
              'variant_images__product_id',
              new Map([['product-1', [{ url: 'https://example.com/variant.jpg' }]]]),
            ],
          ]),
        ).images,
      ).toEqual(['https://example.com/product.jpg', 'https://example.com/variant.jpg']);
      expect(introspectionMocks.introspectDatabase).toHaveBeenCalledWith(
        expect.objectContaining({ schema: 'merchant_data' }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which table contains your products/inventory?',
          choices: [
            { name: 'products (materialized view, row count unavailable)', value: 'products' },
            { name: 'product_images (table, 200 rows)', value: 'product_images' },
            { name: 'variant_images (table, 200 rows)', value: 'variant_images' },
          ],
        }),
      );
      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which columns should be searchable? (full-text search)',
          choices: expect.arrayContaining([
            expect.objectContaining({ name: 'headline', value: 'headline', checked: true }),
            expect.objectContaining({ name: 'sku', value: 'sku', checked: true }),
            expect.objectContaining({ name: 'catalog_code', value: 'catalog_code', checked: true }),
          ]),
        }),
      );
      expect(config.resources.inventory.searchableColumns).toContain('"sku"');
      expect(buildQuery({ search: 'sonata-2024' }, config.resources.inventory).conditions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ column: '"sku"', operator: 'ILIKE', value: 'sonata-2024' }),
          expect.objectContaining({
            column: '"catalog_code"',
            operator: 'ILIKE',
            value: 'sonata-2024',
          }),
        ]),
      );
      expect(buildQuery({ sortBy: 'price' }, config.resources.inventory).sort.column).toBe(
        config.resources.inventory.fields.price,
      );
      expect(createDatabaseAdapter).toHaveBeenCalledWith(
        expect.objectContaining({
          host: 'database.example.com',
          database: 'catalog',
          user: 'reader',
          password: 'p@ss#word',
        }),
      );
      expect(probeInventoryResource).toHaveBeenCalledWith(
        resourceProbeMocks.adapter,
        expect.objectContaining({
          schema: 'merchant_data',
          table: 'products',
          fields: config.resources.inventory.fields,
          relations: config.resources.inventory.relations,
        }),
      );
      expect(resourceProbeMocks.adapter.connect).toHaveBeenCalledOnce();
      expect(resourceProbeMocks.adapter.disconnect).toHaveBeenCalledOnce();
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves connector.config.yml unwritten when the DB password defeats .env quoting (#27786)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      'description',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    // Step 6 asks which proxy fronts the connector; take the bundled Caddy.
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    // Carries both a single quote and a double quote: serializeEnvValue can't
    // quote this for either dotenv or Docker Compose's env_file parser and
    // throws. The password prompt is mocked here (its own `validate` never
    // runs), which is exactly the path an existing-config rerun takes too
    // (`existingConfig?.database.password` skips the prompt outright) — so
    // this exercises the write-ordering fix, not the prompt-level guard.
    promptMocks.password.mockResolvedValueOnce(`tr'ust"no1`);
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title', 'description']);
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve(['url']);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'materialized view',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'character', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'makeEn', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'year', type: 'integer', nullable: true, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'sort_order', type: 'integer', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'variant_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'product_images_product_sku_fkey',
            fromTable: 'product_images',
            fromColumn: 'product_sku',
            toTable: 'products',
            toColumn: 'sku',
          },
          {
            constraintName: 'variant_images_product_id_fkey',
            fromTable: 'variant_images',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow(
        /single quote.*double quote, backslash or dollar sign/,
      );
      // Both files must be untouched: the config write must not have run ahead
      // of the (throwing) .env build (#27786).
      expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
      expect(existsSync(join(directory, '.env'))).toBe(false);
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retains both relations when a single child table has two FKs onto the inventory table (#26144)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      'description',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    // Step 6 asks which proxy fronts the connector; take the bundled Caddy.
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title', 'description']);
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve(['url']);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'character', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'makeEn', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'year', type: 'integer', nullable: true, isPrimaryKey: false },
            ],
          },
          {
            // A single child table with two FKs onto products: a product-level
            // gallery shot and a variant/color-swatch shot. Both are image-typed
            // relation suggestions for the *same* table, which is what #23025's
            // table-name keying missed.
            name: 'images',
            kind: 'table',
            rowCount: 400,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: true, isPrimaryKey: false },
              { name: 'variant_id', type: 'uuid', nullable: true, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'images_product_id_fkey',
            fromTable: 'images',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
          {
            constraintName: 'images_variant_id_fkey',
            fromTable: 'images',
            fromColumn: 'variant_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      const relations = config.resources.inventory.relations ?? {};
      // Both FKs from the `images` table must survive under distinct keys —
      // the second FK must not silently overwrite the first.
      expect(Object.keys(relations)).toHaveLength(2);
      expect(relations['images__product_id']).toMatchObject({
        schema: 'merchant_data',
        table: 'images',
        foreignKey: '"product_id"',
        imageUrlField: 'url',
      });
      expect(relations['images__variant_id']).toMatchObject({
        schema: 'merchant_data',
        table: 'images',
        foreignKey: '"variant_id"',
        imageUrlField: 'url',
      });
      expect(
        mapRowToInventoryItem(
          { id: 'product-1', sku: 'sonata-2024', title: 'Product', price: 100, currency: 'SAR' },
          config.resources.inventory,
          new Map([
            [
              'images__product_id',
              new Map([['product-1', [{ url: 'https://example.com/gallery.jpg' }]]]),
            ],
            [
              'images__variant_id',
              new Map([['product-1', [{ url: 'https://example.com/variant.jpg' }]]]),
            ],
          ]),
        ).images,
      ).toEqual(['https://example.com/gallery.jpg', 'https://example.com/variant.jpg']);
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      scenario: 'selected photo types',
      answers: [['gallery', 'featured', "Men's"]],
      expectedFilter: `"type" = 'gallery' OR "type" = 'featured' OR "type" = 'Men''s'`,
      firstRunUnchecked: false,
    },
    {
      scenario: 'accepting all unchecked types on first setup',
      answers: [[]],
      expectedFilter: 'FALSE',
      firstRunUnchecked: true,
    },
    {
      scenario: 'clearing a saved gallery-only filter',
      answers: [['gallery'], []],
      expectedFilter: 'FALSE',
      firstRunUnchecked: false,
    },
    {
      scenario: 'keeping every type unchecked on a rerun',
      answers: [[], []],
      expectedFilter: 'FALSE',
      firstRunUnchecked: false,
    },
    {
      scenario: 'explicitly including every type',
      answers: [['\0all-image-types']],
      expectedFilter: undefined,
      firstRunUnchecked: false,
    },
    {
      scenario: 'accepting the defaults on a rerun after including every type',
      answers: [['\0all-image-types'], 'defaults'],
      expectedFilter: undefined,
      firstRunUnchecked: false,
    },
    {
      scenario: 'accepting the defaults on a rerun after selecting photo types',
      answers: [['featured', 'gallery'], 'defaults'],
      expectedFilter: `"type" = 'featured' OR "type" = 'gallery'`,
      firstRunUnchecked: false,
    },
    {
      scenario: 'accepting the defaults on a rerun after clearing every type',
      answers: [[], [], 'defaults'],
      expectedFilter: 'FALSE',
      firstRunUnchecked: false,
    },
    {
      scenario: 'deferring an empty typed relation and selecting photos after import',
      answers: [[], ['gallery']],
      expectedFilter: `"type" = 'gallery'`,
      firstRunUnchecked: false,
      initialEmptyFilter: 'FALSE',
    },
    {
      scenario: 'explicitly including every type before photos are imported',
      answers: [['\0all-image-types'], 'defaults'],
      expectedFilter: undefined,
      firstRunUnchecked: false,
      initialEmptyFilter: undefined,
    },
    {
      scenario: 'gallery plus untyped photos without thumbnails',
      answers: [['gallery', '\0no-image-type']],
      expectedFilter: `"type" = 'gallery' OR "type" IS NULL`,
      firstRunUnchecked: false,
      sampleNull: true,
    },
    {
      scenario: 'accepting the defaults on a rerun after selecting gallery and untyped photos',
      answers: [['gallery', '\0no-image-type'], 'defaults'],
      expectedFilter: `"type" = 'gallery' OR "type" IS NULL`,
      firstRunUnchecked: false,
      sampleNull: true,
    },
    {
      scenario: 'untyped photos only',
      answers: [['\0no-image-type']],
      expectedFilter: `"type" IS NULL`,
      firstRunUnchecked: false,
      sampleNull: true,
    },
    {
      scenario: 'empty selection still defers when the sample includes SQL NULL',
      answers: [[]],
      expectedFilter: 'FALSE',
      firstRunUnchecked: false,
      sampleNull: true,
    },
    {
      scenario: 'explicitly including every type when the sample includes SQL NULL',
      answers: [['\0all-image-types']],
      expectedFilter: undefined,
      firstRunUnchecked: false,
      sampleNull: true,
    },
  ])('saves $scenario in image relations', async (testCase) => {
    const { answers, expectedFilter, firstRunUnchecked } = testCase;
    const sampleNull = 'sampleNull' in testCase && testCase.sampleNull === true;
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const importedImageTypes = firstRunUnchecked
      ? ['مصغرة', 'thumb', 'swatch', 'document']
      : ["Men's", 'featured', 'gallery', 'icon', 'invoice', 'thumbnail'];
    let distinctImageTypes = 'initialEmptyFilter' in testCase ? [] : importedImageTypes;
    let includedTypes: string[] | 'defaults' = answers[0] as string[];
    const sampledTypeRows = () => [
      ...distinctImageTypes.map((value) => ({ value })),
      ...(sampleNull ? [{ value: null }] : []),
    ];
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn(() => Promise.resolve({ rows: sampledTypeRows() })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('Car');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency', 'description'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      if (message.startsWith('Public base address for relative photo paths'))
        return Promise.resolve('https://shop.example.com');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(
      ({
        message,
        choices,
      }: {
        message: string;
        choices?: Array<{ value: string; checked: boolean }>;
      }) => {
        if (message.startsWith('Select additional')) return Promise.resolve([]);
        if (message.startsWith('Which columns should be searchable')) {
          return Promise.resolve(['title']);
        }
        if (message.startsWith('Which filters should be available')) return Promise.resolve([]);
        if (message.startsWith('Select columns from Image')) return Promise.resolve(['url']);
        if (message.startsWith('Select columns from CarFeatures')) return Promise.resolve(['name']);
        if (
          message.startsWith('Which "type" values on Image') ||
          message.startsWith('No "type" values found on Image')
        ) {
          // 'defaults' is a merchant pressing Enter on the prompt as presented.
          return Promise.resolve(
            includedTypes === 'defaults'
              ? (choices ?? []).filter((choice) => choice.checked).map((choice) => choice.value)
              : includedTypes,
          );
        }
        return Promise.resolve([]);
      },
    );
    vi.mocked(introspectDatabase).mockResolvedValue({
      db: db as never,
      result: {
        tables: [
          {
            name: 'Car',
            kind: 'table',
            rowCount: 50,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
          {
            // README's example images table: a URL plus a `type` column that
            // also stores non-photo rows (thumbnails, icons, invoices) mixed
            // in with gallery/featured photos.
            name: 'Image',
            kind: 'table',
            get rowCount() {
              return distinctImageTypes.length === 0 ? 0 : 500;
            },
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'type', type: 'text', nullable: sampleNull, isPrimaryKey: false },
            ],
          },
          {
            name: 'CarFeatures',
            kind: 'table',
            rowCount: 120,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'name', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'Image_carId_fkey',
            fromTable: 'Image',
            fromColumn: 'carId',
            toTable: 'Car',
            toColumn: 'id',
          },
          {
            constraintName: 'CarFeatures_carId_fkey',
            fromTable: 'CarFeatures',
            fromColumn: 'carId',
            toTable: 'Car',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      const readConfig = () =>
        loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'));
      for (const answer of answers) {
        includedTypes = answer as string[] | 'defaults';
        await runWizard();
        if (distinctImageTypes.length === 0) {
          const relation = readConfig().resources.inventory.relations?.['Image__carId'];
          expect(relation).toMatchObject({ table: 'Image', imageUrlField: 'url' });
          expect(relation?.filter).toBe(testCase.initialEmptyFilter);
          expect(promptMocks.checkbox).toHaveBeenCalledWith({
            message: expect.stringMatching(/No "type" values found on Image.*defer/),
            choices: [
              {
                name: expect.stringContaining('Include every type'),
                value: '\0all-image-types',
                checked: false,
              },
            ],
          });
          distinctImageTypes = importedImageTypes;
        }
      }

      const config = readConfig();
      const relations = config.resources.inventory.relations ?? {};

      expect(config.resources.inventory.imageUrlPrefix).toBe('https://shop.example.com');

      // Keep the disambiguated relation key while persisting the merchant's
      // type selection, including an empty selection across reruns.
      expect(relations['Image__carId']).toMatchObject({
        table: 'Image',
        imageUrlField: 'url',
      });
      expect(relations['Image__carId']?.filter).toBe(expectedFilter);
      const imageTypePrompts = promptMocks.checkbox.mock.calls.filter(([arg]) =>
        arg.message.startsWith('Which "type" values on Image'),
      );
      const choices = imageTypePrompts.at(-1)?.[0].choices;
      // The all-types box starts checked only when the saved relation has no
      // filter, i.e. the merchant already chose Include every type.
      const savedEveryType =
        answers.length > 1 && (answers.at(-2) as string[]).includes('\0all-image-types');
      expect(choices).toContainEqual({
        name: expect.stringContaining('Include every type'),
        value: '\0all-image-types',
        checked: savedEveryType,
      });
      if (sampleNull) {
        const savedNoType =
          answers.length > 1 && (answers.at(-2) as string[]).includes('\0no-image-type');
        expect(choices).toContainEqual({
          name: 'No type',
          value: '\0no-image-type',
          checked: savedNoType,
        });
      } else {
        expect(choices).not.toContainEqual(expect.objectContaining({ value: '\0no-image-type' }));
      }
      if (firstRunUnchecked || answers.length > 1) {
        const checkedTypes = choices
          .filter((choice: { checked: boolean }) => choice.checked)
          .map((choice: { value: string }) => choice.value);
        expect(checkedTypes).toEqual(answers.length > 1 ? answers.at(-2) : []);
      }

      // The features relation's map key is still the disambiguated internal
      // key, matching the existing product_images__product_sku convention —
      // but it now publishes under a semantic name derived from the table
      // (`features`, matching the README example) instead of that internal
      // key, via the new `publishAs`.
      expect(relations['CarFeatures__carId']).toMatchObject({
        table: 'CarFeatures',
        flatten: 'name',
        searchable: true,
        publishAs: 'features',
      });

      const mapped = mapRowToInventoryItem(
        { id: 'car-1', title: 'Car', price: 100, currency: 'SAR' },
        config.resources.inventory,
        new Map<string, Map<string, Record<string, unknown>[]>>([
          [
            'Image__carId',
            new Map([
              [
                'car-1',
                [
                  { url: 'https://example.com/gallery.jpg' },
                  { url: 'https://example.com/thumb.jpg' },
                ],
              ],
            ]),
          ],
          ['CarFeatures__carId', new Map([['car-1', [{ name: 'ABS' }, { name: 'Airbag' }]]])],
        ]),
      );
      // The published attribute lands under the semantic name `features`, not
      // the internal `CarFeatures__carId` key — otherwise an AI card template
      // reading `{{features}}` renders empty (the bug this issue is about).
      expect(mapped.attributes['features']).toEqual(['ABS', 'Airbag']);
      expect(mapped.attributes).not.toHaveProperty('CarFeatures__carId');
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { selectedFeatureColumns: ['name'], flattened: true, featureCarIdType: 'uuid' },
    { selectedFeatureColumns: ['name', 'description'], flattened: false, featureCarIdType: 'uuid' },
    { selectedFeatureColumns: ['description'], flattened: false, featureCarIdType: 'uuid' },
    // The join compares the two columns directly, so a flattened relation over
    // incomparable types must not be searchable (#36279).
    { selectedFeatureColumns: ['name'], flattened: true, featureCarIdType: 'integer' },
  ])(
    'exposes feature columns ($selectedFeatureColumns, carId $featureCarIdType)',
    async (testCase) => {
      const { selectedFeatureColumns, flattened, featureCarIdType } = testCase;
      const searchable = featureCarIdType === 'uuid';
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const distinctImageTypes = ['gallery'];
      const db = Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
        raw: vi.fn(() => Promise.resolve({ rows: distinctImageTypes.map((value) => ({ value })) })),
      });

      promptMocks.select.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('Car');
        if (message.startsWith('Which column is the unique listing id')) {
          return Promise.resolve('id');
        }
        if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
        const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
        if (fieldMatch && ['title', 'price', 'currency', 'description'].includes(fieldMatch[1]!)) {
          return Promise.resolve(fieldMatch[1]);
        }
        return Promise.resolve('\0unmapped');
      });
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
        if (message.startsWith('Public DNS name')) {
          return Promise.resolve('connector.merchant.example');
        }
        if (message.startsWith('Public base address for relative photo paths'))
          return Promise.resolve('https://shop.example.com');
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('p@ss#word');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(!message.startsWith('Does this database require TLS')),
      );
      promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Select additional')) return Promise.resolve([]);
        if (message.startsWith('Which columns should be searchable')) {
          return Promise.resolve(['title']);
        }
        if (message.startsWith('Which filters should be available')) return Promise.resolve([]);
        if (message.startsWith('Select columns from Image')) return Promise.resolve(['url']);
        if (message.startsWith('Select columns from CarFeatures')) {
          return Promise.resolve(selectedFeatureColumns);
        }
        if (message.startsWith('Which "type" values on Image')) return Promise.resolve([]);
        return Promise.resolve([]);
      });
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: {
          tables: [
            {
              name: 'Car',
              kind: 'table',
              rowCount: 50,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
                { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              ],
            },
            {
              // README's example images table: a URL plus a `type` column that
              // also stores non-photo rows (thumbnails, icons, invoices) mixed
              // in with gallery/featured photos.
              name: 'Image',
              kind: 'table',
              rowCount: 500,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
                { name: 'thumbnail_url', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              ],
            },
            {
              name: 'CarFeatures',
              kind: 'table',
              rowCount: 120,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'carId', type: featureCarIdType, nullable: false, isPrimaryKey: false },
                { name: 'filename', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'name', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              ],
            },
          ],
          foreignKeys: [
            {
              constraintName: 'Image_carId_fkey',
              fromTable: 'Image',
              fromColumn: 'carId',
              toTable: 'Car',
              toColumn: 'id',
            },
            {
              constraintName: 'CarFeatures_carId_fkey',
              fromTable: 'CarFeatures',
              fromColumn: 'carId',
              toTable: 'Car',
              toColumn: 'id',
            },
          ],
        },
        retriedWithTls: false,
      });

      try {
        process.chdir(directory);
        await runWizard();

        const config = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        );
        const relations = config.resources.inventory.relations ?? {};

        expect(relations['Image__carId']).toMatchObject({
          table: 'Image',
          imageUrlField: 'url',
        });
        expect(relations['CarFeatures__carId']).toMatchObject({
          table: 'CarFeatures',
          publishAs: 'features',
          fields: Object.fromEntries(
            selectedFeatureColumns.map((column) => [column, quoteIfNeeded(column)]),
          ),
        });
        expect(relations['CarFeatures__carId']?.flatten).toBe(flattened ? 'name' : undefined);
        expect(relations['CarFeatures__carId']?.searchable).toBe(
          flattened ? searchable : undefined,
        );

        const featureRow = Object.fromEntries(
          selectedFeatureColumns.map((column) => [
            column,
            column === 'name' ? 'ABS' : 'Anti-lock braking system',
          ]),
        );
        const mapped = mapRowToInventoryItem(
          { id: 'car-1', title: 'Car', price: 100, currency: 'SAR' },
          config.resources.inventory,
          new Map([['CarFeatures__carId', new Map([['car-1', [featureRow]]])]]),
        );
        expect(mapped.attributes['features']).toEqual(flattened ? ['ABS'] : [featureRow]);
      } finally {
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each([
    {
      main: 'Car',
      child: 'CarFeatures',
      target: 'features',
      column: undefined,
      selected: false,
      retained: false,
    },
    {
      main: 'Car',
      child: 'CarColor',
      target: 'color',
      column: 'colour',
      selected: true,
      retained: false,
    },
    {
      main: 'product',
      child: 'product_model',
      target: 'model',
      column: 'model',
      selected: true,
      retained: false,
    },
    {
      main: 'product',
      child: 'product_make',
      target: 'make',
      column: 'manufacturer',
      selected: true,
      retained: false,
    },
    {
      main: 'Car',
      child: 'CarColor',
      target: 'color',
      column: 'colour',
      selected: false,
      retained: false,
    },
    {
      main: 'Car',
      child: 'CarColor',
      target: 'color',
      column: 'custom_paint',
      selected: false,
      retained: true,
    },
  ])('reserves row keys for $child ($selected/$retained)', async (testCase) => {
    const { main, child, target, column, selected, retained } = testCase;
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve(main);
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency', 'description'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      if (message.startsWith('Public address for relative product links')) {
        return Promise.resolve('https://shop.example.com');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Select additional'))
        return Promise.resolve(selected ? [column!] : []);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Which filters should be available')) return Promise.resolve([]);
      if (message.startsWith(`Select columns from ${child}`)) return Promise.resolve(['name']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValue({
      db: db as never,
      result: {
        tables: [
          {
            name: main,
            kind: 'table',
            rowCount: 50,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              ...(column
                ? [{ name: column, type: 'text', nullable: true, isPrimaryKey: false }]
                : []),
            ],
          },
          {
            // One child table reached through two separate FKs (mirrors the
            // #26144 dual-FK-onto-one-table shape), so both relations derive
            // the same semantic published name from the same table name.
            name: child,
            kind: 'table',
            rowCount: 120,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: true, isPrimaryKey: false },
              { name: 'altCarId', type: 'uuid', nullable: true, isPrimaryKey: false },
              { name: 'name', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'CarFeatures_carId_fkey',
            fromTable: child,
            fromColumn: 'carId',
            toTable: main,
            toColumn: 'id',
          },
          {
            constraintName: 'CarFeatures_altCarId_fkey',
            fromTable: child,
            fromColumn: 'altCarId',
            toTable: main,
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const configPath = join(directory, 'connector.config.yml');
      const envPath = join(directory, '.env');
      if (retained) {
        // A custom mapping with no matching heuristic is retained on rerun.
        // Its key must also be reserved, including against a saved publishAs.
        const previous = loadExistingSetupConfig(configPath, envPath);
        previous.resources.inventory.attributes = { [target]: quoteIfNeeded(column!) };
        writeFileSync(configPath, yaml.dump(previous));
      }
      await runWizard();
      const inventory = loadExistingSetupConfig(configPath, envPath).resources.inventory;
      const relations = inventory.relations ?? {};
      const hasAttribute = selected || retained;
      expect(inventory.attributes?.[target]).toBe(
        hasAttribute ? quoteIfNeeded(column!) : undefined,
      );
      // Both FK keys survive, while each output name avoids every saved key.
      expect(Object.keys(relations)).toHaveLength(2);
      expect(relations[`${child}__carId`]?.publishAs).toBe(hasAttribute ? `${target}_2` : target);
      expect(relations[`${child}__altCarId`]?.publishAs).toBe(
        retained ? `${target}_2_2` : `${target}_${hasAttribute ? 3 : 2}`,
      );
      for (const rows of [[], [{ name: 'Red' }]]) {
        const item = mapRowToInventoryItem(
          {
            id: 'car-1',
            title: 'Car',
            price: 100,
            currency: 'SAR',
            ...(column ? { [column]: 'Original' } : {}),
          },
          inventory,
          new Map([[`${child}__carId`, new Map([['car-1', rows]])]]),
        );
        expect(item.attributes[target]).toEqual(
          hasAttribute ? 'Original' : rows.map((row) => row.name),
        );
        expect(item.attributes[hasAttribute ? `${target}_2` : target]).toEqual(
          rows.map((row) => row.name),
        );
      }
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('only offers the URL and detected type columns to "expose" for an images relation, not arbitrary other columns that reach nowhere on the mapped item (#27231)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();

    vi.clearAllMocks();

    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn(() => Promise.resolve({ rows: [] })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('Car');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from Image')) return Promise.resolve(['url']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'Car',
            kind: 'table',
            rowCount: 50,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            // `caption` is a real column on the table, but nothing on the
            // images relation-mapping path (`imageUrlField`, `filter`) ever
            // reads it — it should not be offered as something the operator
            // can "expose", since checking it would silently do nothing.
            name: 'Image',
            kind: 'table',
            rowCount: 500,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'caption', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'Image_carId_fkey',
            fromTable: 'Image',
            fromColumn: 'carId',
            toTable: 'Car',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select columns from Image to expose:',
          choices: [{ name: 'url', value: 'url', checked: true }],
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations?.['Image__carId']?.fields).toEqual({
        url: '"url"',
      });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // #28393: the relation-column picker must not offer bytea as a generic attribute.
  it('hides a bytea child column from the relation-column picker for a features/generic relation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();

    vi.clearAllMocks();

    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn(() => Promise.resolve({ rows: [] })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from ProductDocuments')) {
        return Promise.resolve(['label']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'ProductDocuments',
            kind: 'table',
            rowCount: 80,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'label', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'file', type: 'bytea', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'ProductDocuments_product_id_fkey',
            fromTable: 'ProductDocuments',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const call = promptMocks.checkbox.mock.calls.find(([arg]) =>
        (arg as { message: string }).message.startsWith('Select columns from ProductDocuments'),
      );
      expect(call).toBeDefined();
      const choices = (call?.[0] as { choices: Array<{ name: string; value: string }> }).choices;
      expect(choices.map((c) => c.value)).toContain('label');
      expect(choices.map((c) => c.value)).not.toContain('file');

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(
        config.resources.inventory.relations?.['ProductDocuments__product_id']?.fields,
      ).toEqual({ label: '"label"' });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });
  it('offers a child date column unticked, hides `_at` ones and flattens a selection (#43659)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn(() => Promise.resolve({ rows: [] })),
    });
    const column = (name: string, type: string, isPrimaryKey = false) => ({
      name,
      type,
      nullable: false,
      isPrimaryKey,
    });
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('tours');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      if (message.startsWith('Public DNS name'))
        return Promise.resolve('connector.merchant.example');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable'))
        return Promise.resolve(['title']);
      if (message.startsWith('Select columns from departures')) {
        return Promise.resolve(['value_date']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'tours',
            kind: 'table',
            rowCount: 4,
            columns: [
              column('id', 'uuid', true),
              column('title', 'text'),
              column('price', 'numeric'),
              column('currency', 'varchar'),
            ],
          },
          {
            name: 'departures',
            kind: 'table',
            rowCount: 8,
            columns: [
              column('id', 'uuid', true),
              column('tour_id', 'uuid'),
              column('value_date', 'date'),
              column('created_at', 'timestamp with time zone'),
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'departures_tour_id_fkey',
            fromTable: 'departures',
            fromColumn: 'tour_id',
            toTable: 'tours',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const call = promptMocks.checkbox.mock.calls.find(([arg]) =>
        (arg as { message: string }).message.startsWith('Select columns from departures'),
      );
      const choices = (call?.[0] as { choices: Array<{ value: string; checked: boolean }> })
        .choices;
      expect(choices.map((c) => [c.value, c.checked])).toEqual([['value_date', false]]);
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations?.['departures__tour_id']).toMatchObject({
        fields: { value_date: '"value_date"' },
        flatten: 'value_date',
      });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('skips a blob-only child relation instead of opening an empty checkbox', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.clearAllMocks();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('cars');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name'))
        return Promise.resolve('connector.merchant.example');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(message.startsWith('Which columns should be searchable') ? ['title'] : []),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'cars',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'images',
            kind: 'table',
            rowCount: 80,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'car_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'image', type: 'bytea', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'images_car_id_fkey',
            fromTable: 'images',
            fromColumn: 'car_id',
            toTable: 'cars',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });
    try {
      process.chdir(directory);
      await runWizard();
      expect(promptMocks.checkbox).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Select columns from images to expose:' }),
      );
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('no eligible columns'));
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations).toBeUndefined();
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('offers a text `image` child column as the images imageUrlField instead of skipping it as blob/binary (#32981)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.clearAllMocks();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('cars');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name'))
        return Promise.resolve('connector.merchant.example');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(
        message.startsWith('Which columns should be searchable')
          ? ['title']
          : message === 'Select columns from images to expose:'
            ? ['image']
            : [],
      ),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'cars',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'images',
            kind: 'table',
            rowCount: 80,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'car_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'image', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'images_car_id_fkey',
            fromTable: 'images',
            fromColumn: 'car_id',
            toTable: 'cars',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });
    try {
      process.chdir(directory);
      await runWizard();
      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select columns from images to expose:',
          choices: [expect.objectContaining({ name: 'image', checked: true })],
        }),
      );
      expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('no eligible columns'));
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(Object.values(config.resources.inventory.relations ?? {})).toEqual([
        expect.objectContaining({ table: 'images', imageUrlField: 'image' }),
      ]);
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('binds imageUrlField to the URL column, not an `image_type` discriminator listed before it (#33028)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.clearAllMocks();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn(() => Promise.resolve({ rows: [] })),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('cars');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name'))
        return Promise.resolve('connector.merchant.example');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(
        message.startsWith('Which columns should be searchable')
          ? ['title']
          : message === 'Select columns from images to expose:'
            ? ['image_type', 'image']
            : [],
      ),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'cars',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'images',
            kind: 'table',
            rowCount: 80,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'car_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'image_type', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'image', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'images_car_id_fkey',
            fromTable: 'images',
            fromColumn: 'car_id',
            toTable: 'cars',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });
    try {
      process.chdir(directory);
      await runWizard();
      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select columns from images to expose:',
          choices: [
            expect.objectContaining({ name: 'image_type', checked: true }),
            expect.objectContaining({ name: 'image', checked: true }),
          ],
        }),
      );
      expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('no eligible columns'));
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(Object.values(config.resources.inventory.relations ?? {})).toEqual([
        expect.objectContaining({ table: 'images', imageUrlField: 'image' }),
      ]);
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('lets the operator map an unconstrained child table when no foreign key points at the inventory view (#27935)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('available_products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      if (message.startsWith('Which table or view holds related rows')) {
        return Promise.resolve('product_images');
      }
      if (message.startsWith('Which column on product_images joins')) {
        return Promise.resolve('product_id');
      }
      if (message.startsWith('Which column on available_products does product_images.product_id')) {
        return Promise.resolve('id');
      }
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(
        !message.startsWith('Does this database require TLS') &&
          !message.startsWith('Add a related table or view that has no foreign key'),
      ),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from product_images')) return Promise.resolve(['url']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'available_products',
            kind: 'view',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'currencies',
            kind: 'table',
            rowCount: 2,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              { name: 'code', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'catalog_view',
            kind: 'view',
            rowCount: null,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(consoleLog).toHaveBeenCalledWith(EMPTY_RELATION_FK_HINT);
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which table or view holds related rows (for example photos)?',
          default: 'product_images',
          choices: [
            { name: 'None — continue without a related table', value: '\0none' },
            { name: 'catalog_view (view, row count unavailable)', value: 'catalog_view' },
            { name: 'product_images (table, 200 rows)', value: 'product_images' },
            { name: 'currencies (table, 2 rows)', value: 'currencies' },
          ],
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on product_images joins to available_products?',
          default: 'product_id',
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on available_products does product_images.product_id match?',
          default: 'id',
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations?.['product_images__product_id']).toMatchObject({
        table: 'product_images',
        foreignKey: '"product_id"',
        referenceKey: '"id"',
        imageUrlField: 'url',
      });
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('lets the operator map an unconstrained child table when no foreign key points at the inventory view and joins it to a non-id parent column (#32166)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('available_products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      if (message.startsWith('Which table or view holds related rows')) {
        return Promise.resolve('product_images');
      }
      if (message.startsWith('Which column on product_images joins')) {
        return Promise.resolve('sku');
      }
      if (message.startsWith('Which column on available_products does product_images.sku')) {
        return Promise.resolve('sku');
      }
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(
        !message.startsWith('Does this database require TLS') &&
          !message.startsWith('Add a related table or view that has no foreign key'),
      ),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from product_images')) return Promise.resolve(['url']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'available_products',
            kind: 'view',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(consoleLog).toHaveBeenCalledWith(EMPTY_RELATION_FK_HINT);
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which table or view holds related rows (for example photos)?',
          default: 'product_images',
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on product_images joins to available_products?',
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on available_products does product_images.sku match?',
          default: 'sku',
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations?.['product_images__sku']).toMatchObject({
        table: 'product_images',
        foreignKey: '"sku"',
        referenceKey: '"sku"',
        imageUrlField: 'url',
      });
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('offers an unconstrained extra table after FK-detected relation confirms (#27935)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('Car');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      if (message.startsWith('Which table or view holds related rows')) {
        return Promise.resolve('product_images');
      }
      if (message.startsWith('Which column on product_images joins')) {
        return Promise.resolve('car_id');
      }
      if (message.startsWith('Which column on Car does product_images.car_id')) {
        return Promise.resolve('id');
      }
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
      if (message.startsWith('Add a related table or view that has no foreign key')) {
        return Promise.resolve(true);
      }
      return Promise.resolve(true);
    });
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from')) return Promise.resolve(['url']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'Car',
            kind: 'table',
            rowCount: 50,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'Image',
            kind: 'table',
            rowCount: 500,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'car_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'Image_carId_fkey',
            fromTable: 'Image',
            fromColumn: 'carId',
            toTable: 'Car',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      const relations = config.resources.inventory.relations ?? {};
      expect(relations['Image__carId']).toMatchObject({
        table: 'Image',
        imageUrlField: 'url',
      });
      expect(relations['product_images__car_id']).toMatchObject({
        table: 'product_images',
        foreignKey: '"car_id"',
        referenceKey: '"id"',
        imageUrlField: 'url',
      });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('lets a fresh setup pick a photo table from another readable schema and writes that schema on the relation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn(async (sql: string) => {
        if (typeof sql === 'string' && sql.includes('pg_namespace')) {
          return { rows: [{ nspname: 'catalog' }, { nspname: 'media' }] };
        }
        return { rows: [] };
      }),
    });
    const productPhotos: IntrospectedTable = {
      name: 'product_photos',
      kind: 'table',
      rowCount: 80,
      columns: [
        { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
        { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
        { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
      ],
    };

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      if (message.startsWith('Which schema holds the related table')) {
        return Promise.resolve('media');
      }
      if (message.startsWith('Which table or view holds related rows')) {
        return Promise.resolve('product_photos');
      }
      if (message.startsWith('Which column on product_photos joins')) {
        return Promise.resolve('product_id');
      }
      if (message.startsWith('Which column on products does product_photos.product_id')) {
        return Promise.resolve('id');
      }
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('shop');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(
        !message.startsWith('Does this database require TLS') &&
          !message.startsWith('Add a related table or view that has no foreign key'),
      ),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from product_photos')) return Promise.resolve(['url']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });
    vi.mocked(introspectTables).mockImplementation(async (_db, schema) =>
      schema === 'media' ? [productPhotos] : [],
    );

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which schema holds the related table (for example photos)?',
          default: 'catalog',
          choices: [
            { name: 'catalog (inventory)', value: 'catalog' },
            { name: 'media', value: 'media' },
          ],
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which table or view holds related rows (for example photos)?',
          default: 'product_photos',
          choices: [
            { name: 'None — continue without a related table', value: '\0none' },
            { name: 'product_photos (table, 80 rows)', value: 'product_photos' },
          ],
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on product_photos joins to products?',
          default: 'product_id',
        }),
      );
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on products does product_photos.product_id match?',
          default: 'id',
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations?.['product_photos__product_id']).toMatchObject({
        schema: 'media',
        table: 'product_photos',
        foreignKey: '"product_id"',
        referenceKey: '"id"',
        imageUrlField: 'url',
      });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("samples image type values ordered by the relation table's primary key, so a type only on recently-inserted rows is still offered for the images filter (#27231)", async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    // Knex would parse this child table name as an alias of `car.image` (#40410).
    const imageTable = 'car.image as of';

    vi.clearAllMocks();

    // A real, unordered `LIMIT` scan over a large Image table reads rows in
    // physical heap order and would only ever see the catalogue's dominant
    // value, 'gallery'. 'featured' only appears on a handful of recently
    // inserted rows — first visible once the scan is ordered by the relation
    // table's own primary key (its best-effort recency proxy), nowhere near
    // the front of heap order otherwise. This stub returns 'featured' only
    // when the query text carries that ORDER BY, mirroring the #25985 status
    // sampling regression test for the same heap-order-skew failure mode.
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn((sql: string) => {
        const isOrderedByPrimaryKey = /ORDER BY "id" DESC LIMIT/.test(sql);
        const values = isOrderedByPrimaryKey ? ['featured', 'gallery'] : ['gallery'];
        return Promise.resolve({ rows: values.map((value) => ({ value })) });
      }),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('Car');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith(`Select columns from ${imageTable}`))
        return Promise.resolve(['url', 'type']);
      if (message.startsWith(`Which "type" values on ${imageTable}`)) {
        return Promise.resolve(['gallery', 'featured']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'Car',
            kind: 'table',
            rowCount: 50,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: imageTable,
            kind: 'table',
            rowCount: 500,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'type', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'Image_carId_fkey',
            fromTable: imageTable,
            fromColumn: 'carId',
            toTable: 'Car',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(db.raw).toHaveBeenCalledWith(
        expect.stringContaining(`FROM "merchant_data"."${imageTable}" ORDER BY "id" DESC`),
        expect.anything(),
      );
      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(`Which "type" values on ${imageTable}`),
          choices: expect.arrayContaining([expect.objectContaining({ value: 'featured' })]),
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.relations?.[`${imageTable}__carId`]?.filter).toBe(
        `"type" = 'gallery' OR "type" = 'featured'`,
      );
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('truncates the image type-value prompt to IMAGE_TYPE_VALUE_PROMPT_LIMIT choices and warns instead of showing an unbounded checkbox (#27231)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.clearAllMocks();
    consoleLog.mockClear();

    // 26 distinct values: one more than IMAGE_TYPE_VALUE_PROMPT_LIMIT (25).
    const distinctTypeValues = Array.from(
      { length: 26 },
      (_, i) => `t${String(i).padStart(2, '0')}`,
    );
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn(() => Promise.resolve({ rows: distinctTypeValues.map((value) => ({ value })) })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('Car');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      if (message.startsWith('Select columns from Image')) return Promise.resolve(['url', 'type']);
      if (message.startsWith('Which "type" values on Image')) return Promise.resolve([]);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'Car',
            kind: 'table',
            rowCount: 50,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
          {
            name: 'Image',
            kind: 'table',
            rowCount: 5000,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'carId', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'type', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'Image_carId_fkey',
            fromTable: 'Image',
            fromColumn: 'carId',
            toTable: 'Car',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const call = promptMocks.checkbox.mock.calls.find(([arg]) =>
        (arg as { message: string }).message.startsWith('Which "type" values on Image'),
      );
      const choices = call?.[0].choices as Array<{ value: string }>;
      expect(choices).toHaveLength(26);
      expect(choices).toContainEqual(expect.objectContaining({ value: '\0all-image-types' }));
      expect(choices.map((c) => c.value)).not.toContain('t25');
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('more than 25 distinct values'),
      );
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('starts from defaults instead of crashing when the existing config references an env var .env no longer provides (#25603)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    vi.clearAllMocks();
    // A previous run wrote the yml but .env was lost (or never fully written), so
    // the password interpolation has nothing to resolve against.
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'database:',
        '  type: postgres',
        '  host: database.example.com',
        '  port: 5432',
        '  database: catalog',
        '  user: reader',
        '  password: ${DB_PASSWORD}',
        '  ssl: false',
        '',
      ].join('\n'),
    );

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      'description',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    // The initial "existing configuration found" prompt only appears because the
    // stale yml is still on disk; everything else behaves like a fresh setup.
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title', 'description']);
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);

      // The previous behaviour was an uncaught throw ("Environment variable
      // \"DB_PASSWORD\" is not set") before the wizard ever showed a prompt.
      await expect(runWizard()).resolves.toBeUndefined();

      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('Could not read'));
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('Starting from defaults'));
      // Downstream prompts got no existing-password default, so the wizard fell
      // through to asking for one, and a fresh, loadable pair was written.
      expect(promptMocks.password).toHaveBeenCalled();
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.database.host).toBe('database.example.com');
      expect(config.database.password).toBe('p@ss#word');
      expect(config.resources.inventory.fields.price).toBe('"price"');
    } finally {
      consoleWarn.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  /**
   * Rerun against a saved config whose .env still holds DB_PASSWORD, answering
   * the connection prompts with `answers`. `connect` stands in for
   * introspectDatabase, answering `connectCalls` attempts. Pass
   * `reachesMapping: false` when the run is expected to throw at the connection
   * step, so no once-values are left queued for prompts that never run.
   */
  async function rerunWithSavedConfig(
    answers: { host: string; port: string; database: string; user: string },
    connect: (options: { password: string }) => Promise<unknown>,
    { reachesMapping = true, connectCalls = 1 } = {},
  ): Promise<{ directory: string }> {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'auth:',
        '  apiKeys:',
        '    - key: ${CONNECTOR_API_KEY}',
        '      label: kasbly-production',
        'database:',
        '  type: postgres',
        '  host: database.example.com',
        '  port: 5432',
        '  database: catalog',
        '  user: reader',
        '  password: ${DB_PASSWORD}',
        '  ssl: false',
        'resources:',
        '  inventory:',
        '    schema: merchant_data',
        '    table: products',
        '    idColumn: id',
        '    fields:',
        '      title: title',
        '      price: price',
        '      currency: currency',
        '      description: description',
        '    searchableColumns: [title, description]',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(directory, '.env'),
      'DB_PASSWORD=old-secret\nCONNECTOR_API_KEY=kc_existing\n',
    );

    const selectAnswers = ['postgres'];
    const inputAnswers = [
      answers.host,
      answers.port,
      answers.database,
      answers.user,
      'merchant_data',
    ];
    if (reachesMapping) {
      selectAnswers.push(
        'products',
        'id',
        '\0unmapped',
        'title',
        'price',
        'currency',
        '\0unmapped',
        '\0unmapped',
        'description',
        '\0unmapped',
        '\0unmapped',
        'bundled',
      );
      inputAnswers.push('connector.merchant.example');
    }
    for (const answer of selectAnswers) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    for (const answer of inputAnswers) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title', 'description']);
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve([]);
    });
    for (let attempt = 0; attempt < connectCalls; attempt++) {
      vi.mocked(introspectDatabase).mockImplementationOnce(connect as never);
    }

    try {
      process.chdir(directory);
      await runWizard();
    } catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    } finally {
      process.chdir(previousDirectory);
    }
    return { directory };
  }

  function connectedDatabase() {
    return {
      db: Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
      }),
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table' as const,
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    };
  }

  function passwordRejected() {
    return Object.assign(new Error('password authentication failed for user "reader"'), {
      code: '28P01',
    });
  }

  const sameTarget = {
    host: 'database.example.com',
    port: '5432',
    database: 'catalog',
    user: 'reader',
  };

  it('asks for the database password again when a rerun changes the username, instead of sending the saved one', async () => {
    promptMocks.password.mockResolvedValueOnce('new-secret');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const connect = vi.fn(() => Promise.resolve(connectedDatabase()));
    let directory = '';
    try {
      ({ directory } = await rerunWithSavedConfig({ ...sameTarget, user: 'reader_v2' }, connect));

      expect(promptMocks.password).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'reader_v2', password: 'new-secret' }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.database.user).toBe('reader_v2');
      expect(config.database.password).toBe('new-secret');
    } finally {
      consoleLog.mockRestore();
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the saved database password when a rerun leaves host, port, database and user unchanged', async () => {
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const connect = vi.fn(() => Promise.resolve(connectedDatabase()));
    let directory = '';
    try {
      ({ directory } = await rerunWithSavedConfig(sameTarget, connect));

      expect(promptMocks.password).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledWith(
        expect.objectContaining({ user: 'reader', password: 'old-secret' }),
      );
    } finally {
      consoleLog.mockRestore();
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });

  it('re-prompts once for the password when the saved one is rejected with 28P01', async () => {
    promptMocks.password.mockResolvedValueOnce('rotated-secret');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const connect = vi.fn((options: { password: string }) =>
      options.password === 'old-secret'
        ? Promise.reject(passwordRejected())
        : Promise.resolve(connectedDatabase()),
    );
    let directory = '';
    try {
      ({ directory } = await rerunWithSavedConfig(sameTarget, connect, { connectCalls: 2 }));

      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('rejected the password'));
      expect(promptMocks.password).toHaveBeenCalledTimes(1);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(connect).toHaveBeenLastCalledWith(
        expect.objectContaining({ password: 'rotated-secret' }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.database.password).toBe('rotated-secret');
    } finally {
      consoleLog.mockRestore();
      consoleWarn.mockRestore();
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });

  it('gives up after a second 28P01 instead of prompting in a loop', async () => {
    promptMocks.password.mockResolvedValueOnce('still-wrong');
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const connect = vi.fn(() => Promise.reject(passwordRejected()));
    try {
      await expect(
        rerunWithSavedConfig(sameTarget, connect, { reachesMapping: false, connectCalls: 2 }),
      ).rejects.toThrow(/password authentication failed/);
      expect(connect).toHaveBeenCalledTimes(2);
      expect(promptMocks.password).toHaveBeenCalledTimes(1);
    } finally {
      consoleLog.mockRestore();
      consoleWarn.mockRestore();
    }
  });

  it('restores a numeric published filter while adding SKU search and stock defaults (#31602, #33273)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    vi.clearAllMocks();
    // A config written before the wizard suggested identifier search or an
    // in-stock filter: no sku in searchableColumns, no qty predicate.
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'auth:',
        '  apiKeys:',
        '    - key: key',
        '      label: test',
        'database:',
        '  type: postgres',
        '  host: database.example.com',
        '  port: 5432',
        '  database: catalog',
        '  user: reader',
        '  password: secret',
        '  ssl: false',
        'resources:',
        '  inventory:',
        '    table: products',
        '    idColumn: id',
        '    fields:',
        '      title: title',
        '      price: price',
        '      currency: currency',
        '    searchableColumns:',
        '      - \'"title"\'',
        '    baseFilter: \'"is_active" <> 0 AND "deletedAt" IS NULL\'',
        '',
      ].join('\n'),
    );

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      'description',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'public',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    // Accept every prompt's default, as an operator pressing Enter would.
    promptMocks.confirm.mockImplementation(({ message, default: answer }) =>
      Promise.resolve(message.startsWith('Existing connector configuration') || (answer ?? false)),
    );
    promptMocks.checkbox.mockImplementation(({ message, choices }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(
          choices
            .filter((choice: { checked: boolean }) => choice.checked)
            .map((choice: { value: string }) => choice.value),
        );
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'is_active', type: 'smallint', nullable: false, isPrimaryKey: false },
              { name: 'qty', type: 'integer', nullable: false, isPrimaryKey: false },
              { name: 'deletedAt', type: 'timestamp', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which columns should be searchable? (full-text search)',
          choices: expect.arrayContaining([
            expect.objectContaining({ value: 'sku', checked: true }),
            expect.objectContaining({ value: 'title', checked: true }),
            expect.objectContaining({ value: 'description', checked: false }),
          ]),
        }),
      );
      expect(promptMocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Only expose in-stock items? (detected column: qty)',
          default: true,
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.searchableColumns).toContain('"sku"');
      expect(config.resources.inventory.baseFilter).toContain('"qty" > 0');
      expect(promptMocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Only expose published items? (detected column: is_active)',
          default: true,
        }),
      );
      expect(config.resources.inventory.baseFilter).toContain('"is_active" <> 0');
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps a bare title search column when a rerun accepts Search Configuration defaults', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    vi.clearAllMocks();
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'auth:',
        '  apiKeys:',
        '    - key: key',
        '      label: test',
        'database:',
        '  type: postgres',
        '  host: database.example.com',
        '  port: 5432',
        '  database: catalog',
        '  user: reader',
        '  password: secret',
        '  ssl: false',
        'resources:',
        '  inventory:',
        '    schema: merchant_data',
        '    table: products',
        '    idColumn: id',
        '    fields:',
        '      title: title',
        '      price: price',
        '      currency: currency',
        '      description: description',
        '    searchableColumns: [title, description]',
        '',
      ].join('\n'),
    );

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      'description',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.confirm.mockImplementation(({ message, default: answer }) =>
      Promise.resolve(message.startsWith('Existing connector configuration') || (answer ?? false)),
    );
    promptMocks.checkbox.mockImplementation(({ message, choices }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(
          choices
            .filter((choice: { checked: boolean }) => choice.checked)
            .map((choice: { value: string }) => choice.value),
        );
      }
      if (message.startsWith('Which filters should be available')) {
        return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'notes', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which columns should be searchable? (full-text search)',
          choices: expect.arrayContaining([
            expect.objectContaining({ value: 'title', checked: true }),
            expect.objectContaining({ value: 'description', checked: true }),
            expect.objectContaining({ value: 'notes', checked: false }),
          ]),
        }),
      );
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.searchableColumns).toEqual(
        expect.arrayContaining(['"title"', '"description"']),
      );
      const query = buildQuery({ search: 'lamp' }, config.resources.inventory);
      expect(query.ignoredFilters).not.toContain('search');
      expect(query.conditions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ column: '"title"', operator: 'ILIKE', value: 'lamp' }),
        ]),
      );
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  describe('hand-written inventory configuration on a rerun', () => {
    const rerunWithBaseFilter = async (
      baseFilter: string,
      extraColumns: Array<{ name: string; type: string; isEnum?: boolean }>,
      confirmAnswer: (message: string, fallback: boolean) => boolean = (_message, fallback) =>
        fallback,
      options: {
        configTable?: string;
        extraYaml?: string[];
        relatedTables?: Awaited<ReturnType<typeof introspectDatabase>>['result']['tables'];
        foreignKeys?: Awaited<ReturnType<typeof introspectDatabase>>['result']['foreignKeys'];
        imageTypes?: string[];
        extraSchemaTables?: Record<string, IntrospectedTable[] | 'inaccessible'>;
        acceptSearchAndFilterDefaults?: boolean;
      } = {},
    ) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const db = Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        raw: vi.fn().mockResolvedValue({ rows: [{ value: 'gallery' }, { value: 'thumbnail' }] }),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
      });
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      vi.clearAllMocks();
      writeFileSync(
        join(directory, 'connector.config.yml'),
        [
          'version: 1',
          'auth:',
          '  apiKeys:',
          '    - key: key',
          '      label: test',
          'database:',
          '  type: postgres',
          '  host: database.example.com',
          '  port: 5432',
          '  database: catalog',
          '  user: reader',
          '  password: secret',
          '  ssl: false',
          'resources:',
          '  inventory:',
          `    table: ${options.configTable ?? 'products'}`,
          '    idColumn: id',
          '    fields:',
          '      title: title',
          '      price: price',
          '      currency: currency',
          ...(baseFilter ? [`    baseFilter: ${JSON.stringify(baseFilter)}`] : []),
          ...(options.extraYaml ?? []),
          '',
        ].join('\n'),
      );

      promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
      for (const answer of [
        'title',
        'price',
        'currency',
        '\0unmapped',
        '\0unmapped',
        'description',
        '\0unmapped',
      ]) {
        promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
      }
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
      promptMocks.select.mockImplementation(({ message, default: answer, choices }) =>
        Promise.resolve(
          message.startsWith('Which reverse proxy') ? 'bundled' : (answer ?? choices[0]?.value),
        ),
      );
      for (const answer of [
        'database.example.com',
        '5432',
        'catalog',
        'reader',
        'public',
        'connector.merchant.example',
      ]) {
        promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
      }
      // Accept every prompt's default, as an operator pressing Enter would.
      promptMocks.confirm.mockImplementation(({ message, default: answer }) =>
        Promise.resolve(
          message.startsWith('Existing connector configuration') ||
            confirmAnswer(message, answer ?? false),
        ),
      );
      promptMocks.checkbox.mockImplementation(({ message, choices }) => {
        if (message.startsWith('Which \"type\"') && options.imageTypes) {
          return Promise.resolve(options.imageTypes);
        }
        if (
          options.acceptSearchAndFilterDefaults &&
          message.startsWith('Which columns should be searchable')
        ) {
          return Promise.resolve(
            choices
              .filter((choice: { checked?: boolean }) => choice.checked)
              .map((choice: { value: string }) => choice.value),
          );
        }
        if (message.startsWith('Which filters should be available')) {
          if (options.acceptSearchAndFilterDefaults) {
            return Promise.resolve(
              choices
                .filter((choice: { checked?: boolean }) => choice.checked)
                .map((choice: { value: string }) => choice.value),
            );
          }
          return Promise.resolve(['minPrice', 'maxPrice', 'currency']);
        }
        if (message.startsWith('Select columns from') || message.startsWith('Which "')) {
          return Promise.resolve(
            choices
              .filter((choice: { checked?: boolean }) => choice.checked)
              .map((choice: { value: string }) => choice.value),
          );
        }
        return Promise.resolve([]);
      });
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: {
          tables: [
            {
              name: 'products',
              kind: 'table',
              rowCount: 100,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
                { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
                ...extraColumns.map((column) => ({
                  ...column,
                  nullable: false,
                  isPrimaryKey: false,
                })),
              ],
            },
            ...(options.relatedTables ?? []),
          ],
          foreignKeys: options.foreignKeys ?? [],
        },
        retriedWithTls: false,
      });
      vi.mocked(introspectTables).mockImplementation(async (_db, schema) => {
        const tables = options.extraSchemaTables?.[schema];
        if (tables === 'inaccessible') {
          throw new Error(`permission denied for schema ${schema}`);
        }
        return tables ?? [];
      });

      try {
        process.chdir(directory);
        await runWizard();
        const config = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        );
        return {
          baseFilter: config.resources.inventory.baseFilter,
          attributes: config.resources.inventory.attributes,
          filterableColumns: config.resources.inventory.filterableColumns,
          searchableColumns: config.resources.inventory.searchableColumns,
          relations: config.resources.inventory.relations,
          logs: consoleLog.mock.calls.map((call) => String(call[0])),
        };
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    };

    it('keeps a hand-added clause next to the detected published clause', async () => {
      const { baseFilter, logs } = await rerunWithBaseFilter(
        'published = true AND "store_id" = 42',
        [{ name: 'published', type: 'boolean' }],
      );

      expect(baseFilter).toContain('"store_id" = 42');
      expect(baseFilter).toBe('"published" = true AND ("store_id" = 42)');
      expect(logs.join('\n')).toContain('Row filter (baseFilter) changed');
    });

    it('keeps the published and soft-delete filters declined when Enter is pressed on a rerun', async () => {
      // Declined once, so there is no saved baseFilter; the prompts must still
      // default to the saved answer (No), not back to Yes.
      const { baseFilter } = await rerunWithBaseFilter('', [
        { name: 'is_published', type: 'boolean' },
        { name: 'deleted_at', type: 'timestamp' },
      ]);

      expect(promptMocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Only expose published items?'),
          default: false,
        }),
      );
      expect(promptMocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Exclude soft-deleted items?'),
          default: false,
        }),
      );
      expect(baseFilter).toBeUndefined();
    });

    const backorderColumns = [
      { name: 'stock', type: 'integer' },
      { name: 'backorder', type: 'boolean' },
      { name: 'published', type: 'boolean' },
      { name: 'preorder', type: 'boolean' },
      { name: 'deleted_at', type: 'timestamp' },
    ];

    it.each([
      [
        '("stock" > 0 OR "backorder" = true) AND "published" = true',
        '"published" = true AND ("stock" > 0 OR "backorder" = true)',
      ],
      ['"stock" > 0 OR "backorder" = true', '("stock" > 0 OR "backorder" = true)'],
      [
        'published = true AND (stock > 0 OR backorder = true)',
        '"published" = true AND (stock > 0 OR backorder = true)',
      ],
      [
        '"published" = true OR "preorder" = true',
        '"stock" > 0 AND ("published" = true OR "preorder" = true)',
      ],
      [
        '"deleted_at" IS NULL OR "preorder" = true',
        '"stock" > 0 AND ("deleted_at" IS NULL OR "preorder" = true)',
      ],
    ])('does not narrow an OR filter when Enter is pressed on a rerun: %s', async (saved, kept) => {
      const { baseFilter } = await rerunWithBaseFilter(saved, backorderColumns);

      expect(baseFilter).toBe(kept);
    });

    it('keeps the in-stock default for a new table when the old filter used stock inside an OR', async () => {
      const { baseFilter } = await rerunWithBaseFilter(
        '"stock" > 0 OR "backorder" = true',
        backorderColumns,
        undefined,
        { configTable: 'old_products' },
      );

      expect(baseFilter).toBe('"published" = true AND "stock" > 0 AND "deleted_at" IS NULL');
    });

    describe('enum search columns (#45754)', () => {
      const enumColumns = [
        { name: 'category', type: 'USER-DEFINED', isEnum: true },
        { name: 'mood', type: 'USER-DEFINED', isEnum: true },
        { name: 'location', type: 'USER-DEFINED' },
      ];
      const searchChoices = () =>
        promptMocks.checkbox.mock.calls.find(([prompt]) =>
          prompt.message.startsWith('Which columns should be searchable'),
        )?.[0].choices;

      it('offers them and preselects a category on a first run', async () => {
        const { searchableColumns } = await rerunWithBaseFilter('', enumColumns, undefined, {
          configTable: 'old_products',
          acceptSearchAndFilterDefaults: true,
        });

        expect(searchChoices()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ value: 'category', checked: true }),
            expect.objectContaining({ value: 'mood', checked: false }),
          ]),
        );
        expect(searchChoices()).not.toContainEqual(expect.objectContaining({ value: 'location' }));
        expect(searchableColumns).toContain('"category"');
      });

      it('keeps a saved enum column on a rerun', async () => {
        const { searchableColumns } = await rerunWithBaseFilter('', enumColumns, undefined, {
          extraYaml: ['    searchableColumns:', '      - mood'],
          acceptSearchAndFilterDefaults: true,
        });

        expect(searchableColumns).toEqual(['"mood"']);
      });
    });

    describe('safety defaults when the rerun picks another table (#43245)', () => {
      const catalogColumns = [
        { name: 'is_active', type: 'boolean' },
        { name: 'deleted_at', type: 'timestamp' },
        { name: 'category', type: 'text' },
        { name: 'sku', type: 'text' },
      ];
      // What the previous table's setup saved: no published or soft-delete
      // clause, one search column and one filter.
      const previousTableYaml = [
        '    searchableColumns:',
        '      - sku',
        '    filterableColumns:',
        '      minPrice: { column: price, type: gte }',
      ];

      it('uses the first-run defaults for a table that differs from the saved one', async () => {
        const { baseFilter, searchableColumns, filterableColumns } = await rerunWithBaseFilter(
          '"stock" > 0',
          catalogColumns,
          undefined,
          {
            configTable: 'vehicles',
            extraYaml: previousTableYaml,
            acceptSearchAndFilterDefaults: true,
          },
        );

        expect(baseFilter).toBe('"is_active" = true AND "deleted_at" IS NULL');
        expect(searchableColumns).toEqual(
          expect.arrayContaining(['"title"', '"description"', '"category"', '"sku"']),
        );
        // The saved list held only minPrice; the new table starts with every filter on.
        expect(Object.keys(filterableColumns ?? {})).toEqual(
          expect.arrayContaining(['minPrice', 'maxPrice', 'currency']),
        );
      });

      it('keeps the saved answers, including a deliberate No, on the same table', async () => {
        const { baseFilter, searchableColumns, filterableColumns } = await rerunWithBaseFilter(
          '',
          catalogColumns,
          undefined,
          { extraYaml: previousTableYaml, acceptSearchAndFilterDefaults: true },
        );

        expect(baseFilter).toBeUndefined();
        expect(searchableColumns).toEqual(['"sku"']);
        expect(filterableColumns).toEqual({ minPrice: { column: '"price"', type: 'gte' } });
      });
    });

    describe('flag and published_at columns (#45528)', () => {
      const saleColumns = [
        { name: 'is_deleted', type: 'boolean' },
        { name: 'archived', type: 'smallint' },
        { name: 'enabled', type: 'boolean' },
        { name: 'published_at', type: 'timestamp with time zone' },
      ];
      const clauses =
        '"enabled" = true AND "published_at" <= now() AND "is_deleted" IS NOT TRUE ' +
        'AND COALESCE("archived", 0) = 0';

      it('asks about each one and accepting the defaults saves every clause', async () => {
        // A table the saved config does not name takes the first-run defaults.
        const { baseFilter } = await rerunWithBaseFilter('', saleColumns, undefined, {
          configTable: 'old_products',
        });

        expect(baseFilter).toBe(clauses);
      });

      it('keeps its own saved clauses, and a No, on a rerun', async () => {
        const saved = clauses.replace('"published_at" <= now() AND ', '');

        const { baseFilter, logs } = await rerunWithBaseFilter(saved, saleColumns);

        expect(baseFilter).toBe(saved);
        expect(logs.join('\n')).not.toContain('Row filter (baseFilter) changed');
        expect(promptMocks.confirm).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('published on or before now'),
            default: false,
          }),
        );
      });
    });

    it('keeps the hand-written filter on a table with no published, stock or soft-delete column', async () => {
      const { baseFilter } = await rerunWithBaseFilter(
        'visibility = \'public\' AND "isTest" = false',
        [],
      );

      expect(baseFilter).toBe('(visibility = \'public\') AND ("isTest" = false)');
    });

    it('wraps an OR clause so it cannot widen the filter, and stays stable on another rerun', async () => {
      const { baseFilter } = await rerunWithBaseFilter(
        "(visibility = 'public' OR visibility = 'shared') AND \"store_id\" = 42",
        [],
      );

      expect(baseFilter).toBe(
        "(visibility = 'public' OR visibility = 'shared') AND (\"store_id\" = 42)",
      );
      const again = await rerunWithBaseFilter(baseFilter!, []);
      expect(again.baseFilter).toBe(baseFilter);
      expect(again.logs.join('\n')).not.toContain('Row filter (baseFilter) changed');
    });

    describe('stock held in its own table (#45529)', () => {
      const rows =
        'SELECT 1 FROM "public"."inventories" AS stock_row ' +
        'WHERE stock_row."product_id" = "products"."id"';
      const inStock = `EXISTS (${rows} AND stock_row."quantity" > 0)`;
      const keepUntracked = `(${inStock} OR NOT EXISTS (${rows}))`;
      const question = 'Only expose items in stock? (inventories.quantity)';
      const rerun = (baseFilter: string) =>
        rerunWithBaseFilter(baseFilter, [], undefined, {
          relatedTables: [
            {
              name: 'inventories',
              kind: 'table',
              rowCount: 2,
              columns: [
                { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
                { name: 'quantity', type: 'integer', nullable: false, isPrimaryKey: false },
              ],
            },
          ],
          foreignKeys: [
            {
              constraintName: 'inventories_product',
              fromTable: 'inventories',
              fromColumn: 'product_id',
              toTable: 'products',
              toColumn: 'id',
            },
          ],
        });
      const askedDefault = () =>
        promptMocks.select.mock.calls.find(([prompt]) => prompt.message === question)?.[0].default;

      it.each([
        ['no filter yet', '', 'in-stock', inStock],
        ['the saved in-stock clause', inStock, 'in-stock', inStock],
        ['the saved keep-untracked clause', keepUntracked, 'keep-untracked', keepUntracked],
        [
          'a hand-written rule about the stock table',
          'id IN (SELECT product_id FROM inventories WHERE quantity > 5)',
          'all',
          '(id IN (SELECT product_id FROM inventories WHERE quantity > 5))',
        ],
      ])('asks with %s', async (_case, saved, answer, expected) => {
        const { baseFilter } = await rerun(saved);

        expect(askedDefault()).toBe(answer);
        expect(baseFilter).toBe(expected);
      });

      it('keeps the saved clause beside a hand-written one without repeating it', async () => {
        const saved = `${keepUntracked} AND ("store_id" = 42)`;
        const { baseFilter, logs } = await rerun(saved);

        expect(baseFilter).toBe(saved);
        expect(logs.join('\n')).not.toContain('Row filter (baseFilter) changed');
      });
    });

    it('still lets the operator remove a wizard-owned clause with an explicit No', async () => {
      const { baseFilter } = await rerunWithBaseFilter(
        'published = true AND "store_id" = 42',
        [{ name: 'published', type: 'boolean' }],
        (message, fallback) => (message.startsWith('Only expose published') ? false : fallback),
      );

      expect(baseFilter).toBe('("store_id" = 42)');
    });

    it('keeps a mixed top-level OR/AND filter intact so both catalog listings still match after a rerun', async () => {
      // PostgreSQL binds AND tighter than OR, so this matches an ineligible
      // showroom row and an eligible online row. Splitting at the top-level
      // AND and wrapping each fragment regroups it as
      // `(channel = 'showroom' OR channel = 'online') AND (eligible)`, which
      // hides the showroom listing.
      const saved = "channel = 'showroom' OR channel = 'online' AND eligible";
      const catalog = [
        { id: 'showroom-1', channel: 'showroom', eligible: false },
        { id: 'online-1', channel: 'online', eligible: true },
      ];
      const matchesPostgresAndOr = (row: (typeof catalog)[number], filter: string): boolean => {
        const showroom = row.channel === 'showroom';
        const online = row.channel === 'online';
        if (filter.includes("(channel = 'showroom' OR channel = 'online') AND (eligible)")) {
          return (showroom || online) && row.eligible;
        }
        return showroom || (online && row.eligible);
      };

      const { baseFilter } = await rerunWithBaseFilter(saved, [
        { name: 'channel', type: 'text' },
        { name: 'eligible', type: 'boolean' },
      ]);

      expect(promptMocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `Keep your existing custom filter \`${saved}\`?`,
          default: true,
        }),
      );
      expect(baseFilter).toBe(`(${saved})`);
      expect(
        catalog.filter((row) => matchesPostgresAndOr(row, baseFilter!)).map((row) => row.id),
      ).toEqual(['showroom-1', 'online-1']);
    });

    it('asks before keeping a filter it cannot split safely, defaulting to Yes', async () => {
      const unsplittable = "visibility = 'public' -- hide drafts\n AND store_id = 42";
      const kept = await rerunWithBaseFilter(unsplittable, []);

      expect(promptMocks.confirm).toHaveBeenCalledWith(
        expect.objectContaining({
          message: `Keep your existing custom filter \`${unsplittable}\`?`,
          default: true,
        }),
      );
      expect(kept.baseFilter).toContain('store_id = 42');

      const dropped = await rerunWithBaseFilter(unsplittable, [], (message, fallback) =>
        message.startsWith('Keep your existing custom filter') ? false : fallback,
      );
      expect(dropped.baseFilter).toBeUndefined();
    });

    describe('saved relations on a rerun', () => {
      const savedRelations: Record<string, RelationConfig> = {
        manual: {
          table: 'details_view',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { detail: 'name' },
          publishAs: 'details',
          filter: 'is_public = true',
          orderBy: { column: 'name', direction: 'desc' },
        },
        features: {
          table: 'product_features',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { name: 'name' },
          flatten: 'name',
          publishAs: 'features',
          filter: 'is_public = true',
          orderBy: { column: 'name', direction: 'desc' },
        },
        photos: {
          table: 'product_images',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
          filter: '"type" = \'gallery\' AND is_public = true',
          orderBy: { column: 'position', direction: 'desc' },
        },
      };
      const relatedTables = Object.values(savedRelations).map((relation) => ({
        name: relation.table,
        kind: 'table' as const,
        rowCount: 10,
        columns: (relation.imageUrlField
          ? ['product_id', 'url', 'type', 'position', 'is_public']
          : ['product_id', 'name', 'is_public']
        ).map((name) => ({
          name,
          type: name === 'position' ? 'integer' : 'text',
          nullable: false,
          isPrimaryKey: false,
        })),
      }));
      const foreignKeys = ['product_features', 'product_images'].map((fromTable) => ({
        constraintName: `${fromTable}_fk`,
        fromTable,
        fromColumn: 'product_id',
        toTable: 'products',
        toColumn: 'id',
      }));
      const relationYaml = (relations = savedRelations) =>
        yaml
          .dump({ relations })
          .trimEnd()
          .split('\n')
          .map((line) => `    ${line}`);

      it('keeps an unprompted manual relation and custom relation filters and ordering when accepting defaults', async () => {
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml(),
          relatedTables,
          foreignKeys,
        });
        expect(relations?.manual).toEqual(savedRelations.manual);
        expect(relations?.features).toMatchObject({
          filter: 'is_public = true',
          orderBy: { column: 'name', direction: 'desc' },
        });
        expect(relations?.photos).toMatchObject({
          filter: savedRelations.photos!.filter,
          orderBy: savedRelations.photos!.orderBy,
        });
        expect(promptMocks.checkbox).not.toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('values on product_images'),
          }),
        );
      });

      const savedRelationRerun = (
        table: string,
        columns: string[],
        relation: RelationConfig,
        foreignKey = true,
      ) =>
        rerunWithBaseFilter(
          '',
          [],
          (message, fallback) => message.startsWith('Add relation:') || fallback,
          {
            extraYaml: relationYaml({ saved: relation }),
            relatedTables: [
              {
                name: table,
                kind: 'table',
                rowCount: 10,
                columns: columns.map((name) => ({
                  name,
                  type: 'text',
                  nullable: false,
                  isPrimaryKey: false,
                })),
              },
            ],
            foreignKeys: foreignKey
              ? [
                  {
                    constraintName: `${table}_fk`,
                    fromTable: table,
                    fromColumn: 'product_id',
                    toTable: 'products',
                    toColumn: 'id',
                  },
                ]
              : [],
          },
        );

      it.each(['path', 'file_path'])(
        'keeps a saved photo relation whose column is %s',
        async (column) => {
          const saved: RelationConfig = {
            table: 'product_images',
            foreignKey: 'product_id',
            referenceKey: 'id',
            fields: { url: column },
            imageUrlField: 'url',
          };
          const { relations } = await savedRelationRerun(
            'product_images',
            ['product_id', column, 'url_thumb'],
            saved,
          );
          expect(relations?.saved).toMatchObject({ fields: { url: column }, imageUrlField: 'url' });
          expect(relations?.saved?.fields).toEqual({ url: column });
          expect(relations?.saved).not.toHaveProperty('publishAs');
        },
      );

      it('keeps a saved flatten alias that points at another column', async () => {
        const { relations } = await savedRelationRerun(
          'product_features',
          ['product_id', 'name', 'description'],
          {
            table: 'product_features',
            foreignKey: 'product_id',
            referenceKey: 'id',
            fields: { text: 'description' },
            flatten: 'text',
            publishAs: 'features',
          },
        );
        expect(relations?.saved?.fields).toEqual({ text: 'description' });
        expect(relations?.saved).toMatchObject({ flatten: 'text', publishAs: 'features' });
      });

      it('keeps a saved relation with no image or flatten field as it was', async () => {
        const saved: RelationConfig = {
          table: 'product_documents',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { label: 'title', link: 'url' },
          publishAs: 'documents',
        };
        const { relations } = await savedRelationRerun(
          'product_documents',
          ['product_id', 'title', 'url'],
          saved,
        );
        expect(relations?.saved).toMatchObject({ publishAs: 'documents' });
        expect(relations?.saved?.fields).toEqual(saved.fields);
        expect(relations?.saved).not.toHaveProperty('imageUrlField');
      });

      it('does not write a relation with no columns', async () => {
        const { relations, logs } = await savedRelationRerun(
          'product_images',
          ['product_id', 'path'],
          {
            table: 'product_images',
            foreignKey: 'product_id',
            referenceKey: 'id',
            fields: {},
            publishAs: 'product_images',
          },
        );
        expect(relations ?? {}).not.toHaveProperty('saved');
        expect(logs.join('\n')).toContain('no columns selected from product_images');
      });

      it('keeps searchable false on a compatible flattened relation when accepting defaults', async () => {
        const features = { ...savedRelations.features!, searchable: false };
        const related = relatedTables
          .filter((table) => table.name === 'product_features')
          .map((table) => ({
            ...table,
            columns: table.columns.map((column) =>
              column.name === 'product_id' ? { ...column, type: 'uuid' } : column,
            ),
          }));
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml({ features }),
          relatedTables: related,
          foreignKeys: [foreignKeys[0]!],
        });
        expect(relations?.features).toMatchObject({
          flatten: 'name',
          searchable: false,
        });
      });

      it('honors declining a saved relation or its order without dropping the manual relation', async () => {
        const { relations } = await rerunWithBaseFilter(
          '',
          [],
          (message, fallback) =>
            message.startsWith('Add relation: product_features') ||
            message.startsWith('Order images by position')
              ? false
              : fallback,
          { extraYaml: relationYaml(), relatedTables, foreignKeys },
        );
        expect(relations).not.toHaveProperty('features');
        expect(relations?.photos).not.toHaveProperty('orderBy');
        expect(relations?.manual).toEqual(savedRelations.manual);
      });

      it('orders photos by position on a first setup when accepting defaults', async () => {
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          relatedTables: [relatedTables[2]!],
          foreignKeys: [foreignKeys[1]!],
        });
        expect(relations?.product_images__product_id?.orderBy).toEqual({
          column: '"position"',
          direction: 'asc',
        });
      });

      it('keeps a saved photo relation without ordering unordered on a rerun', async () => {
        const { orderBy: _orderBy, ...photos } = savedRelations.photos!;
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml({ photos }),
          relatedTables: [relatedTables[2]!],
          foreignKeys: [foreignKeys[1]!],
        });
        expect(promptMocks.confirm).toHaveBeenCalledWith(
          expect.objectContaining({ message: 'Order images by position?', default: false }),
        );
        expect(relations?.photos).not.toHaveProperty('orderBy');
      });

      it('reserves an unprompted relation name before publishing a new suggested relation', async () => {
        const manual = { ...savedRelations.manual!, publishAs: 'product_features' };
        const { relations } = await rerunWithBaseFilter(
          '',
          [],
          (message, fallback) =>
            message.startsWith('Add relation: product_features') ? true : fallback,
          { extraYaml: relationYaml({ manual }), relatedTables, foreignKeys },
        );
        expect(relations?.manual).toEqual(manual);
        expect(relations?.product_features__product_id?.publishAs).toBe('product_features_2');
      });

      it('keeps an image filter without a type column and ordering outside the name heuristics', async () => {
        const photos = {
          ...savedRelations.photos!,
          orderBy: { column: 'url', direction: 'desc' as const },
        };
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml({ photos }),
          foreignKeys: [foreignKeys[1]!],
          relatedTables: [
            {
              ...relatedTables[2]!,
              columns: relatedTables[2]!.columns.filter((column) => column.name !== 'type'),
            },
          ],
        });
        expect(relations?.photos).toMatchObject({ filter: photos.filter, orderBy: photos.orderBy });
      });

      it('lets an explicit all-types selection clear a saved wizard-generated image filter', async () => {
        const saved = { photos: { ...savedRelations.photos!, filter: '\"type\" = \'gallery\'' } };
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml(saved),
          relatedTables: [relatedTables[2]!],
          foreignKeys: [foreignKeys[1]!],
          imageTypes: ['\0all-image-types'],
        });
        expect(relations?.photos).not.toHaveProperty('filter');
      });

      it.each([
        'parent table',
        'parent schema',
        'child table',
        'child schema',
        'foreign key',
        'reference key',
        'field',
        'order column',
      ])('drops an unprompted relation after its %s changes', async (changed) => {
        const manual = { ...savedRelations.manual! };
        if (changed === 'child table') manual.table = 'dropped_view';
        if (changed === 'child schema') manual.schema = 'another_schema';
        if (changed === 'foreign key') manual.foreignKey = 'gone';
        if (changed === 'reference key') manual.referenceKey = 'gone';
        if (changed === 'field') manual.fields = { detail: 'gone' };
        if (changed === 'order column') manual.orderBy = { column: 'gone', direction: 'asc' };
        const { relations, logs } = await rerunWithBaseFilter('', [], undefined, {
          configTable: changed === 'parent table' ? 'old_products' : undefined,
          extraYaml: [
            ...(changed === 'parent schema' ? ['    schema: another_schema'] : []),
            ...relationYaml({ manual }),
          ],
          relatedTables: [relatedTables[0]!],
        });
        expect(relations ?? {}).not.toHaveProperty('manual');
        expect(logs.join('\n')).toContain('relations.manual');
      });

      it('keeps a cross-schema photo relation and its schema when accepting defaults', async () => {
        const photos = {
          schema: 'extras',
          table: 'product_images',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        };
        const extrasTable: IntrospectedTable = {
          name: 'product_images',
          kind: 'table',
          rowCount: 10,
          columns: ['product_id', 'url', 'type', 'position', 'is_public'].map((name) => ({
            name,
            type: name === 'position' ? 'integer' : 'text',
            nullable: false,
            isPrimaryKey: false,
          })),
        };
        const { relations } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml({ photos }),
          extraSchemaTables: { extras: [extrasTable] },
        });
        expect(relations?.photos).toEqual(photos);
        expect(relations?.photos?.schema).toBe('extras');
      });

      it('drops a cross-schema relation when its schema is inaccessible and says so', async () => {
        const photos = {
          schema: 'extras',
          table: 'product_images',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        };
        const { relations, logs } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml({ photos }),
          extraSchemaTables: { extras: 'inaccessible' },
        });
        expect(relations ?? {}).not.toHaveProperty('photos');
        expect(logs.join('\n')).toContain('relations.photos (schema extras inaccessible)');
      });

      it('drops a cross-schema relation when the table is missing from its schema and says so', async () => {
        const photos = {
          schema: 'extras',
          table: 'product_images',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        };
        const { relations, logs } = await rerunWithBaseFilter('', [], undefined, {
          extraYaml: relationYaml({ photos }),
          extraSchemaTables: { extras: [] },
        });
        expect(relations ?? {}).not.toHaveProperty('photos');
        expect(logs.join('\n')).toContain(
          'relations.photos (table product_images not in schema extras)',
        );
      });
    });

    describe('carried-forward attributes and filters whose column is gone (#35653)', () => {
      const staleYaml = [
        '    attributes:',
        '      odometer: km',
        '      ghost: gone_col',
        '      quoted: \'"Gone Col"\'',
        '    filterableColumns:',
        '      kmFloor: { column: km, type: gte }',
      ];

      it('drops them when the rerun picks another table, and says which', async () => {
        const { attributes, filterableColumns, logs } = await rerunWithBaseFilter(
          '',
          [],
          undefined,
          {
            configTable: 'vehicles',
            extraYaml: staleYaml,
          },
        );

        expect(attributes ?? {}).not.toHaveProperty('odometer');
        expect(attributes ?? {}).not.toHaveProperty('ghost');
        expect(attributes ?? {}).not.toHaveProperty('quoted');
        expect(filterableColumns ?? {}).not.toHaveProperty('kmFloor');
        const output = logs.join('\n');
        expect(output).toContain('Dropped existing mappings whose column is not on products');
        expect(output).toContain('attributes.odometer (km)');
        expect(output).toContain('filterableColumns.kmFloor (km)');
      });

      it('drops only the mappings whose column was dropped from the same table', async () => {
        const { attributes, filterableColumns, logs } = await rerunWithBaseFilter(
          '',
          [{ name: 'km', type: 'integer' }],
          undefined,
          { extraYaml: staleYaml },
        );

        // `km` still exists, so both mappings that point at it survive.
        expect(attributes).toMatchObject({ odometer: 'km' });
        expect(filterableColumns).toMatchObject({ kmFloor: { column: 'km', type: 'gte' } });
        // `gone_col` and `"Gone Col"` are not columns of the table any more.
        expect(attributes ?? {}).not.toHaveProperty('ghost');
        expect(attributes ?? {}).not.toHaveProperty('quoted');
        const output = logs.join('\n');
        expect(output).toContain('attributes.ghost (gone_col)');
        expect(output).toContain('attributes.quoted ("Gone Col")');
        expect(output).not.toContain('attributes.odometer');
        expect(output).not.toContain('filterableColumns.kmFloor');
      });

      it('keeps a non-identifier expression only on the same table', async () => {
        const expressionYaml = ['    attributes:', '      kmLabel: "km::text"'];
        const same = await rerunWithBaseFilter('', [], undefined, { extraYaml: expressionYaml });
        expect(same.attributes).toMatchObject({ kmLabel: 'km::text' });

        const other = await rerunWithBaseFilter('', [], undefined, {
          configTable: 'vehicles',
          extraYaml: expressionYaml,
        });
        expect(other.attributes ?? {}).not.toHaveProperty('kmLabel');
      });
    });
  });

  describe('baseFilter clause helpers (#35253)', () => {
    it('splits only top-level AND clauses, respecting quotes, parentheses, BETWEEN and CASE', () => {
      expect(
        splitTopLevelAndClauses('a = \'x AND y\' and (b = 1 AND c = 2) AND "d AND e" = 3'),
      ).toEqual(["a = 'x AND y'", '(b = 1 AND c = 2)', '"d AND e" = 3']);
      expect(splitTopLevelAndClauses('price BETWEEN 1 AND 5 AND qty > 0')).toEqual([
        'price BETWEEN 1 AND 5',
        'qty > 0',
      ]);
      expect(
        splitTopLevelAndClauses(
          "CASE WHEN a = 1 AND b = 2 THEN true ELSE false END AND c = 'it''s'",
        ),
      ).toEqual(['CASE WHEN a = 1 AND b = 2 THEN true ELSE false END', "c = 'it''s'"]);
    });

    it('refuses to split text it cannot parse with certainty', () => {
      for (const text of [
        "a = 'unterminated",
        '(a = 1',
        'a = 1)',
        'a = 1 -- note',
        'a = 1 /* note */',
        'a = $$x$$',
        "a = E'it\\'s'",
        'a = 1 AND',
        'AND a = 1',
        'a BETWEEN 1',
        "channel = 'showroom' OR channel = 'online' AND eligible",
        'a = 1 AND b = 2 OR c = 3',
      ]) {
        expect(splitTopLevelAndClauses(text)).toBeNull();
      }
    });

    it('still splits safe top-level conjunctions and parenthesized disjunctions', () => {
      expect(
        splitTopLevelAndClauses("(channel = 'showroom' OR channel = 'online') AND eligible"),
      ).toEqual(["(channel = 'showroom' OR channel = 'online')", 'eligible']);
      expect(splitTopLevelAndClauses("channel = 'showroom' OR channel = 'online'")).toEqual([
        "channel = 'showroom' OR channel = 'online'",
      ]);
    });

    it('wraps a clause once and recognises detected clauses regardless of quoting', () => {
      expect(wrapCustomFilterClause('a = 1 OR b = 2')).toBe('(a = 1 OR b = 2)');
      expect(wrapCustomFilterClause('(a = 1 OR b = 2)')).toBe('(a = 1 OR b = 2)');
      expect(wrapCustomFilterClause("(a = 1) OR (b = ')')")).toBe("((a = 1) OR (b = ')'))");
      expect(normalizeFilterClause('( published   =  true )')).toBe(
        normalizeFilterClause('"published" = true'),
      );
      expect(normalizeFilterClause('"deletedAt" IS NULL')).not.toBe(
        normalizeFilterClause('deletedAt IS NULL'),
      );
    });
  });

  it('suggests a listing-URL column as an attribute mapping, wiring it onto attributes.url for resolvePublicListingUrl (#25311)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    vi.clearAllMocks();
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      // The `listing_url` column must come back pre-checked: that is what
      // `suggestFieldMappings`'s new `url` ATTRIBUTE_PATTERN drives.
      if (message.startsWith('Select additional')) return Promise.resolve(['listing_url']);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'listing_url', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select additional columns to include as attributes:',
          choices: expect.arrayContaining([
            expect.objectContaining({
              name: 'listing_url (text)',
              value: 'listing_url',
              checked: true,
            }),
          ]),
        }),
      );

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      const inventory = config.resources.inventory;
      // Written under the `url` key (not the raw column name) so
      // resolvePublicListingUrl's `attributes.url` lookup finds it without
      // needing the `listing_url`/`link` aliases at all.
      expect(inventory.attributes?.url).toBe('"listing_url"');

      expect(
        mapRowToInventoryItem(
          {
            id: 'p1',
            title: 'Item',
            price: 10,
            currency: 'SAR',
            listing_url: 'https://shop.example/p1',
          },
          inventory,
          new Map(),
        ).attributes.url,
      ).toBe('https://shop.example/p1');
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // #28247: a bytea/binary column offered no differently than a text column
  // let operators check it hoping for photos; node-postgres hands it back as
  // a Buffer, and JSON.stringify mangled it into `{"type":"Buffer","data":[...]}`
  // in every listing's attributes, inflating payloads without ever rendering
  // as an image.
  it('hides a bytea column from the additional-attributes checkbox, shows the SQL type on survivors, and points a skipped images mapping at a URL/array column or relation', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.clearAllMocks();
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message, choices }) => {
      if (message.startsWith('Select additional')) return Promise.resolve(['notes']);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(choices.map((choice: { value: string }) => choice.value));
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'photo_data', type: 'bytea', nullable: true, isPrimaryKey: false },
              { name: 'notes', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'tags', type: 'ARRAY', nullable: true, isPrimaryKey: false },
              { name: 'model_date', type: 'date', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select additional columns to include as attributes:',
          choices: expect.arrayContaining([
            expect.objectContaining({ name: 'notes (text)', value: 'notes' }),
          ]),
        }),
      );
      const call = promptMocks.checkbox.mock.calls.find(([arg]) =>
        (arg as { message: string }).message.startsWith('Select additional'),
      );
      const choices = call?.[0].choices as Array<{ value: string }>;
      expect(choices.map((c) => c.value)).not.toContain('photo_data');
      expect(choices).toContainEqual({
        name: 'model_date (date)',
        value: 'model_date',
        checked: false,
      }); // #43659

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      const inventory = config.resources.inventory;
      expect(inventory.attributes).not.toHaveProperty('photo_data');

      // A Buffer in the source row for the excluded column never reaches attributes.
      expect(
        mapRowToInventoryItem(
          {
            id: 'p1',
            title: 'Item',
            price: 10,
            currency: 'SAR',
            notes: 'Great condition',
            photo_data: Buffer.from([1, 2, 3]),
          },
          inventory,
          new Map(),
        ).attributes,
      ).toEqual({ notes: 'Great condition' });

      // Images is unmapped with no images relation (no FKs here), so the wizard
      // has to say so out loud rather than silently shipping a photo-less catalog.
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('no images source configured'),
      );
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('cannot become images[]'));
      expect(inventory.searchableColumns).toEqual(['"title"', '"currency"', '"notes"', '"tags"']); // #43657
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('"tags" is JSON/array data'));
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps a skipped inventory image column unmapped when a same-table rerun accepts defaults', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const productsTable = {
      name: 'products',
      kind: 'table' as const,
      rowCount: 10,
      columns: [
        { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
        { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
        { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
        { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
        { name: 'image_url', type: 'text', nullable: true, isPrimaryKey: false },
      ],
    };
    const thumbnailRow = {
      id: 'p1',
      title: 'Item',
      price: 10,
      currency: 'SAR',
      image_url: 'https://cdn.example/thumb.jpg',
    };

    const mockPrompts = (imagesAnswer: 'skip' | 'defaults') => {
      promptMocks.select.mockImplementation(
        (prompt: { message: string; default?: string; choices: Array<{ value: string }> }) => {
          if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
          if (prompt.message.startsWith('Which table contains')) return Promise.resolve('products');
          if (prompt.message.startsWith('Which column is the unique listing id')) {
            return Promise.resolve('id');
          }
          if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
          if (prompt.message.startsWith('Which column contains the images')) {
            expect(prompt.choices.map((choice) => choice.value)).toContain('image_url');
            expect(prompt.choices.map((choice) => choice.value)).toContain(UNMAPPED_FIELD_VALUE);
            if (imagesAnswer === 'skip') {
              expect(prompt.default).toBe('image_url');
              return Promise.resolve(UNMAPPED_FIELD_VALUE);
            }
            expect(prompt.default).toBe(UNMAPPED_FIELD_VALUE);
            return Promise.resolve(prompt.default);
          }
          const field = /^Which column contains the (\w+)\?$/.exec(prompt.message)?.[1];
          if (field && ['title', 'price', 'currency'].includes(field)) {
            return Promise.resolve(imagesAnswer === 'defaults' ? prompt.default : field);
          }
          return Promise.resolve(
            imagesAnswer === 'defaults'
              ? (prompt.default ?? UNMAPPED_FIELD_VALUE)
              : UNMAPPED_FIELD_VALUE,
          );
        },
      );
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('p@ss#word');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(!message.startsWith('Does this database require TLS')),
      );
      promptMocks.checkbox.mockResolvedValue([]);
      vi.mocked(introspectDatabase).mockResolvedValue({
        db: Object.assign(vi.fn(), { destroy: vi.fn().mockResolvedValue(undefined) }) as never,
        result: { tables: [productsTable], foreignKeys: [] },
        retriedWithTls: false,
      });
    };

    const expectImagesUnmapped = () => {
      const inventory = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources.inventory;
      expect(inventory.fields).not.toHaveProperty('images');
      expect(mapRowToInventoryItem(thumbnailRow, inventory, new Map()).images).toEqual([]);
    };

    try {
      process.chdir(directory);
      vi.clearAllMocks();
      mockPrompts('skip');
      await runWizard();
      expectImagesUnmapped();

      vi.clearAllMocks();
      mockPrompts('defaults');
      await runWizard();
      expectImagesUnmapped();
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['bundled', 'none', 'custom'] as const)(
    'keeps a loopback DB_HOST for host-side commands and writes CONNECTOR_CONTAINER_DB_HOST for Docker with %s (#28984, #37400, #44476)',
    async (topology) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const db = Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
      });
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      vi.clearAllMocks();
      promptMocks.select.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('products');
        if (message.startsWith('Which column is the unique listing id')) {
          return Promise.resolve('id');
        }
        if (message.startsWith('Which reverse proxy')) return Promise.resolve(topology);
        const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
        if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
          return Promise.resolve(fieldMatch[1]);
        }
        return Promise.resolve('\0unmapped');
      });
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('localhost');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('merchant_data');
        if (message.startsWith('Public DNS name')) return Promise.resolve('x.example');
        if (message.startsWith('Trusted proxy')) return Promise.resolve('203.0.113.5');
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('p@ss#word');
      promptMocks.confirm.mockImplementation(({ message }) =>
        Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
      );
      promptMocks.checkbox.mockImplementation(() => Promise.resolve([]));
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: {
          tables: [
            {
              name: 'products',
              kind: 'table',
              rowCount: 40,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              ],
            },
          ],
          foreignKeys: [],
        },
        retriedWithTls: false,
      });

      try {
        process.chdir(directory);
        await runWizard();

        // The pre-save probe and host-side validation both use the loopback
        // address. Compose consumes the separate container-only override.
        expect(createDatabaseAdapter).toHaveBeenCalledWith(
          expect.objectContaining({ host: 'localhost' }),
        );
        const env = parse(readFileSync(join(directory, '.env'), 'utf-8'));
        expect(env['DB_HOST']).toBe('localhost');
        expect(env['CONNECTOR_CONTAINER_DB_HOST']).toBe('host.docker.internal');
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('DB_HOST remains localhost for host-side setup and validation'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('accepts connections from the Docker bridge network'),
        );
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('offers a dedicated listing-URL prompt next to the field mappings, wiring a Woo/WordPress-shaped `permalink` column onto attributes.url (#28246)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which column is the per-row customer-facing listing page')) {
        return Promise.resolve('permalink');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      if (message.startsWith('Public address for relative product links')) {
        return Promise.resolve('https://shop.example.com');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockResolvedValue([]);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'permalink', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining(
            'Which column is the per-row customer-facing listing page',
          ),
          choices: expect.arrayContaining([
            expect.objectContaining({ name: 'permalink (suggested)', value: 'permalink' }),
          ]),
        }),
      );
      // The dedicated prompt claims the column, so it must not also appear as
      // an option in the generic "additional attributes" checkbox below it.
      expect(promptMocks.checkbox).not.toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select additional columns to include as attributes:',
          choices: expect.arrayContaining([expect.objectContaining({ value: 'permalink' })]),
        }),
      );

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.attributes?.url).toBe('"permalink"');
      expect(config.resources.inventory.listingUrlOrigin).toBe('https://shop.example.com');
      expect(config.resources.inventory.imageUrlPrefix).toBeUndefined();
      expect(promptMocks.input).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('relative product links'),
        }),
      );
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    {
      label: 'photos on a CDN folder keep a separate link origin',
      photoBase: 'https://cdn.example.com/media/',
      savedLinkOrigin: 'https://shop.example.com',
    },
    {
      label: 'photos in a folder on the shop host need no separate link origin',
      photoBase: 'https://shop.example.com/media/',
      savedLinkOrigin: undefined,
    },
    {
      label: 'product pages in a folder on the photo host keep that folder',
      photoBase: 'https://shop.example.com/media/',
      savedLinkOrigin: 'https://shop.example.com/products/',
    },
    {
      label: 'photos on a CDN folder keep a link folder on the shop host',
      photoBase: 'https://cdn.example.com/media/',
      savedLinkOrigin: 'https://shop.example.com/products/',
    },
  ])('$label, previews them before saving and keeps them on a rerun', async (testCase) => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const sampleImageUrl = `${testCase.photoBase}products/pegasus.jpg`;
    resourceProbeMocks.probeInventoryResource.mockResolvedValueOnce({
      unknownStatusValues: [],
      wireContractViolationIds: [],
      unservableImageIds: [],
      unservableListingUrlIds: [],
      sampleImageUrl,
      sampleListingUrl: 'https://shop.example.com/products/blue-shirt',
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which column is the per-row customer-facing listing page')) {
        return Promise.resolve('permalink');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      if (fieldMatch?.[1] === 'images') return Promise.resolve('image');
      return Promise.resolve('\0unmapped');
    });
    let pressEnter = false;
    promptMocks.input.mockImplementation(
      ({ message, default: offered }: { message: string; default?: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        if (message.startsWith('Public DNS name')) {
          return Promise.resolve('connector.merchant.example');
        }
        if (message.startsWith('Public base address for relative photo paths')) {
          return Promise.resolve(pressEnter ? offered : testCase.photoBase);
        }
        if (message.startsWith('Public address for relative product links')) {
          return Promise.resolve(pressEnter ? offered : (testCase.savedLinkOrigin ?? offered));
        }
        return Promise.resolve('reader');
      },
    );
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockResolvedValue([]);
    const introspection: Awaited<ReturnType<typeof introspectDatabase>> = {
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'image', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'permalink', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    };
    vi.mocked(introspectDatabase)
      .mockResolvedValueOnce(introspection)
      .mockResolvedValueOnce(introspection);

    try {
      process.chdir(directory);
      await runWizard();

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.imageUrlPrefix).toBe(testCase.photoBase);
      expect(config.resources.inventory.listingUrlOrigin).toBe(testCase.savedLinkOrigin);
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining(sampleImageUrl));
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('https://shop.example.com/products/blue-shirt'),
      );

      pressEnter = true;
      await runWizard();
      const { inventory } = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources;
      expect(inventory.imageUrlPrefix).toBe(testCase.photoBase);
      expect(inventory.listingUrlOrigin).toBe(testCase.savedLinkOrigin);
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps the explicitly selected listing-URL column on attributes.url when a prechecked supplier `url` attribute is accepted (#39098)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which column is the per-row customer-facing listing page')) {
        return Promise.resolve('permalink');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      if (message.startsWith('Public address for relative product links')) {
        return Promise.resolve('https://shop.example.com');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(
      ({ choices }: { choices: { value: string; checked?: boolean }[] }) =>
        Promise.resolve(choices.filter((choice) => choice.checked).map((choice) => choice.value)),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'permalink', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Select additional columns to include as attributes:',
          choices: expect.arrayContaining([
            expect.objectContaining({ value: 'url', checked: true }),
          ]),
        }),
      );

      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.attributes?.url).toBe('"permalink"');
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('warns when no listing-URL column is mapped, mentioning the dedicated prompt instead of only "add a url/listing_url column" (#28246)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      // Skips the dedicated listing-URL prompt too.
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockResolvedValue([]);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 40,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('No listing-URL column was mapped'),
      );
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('Which column is the per-row customer-facing listing page'),
      );
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { handles: 'absolute URLs', unservableListingUrlIds: [], warns: false },
    { handles: 'slugs', unservableListingUrlIds: ['1'], warns: true },
  ])(
    'treats a ticked `handle` column of $handles as a listing URL only when absolute',
    async ({ unservableListingUrlIds, warns }) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const db = Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
      });

      vi.clearAllMocks();
      resourceProbeMocks.probeInventoryResource.mockResolvedValueOnce({
        unknownStatusValues: [],
        wireContractViolationIds: [],
        unservableImageIds: [],
        unservableListingUrlIds,
      });
      promptMocks.select.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('products');
        if (message.startsWith('Which column is the unique listing id')) {
          return Promise.resolve('id');
        }
        if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
        const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
        if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
          return Promise.resolve(fieldMatch[1]);
        }
        // Skips the dedicated listing-URL prompt: this merchant's column is
        // named `handle`, which does not match any of suggest.ts's url-shaped
        // patterns, so it only reaches `attributes.handle` through the manual
        // "additional attributes" checkbox below — still a customer-URL alias
        // `providerCustomerListingUrl` (packages/shared) reads.
        return Promise.resolve('\0unmapped');
      });
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        if (message.startsWith('Public DNS name')) {
          return Promise.resolve('connector.merchant.example');
        }
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('p@ss#word');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(!message.startsWith('Does this database require TLS')),
      );
      promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Select additional')) return Promise.resolve(['handle']);
        return Promise.resolve([]);
      });
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: {
          tables: [
            {
              name: 'products',
              kind: 'table',
              rowCount: 40,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
                { name: 'handle', type: 'text', nullable: true, isPrimaryKey: false },
              ],
            },
          ],
          foreignKeys: [],
        },
        retriedWithTls: false,
      });

      try {
        process.chdir(directory);
        await runWizard();

        const config = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        );
        expect(config.resources.inventory.attributes?.handle).toBe('"handle"');
        const missingUrlWarnings = consoleLog.mock.calls.filter(([message]) =>
          String(message).includes('No listing-URL column was mapped'),
        );
        expect(missingUrlWarnings).toHaveLength(warns ? 1 : 0);
        // A handle never takes the site origin, so setup does not ask for one.
        expect(promptMocks.input).not.toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('Public address for relative product links'),
          }),
        );
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('writes the operator-chosen unique listing id for a view with no id column', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });

    vi.clearAllMocks();
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('available_products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('sku'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'available_products',
            kind: 'view',
            rowCount: 40,
            columns: [
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const generated = yaml.load(
        readFileSync(join(directory, 'connector.config.yml'), 'utf-8'),
      ) as {
        resources: { inventory: { idColumn: string; fields: Record<string, string> } };
      };
      const inventory = generated.resources.inventory;
      expect(inventory.idColumn).toBe('"sku"');
      expect(inventory.fields.externalId).toBe('"sku"');
      expect(inventory.fields).toMatchObject({
        title: '"title"',
        price: '"price"',
        currency: '"currency"',
      });
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column is the unique listing id?',
          choices: [
            { name: 'sku', value: 'sku' },
            { name: 'title', value: 'title' },
            { name: 'price', value: 'price' },
            { name: 'currency', value: 'currency' },
          ],
        }),
      );
      const idColumnPrompt = promptMocks.select.mock.calls.find(
        (call) =>
          (call[0] as { message?: string } | undefined)?.message ===
          'Which column is the unique listing id?',
      )?.[0] as { default?: string } | undefined;
      expect(idColumnPrompt?.default).toBeUndefined();
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('warns about wire-contract violations from the pre-save probe instead of refusing to save', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    vi.clearAllMocks();
    resourceProbeMocks.probeInventoryResource.mockResolvedValueOnce({
      unknownStatusValues: ['UNDER_OFFER'],
      wireContractViolationIds: ['42'],
      unservableImageIds: ['43'],
      unservableListingUrlIds: ['44'],
      unreadableUpdatedAtIds: ['7'],
    });
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('available_products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('sku'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.password.mockResolvedValueOnce('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }) =>
      Promise.resolve(message.startsWith('Does this database require TLS') ? false : true),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Select additional')) return Promise.resolve([]);
      if (message.startsWith('Which columns should be searchable')) {
        return Promise.resolve(['title']);
      }
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'available_products',
            kind: 'view',
            rowCount: 40,
            columns: [
              { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      consoleWarn.mockImplementation((message) => {
        if (String(message).includes('last-updated value')) {
          expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
        }
      });
      await runWizard();

      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('"42"'));
      // A relative image path is an advisory, never a reason to refuse the
      // save — setup still writes the config (#25790).
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('"43"'));
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('"44"'));
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Inventory sample rows have a last-updated value that is not an ISO date (for example DD/MM/YYYY text): "7"',
        ),
      );
      // The pre-save probe's unknownStatusValues must reach the operator the same
      // way `npm run validate` already surfaces it (cli.ts) — otherwise a status
      // value the probe found unmapped is saved and silently hidden under
      // unknownStatusPolicy with no warning at all (#26873).
      expect(consoleWarn).toHaveBeenCalledWith(
        expect.stringContaining(
          'Unmapped inventory status values found in the source: "UNDER_OFFER"',
        ),
      );
      expect(readFileSync(join(directory, 'connector.config.yml'), 'utf-8')).toContain(
        'available_products',
      );
      expect(resourceProbeMocks.adapter.disconnect).toHaveBeenCalledOnce();
    } finally {
      consoleWarn.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('saves a quoted table name and rejects blank database connection prompts', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('Inventory Items');
    try {
      process.chdir(directory);
      await runWizard();
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.table).toBe('Inventory Items');
      expect(db.destroy).toHaveBeenCalledOnce();
      for (const message of ['Database name:', 'Username:']) {
        const prompt = promptMocks.input.mock.calls.find(
          ([options]) => options.message === message,
        )![0];
        expect(prompt.validate('')).not.toBe(true);
        expect(prompt.validate('   ')).not.toBe(true);
        expect(prompt.validate('catalog')).toBe(true);
      }
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('accepts shop-west at the schema prompt as one identifier and saves the selected table', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('products', '5432', undefined, false, 'shop-west');
    try {
      process.chdir(directory);
      await runWizard();
      const config = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      );
      expect(config.resources.inventory.schema).toBe('shop-west');
      expect(config.resources.inventory.table).toBe('products');
      expect(db.destroy).toHaveBeenCalledOnce();
      expect(introspectionMocks.introspectDatabase).toHaveBeenCalledWith(
        expect.objectContaining({ schema: 'shop-west' }),
      );
      const prompt = promptMocks.input.mock.calls.find(
        ([options]) => options.message === 'PostgreSQL schema:',
      )![0];
      expect(prompt.validate('shop-west')).toBe(true);
      expect(prompt.validate('')).not.toBe(true);
      expect(prompt.validate('invalid\0name')).not.toBe(true);
      expect(prompt.validate('catalog.products')).not.toBe(true);
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['s', 'ms'] as const)(
    'saves numeric last-updated units %s through YAML reload',
    async (epoch) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const db = mockWizardProbeFailureSetup('available_products', '5432', epoch);
      try {
        process.chdir(directory);
        await runWizard();
        const { inventory } = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        ).resources;
        expect(inventory.updatedAtColumn).toBe('"updated_at"');
        expect(inventory.updatedAtEpoch).toBe(epoch);
        const raw = epoch === 's' ? '1710000000' : '1710000000000';
        const epochPrompt = promptMocks.select.mock.calls
          .map((call) => call[0] as { message: string; default: string })
          .find((prompt) => prompt.message.startsWith('Which Unix timestamp units'));
        expect(epochPrompt?.default).toBe(epoch);
        expect(epochPrompt?.message).toContain(`Sampled value: ${Number(raw)}.`);
        expect(db.raw).toHaveBeenCalledWith(
          'SELECT "updated_at" AS "value" FROM "merchant_data"."available_products" ' +
            'WHERE "updated_at" IS NOT NULL LIMIT 1',
        );
        expect(
          mapRowToInventoryItem(
            { sku: '1', title: 'Test', price: 100, currency: 'SAR', updated_at: raw },
            inventory,
            new Map(),
          ).updatedAt,
        ).toBe('2024-03-09T16:00:00.000Z');
        expect(
          buildQuery({ updatedSince: '2024-03-09T16:00:00Z' }, inventory).conditions,
        ).toContainEqual({
          column: '"updated_at"',
          operator: '>=',
          value: Number(raw),
          numericCompare: true,
        });
      } finally {
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it.each(['text', 'character varying', 'varchar'] as const)(
    'saves millisecond units for an epoch-valued %s last-updated column',
    async (updatedAtType) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const db = mockWizardProbeFailureSetup(
        'available_products',
        '5432',
        'ms',
        false,
        'merchant_data',
        updatedAtType,
      );
      const february = String(Date.parse('2026-02-02T00:00:00.000Z'));
      const march31 = String(Date.parse('2026-03-31T23:33:20.000Z'));
      const checkpoint = '2026-03-01T00:00:00.000Z';
      try {
        process.chdir(directory);
        await runWizard();
        const { inventory } = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        ).resources;
        expect(inventory.updatedAtColumn).toBe('"updated_at"');
        expect(inventory.updatedAtEpoch).toBe('ms');
        const epochPrompt = promptMocks.select.mock.calls
          .map((call) => call[0] as { message: string; default: string })
          .find((prompt) => prompt.message.startsWith('Which Unix timestamp units'));
        expect(epochPrompt?.default).toBe('ms');
        expect(epochPrompt?.message).toContain('Sampled value: 1710000000000.');
        expect(
          [february, march31].map(
            (raw) =>
              mapRowToInventoryItem(
                { sku: '1', title: 'Test', price: 100, currency: 'SAR', updated_at: raw },
                inventory,
                new Map(),
              ).updatedAt,
          ),
        ).toEqual(['2026-02-02T00:00:00.000Z', '2026-03-31T23:33:20.000Z']);
        const bound = buildQuery({ updatedSince: checkpoint }, inventory).conditions.find(
          (condition) => condition.operator === '>=',
        )?.value;
        expect(bound).toBe(Date.parse(checkpoint));
        expect([february, march31].filter((raw) => Number(raw) >= Number(bound))).toEqual([
          march31,
        ]);
      } finally {
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('omits epoch units for an ISO text last-updated column', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup(
      'available_products',
      '5432',
      undefined,
      false,
      'merchant_data',
      'text',
      true,
    );
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await runWizard();
      const { inventory } = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources;
      expect(inventory.updatedAtColumn).toBe('"updated_at"');
      expect(inventory.updatedAtEpoch).toBeUndefined();
      expect(
        promptMocks.select.mock.calls
          .map((call) => call[0] as { message: string })
          .some((prompt) => prompt.message.startsWith('Which Unix timestamp units')),
      ).toBe(false);
      expect(
        mapRowToInventoryItem(
          {
            sku: '1',
            title: 'Test',
            price: 100,
            currency: 'SAR',
            updated_at: '2026-03-31T23:33:20.000Z',
          },
          inventory,
          new Map(),
        ).updatedAt,
      ).toBe('2026-03-31T23:33:20.000Z');
      expect(
        buildQuery({ updatedSince: '2026-03-01T00:00:00Z' }, inventory).conditions,
      ).toContainEqual({
        column: '"updated_at"',
        operator: '>=',
        value: '2026-03-01T00:00:00.000Z',
      });
      expect(db.raw).toHaveBeenCalledWith(
        'SELECT "updated_at" AS "value" FROM "merchant_data"."available_products" ' +
          'WHERE "updated_at" IS NOT NULL LIMIT 1',
      );
      // No index serves a text column's instant order, so none is advised (#45123).
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('No index can serve'));
      expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('CREATE INDEX'));
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('falls back to seconds when a numeric last-updated column cannot be sampled', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('available_products', '5432', 'ms');
    db.raw.mockReset();
    db.raw.mockRejectedValue(new Error('permission denied'));
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await runWizard();
      const { inventory } = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources;
      expect(inventory.updatedAtEpoch).toBe('s');
      const epochPrompt = promptMocks.select.mock.calls
        .map((call) => call[0] as { message: string; default: string })
        .find((prompt) => prompt.message.startsWith('Which Unix timestamp units'));
      expect(epochPrompt?.default).toBe('s');
      expect(epochPrompt?.message).not.toContain('Sampled');
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('"updated_at"'));
    } finally {
      consoleWarn.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps saved millisecond units when a rerun samples zero', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('available_products', '5432', 'ms');
    const availableProducts = {
      name: 'available_products',
      kind: 'view' as const,
      rowCount: 40,
      columns: [
        { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
        { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
        { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
        { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
        { name: 'updated_at', type: 'bigint', nullable: true, isPrimaryKey: false },
      ],
    };
    try {
      process.chdir(directory);
      await runWizard();
      expect(
        loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'))
          .resources.inventory.updatedAtEpoch,
      ).toBe('ms');

      db.raw.mockReset();
      db.raw.mockResolvedValue({ rows: [{ value: 0n }] });
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: { tables: [availableProducts], foreignKeys: [] },
        retriedWithTls: false,
      });
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('available_products'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('sku'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('updated_at'));
      promptMocks.select.mockImplementationOnce((prompt: { default: 's' | 'ms' }) =>
        Promise.resolve(prompt.default),
      );
      for (const answer of [
        'title',
        'price',
        'currency',
        '\0unmapped',
        '\0unmapped',
        '\0unmapped',
        '\0unmapped',
      ]) {
        promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
      }
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
      for (const answer of [
        'database.example.com',
        '5432',
        'catalog',
        'reader',
        'merchant_data',
        'connector.merchant.example',
      ]) {
        promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
      }
      await runWizard();

      const { inventory } = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources;
      expect(inventory.updatedAtEpoch).toBe('ms');
      const epochPrompt = promptMocks.select.mock.calls
        .map((call) => call[0] as { message: string; default: string })
        .filter((prompt) => prompt.message.startsWith('Which Unix timestamp units'))
        .at(-1);
      expect(epochPrompt?.default).toBe('ms');
      expect(epochPrompt?.message).toContain('Sampled value: 0.');
      const item = mapRowToInventoryItem(
        {
          sku: '1',
          title: 'Test',
          price: 100,
          currency: 'SAR',
          updated_at: '1775000000000',
        },
        inventory,
        new Map(),
      );
      expect(item.updatedAt).toBe('2026-03-31T23:33:20.000Z');
      expect(() => validateInventoryItemWireContract(item)).not.toThrow();
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { label: 'a different column', table: 'available_products', column: 'modified_at' },
    { label: 'another table', table: 'other_products', column: 'updated_at' },
  ])('drops saved epoch units on a rerun with $label holding ISO text', async (rerun) => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('available_products', '5432', 's');
    const isoProducts = {
      name: rerun.table,
      kind: 'view' as const,
      rowCount: 40,
      columns: [
        { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false },
        { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
        { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
        { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
        { name: rerun.column, type: 'text', nullable: true, isPrimaryKey: false },
      ],
    };
    try {
      process.chdir(directory);
      await runWizard();
      expect(
        loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'))
          .resources.inventory.updatedAtEpoch,
      ).toBe('s');

      db.raw.mockReset();
      db.raw.mockResolvedValue({ rows: [{ value: '2026-03-31T23:33:20.000Z' }] });
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: { tables: [isoProducts], foreignKeys: [] },
        retriedWithTls: false,
      });
      promptMocks.select.mockClear();
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(rerun.table));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('sku'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(rerun.column));
      for (const answer of [
        'title',
        'price',
        'currency',
        '\0unmapped',
        '\0unmapped',
        '\0unmapped',
        '\0unmapped',
      ]) {
        promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
      }
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
      promptMocks.select.mockImplementationOnce(() => Promise.resolve('bundled'));
      for (const answer of [
        'database.example.com',
        '5432',
        'catalog',
        'reader',
        'merchant_data',
        'connector.merchant.example',
      ]) {
        promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
      }
      await runWizard();

      const { inventory } = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources;
      expect(inventory.table).toBe(rerun.table);
      expect(inventory.updatedAtColumn).toBe(`"${rerun.column}"`);
      expect(inventory.updatedAtEpoch).toBeUndefined();
      expect(
        promptMocks.select.mock.calls
          .map((call) => call[0] as { message: string })
          .some((prompt) => prompt.message.startsWith('Which Unix timestamp units')),
      ).toBe(false);
      expect(
        buildQuery({ updatedSince: '2026-03-01T00:00:00Z' }, inventory).conditions,
      ).toContainEqual({
        column: `"${rerun.column}"`,
        operator: '>=',
        value: '2026-03-01T00:00:00.000Z',
      });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a non-unique composite-key component before saving configuration', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('products', '5432', undefined, true);
    db.raw.mockResolvedValueOnce({ rows: [{ value: 'A' }] });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow('duplicate or blank values');
      expect(db.raw).toHaveBeenCalledWith(
        expect.stringMatching(/FROM "merchant_data"\."products" GROUP BY "sku"\s+HAVING COUNT/),
      );
      expect(resourceProbeMocks.probeInventoryResource).not.toHaveBeenCalled();
      expect(existsSync(join(directory, '.env'))).toBe(false);
      expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
      expect(db.destroy).toHaveBeenCalledOnce();
    } finally {
      for (const prompt of Object.values(promptMocks)) prompt.mockReset();
      consoleError.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('throws when the generated configuration is invalid after a passing probe', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup('available_products', '0');
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow();
      expect(resourceProbeMocks.probeInventoryResource).toHaveBeenCalledOnce();
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('Cannot save configuration: generated config is invalid:'),
      );
      expect(existsSync(join(directory, '.env'))).toBe(false);
      expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
      expect(resourceProbeMocks.adapter.disconnect).toHaveBeenCalledOnce();
      expect(db.destroy).toHaveBeenCalledOnce();
    } finally {
      consoleError.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    'Inventory resource probe failed for sample row: Invalid updatedAt date',
    'Inventory resource probe failed: duplicate unique listing id',
  ])('refuses to save a failed inventory probe: %s', async (probeError) => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = mockWizardProbeFailureSetup();
    resourceProbeMocks.probeInventoryResource.mockRejectedValueOnce(new Error(probeError));
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow(probeError);

      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(probeError));
      expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('✓ API key:'));
      expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('✓ New staged API key:'));
      expect(existsSync(join(directory, '.env'))).toBe(false);
      expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
      expect(resourceProbeMocks.adapter.disconnect).toHaveBeenCalledOnce();
      expect(db.destroy).toHaveBeenCalledOnce();
    } finally {
      consoleLog.mockRestore();
      consoleError.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    ['table', { kind: 'table' }, 'CREATE INDEX CONCURRENTLY kasbly'],
    ['materialized view', { kind: 'materialized view' }, 'CREATE INDEX CONCURRENTLY kasbly'],
    ['table', { kind: 'table', partitioned: true }, 'CREATE INDEX kasbly'],
    ['view', { kind: 'view' }, undefined],
  ] as const)(
    'reports a probe timeout with index advice for a %s: %o',
    async (_, relation, sql) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const db = mockWizardProbeFailureSetup(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        relation,
      );
      resourceProbeMocks.probeInventoryResource.mockRejectedValueOnce(
        Object.assign(
          new Error(
            'Inventory resource probe failed for table "available_products": statement timeout',
          ),
          {
            code: '57014',
          },
        ),
      );
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

      try {
        process.chdir(directory);
        await expect(runWizard()).rejects.toThrow('statement timeout');

        expect(consoleError).toHaveBeenCalledWith(
          expect.stringContaining('Cannot save configuration: inventory probe failed:'),
        );
        expect(consoleError).not.toHaveBeenCalledWith(
          expect.stringContaining('inventory sample violates the wire contract'),
        );
        const output = consoleLog.mock.calls.join('\n');
        if (sql) {
          expect(output).toContain(
            `${sql}_connector_sort_idx ON "merchant_data"."available_products" ("sku" DESC NULLS LAST);`,
          );
        } else {
          expect(output).not.toContain('CREATE INDEX');
          expect(output).toContain('is a view, which PostgreSQL cannot index');
        }
        expect(output.includes('blocks writes')).toBe('partitioned' in relation);
        expect(existsSync(join(directory, '.env'))).toBe(false);
        expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
        expect(resourceProbeMocks.adapter.disconnect).toHaveBeenCalledOnce();
        expect(db.destroy).toHaveBeenCalledOnce();
      } finally {
        consoleLog.mockRestore();
        consoleError.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('fails setup with an error instead of returning when a required field ends up unmapped', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = { destroy: vi.fn().mockResolvedValue(undefined) };

    vi.clearAllMocks();
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('inventory');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which column contains the price')) return Promise.resolve('price');
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockResolvedValue(false);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'inventory',
            kind: 'table',
            rowCount: 3,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow(
        'Cannot save configuration: map title and currency before continuing.',
      );
      expect(db.destroy).toHaveBeenCalledOnce();
      expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('maps a text price column on Enter instead of substituting the listing id (#38635)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn().mockResolvedValue({ rows: [] }),
    });

    vi.clearAllMocks();
    promptMocks.select.mockImplementation(
      (prompt: { message: string; default?: string; choices: Array<{ value: string }> }) => {
        if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
        if (prompt.message.startsWith('Which table contains')) return Promise.resolve('products');
        if (prompt.message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
        const field = /^Which column contains the (\w+)\?$/.exec(prompt.message)?.[1];
        if (field === 'price') {
          expect(prompt.default).toBe('price');
          expect(prompt.choices.map((choice) => choice.value)).toContain('price');
          expect(prompt.choices.map((choice) => choice.value)).not.toContain('id');
          return Promise.resolve(prompt.default);
        }
        if (field && ['title', 'currency'].includes(field)) {
          return Promise.resolve(prompt.default);
        }
        return Promise.resolve(UNMAPPED_FIELD_VALUE);
      },
    );
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('password');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }) => {
      if (message.startsWith('Which columns should be searchable'))
        return Promise.resolve(['title']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValue({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 1,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();
      const inventory = loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources.inventory;
      expect(inventory.fields.price).toBe('"price"');
      expect(inventory.fields.price).not.toBe('"id"');
      expect(
        mapRowToInventoryItem(
          { id: 42, title: 'Desk lamp', price: '149', currency: 'SAR' },
          inventory,
          new Map(),
        ),
      ).toMatchObject({ externalId: '42', title: 'Desk lamp', price: 149, currency: 'SAR' });
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses to finish setup when the only numeric column is the listing id (#38635)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = { destroy: vi.fn().mockResolvedValue(undefined) };

    vi.clearAllMocks();
    promptMocks.select.mockImplementation((prompt: { message: string; default?: string }) => {
      if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
      if (prompt.message.startsWith('Which table contains')) return Promise.resolve('inventory');
      if (prompt.message.startsWith('Which column is the unique listing id'))
        return Promise.resolve('id');
      if (prompt.message.startsWith('Which column contains the price')) {
        expect(prompt.default).toBe(UNMAPPED_FIELD_VALUE);
        return Promise.resolve(prompt.default);
      }
      if (prompt.message.startsWith('Which column contains the title'))
        return Promise.resolve('title');
      if (prompt.message.startsWith('Which column contains the currency'))
        return Promise.resolve('currency');
      return Promise.resolve(UNMAPPED_FIELD_VALUE);
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockResolvedValue(false);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'inventory',
            kind: 'table',
            rowCount: 1,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              {
                name: 'title',
                type: 'USER-DEFINED',
                isEnum: true,
                nullable: false,
                isPrimaryKey: false,
              },
              {
                name: 'currency',
                type: 'USER-DEFINED',
                isEnum: true,
                nullable: false,
                isPrimaryKey: false,
              },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow(/listing id cannot be used as the price/);
      expect(db.destroy).toHaveBeenCalledOnce();
      expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { columns: [], error: 'has no readable columns' },
    {
      columns: [{ name: 'id', type: 'text', nullable: false, isPrimaryKey: true }],
      error: 'unique listing id "missing" is not a column',
    },
  ])('fails setup before field mapping when $error', async ({ columns, error }) => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = { destroy: vi.fn().mockResolvedValue(undefined) };
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    vi.clearAllMocks();
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('inventory');
      if (message.startsWith('Which column is the unique listing id'))
        return Promise.resolve('missing');
      throw new Error(`Unexpected select prompt: ${message}`);
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockResolvedValue(false);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [{ name: 'inventory', kind: 'materialized view', rowCount: 12000, columns }],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await expect(runWizard()).rejects.toThrow(error);

      expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(error));
      expect(db.destroy).toHaveBeenCalledOnce();
      expect(promptMocks.select).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Which column contains') }),
      );
    } finally {
      consoleError.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('removes deselected inventory mappings when editing an existing configuration', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.clearAllMocks();
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'server:',
        '  port: 4100',
        '  host: 0.0.0.0',
        '  trustedProxies: 10.0.0.0/8',
        'auth:',
        '  apiKeys:',
        '    - key: ${CONNECTOR_API_KEY}',
        '      label: kasbly-production',
        'database:',
        '  type: postgres',
        '  host: ${DB_HOST}',
        '  port: 5432',
        '  database: ${DB_NAME}',
        '  user: ${DB_USER}',
        '  password: ${DB_PASSWORD}',
        '  ssl: false',
        'resources:',
        '  inventory:',
        '    schema: merchant_data',
        '    table: products',
        '    baseFilter: "published = true AND deleted_at IS NULL"',
        '    idColumn: id',
        '    fields:',
        '      title: title',
        '      price: price',
        '      currency: currency',
        '      description: description',
        '    attributes:',
        '      make: "makeEn"',
        '      year: year',
        '      legacy_attribute: legacy_attribute',
        '    searchableColumns: [title, description]',
        '    filterableColumns:',
        '      legacy_attribute: { column: legacy_attribute, type: string }',
        '    relations:',
        '      images:',
        '        schema: merchant_data',
        '        table: product_images',
        '        foreignKey: product_id',
        '        referenceKey: id',
        '        fields: { url: url }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(directory, '.env'),
      'DB_HOST=database.example.com\nDB_NAME=catalog\nDB_USER=reader\nDB_PASSWORD=p@ss#word\nCONNECTOR_API_KEY=kc_existing\nCONNECTOR_DOMAIN=connector.merchant.example\nCONNECTOR_BIND=0.0.0.0\n',
    );

    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('updatedAt'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    // This rerun replaces Caddy, so it keeps the proxy allowlist it already has.
    // Choosing "custom" also means the wizard never asks for a public DNS
    // name (#27229): only the bundled Caddy proxy's start recipe uses one.
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('custom'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      '10.0.0.0/8',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.confirm
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false);
    promptMocks.checkbox
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'published', type: 'boolean', nullable: false, isPrimaryKey: false },
              { name: 'deleted_at', type: 'timestamp', nullable: true, isPrimaryKey: false },
              { name: 'updatedAt', type: 'timestamp', nullable: true, isPrimaryKey: false },
              { name: 'makeEn', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'year', type: 'integer', nullable: true, isPrimaryKey: false },
              { name: 'legacy_attribute', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'product_images_product_id_fkey',
            fromTable: 'product_images',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const generated = yaml.load(
        readFileSync(join(directory, 'connector.config.yml'), 'utf-8'),
      ) as {
        server: { port?: number; trustedProxies?: string };
        resources: { inventory: Record<string, unknown> };
      };
      const inventory = generated.resources.inventory;
      expect(
        loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env')),
      ).toMatchObject({ resources: { inventory: { fields: { title: '"title"' } } } });
      expect(generated.server.port).toBe(4100);
      expect(generated.server.trustedProxies).toBe('10.0.0.0/8');
      expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_PORT']).toBe('4100');
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('curl -fsS http://localhost:4100/health'),
      );
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('on port 4100'));
      // A rerun offers what the operator already deployed with, rather than
      // resetting the connector to the bundled-Caddy defaults.
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('reverse proxy'),
          default: 'custom',
        }),
      );
      expect(promptMocks.input).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Trusted proxy'),
          default: '10.0.0.0/8',
        }),
      );
      // "custom" does not require a public DNS name/Let's-Encrypt domain
      // (#27229): the wizard never prompts for one, and a value from a
      // previous "bundled" run is dropped rather than carried over unused.
      expect(promptMocks.input).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('Public DNS name') }),
      );
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('Restart your npm start process'),
      );
      expect(
        parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_DOMAIN'],
      ).toBeUndefined();
      // The operator's own proxy is on this host, so a CONNECTOR_BIND=0.0.0.0
      // left over from a previous "none" run is dropped, not carried over
      // (#27785) — the Docker port falls back to docker-compose.yml's
      // loopback default.
      expect(
        parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_BIND'],
      ).toBeUndefined();
      expect(inventory.fields).toEqual({
        externalId: '"id"',
        title: '"title"',
        price: '"price"',
        currency: '"currency"',
      });
      expect(inventory).not.toHaveProperty('baseFilter');
      expect(inventory).not.toHaveProperty('attributes');
      expect(promptMocks.checkbox).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining('Select additional columns'),
          choices: expect.arrayContaining([
            expect.objectContaining({ name: 'makeEn (text)', value: 'makeEn', checked: true }),
            expect.objectContaining({ name: 'year (integer)', value: 'year', checked: true }),
          ]),
        }),
      );
      expect(inventory.searchableColumns).toEqual([]);
      expect(inventory).not.toHaveProperty('filterableColumns');
      expect(inventory).not.toHaveProperty('relations');
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('No searchable columns are configured'),
      );
      // Leaving status unmapped makes the whole catalog ACTIVE, and no config key
      // records that choice, so the wizard has to say it out loud.
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'No status column mapped: every listing will be reported as ACTIVE',
        ),
      );
      // GET /inventory sorts by updatedAtColumn (here mapped from the
      // `updatedAt` column) then idColumn DESC — only a composite index built with
      // that exact DESC NULLS LAST clause can serve it (#26520).
      expect(inventory['updatedAtColumn']).toBe('"updatedAt"');
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining(
          'CREATE INDEX CONCURRENTLY kasbly_connector_sort_idx ON "merchant_data"."products" ' +
            '("updatedAt" DESC NULLS LAST, "id" DESC);',
        ),
      );
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('drops a stale sslRejectUnauthorized/sslCa escape hatch when a rerun re-enables TLS verification', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.clearAllMocks();
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'server:',
        '  port: 4100',
        '  host: 0.0.0.0',
        '  trustedProxies: 10.0.0.0/8',
        'auth:',
        '  apiKeys:',
        '    - key: ${CONNECTOR_API_KEY}',
        '      label: kasbly-production',
        'database:',
        '  type: postgres',
        '  host: ${DB_HOST}',
        '  port: 5432',
        '  database: ${DB_NAME}',
        '  user: ${DB_USER}',
        '  password: ${DB_PASSWORD}',
        '  ssl: true',
        '  sslRejectUnauthorized: false',
        '  sslCa: ${DB_SSL_CA}',
        'resources:',
        '  inventory:',
        '    schema: merchant_data',
        '    table: products',
        '    baseFilter: "published = true AND deleted_at IS NULL"',
        '    idColumn: id',
        '    fields:',
        '      title: title',
        '      price: price',
        '      currency: currency',
        '      description: description',
        '    attributes:',
        '      make: "makeEn"',
        '      year: year',
        '      legacy_attribute: legacy_attribute',
        '    searchableColumns: [title, description]',
        '    filterableColumns:',
        '      legacy_attribute: { column: legacy_attribute, type: string }',
        '    relations:',
        '      images:',
        '        schema: merchant_data',
        '        table: product_images',
        '        foreignKey: product_id',
        '        referenceKey: id',
        '        fields: { url: url }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(directory, '.env'),
      'DB_HOST=database.example.com\nDB_NAME=catalog\nDB_USER=reader\nDB_PASSWORD=p@ss#word\nDB_SSL_CA=FAKE-RETIRED-CA-PEM-CONTENTS\nCONNECTOR_API_KEY=kc_existing\nCONNECTOR_DOMAIN=connector.merchant.example\n',
    );

    // Order: dbType, TLS verification mode (requiresTls is now true), table, id
    // column, last-updated timestamp, then the 7 field-mapping prompts, then the
    // reverse-proxy topology.
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('postgres'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('system-ca'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('products'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('id'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    for (const answer of [
      'title',
      'price',
      'currency',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
      '\0unmapped',
    ]) {
      promptMocks.select.mockImplementationOnce(() => Promise.resolve(answer));
    }
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('\0unmapped'));
    promptMocks.select.mockImplementationOnce(() => Promise.resolve('custom'));
    for (const answer of [
      'database.example.com',
      '5432',
      'catalog',
      'reader',
      'merchant_data',
      'connector.merchant.example',
      '10.0.0.0/8',
    ]) {
      promptMocks.input.mockImplementationOnce(() => Promise.resolve(answer));
    }
    // Order: overwriteExisting, requiresTls (now "Yes" — re-enabling verification),
    // usePublished, excludeDeleted, addRelation, generateKey.
    promptMocks.confirm
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false);
    promptMocks.checkbox
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'published', type: 'boolean', nullable: false, isPrimaryKey: false },
              { name: 'deleted_at', type: 'timestamp', nullable: true, isPrimaryKey: false },
              { name: 'makeEn', type: 'text', nullable: true, isPrimaryKey: false },
              { name: 'year', type: 'integer', nullable: true, isPrimaryKey: false },
              { name: 'legacy_attribute', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
          {
            name: 'product_images',
            kind: 'table',
            rowCount: 200,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'product_id', type: 'uuid', nullable: false, isPrimaryKey: false },
              { name: 'url', type: 'text', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'product_images_product_id_fkey',
            fromTable: 'product_images',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const generated = yaml.load(
        readFileSync(join(directory, 'connector.config.yml'), 'utf-8'),
      ) as {
        database: Record<string, unknown>;
      };
      // Choosing "Verify with the system CA store" is the escape-hatch's exit:
      // the regenerated database block must carry no trace of the retired CA or
      // the disabled-verification flag, not merely a falsy value for either.
      expect(generated.database.ssl).toBe(true);
      expect(generated.database).not.toHaveProperty('sslRejectUnauthorized');
      expect(generated.database).not.toHaveProperty('sslCa');
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('maps a status column in a non-public schema without an unqualified read', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    // Knex would parse this name as table `retail` with an alias (#40410).
    const tableName = 'retail as products';
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.clearAllMocks();

    // 30 distinct values: more than the wizard will ask about in one session.
    const distinctStatusValues = Array.from(
      { length: 30 },
      (_, index) => `status-${String(index).padStart(2, '0')}`,
    );
    const first = vi.fn().mockResolvedValue(null);
    const table = vi.fn(() => ({ first }));
    const withSchema = vi.fn(() => ({ table }));
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      // Honour the outer LIMIT bind the way a real database would. A stub that
      // returns every distinct value regardless of the bind hides the bug this
      // covers: when the wizard fetched exactly as many values as it prompts for,
      // the overflow was undetectable and its warning was dead code.
      raw: vi.fn((_sql: string, bindings: unknown[]) =>
        Promise.resolve({
          rows: distinctStatusValues
            .slice(0, Number(bindings[bindings.length - 1]))
            .map((value) => ({ value })),
        }),
      ),
      withSchema,
    });

    const statusAnswers = new Map<string, string>([
      ['status-00', 'ACTIVE'],
      ['status-01', '\0unmapped'],
    ]);
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve(tableName);
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('How should newly observed')) return Promise.resolve('DRAFT');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const statusValueMatch = /^Which Kasbly status matches "(.+)"\?$/.exec(message);
      if (statusValueMatch) {
        return Promise.resolve(statusAnswers.get(statusValueMatch[1]!) ?? 'DRAFT');
      }
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency', 'status'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog_db');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(message.startsWith('Which columns should be searchable') ? ['title'] : []),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: tableName,
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'status', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'description', type: 'text', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      // Pins #25985/#26873: the initial sample must follow the same default sort
      // (recency, falling back to id) as the /health probe's distinctValues call,
      // not an unordered LIMIT served in physical heap order. No updatedAtColumn
      // is mapped here, so the sort collapses onto idColumn alone.
      expect(db.raw).toHaveBeenCalledWith(
        expect.stringContaining('ORDER BY "id" DESC NULLS LAST LIMIT'),
        expect.anything(),
      );
      expect(db.raw).toHaveBeenCalledWith(
        expect.stringContaining(
          `SELECT DISTINCT "value" FROM (SELECT "status" AS "value" FROM "catalog"."${tableName}" ORDER BY`,
        ),
        [
          STATUS_VALUE_SCAN_LIMIT,
          // One past the prompt cap, so an overflowing column is detectable.
          STATUS_VALUE_PROMPT_LIMIT + 1,
        ],
      );
      const statusSample = db.raw.mock.calls.find((call: unknown[]) =>
        String(call[0]).includes('SELECT DISTINCT "value"'),
      );
      expect(String(statusSample?.[0])).not.toContain('IS NOT NULL');

      // Setup completes: the config is written, not lost to a thrown error.
      const generated = yaml.load(
        readFileSync(join(directory, 'connector.config.yml'), 'utf-8'),
      ) as { resources: { inventory: Record<string, unknown> } };
      const inventory = generated.resources.inventory;
      expect(inventory['schema']).toBe('catalog');
      expect(inventory['unknownStatusPolicy']).toBe('DRAFT');

      // Bounded prompting: 26 values come back, 25 are offered, one left unmapped.
      const statusPrompts = promptMocks.select.mock.calls.filter((call: unknown[]) =>
        String((call[0] as { message?: string })?.message ?? '').startsWith(
          'Which Kasbly status matches',
        ),
      );
      expect(statusPrompts).toHaveLength(25);
      const statusValues = inventory['statusValues'] as Record<string, string[]>;
      expect(statusValues['ACTIVE']).toEqual(['status-00']);
      expect(statusValues['DRAFT']).toHaveLength(23);
      expect(statusValues['DRAFT']).not.toContain('status-01');
      expect(statusValues['DRAFT']).not.toContain('status-25');
      // The operator is told the mapping is incomplete. The count is a lower bound:
      // the query stops one past the cap, so the wizard cannot know there are 30.
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining(
          `"status" has more than ${STATUS_VALUE_PROMPT_LIMIT} distinct values`,
        ),
      );
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining('the rest use the unknown-status policy chosen next'),
      );
      // No updatedAtColumn is configured here, so the sort collapses onto idColumn
      // alone — the same column would otherwise appear twice in the ORDER BY/index
      // (buildOrderByClause drops a tiebreaker equal to the sort column itself).
      expect(inventory).not.toHaveProperty('updatedAtColumn');
      expect(consoleLog).toHaveBeenCalledWith(
        expect.stringContaining(
          `CREATE INDEX CONCURRENTLY kasbly_connector_sort_idx ON "catalog"."${tableName}" ` +
            '("id" DESC NULLS LAST);',
        ),
      );
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps every explicitly unmapped English status out of ACTIVE after saving and loading', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sourceStatuses = ['active', 'sold', 'draft', 'reserved', 'expired'];
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('How should newly observed')) return Promise.resolve('DRAFT');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('none');
      const field = /^Which column contains the (\w+)\?$/.exec(message)?.[1];
      return Promise.resolve(
        field && ['title', 'price', 'currency', 'status'].includes(field)
          ? field
          : UNMAPPED_FIELD_VALUE,
      );
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('password');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockResolvedValue([]);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        raw: vi.fn().mockResolvedValue({ rows: sourceStatuses.map((value) => ({ value })) }),
      }) as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 5,
            columns: ['id', 'title', 'price', 'currency', 'status'].map((name) => ({
              name,
              type: name === 'price' ? 'numeric' : 'text',
              nullable: false,
              isPrimaryKey: name === 'id',
            })),
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const configPath = join(directory, 'connector.config.yml');
      expect(readFileSync(configPath, 'utf-8')).toContain('statusValues: {}');
      // Uses loadConfig with the generated .env, just as the next startup does.
      const inventory = loadExistingSetupConfig(configPath, join(directory, '.env')).resources
        .inventory;
      expect(inventory.statusValues).toEqual({});
      expect(inventory.unmappedStatusValues).toEqual([...sourceStatuses].sort());
      expect(inventory.unknownStatusPolicy).toBe('DRAFT');
      for (const status of sourceStatuses) {
        expect(
          mapRowToInventoryItem(
            { id: status, title: 'Listing', price: 100, currency: 'SAR', status },
            inventory,
            new Map(),
          ).status,
        ).toBe('DRAFT');
      }
      expect(buildQuery({ 'filter.status': 'ACTIVE' }, inventory).conditions).toEqual([
        { column: '1', operator: '=', value: 0 },
      ]);
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('samples status values in recency order, so a status only on recently-updated rows is still offered for mapping (#25985)', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    vi.clearAllMocks();

    // A real, unordered `LIMIT` scan over a large table reads rows in physical
    // heap order and would only ever see this catalogue's overwhelming majority
    // value, 'AVAILABLE'. 'UNDER_OFFER' only appears on a handful of
    // recently-updated rows — first under the resource's default recency sort,
    // but nowhere near the front of the table's heap order. The stub below
    // stands in for a real database: it returns 'UNDER_OFFER' only when the
    // query text actually carries the ORDER BY the runtime `/health` probe
    // uses. Without that clause (the pre-fix behaviour), it falls back to the
    // heap-order-only sample, 'UNDER_OFFER' is never seen, the prompt for it
    // below never fires, and this test fails.
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
      raw: vi.fn((sql: string) => {
        const isSortedByRecency = /ORDER BY .*"updated_at" DESC NULLS LAST, "id" DESC LIMIT/.test(
          sql,
        );
        const includesBlank = !sql.includes('IS NOT NULL');
        const values = isSortedByRecency
          ? includesBlank
            ? [null, '', '   ', 'UNDER_OFFER', 'AVAILABLE']
            : ['UNDER_OFFER', 'AVAILABLE']
          : ['AVAILABLE'];
        return Promise.resolve({ rows: values.map((value) => ({ value })) });
      }),
    });

    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('Which column is the last-updated')) {
        return Promise.resolve('updated_at');
      }
      if (message.startsWith('How should newly observed')) return Promise.resolve('DRAFT');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      if (message === 'Which Kasbly status matches blank?') return Promise.resolve('ACTIVE');
      if (message === 'Which Kasbly status matches "UNDER_OFFER"?') {
        return Promise.resolve('RESERVED');
      }
      if (message === 'Which Kasbly status matches "AVAILABLE"?') return Promise.resolve('ACTIVE');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency', 'status'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog_db');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('catalog');
      if (message.startsWith('Public DNS name')) {
        return Promise.resolve('connector.merchant.example');
      }
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(message.startsWith('Which columns should be searchable') ? ['title'] : []),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 100,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'status', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'updated_at', type: 'timestamp', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Which Kasbly status matches "UNDER_OFFER"?' }),
      );
      const generated = yaml.load(
        readFileSync(join(directory, 'connector.config.yml'), 'utf-8'),
      ) as { resources: { inventory: Record<string, unknown> } };
      const statusValues = generated.resources.inventory['statusValues'] as Record<
        string,
        string[]
      >;
      expect(statusValues['RESERVED']).toEqual(['UNDER_OFFER']);
      expect(statusValues['ACTIVE']).toEqual(['', 'AVAILABLE']);
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  async function rerunStatusMappingSetup(options: {
    sampleValues: unknown[];
    statusAnswers?: Record<string, string>;
    /** Answer to "How should X and Y be mapped?" when two spellings disagree. */
    conflictResolution?: 'same' | 'both';
    /** Status chosen for both spellings when `conflictResolution` is `both`. */
    sharedStatus?: string;
    statusColumn?: string;
    extraColumns?: Array<{
      name: string;
      type: string;
      nullable: boolean;
      isPrimaryKey: boolean;
    }>;
  }) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const statusColumn = options.statusColumn ?? 'status';
    vi.clearAllMocks();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    writeFileSync(
      join(directory, 'connector.config.yml'),
      [
        'version: 1',
        'auth:',
        '  apiKeys:',
        '    - key: ${CONNECTOR_API_KEY}',
        '      label: kasbly-production',
        'database:',
        '  type: postgres',
        '  host: database.example.com',
        '  port: 5432',
        '  database: catalog',
        '  user: reader',
        '  password: ${DB_PASSWORD}',
        '  ssl: false',
        'resources:',
        '  inventory:',
        '    schema: public',
        '    table: products',
        '    idColumn: id',
        '    fields:',
        '      title: title',
        '      price: price',
        '      currency: currency',
        '      status: status',
        '    statusValues:',
        '      ACTIVE: [for_sale, available]',
        '      SOLD: [sold]',
        '    unknownStatusPolicy: DRAFT',
        '    filterableColumns:',
        '      status: { column: status, type: string }',
        '',
      ].join('\n'),
    );
    writeFileSync(
      join(directory, '.env'),
      'DB_PASSWORD=p@ss#word\nCONNECTOR_API_KEY=kc_existing\n',
    );
    promptMocks.select.mockImplementation((prompt: { message: string; default?: string }) => {
      const { message } = prompt;
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) {
        return Promise.resolve('id');
      }
      if (message.startsWith('How should newly observed')) {
        return Promise.resolve(prompt.default ?? 'DRAFT');
      }
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('none');
      if (/^How should .+ and .+ be mapped\?$/.test(message)) {
        return Promise.resolve(options.conflictResolution ?? 'same');
      }
      if (message.startsWith('Which Kasbly status matches both')) {
        return Promise.resolve(options.sharedStatus ?? UNMAPPED_FIELD_VALUE);
      }
      const statusMatch = /^Which Kasbly status matches (?:"(.+)"|blank)\?$/.exec(message);
      if (statusMatch) {
        const token = message.includes('blank') ? '' : statusMatch[1]!;
        return Promise.resolve(
          options.statusAnswers?.[token] ?? prompt.default ?? UNMAPPED_FIELD_VALUE,
        );
      }
      const field = /^Which column contains the (\w+)\?$/.exec(message)?.[1];
      if (field === 'status') return Promise.resolve(statusColumn);
      if (field && ['title', 'price', 'currency'].includes(field)) {
        return Promise.resolve(field);
      }
      return Promise.resolve(UNMAPPED_FIELD_VALUE);
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Which columns should be searchable'))
        return Promise.resolve(['title']);
      if (message.startsWith('Which filters should be available'))
        return Promise.resolve(['status']);
      return Promise.resolve([]);
    });
    vi.mocked(introspectDatabase).mockResolvedValue({
      db: Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        raw: vi.fn().mockResolvedValue({
          rows: options.sampleValues.map((value) => ({ value })),
        }),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
      }) as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 3,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              { name: 'status', type: 'varchar', nullable: false, isPrimaryKey: false },
              ...(options.extraColumns ?? []),
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });
    try {
      process.chdir(directory);
      await runWizard();
      return loadExistingSetupConfig(
        join(directory, 'connector.config.yml'),
        join(directory, '.env'),
      ).resources.inventory;
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  function listingStatus(
    inventory: ReturnType<typeof loadExistingSetupConfig>['resources']['inventory'],
    status: string,
    statusColumn = 'status',
  ) {
    return mapRowToInventoryItem(
      { id: status, title: 'Listing', price: 100, currency: 'SAR', [statusColumn]: status },
      inventory,
      new Map(),
    ).status;
  }

  it('keeps a saved status mapping when that token is absent from the current sample', async () => {
    const inventory = await rerunStatusMappingSetup({ sampleValues: ['available'] });

    expect(inventory.statusValues).toEqual({
      ACTIVE: ['available', 'for_sale'],
      SOLD: ['sold'],
    });
    expect(listingStatus(inventory, 'for_sale')).toBe('ACTIVE');
    expect(listingStatus(inventory, 'available')).toBe('ACTIVE');
    expect(buildQuery({ 'filter.status': 'ACTIVE' }, inventory).conditions).toEqual([
      { column: '"status"', operator: 'IN', value: ['available', 'for_sale'] },
    ]);
  });

  it('honors an explicit Leave-unmapped answer instead of restoring the saved mapping', async () => {
    const inventory = await rerunStatusMappingSetup({
      sampleValues: ['for_sale'],
      statusAnswers: { for_sale: UNMAPPED_FIELD_VALUE },
    });

    expect(inventory.statusValues).toEqual({
      ACTIVE: ['available'],
      SOLD: ['sold'],
    });
    expect(listingStatus(inventory, 'for_sale')).toBe('DRAFT');
    expect(listingStatus(inventory, 'available')).toBe('ACTIVE');
  });

  it('uses the new status for a remapped presented token and keeps unprompted siblings', async () => {
    const inventory = await rerunStatusMappingSetup({
      sampleValues: ['for_sale'],
      statusAnswers: { for_sale: 'SOLD' },
    });

    expect(inventory.statusValues).toEqual({
      SOLD: ['for_sale', 'sold'],
      ACTIVE: ['available'],
    });
    expect(listingStatus(inventory, 'for_sale')).toBe('SOLD');
    expect(listingStatus(inventory, 'available')).toBe('ACTIVE');
    expect(buildQuery({ 'filter.status': 'ACTIVE' }, inventory).conditions).toEqual([
      { column: '"status"', operator: 'IN', value: ['available'] },
    ]);
  });

  it('keeps two spellings of one source code on a single status when setup answers disagree', async () => {
    const inventory = await rerunStatusMappingSetup({
      sampleValues: ['R', 'r'],
      statusAnswers: { R: 'ACTIVE', r: 'SOLD' },
      conflictResolution: 'same',
    });

    expect(inventory.statusValues).toEqual({
      ACTIVE: ['R', 'r', 'for_sale', 'available'],
      SOLD: ['sold'],
    });
    expect(listingStatus(inventory, 'R')).toBe('ACTIVE');
    expect(listingStatus(inventory, 'r')).toBe('ACTIVE');
    expect(buildQuery({ 'filter.status': 'SOLD' }, inventory).conditions).toEqual([
      { column: '"status"', operator: 'IN', value: ['sold'] },
    ]);
  });

  it('lets the owner remap both spellings of a conflicting source code', async () => {
    const inventory = await rerunStatusMappingSetup({
      sampleValues: ['R', 'r'],
      statusAnswers: { R: 'ACTIVE', r: 'SOLD' },
      conflictResolution: 'both',
      sharedStatus: 'SOLD',
    });

    expect(inventory.statusValues).toEqual({
      SOLD: ['R', 'r', 'sold'],
      ACTIVE: ['for_sale', 'available'],
    });
    expect(listingStatus(inventory, 'R')).toBe('SOLD');
    expect(listingStatus(inventory, 'r')).toBe('SOLD');
  });

  it('does not carry saved status mappings when the status column changed', async () => {
    const inventory = await rerunStatusMappingSetup({
      sampleValues: ['in_stock'],
      statusColumn: 'availability',
      extraColumns: [
        { name: 'availability', type: 'varchar', nullable: false, isPrimaryKey: false },
      ],
    });

    // `in_stock` is preselected by its name; nothing comes from the old column.
    expect(inventory.statusValues).toEqual({ ACTIVE: ['in_stock'] });
    expect(listingStatus(inventory, 'for_sale', 'availability')).toBe('DRAFT');
    expect(listingStatus(inventory, 'in_stock', 'availability')).toBe('ACTIVE');
  });

  it.each([true, false])(
    'writes filters with boolean opt-out (%s)',
    async (enableBooleanFilter) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const db = Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        withSchema: vi.fn(() => ({
          table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
        })),
      });
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);

      vi.clearAllMocks();
      promptMocks.select.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('cars');
        if (message.startsWith('Which column is the unique listing id')) {
          return Promise.resolve('id');
        }
        if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
        const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
        if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
          return Promise.resolve(fieldMatch[1]);
        }
        return Promise.resolve('\0unmapped');
      });
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        if (message.startsWith('Public DNS name')) {
          return Promise.resolve('connector.merchant.example');
        }
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('p@ss#word');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(!message.startsWith('Does this database require TLS')),
      );
      promptMocks.checkbox.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Select additional'))
          return Promise.resolve(['mileage', 'waterproof', 'color']);
        if (message.startsWith('Which columns should be searchable'))
          return Promise.resolve(['title']);
        // Regression coverage (issue #25601): the mapped-attribute column 'mileage'
        // resolves to the canonical filter names minKilometers/maxKilometers, not
        // the raw column name (minMileage/maxMileage). Select them here so the
        // generated config's filterableColumns block can be asserted below.
        if (message.startsWith('Which filters should be available'))
          return Promise.resolve([
            'minKilometers',
            'maxKilometers',
            'color',
            ...(enableBooleanFilter ? ['waterproof'] : []),
          ]);
        return Promise.resolve([]);
      });
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: db as never,
        result: {
          tables: [
            {
              name: 'cars',
              kind: 'table',
              rowCount: 40,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
                { name: 'mileage', type: 'integer', nullable: true, isPrimaryKey: false },
                { name: 'waterproof', type: 'boolean', nullable: true, isPrimaryKey: false },
                { name: 'color', type: 'text', nullable: true, isPrimaryKey: false },
              ],
            },
          ],
          foreignKeys: [],
        },
        retriedWithTls: false,
      });

      try {
        process.chdir(directory);
        await runWizard();

        const generated = yaml.load(
          readFileSync(join(directory, 'connector.config.yml'), 'utf-8'),
        ) as {
          resources: {
            inventory: {
              attributes?: Record<string, string>;
              filterableColumns?: Record<string, { column: string; type: string }>;
            };
          };
        };
        expect(generated.resources.inventory.attributes).toEqual({
          kilometers: '"mileage"',
          waterproof: '"waterproof"',
          color: '"color"',
        });
        expect(generated.resources.inventory.attributes).not.toHaveProperty('mileage');
        expect(promptMocks.checkbox).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('Select additional columns'),
            choices: expect.arrayContaining([
              expect.objectContaining({
                name: 'mileage (integer)',
                value: 'mileage',
                checked: true,
              }),
            ]),
          }),
        );
        // The bug (#25601): the additionalAttributes loop overwrote the canonical
        // mapping ('kilometers') with the raw column name ('mileage'), so the
        // generated filterableColumns keys were minMileage/maxMileage instead of
        // minKilometers/maxKilometers — which Kasbly's API never sends.
        expect(generated.resources.inventory.filterableColumns).toEqual(
          expect.objectContaining({
            minKilometers: { column: '"mileage"', type: 'gte' },
            maxKilometers: { column: '"mileage"', type: 'lte' },
            color: { column: '"color"', type: 'string' },
          }),
        );
        expect(promptMocks.checkbox).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('Which filters should be available'),
            choices: expect.arrayContaining([
              expect.objectContaining({ value: 'waterproof', checked: true }),
            ]),
          }),
        );
        if (enableBooleanFilter) {
          expect(generated.resources.inventory.filterableColumns).toHaveProperty('waterproof', {
            column: '"waterproof"',
            type: 'string',
          });
        } else {
          expect(generated.resources.inventory.filterableColumns).not.toHaveProperty('waterproof');
        }
        expect(generated.resources.inventory.filterableColumns).not.toHaveProperty('minMileage');
        expect(generated.resources.inventory.filterableColumns).not.toHaveProperty('maxMileage');
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('rejects a blank manual API key and writes a config loadConfig can start', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('none');
      const field = /^Which column contains the (\w+)\?$/.exec(message)?.[1];
      return Promise.resolve(
        field && ['title', 'price', 'currency'].includes(field) ? field : '\0unmapped',
      );
    });
    promptMocks.input.mockImplementation(
      ({ message, validate }: { message: string; validate?: (value: string) => true | string }) => {
        if (message === 'Enter your API key:') {
          expect(validate?.('')).not.toBe(true);
          expect(validate?.('   ')).not.toBe(true);
          expect(validate?.('kc_manual')).toBe(true);
          return Promise.resolve('  kc_manual  ');
        }
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        return Promise.resolve('reader');
      },
    );
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(
        !message.startsWith('Does this database require TLS') &&
          !message.startsWith('Generate API key'),
      ),
    );
    promptMocks.checkbox.mockResolvedValue([]);
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: Object.assign(vi.fn(), { destroy: vi.fn().mockResolvedValue(undefined) }) as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 10,
            columns: [
              { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });

    try {
      process.chdir(directory);
      await runWizard();

      const envPath = join(directory, '.env');
      const configPath = join(directory, 'connector.config.yml');
      const envValues = parse(readFileSync(envPath, 'utf-8'));
      expect(envValues['CONNECTOR_API_KEY']).toBe('kc_manual');
      const added: string[] = [];
      for (const [name, value] of Object.entries(envValues)) {
        if (process.env[name] === undefined) {
          process.env[name] = value;
          added.push(name);
        }
      }
      try {
        expect(loadConfig(configPath).auth.apiKeys[0]?.key).toBe('kc_manual');
      } finally {
        for (const name of added) delete process.env[name];
      }
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // #27229: only the bundled Caddy topology's traffic actually arrives from
  // Caddy's internal address (CONNECTOR_CADDY_IPV4, default 172.30.0.2). Telling
  // a "custom"/"none" operator to run `docker compose up -d` anyway starts a
  // proxy the connector no longer trusts, so every request collapses onto
  // Caddy's IP for rate limiting and the audit log. These three cases pin the
  // topology-specific next steps.
  describe('topology-specific "next steps" (#27229)', () => {
    /** Minimal happy-path prompt wiring shared by the three topology cases below. */
    function mockMinimalRunPrompts(
      topology: 'bundled' | 'custom' | 'none',
      extraColumns: IntrospectedColumn[] = [],
    ): void {
      promptMocks.select.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('products');
        if (message.startsWith('Which column is the unique listing id')) {
          return Promise.resolve('id');
        }
        if (message.startsWith('Which reverse proxy')) return Promise.resolve(topology);
        if (message.startsWith('What should setup do with the staged API key')) {
          return Promise.resolve('keep');
        }
        const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
        if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
          return Promise.resolve(fieldMatch[1]);
        }
        return Promise.resolve('\0unmapped');
      });
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        if (message.startsWith('Public DNS name')) {
          return Promise.resolve('connector.merchant.example');
        }
        if (message.startsWith('Trusted proxy')) return Promise.resolve('203.0.113.5');
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('p@ss#word');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(!message.startsWith('Does this database require TLS')),
      );
      promptMocks.checkbox.mockResolvedValue([]);
      vi.mocked(introspectDatabase).mockResolvedValueOnce({
        db: Object.assign(vi.fn(), { destroy: vi.fn().mockResolvedValue(undefined) }) as never,
        result: {
          tables: [
            {
              name: 'products',
              kind: 'table',
              rowCount: 10,
              columns: [
                { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: true },
                { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
                ...extraColumns,
              ],
            },
          ],
          foreignKeys: [],
        },
        retriedWithTls: false,
      });
    }

    it('publishes, health-checks, and proxies CONNECTOR_PORT rather than a hardcoded 4000', () => {
      const connectorRoot = fileURLToPath(new URL('../../..', import.meta.url));
      const compose = readFileSync(join(connectorRoot, 'docker-compose.yml'), 'utf-8');
      expect(compose).toContain('${CONNECTOR_PORT:-4000}');
      expect(compose).toContain('http://localhost:${CONNECTOR_PORT:-4000}/health');
      expect(compose).toContain('CONNECTOR_PORT: ${CONNECTOR_PORT:-4000}');
      expect(compose).not.toContain(':4000:4000');
      expect(compose).not.toContain('localhost:4000/health');
      const caddyfile = readFileSync(join(connectorRoot, 'Caddyfile'), 'utf-8');
      expect(caddyfile).toContain('{$CONNECTOR_PORT:4000}');
      expect(caddyfile).not.toContain('connector:4000');
    });

    it('interpolates the Compose subnet and static addresses so two projects can coexist (#40615)', () => {
      const connectorRoot = fileURLToPath(new URL('../../..', import.meta.url));
      const compose = readFileSync(join(connectorRoot, 'docker-compose.yml'), 'utf-8');
      expect(compose).toContain('${CONNECTOR_NETWORK_SUBNET:-172.30.0.0/24}');
      expect(compose).toContain('${CONNECTOR_CADDY_IPV4:-172.30.0.2}');
      expect(compose).toContain('${CONNECTOR_IPV4:-172.30.0.3}');
      expect(compose).not.toContain('ipv4_address: 172.30.0.2');
      expect(compose).not.toContain('ipv4_address: 172.30.0.3');
      expect(compose).not.toContain('subnet: 172.30.0.0/24');
    });

    it('keeps free-text search disabled when a rerun accepts the saved empty selection', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      const sku = { name: 'sku', type: 'text', nullable: false, isPrimaryKey: false };
      mockMinimalRunPrompts('none', [sku]);
      const configPath = join(directory, 'connector.config.yml');
      const envPath = join(directory, '.env');

      try {
        process.chdir(directory);
        await runWizard();
        expect(promptMocks.checkbox).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('Which columns should be searchable'),
            choices: expect.arrayContaining([
              expect.objectContaining({ value: 'title', checked: true }),
              expect.objectContaining({ value: 'sku', checked: true }),
            ]),
          }),
        );
        const firstInventory = loadExistingSetupConfig(configPath, envPath).resources.inventory;

        mockMinimalRunPrompts('none', [sku]);
        promptMocks.confirm.mockImplementation(({ message, default: value }) =>
          Promise.resolve(
            message.startsWith('Existing connector configuration') || (value ?? true),
          ),
        );
        promptMocks.checkbox.mockImplementation(
          ({
            message,
            choices,
          }: {
            message: string;
            choices: { value: string; checked: boolean }[];
          }) =>
            Promise.resolve(
              message.startsWith('Which columns should be searchable')
                ? choices.filter((choice) => choice.checked).map((choice) => choice.value)
                : [],
            ),
        );
        await runWizard();

        expect(firstInventory.searchableColumns).toEqual([]);
        const inventory = loadExistingSetupConfig(configPath, envPath).resources.inventory;
        expect(inventory.searchableColumns).toEqual([]);
        expect(buildQuery({ search: 'lamp' }, inventory)).toMatchObject({
          ignoredFilters: ['search'],
          conditions: [],
        });
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it.each([
      ['mapping-only', 'bundled', 'docker compose restart connector'],
      ['stage key', 'bundled', 'docker compose up -d --force-recreate connector'],
      ['retire key', 'bundled', 'docker compose up -d --force-recreate connector'],
      ['discard key', 'bundled', 'docker compose up -d --force-recreate connector'],
      ['database host', 'bundled', 'docker compose up -d --force-recreate connector'],
      ['database password', 'bundled', 'docker compose up -d --force-recreate connector'],
      ['TLS CA', 'bundled', 'docker compose up -d --force-recreate connector'],
      ['domain', 'bundled', 'docker compose up -d --force-recreate connector caddy'],
      ['listen port', 'bundled', 'docker compose up -d --force-recreate connector caddy'],
      ['stage key', 'none', 'docker compose up -d --force-recreate connector'],
      ['stage key', 'custom', 'docker compose up -d --force-recreate connector'],
      ['CONFIG_PATH move', 'bundled', 'docker compose up -d --force-recreate connector'],
    ] as const)('reloads a %s rerun with %s using %s', async (change, topology, command) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts(topology);

      try {
        process.chdir(directory);
        await runWizard();
        const envPath = join(directory, '.env');
        const configPath = join(directory, 'connector.config.yml');
        if (change === 'retire key' || change === 'discard key') {
          writeFileSync(
            envPath,
            `${readFileSync(envPath, 'utf-8')}CONNECTOR_API_KEY_PENDING=kc_pending\n`,
          );
        }
        if (change === 'database password') {
          // A retained config literal takes precedence over the old env value.
          const config = yaml.load(readFileSync(configPath, 'utf-8')) as {
            database: { password: string };
          };
          config.database.password = 'new-database-password';
          writeFileSync(configPath, yaml.dump(config));
        }
        if (change === 'listen port') {
          const config = yaml.load(readFileSync(configPath, 'utf-8')) as {
            server: { port: number };
          };
          config.server.port = 4107;
          writeFileSync(configPath, yaml.dump(config));
        }
        if (change === 'CONFIG_PATH move') {
          // The existing container still mounts connector.config.yml (#39830).
          renameSync(configPath, join(directory, 'live.config.yml'));
          writeFileSync(
            envPath,
            `${readFileSync(envPath, 'utf-8')}CONFIG_PATH=./live.config.yml\n`,
          );
        }
        const originalEnv = parse(readFileSync(envPath, 'utf-8'));
        consoleLog.mockClear();
        mockMinimalRunPrompts(topology);
        promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
          if (message.startsWith('Does this database require TLS'))
            return Promise.resolve(change === 'TLS CA');
          if (message.startsWith('Generate and stage'))
            return Promise.resolve(change === 'stage key');
          return Promise.resolve(true);
        });
        const select = promptMocks.select.getMockImplementation()!;
        promptMocks.select.mockImplementation((prompt) => {
          if (prompt.message.startsWith('What should setup do with the staged API key')) {
            return Promise.resolve(
              change === 'retire key' ? 'retire' : change === 'discard key' ? 'discard' : 'keep',
            );
          }
          if (change === 'TLS CA' && prompt.message.startsWith('TLS certificate verification')) {
            return Promise.resolve('custom-ca');
          }
          return select(prompt);
        });
        const input = promptMocks.input.getMockImplementation()!;
        promptMocks.input.mockImplementation((prompt) => {
          if (change === 'database host' && prompt.message.startsWith('Host'))
            return Promise.resolve('localhost');
          if (change === 'domain' && prompt.message.startsWith('Public DNS name'))
            return Promise.resolve('new.merchant.example');
          if (prompt.message.startsWith('Path to the PEM CA'))
            return Promise.resolve(join(directory, 'ca.pem'));
          return input(prompt);
        });
        if (change === 'TLS CA') {
          writeFileSync(
            join(directory, 'ca.pem'),
            '-----BEGIN CERTIFICATE-----\nmerchant-ca\n-----END CERTIFICATE-----',
          );
        }
        // Rewrite formatting without changing values; only the mapping changes.
        if (change === 'mapping-only') {
          writeFileSync(
            envPath,
            `# Operator comment\n${Object.entries(originalEnv)
              .reverse()
              .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
              .join('\n')}\n`,
          );
          promptMocks.checkbox.mockImplementation(({ message }) =>
            Promise.resolve(
              message.startsWith('Which columns should be searchable') ? ['title'] : [],
            ),
          );
        }
        await runWizard();

        expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining(command));
        if (change !== 'mapping-only') {
          expect(consoleLog).not.toHaveBeenCalledWith(
            expect.stringContaining('docker compose restart connector'),
          );
          if (change !== 'domain' && change !== 'listen port')
            expect(consoleLog).not.toHaveBeenCalledWith(expect.stringContaining('connector caddy'));
        }
        const env = parse(readFileSync(envPath, 'utf-8'));
        if (change === 'mapping-only') {
          expect(env).toEqual(originalEnv);
          expect(
            loadExistingSetupConfig(configPath, envPath).resources.inventory.searchableColumns,
          ).toEqual(['"title"']);
        }
        if (change === 'CONFIG_PATH move') expect(env).toEqual(originalEnv);
        if (change === 'stage key') expect(env['CONNECTOR_API_KEY_PENDING']).toMatch(/^kc_/);
        if (change === 'retire key') {
          expect(env['CONNECTOR_API_KEY']).toBe('kc_pending');
          expect(env['CONNECTOR_API_KEY_PENDING']).toBeUndefined();
        }
        if (change === 'discard key') {
          expect(env['CONNECTOR_API_KEY']).toBe(originalEnv['CONNECTOR_API_KEY']);
          expect(env['CONNECTOR_API_KEY_PENDING']).toBeUndefined();
        }
        if (change === 'database host')
          expect(env['CONNECTOR_CONTAINER_DB_HOST']).toBe('host.docker.internal');
        if (change === 'database password')
          expect(env['DB_PASSWORD']).toBe('new-database-password');
        if (change === 'TLS CA') expect(env['DB_SSL_CA']).toContain('merchant-ca');
        if (change === 'domain') expect(env['CONNECTOR_DOMAIN']).toBe('new.merchant.example');
        if (change === 'listen port') {
          expect(env['CONNECTOR_PORT']).toBe('4107');
          expect(loadExistingSetupConfig(configPath, envPath).server.port).toBe(4107);
        }
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it.each([
      {
        change: 'mapping-only' as const,
        expected: [
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
          { key: '${REPORTING_API_KEY}', label: 'reporting' },
        ],
      },
      {
        change: 'stage key' as const,
        expected: [
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
          { key: '${CONNECTOR_API_KEY_PENDING}', label: 'kasbly-pending' },
          { key: '${REPORTING_API_KEY}', label: 'reporting' },
        ],
      },
      {
        change: 'retire key' as const,
        expected: [
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
          { key: '${REPORTING_API_KEY}', label: 'reporting' },
        ],
      },
      {
        change: 'discard key' as const,
        expected: [
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
          { key: '${REPORTING_API_KEY}', label: 'reporting' },
        ],
      },
    ])(
      'keeps a separately labeled reporting key across a $change rerun (#38640)',
      async ({ change, expected }) => {
        const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
        const previousDirectory = process.cwd();
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.clearAllMocks();
        mockMinimalRunPrompts('none');

        try {
          process.chdir(directory);
          await runWizard();
          const envPath = join(directory, '.env');
          const configPath = join(directory, 'connector.config.yml');
          const generated = yaml.load(readFileSync(configPath, 'utf-8')) as {
            auth: { apiKeys: Array<{ key: string; label: string }> };
          };
          generated.auth.apiKeys.push({ key: '${REPORTING_API_KEY}', label: 'reporting' });
          writeFileSync(configPath, yaml.dump(generated, { lineWidth: 120, quoteStyle: 'double' }));
          writeFileSync(
            envPath,
            `${readFileSync(envPath, 'utf-8')}REPORTING_API_KEY=kc_reporting\n${
              change === 'retire key' || change === 'discard key'
                ? 'CONNECTOR_API_KEY_PENDING=kc_pending\n'
                : ''
            }`,
          );

          mockMinimalRunPrompts('none');
          const select = promptMocks.select.getMockImplementation()!;
          promptMocks.select.mockImplementation((prompt) =>
            prompt.message.startsWith('What should setup do with the staged API key')
              ? Promise.resolve(
                  change === 'retire key'
                    ? 'retire'
                    : change === 'discard key'
                      ? 'discard'
                      : 'keep',
                )
              : select(prompt),
          );
          promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
            if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
            if (message.startsWith('Generate and stage'))
              return Promise.resolve(change === 'stage key');
            return Promise.resolve(true);
          });
          if (change === 'mapping-only') {
            promptMocks.checkbox.mockImplementation(({ message }) =>
              Promise.resolve(
                message.startsWith('Which columns should be searchable') ? ['title'] : [],
              ),
            );
          }
          await runWizard();

          const rewritten = yaml.load(readFileSync(configPath, 'utf-8')) as {
            auth: { apiKeys: Array<{ key: string; label: string }> };
          };
          expect(rewritten.auth.apiKeys).toEqual(expected);
          const loaded = loadExistingSetupConfig(configPath, envPath);
          expect(findMatchingKey('kc_reporting', loaded.auth.apiKeys)?.label).toBe('reporting');
        } finally {
          consoleLog.mockRestore();
          process.chdir(previousDirectory);
          rmSync(directory, { recursive: true, force: true });
        }
      },
    );

    it('discards a staged key then stages a replacement, keeping extra labeled keys', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('bundled');

      try {
        process.chdir(directory);
        await runWizard();
        const envPath = join(directory, '.env');
        const configPath = join(directory, 'connector.config.yml');
        const liveKey = parse(readFileSync(envPath, 'utf-8'))['CONNECTOR_API_KEY']!;
        const generated = yaml.load(readFileSync(configPath, 'utf-8')) as {
          auth: { apiKeys: Array<{ key: string; label: string }> };
        };
        generated.auth.apiKeys.push({ key: '${REPORTING_API_KEY}', label: 'reporting' });
        writeFileSync(configPath, yaml.dump(generated, { lineWidth: 120, quoteStyle: 'double' }));
        writeFileSync(
          envPath,
          `${readFileSync(envPath, 'utf-8')}REPORTING_API_KEY=kc_reporting\nCONNECTOR_API_KEY_PENDING=kc_pending\n`,
        );

        mockMinimalRunPrompts('bundled');
        const select = promptMocks.select.getMockImplementation()!;
        promptMocks.select.mockImplementation((prompt) =>
          prompt.message.startsWith('What should setup do with the staged API key')
            ? Promise.resolve('discard')
            : select(prompt),
        );
        promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
          if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
          if (message.startsWith('Generate and stage')) return Promise.resolve(false);
          return Promise.resolve(true);
        });
        consoleLog.mockClear();
        await runWizard();

        const discardedEnv = parse(readFileSync(envPath, 'utf-8'));
        expect(discardedEnv['CONNECTOR_API_KEY']).toBe(liveKey);
        expect(discardedEnv['CONNECTOR_API_KEY_PENDING']).toBeUndefined();
        expect(discardedEnv['REPORTING_API_KEY']).toBe('kc_reporting');
        expect(
          (
            yaml.load(readFileSync(configPath, 'utf-8')) as {
              auth: { apiKeys: Array<{ key: string; label: string }> };
            }
          ).auth.apiKeys,
        ).toEqual([
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
          { key: '${REPORTING_API_KEY}', label: 'reporting' },
        ]);
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Discarded the staged API key'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('docker compose up -d --force-recreate connector'),
        );

        mockMinimalRunPrompts('bundled');
        promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
          if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
          if (message.startsWith('Generate and stage')) return Promise.resolve(true);
          return Promise.resolve(true);
        });
        consoleLog.mockClear();
        await runWizard();

        const stagedEnv = parse(readFileSync(envPath, 'utf-8'));
        expect(stagedEnv['CONNECTOR_API_KEY']).toBe(liveKey);
        expect(stagedEnv['CONNECTOR_API_KEY_PENDING']).toMatch(/^kc_/);
        expect(stagedEnv['CONNECTOR_API_KEY_PENDING']).not.toBe('kc_pending');
        expect(
          (
            yaml.load(readFileSync(configPath, 'utf-8')) as {
              auth: { apiKeys: Array<{ key: string; label: string }> };
            }
          ).auth.apiKeys,
        ).toEqual([
          { key: '${CONNECTOR_API_KEY}', label: 'kasbly-current' },
          { key: '${CONNECTOR_API_KEY_PENDING}', label: 'kasbly-pending' },
          { key: '${REPORTING_API_KEY}', label: 'reporting' },
        ]);
        expect(
          findMatchingKey('kc_reporting', loadExistingSetupConfig(configPath, envPath).auth.apiKeys)
            ?.label,
        ).toBe('reporting');
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringMatching(/^✓ New staged API key: kc_/),
        );
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    /** First run, then `editEnv` rewrites `.env` and a rerun chooses to retire the old key. */
    async function retireOverEnv(
      editEnv: (env: string) => string,
      verify: (run: {
        rerun: Promise<void>;
        directory: string;
        edited: string;
        consoleLog: ReturnType<typeof vi.spyOn>;
      }) => Promise<void>,
    ): Promise<void> {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('none');
      try {
        process.chdir(directory);
        await runWizard();
        const envPath = join(directory, '.env');
        const edited = editEnv(readFileSync(envPath, 'utf-8'));
        writeFileSync(envPath, edited);
        consoleLog.mockClear();
        mockMinimalRunPrompts('none');
        const select = promptMocks.select.getMockImplementation()!;
        promptMocks.select.mockImplementation((prompt) =>
          prompt.message.startsWith('What should setup do with the staged API key')
            ? Promise.resolve('retire')
            : select(prompt),
        );
        await verify({ rerun: runWizard(), directory, edited, consoleLog });
      } finally {
        consoleLog.mockRestore();
        consoleError.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    }

    const RETIRED = expect.stringContaining('Retired the previous API key');

    it('accepts only the promoted key after retiring over duplicate assignments (#39828)', async () => {
      await retireOverEnv(
        (env) =>
          `${env}CONNECTOR_API_KEY_PENDING=kc_stale_pending\n` +
          'export CONNECTOR_API_KEY=kc_previous\nCONNECTOR_API_KEY_PENDING = kc_promoted\n',
        async ({ rerun, directory, consoleLog }) => {
          await rerun;

          const envPath = join(directory, '.env');
          const { apiKeys } = loadExistingSetupConfig(
            join(directory, 'connector.config.yml'),
            envPath,
          ).auth;
          expect(apiKeys).toEqual([{ key: 'kc_promoted', label: 'kasbly-current' }]);
          expect(findMatchingKey('kc_previous', apiKeys)).toBeUndefined();
          expect(readFileSync(envPath, 'utf-8')).not.toMatch(
            /kc_previous|CONNECTOR_API_KEY_PENDING/,
          );
          expect(consoleLog).toHaveBeenCalledWith(RETIRED);
        },
      );
    });

    it('saves and announces nothing when .env would not read back the promoted key', async () => {
      // The trailing backslashes let dotenv read past the closing quote to the comment's apostrophe.
      await retireOverEnv(
        (env) =>
          `${env.replace(/^CONNECTOR_API_KEY=.*$/m, "$&\n# the operators'")}` +
          'CONNECTOR_API_KEY_PENDING=kc_promoted\\\\\n',
        async ({ rerun, directory, edited, consoleLog }) => {
          await expect(rerun).rejects.toThrow('would not read back the chosen API keys');

          expect(readFileSync(join(directory, '.env'), 'utf-8')).toBe(edited);
          expect(readdirSync(directory).filter((name) => name.endsWith('.bak'))).toEqual([]);
          expect(consoleLog).not.toHaveBeenCalledWith(RETIRED);
        },
      );
    });

    describe('rerun defaults for TLS and the proxy topology', () => {
      const PEM = '-----BEGIN CERTIFICATE-----\nmerchant-ca\n-----END CERTIFICATE-----';

      /** First run with `topology`, optional config edit, then a rerun that accepts every default. */
      async function rerunAcceptingDefaults(
        topology: 'bundled' | 'custom' | 'none',
        editConfig?: (config: { database: Record<string, unknown> }) => void,
      ): Promise<{ env: Record<string, string> }> {
        const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
        const previousDirectory = process.cwd();
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.clearAllMocks();
        mockMinimalRunPrompts(topology);
        try {
          process.chdir(directory);
          await runWizard();
          const configPath = join(directory, 'connector.config.yml');
          if (editConfig) {
            const config = yaml.load(readFileSync(configPath, 'utf-8')) as {
              database: Record<string, unknown>;
            };
            editConfig(config);
            writeFileSync(configPath, yaml.dump(config));
          }
          vi.clearAllMocks();
          mockMinimalRunPrompts(topology);
          const select = promptMocks.select.getMockImplementation()!;
          promptMocks.select.mockImplementation((prompt) =>
            prompt.message.startsWith('TLS certificate verification') ||
            prompt.message.startsWith('Which reverse proxy')
              ? Promise.resolve(prompt.default)
              : select(prompt),
          );
          promptMocks.confirm.mockImplementation(
            ({ message, default: answer }: { message: string; default?: boolean }) =>
              Promise.resolve(
                message.startsWith('Existing connector configuration') ||
                  (answer ?? !message.startsWith('Does this database require TLS')),
              ),
          );
          await runWizard();
          return { env: parse(readFileSync(join(directory, '.env'), 'utf-8')) };
        } finally {
          consoleLog.mockRestore();
          process.chdir(previousDirectory);
          rmSync(directory, { recursive: true, force: true });
        }
      }

      it('offers to keep the saved CA bundle and defaults to it', async () => {
        const { env } = await rerunAcceptingDefaults('bundled', (config) => {
          config.database['ssl'] = true;
          config.database['sslCa'] = PEM;
        });

        expect(promptMocks.select).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'TLS certificate verification:',
            default: 'saved-ca',
            choices: expect.arrayContaining([
              expect.objectContaining({ value: 'saved-ca', name: 'Keep the saved CA bundle' }),
            ]),
          }),
        );
        expect(env['DB_SSL_CA']).toContain('merchant-ca');
      });

      it('defaults to disabled verification only when the saved config has it', async () => {
        await rerunAcceptingDefaults('bundled', (config) => {
          config.database['ssl'] = true;
          config.database['sslRejectUnauthorized'] = false;
        });

        expect(promptMocks.select).toHaveBeenCalledWith(
          expect.objectContaining({
            message: 'TLS certificate verification:',
            default: 'insecure',
          }),
        );
      });

      it('defaults to the system CA store, with no saved-CA choice, for a verifying config without a CA', async () => {
        await rerunAcceptingDefaults('bundled', (config) => {
          config.database['ssl'] = true;
        });

        const tlsPrompt = promptMocks.select.mock.calls
          .map(([prompt]) => prompt)
          .find((prompt) => prompt.message.startsWith('TLS certificate verification'));
        expect(tlsPrompt.default).toBe('system-ca');
        expect(tlsPrompt.choices.map((choice: { value: string }) => choice.value)).not.toContain(
          'saved-ca',
        );
      });

      it.each([
        ['none', 'none', '0.0.0.0'],
        ['bundled', 'bundled', undefined],
      ] as const)(
        'defaults a rerun of a %s install to %s and keeps CONNECTOR_BIND',
        async (topology, expectedDefault, bind) => {
          const { env } = await rerunAcceptingDefaults(topology);

          expect(promptMocks.select).toHaveBeenCalledWith(
            expect.objectContaining({
              message: expect.stringContaining('Which reverse proxy'),
              default: expectedDefault,
            }),
          );
          expect(env['CONNECTOR_BIND']).toBe(bind);
        },
      );
    });

    it('recommends `docker compose up -d` and the HTTPS domain only for the bundled Caddy proxy', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('bundled');

      try {
        process.chdir(directory);
        await runWizard();

        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Start the connector: docker compose up -d'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('curl -fsS https://connector.merchant.example/health'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Give Kasbly this URL: https://connector.merchant.example'),
        );
        expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_DOMAIN']).toBe(
          'connector.merchant.example',
        );
        // Caddy is the only proxy in front of the connector, so the Docker port
        // stays on docker-compose.yml's loopback default (#27785).
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_BIND'],
        ).toBeUndefined();
        expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_PORT']).toBe(
          '4000',
        );
        // Unset keeps docker-compose.yml's shipped 172.30.0.0/24 (#40615).
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_NETWORK_SUBNET'],
        ).toBeUndefined();
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_CADDY_IPV4'],
        ).toBeUndefined();
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_IPV4'],
        ).toBeUndefined();
        expect(
          loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'))
            .server.trustedProxies,
        ).toBe(DEFAULT_COMPOSE_CADDY_IPV4);
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('writes a non-default Compose subnet, matching Caddy/connector IPs, and trustedProxies (#40615)', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('bundled');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
        if (message.startsWith('Use Docker network subnet')) return Promise.resolve(false);
        return Promise.resolve(true);
      });
      const input = promptMocks.input.getMockImplementation()!;
      promptMocks.input.mockImplementation((prompt) => {
        if (prompt.message.startsWith('Docker network subnet'))
          return Promise.resolve('172.31.0.0/24');
        return input(prompt);
      });

      try {
        process.chdir(directory);
        await runWizard();

        const env = parse(readFileSync(join(directory, '.env'), 'utf-8'));
        expect(env['CONNECTOR_NETWORK_SUBNET']).toBe('172.31.0.0/24');
        expect(env['CONNECTOR_CADDY_IPV4']).toBe('172.31.0.2');
        expect(env['CONNECTOR_IPV4']).toBe('172.31.0.3');
        expect(
          loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'))
            .server.trustedProxies,
        ).toBe('172.31.0.2');
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Start the connector: docker compose up -d'),
        );

        consoleLog.mockClear();
        mockMinimalRunPrompts('bundled');
        const select = promptMocks.select.getMockImplementation()!;
        promptMocks.select.mockImplementation((prompt) =>
          prompt.message.startsWith('Which reverse proxy')
            ? Promise.resolve(prompt.default)
            : select(prompt),
        );
        promptMocks.confirm.mockImplementation(
          ({ message, default: answer }: { message: string; default?: boolean }) =>
            Promise.resolve(
              message.startsWith('Existing connector configuration') ||
                (answer ?? !message.startsWith('Does this database require TLS')),
            ),
        );
        await runWizard();

        expect(promptMocks.select).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('Which reverse proxy'),
            default: 'bundled',
          }),
        );
        const rerunEnv = parse(readFileSync(join(directory, '.env'), 'utf-8'));
        expect(rerunEnv['CONNECTOR_NETWORK_SUBNET']).toBe('172.31.0.0/24');
        expect(rerunEnv['CONNECTOR_CADDY_IPV4']).toBe('172.31.0.2');
        expect(
          loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'))
            .server.trustedProxies,
        ).toBe('172.31.0.2');
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('docker compose restart connector'),
        );
        expect(consoleLog).not.toHaveBeenCalledWith(
          expect.stringContaining('docker compose down && docker compose up -d'),
        );
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('replaces the Compose network when the operator picks a different subnet (#40615)', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('bundled');

      try {
        process.chdir(directory);
        await runWizard();
        consoleLog.mockClear();
        mockMinimalRunPrompts('bundled');
        promptMocks.confirm.mockImplementation(({ message }: { message: string }) => {
          if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
          if (message.startsWith('Existing connector configuration')) return Promise.resolve(true);
          if (message.startsWith('Use Docker network subnet')) return Promise.resolve(false);
          return Promise.resolve(true);
        });
        const input = promptMocks.input.getMockImplementation()!;
        promptMocks.input.mockImplementation((prompt) => {
          if (prompt.message.startsWith('Docker network subnet'))
            return Promise.resolve('10.23.0.0/24');
          return input(prompt);
        });
        await runWizard();

        const env = parse(readFileSync(join(directory, '.env'), 'utf-8'));
        expect(env['CONNECTOR_NETWORK_SUBNET']).toBe('10.23.0.0/24');
        expect(env['CONNECTOR_CADDY_IPV4']).toBe('10.23.0.2');
        expect(env['CONNECTOR_IPV4']).toBe('10.23.0.3');
        expect(
          loadExistingSetupConfig(join(directory, 'connector.config.yml'), join(directory, '.env'))
            .server.trustedProxies,
        ).toBe('10.23.0.2');
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('docker compose down && docker compose up -d'),
        );
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('treats the .env.example placeholder API key and domain as unset, so the first-run key is generated', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('bundled');
      writeFileSync(
        join(directory, '.env'),
        'DB_HOST=localhost\nCONNECTOR_API_KEY=kc_change_me_to_a_secure_key\nCONNECTOR_DOMAIN=connector.example.com\n',
      );
      const input = promptMocks.input.getMockImplementation()!;
      const domainDefaults: Array<string | undefined> = [];
      promptMocks.input.mockImplementation((prompt) => {
        if (prompt.message.startsWith('Public DNS name')) domainDefaults.push(prompt.default);
        return input(prompt);
      });

      try {
        process.chdir(directory);
        await runWizard();

        const asked = promptMocks.confirm.mock.calls.map(([prompt]) => prompt.message);
        expect(asked).toContain('Generate API key?');
        expect(asked.some((message: string) => message.startsWith('Generate and stage'))).toBe(
          false,
        );
        const env = parse(readFileSync(join(directory, '.env'), 'utf-8'));
        expect(env['CONNECTOR_API_KEY']).toMatch(/^kc_[0-9a-f]{48}$/);
        expect(env['CONNECTOR_API_KEY_PENDING']).toBeUndefined();
        expect(domainDefaults).toEqual([undefined]);
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('recommends binding :4000 behind the operator’s own proxy for "custom", never `docker compose up -d` as the start command, and skips the public DNS prompt', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('custom');

      try {
        process.chdir(directory);
        await runWizard();

        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Start the connector: npm run build && npm start'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('curl -fsS http://localhost:4000/health'),
        );
        // The bundled Caddy service must not be recommended: its traffic would
        // arrive from Caddy's fixed address, which is not in this topology's
        // trustedProxies allowlist, so every request would collapse onto it.
        expect(consoleLog).not.toHaveBeenCalledWith(
          '\n   Start the connector: docker compose up -d',
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('`docker compose up -d connector` with Docker'),
        );
        // Through the published port, a proxy on this host is not 127.0.0.1 (#44476).
        expect(promptMocks.input).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('enter 172.30.0.1, not 127.0.0.1'),
          }),
        );
        expect(promptMocks.input).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('Public DNS name') }),
        );
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_DOMAIN'],
        ).toBeUndefined();
        // The operator's own proxy is on this same host, so the Docker port
        // stays on docker-compose.yml's loopback default (#27785).
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_BIND'],
        ).toBeUndefined();
        expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_PORT']).toBe(
          '4000',
        );

        // The address to enter follows a non-default Compose subnet.
        const envPath = join(directory, '.env');
        writeFileSync(
          envPath,
          `${readFileSync(envPath, 'utf-8')}CONNECTOR_NETWORK_SUBNET=10.20.30.0/24\n`,
        );
        mockMinimalRunPrompts('custom');
        await runWizard();
        expect(promptMocks.input).toHaveBeenCalledWith(
          expect.objectContaining({
            message: expect.stringContaining('enter 10.20.30.1, not 127.0.0.1'),
          }),
        );
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('recommends `npm start` and a plain HTTP URL for "none", never `docker compose up -d` as the start command, and skips the public DNS prompt', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      vi.clearAllMocks();
      mockMinimalRunPrompts('none');

      try {
        process.chdir(directory);
        await runWizard();

        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Start the connector: npm run build && npm start'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('curl -fsS http://localhost:4000/health'),
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('Give Kasbly this URL: http://<this-host>:4000'),
        );
        // "docker compose up -d" as printed for "bundled" starts Caddy, which
        // this topology's operator no longer trusts — it must not appear as
        // the recommended start command here. Docker installs name the
        // connector service instead of editing the tracked Compose file.
        expect(consoleLog).not.toHaveBeenCalledWith(
          '\n   Start the connector: docker compose up -d',
        );
        expect(consoleLog).toHaveBeenCalledWith(
          expect.stringContaining('`docker compose up -d connector` with Docker'),
        );
        expect(consoleLog).not.toHaveBeenCalledWith(
          expect.stringContaining('removing the caddy service'),
        );
        expect(promptMocks.input).not.toHaveBeenCalledWith(
          expect.objectContaining({ message: expect.stringContaining('Public DNS name') }),
        );
        const config = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        );
        expect(config.server.trustedProxies).toBeUndefined();
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_DOMAIN'],
        ).toBeUndefined();
        // No proxy at all sits in front of the connector, so the published
        // Docker port has to bind every interface, not just loopback, or
        // `docker compose up -d connector` leaves
        // it unreachable from Kasbly (#27785).
        expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_BIND']).toBe(
          '0.0.0.0',
        );
        expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_PORT']).toBe(
          '4000',
        );
        // Remote DB_HOST is reachable from the container as-is; do not rewrite it.
        expect(
          parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_CONTAINER_DB_HOST'],
        ).toBeUndefined();
      } finally {
        consoleLog.mockRestore();
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it.each(['custom', 'none'] as const)(
      'prints verification for a preserved listen port on %s',
      async (topology) => {
        const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
        const previousDirectory = process.cwd();
        const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        vi.clearAllMocks();
        mockMinimalRunPrompts(topology);

        try {
          process.chdir(directory);
          await runWizard();
          const configPath = join(directory, 'connector.config.yml');
          const config = yaml.load(readFileSync(configPath, 'utf-8')) as {
            server: { port: number };
          };
          config.server.port = 4107;
          writeFileSync(configPath, yaml.dump(config));
          consoleLog.mockClear();
          mockMinimalRunPrompts(topology);
          promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
            Promise.resolve(
              message.startsWith('Existing connector configuration') ||
                !message.startsWith('Does this database require TLS'),
            ),
          );
          await runWizard();

          expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONNECTOR_PORT']).toBe(
            '4107',
          );
          expect(loadExistingSetupConfig(configPath, join(directory, '.env')).server.port).toBe(
            4107,
          );
          expect(consoleLog).toHaveBeenCalledWith(
            expect.stringContaining('curl -fsS http://localhost:4107/health'),
          );
          expect(consoleLog).toHaveBeenCalledWith(
            expect.stringContaining(
              topology === 'custom' ? 'on port 4107' : 'http://<this-host>:4107',
            ),
          );
          expect(consoleLog).not.toHaveBeenCalledWith(
            expect.stringContaining('localhost:4000/health'),
          );
        } finally {
          consoleLog.mockRestore();
          process.chdir(previousDirectory);
          rmSync(directory, { recursive: true, force: true });
        }
      },
    );
  });

  describe('CONFIG_PATH target (#37165)', () => {
    const baseConfigYaml = [
      'version: 1',
      'auth:',
      '  apiKeys:',
      '    - key: key',
      '      label: test',
      'database:',
      '  type: postgres',
      '  host: database.example.com',
      '  port: 5432',
      '  database: catalog',
      '  user: reader',
      '  password: secret',
      '  ssl: false',
      'resources:',
      '  inventory:',
      '    table: products',
      '    idColumn: id',
      '    fields:',
      '      title: old_title',
      '      price: price',
      '      currency: currency',
      '',
    ].join('\n');

    /** Runs the wizard in a scratch directory, choosing `new_title` as the title column. */
    const runSetupInScratchDirectory = async (
      prepare: (directory: string) => void,
      after: (directory: string, consoleLog: ReturnType<typeof vi.spyOn>) => void,
    ) => {
      const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
      const previousDirectory = process.cwd();
      const previousConfigPath = process.env['CONFIG_PATH'];
      delete process.env['CONFIG_PATH'];
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const db = Object.assign(vi.fn(), {
        destroy: vi.fn().mockResolvedValue(undefined),
        raw: vi.fn().mockResolvedValue({ rows: [] }),
      });
      vi.clearAllMocks();
      promptMocks.select.mockImplementation(
        (prompt: { message: string; default?: string; choices: Array<{ value: string }> }) => {
          if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
          if (prompt.message.startsWith('Which table contains')) return Promise.resolve('products');
          if (prompt.message.startsWith('Which column is the unique listing id'))
            return Promise.resolve('id');
          if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
          const field = /^Which column contains the (\w+)\?$/.exec(prompt.message)?.[1];
          if (field === 'title') return Promise.resolve('new_title');
          if (field && ['price', 'currency'].includes(field)) return Promise.resolve(field);
          return Promise.resolve(UNMAPPED_FIELD_VALUE);
        },
      );
      promptMocks.input.mockImplementation(({ message }: { message: string }) => {
        if (message.startsWith('Host')) return Promise.resolve('database.example.com');
        if (message.startsWith('Port')) return Promise.resolve('5432');
        if (message.startsWith('Database name')) return Promise.resolve('catalog');
        if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
        return Promise.resolve('reader');
      });
      promptMocks.password.mockResolvedValue('password');
      promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(!message.startsWith('Does this database require TLS')),
      );
      promptMocks.checkbox.mockImplementation(({ message }: { message: string }) =>
        Promise.resolve(
          message.startsWith('Which columns should be searchable') ? ['new_title'] : [],
        ),
      );
      vi.mocked(introspectDatabase).mockResolvedValue({
        db: db as never,
        result: {
          tables: [
            {
              name: 'products',
              kind: 'table',
              rowCount: 2,
              columns: [
                { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
                { name: 'old_title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'new_title', type: 'text', nullable: false, isPrimaryKey: false },
                { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
                { name: 'currency', type: 'varchar', nullable: false, isPrimaryKey: false },
              ],
            },
          ],
          foreignKeys: [],
        },
        retriedWithTls: false,
      });
      try {
        prepare(directory);
        process.chdir(directory);
        await runWizard();
        after(directory, consoleLog);
      } finally {
        consoleLog.mockRestore();
        if (previousConfigPath === undefined) delete process.env['CONFIG_PATH'];
        else process.env['CONFIG_PATH'] = previousConfigPath;
        process.chdir(previousDirectory);
        rmSync(directory, { recursive: true, force: true });
      }
    };

    /** The path `npm start` and `npm run validate` select after the CLI loads `.env`. */
    const selectedRuntimePath = (directory: string) =>
      join(
        directory,
        parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONFIG_PATH'] ??
          'connector.config.yml',
      );

    it('rewrites an existing CONFIG_PATH file from .env, backs it up and leaves the default alone', async () => {
      await runSetupInScratchDirectory(
        (directory) => {
          writeFileSync(
            join(directory, '.env'),
            'CONFIG_PATH=./live.config.yml\nCONNECTOR_API_KEY=existing-key\n',
          );
          writeFileSync(join(directory, 'live.config.yml'), baseConfigYaml);
        },
        (directory, consoleLog) => {
          const target = selectedRuntimePath(directory);
          expect(target).toBe(join(directory, 'live.config.yml'));
          expect(
            loadExistingSetupConfig(target, join(directory, '.env')).resources.inventory.fields,
          ).toMatchObject({ title: '"new_title"' });
          expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
          expect(
            readdirSync(directory).filter(
              (name) => name.startsWith('live.config.yml.') && name.endsWith('.bak'),
            ),
          ).toHaveLength(1);
          expect(parse(readFileSync(join(directory, '.env'), 'utf-8'))['CONFIG_PATH']).toBe(
            './live.config.yml',
          );
          expect(consoleLog).toHaveBeenCalledWith(
            expect.stringContaining(`Configuration saved to ${join(directory, 'live.config.yml')}`),
          );
        },
      );
    });

    it('creates a missing CONFIG_PATH file, including its directory, from .env', async () => {
      await runSetupInScratchDirectory(
        (directory) => {
          writeFileSync(join(directory, '.env'), 'CONFIG_PATH=./config/live.config.yml\n');
        },
        (directory, consoleLog) => {
          const target = selectedRuntimePath(directory);
          expect(target).toBe(join(directory, 'config', 'live.config.yml'));
          expect(
            loadExistingSetupConfig(target, join(directory, '.env')).resources.inventory.fields,
          ).toMatchObject({ title: '"new_title"' });
          expect(existsSync(join(directory, 'connector.config.yml'))).toBe(false);
          expect(consoleLog).toHaveBeenCalledWith(
            expect.stringContaining(`Configuration saved to ${target}`),
          );
        },
      );
    });

    it('prefers CONFIG_PATH from the process environment over .env, as start does', async () => {
      await runSetupInScratchDirectory(
        (directory) => {
          writeFileSync(join(directory, '.env'), 'CONFIG_PATH=./from-dotenv.yml\n');
          writeFileSync(join(directory, 'from-env.yml'), baseConfigYaml);
          process.env['CONFIG_PATH'] = './from-env.yml';
        },
        (directory) => {
          expect(
            loadExistingSetupConfig(join(directory, 'from-env.yml'), join(directory, '.env'))
              .resources.inventory.fields,
          ).toMatchObject({ title: '"new_title"' });
          expect(existsSync(join(directory, 'from-dotenv.yml'))).toBe(false);
        },
      );
    });

    it('has bundled Compose mount the CONFIG_PATH host file and point the container at it (#39830)', () => {
      const compose = yaml.load(
        readFileSync(
          join(fileURLToPath(new URL('../../..', import.meta.url)), 'docker-compose.yml'),
          'utf-8',
        ),
      ) as {
        services: { connector: { volumes: unknown[]; environment: Record<string, string> } };
      };
      const { volumes, environment } = compose.services.connector;
      // Long syntax: the short form reads `live.config.yml` as a named volume,
      // and creates a directory in place of a missing file.
      expect(volumes[0]).toEqual({
        type: 'bind',
        source: '${CONFIG_PATH:-./connector.config.yml}',
        target: '/app/connector.config.yml',
        read_only: true,
        bind: { create_host_path: false },
      });
      // Overrides the host-side value that env_file forwards from .env.
      expect(environment['CONFIG_PATH']).toBe('/app/connector.config.yml');
    });

    it('still writes connector.config.yml when CONFIG_PATH is not set', async () => {
      await runSetupInScratchDirectory(
        () => undefined,
        (directory) => {
          expect(selectedRuntimePath(directory)).toBe(join(directory, 'connector.config.yml'));
          expect(
            loadExistingSetupConfig(selectedRuntimePath(directory), join(directory, '.env'))
              .resources.inventory.fields,
          ).toMatchObject({ title: '"new_title"' });
        },
      );
    });
  });
});

describe('runWizard attribute and filter columns (#44052)', () => {
  type Choice = { value: string; checked?: boolean };
  const checked = (choices: Choice[]) => choices.filter((c) => c.checked).map((c) => c.value);
  const column = (name: string, type = 'text') => ({
    name,
    type,
    nullable: true,
    isPrimaryKey: name === 'id',
  });

  async function runCars(
    extraColumns: IntrospectedColumn[],
    tick: (choices: Choice[]) => string[] = checked,
  ) {
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('cars');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
      const fieldMatch = /^Which column contains the (\w+)\?$/.exec(message);
      if (fieldMatch && ['title', 'price', 'currency'].includes(fieldMatch[1]!)) {
        return Promise.resolve(fieldMatch[1]);
      }
      return Promise.resolve('\0unmapped');
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve(message.startsWith('Port') ? '5432' : 'connector.merchant.example');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(
      ({ message, choices }: { message: string; choices: Choice[] }) =>
        Promise.resolve(message.startsWith('Select additional') ? tick(choices) : checked(choices)),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'cars',
            kind: 'table',
            rowCount: 2,
            columns: [
              ...['id', 'title', 'price', 'currency'].map((name) => column(name)),
              ...extraColumns,
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });
    await runWizard();
    return loadExistingSetupConfig('connector.config.yml', '.env').resources.inventory;
  }

  async function inTempDirectory(run: () => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    try {
      process.chdir(directory);
      await run();
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it('publishes fuel_type, not an earlier numeric fuel_economy, as fuelType', () =>
    inTempDirectory(async () => {
      const inventory = await runCars([column('fuel_economy', 'numeric'), column('fuel_type')]);

      expect(inventory.attributes).toEqual({ fuelType: '"fuel_type"' });
      expect(inventory.filterableColumns?.['fuelType']).toEqual({
        column: '"fuel_type"',
        type: 'string',
      });
      expect(inventory.filterableColumns).not.toHaveProperty('minFuelType');
    }));

  it('reads make from the same column in the listing and the filter when brand comes first', () =>
    inTempDirectory(async () => {
      const inventory = await runCars([column('brand'), column('make')], (choices) =>
        choices.map((choice) => choice.value),
      );

      expect(inventory.attributes).toEqual({ brand: '"brand"', make: '"make"' });
      expect(inventory.filterableColumns?.['make']?.column).toBe('"make"');
      expect(inventory.filterableColumns?.['brand']?.column).toBe('"brand"');
    }));

  it('keeps each filter on its attribute column when two ticked columns share a key', () =>
    inTempDirectory(async () => {
      const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const inventory = await runCars(
        [column('fuelType', 'integer'), column('fuel'), column('colour'), column('color')],
        (choices) => choices.map((choice) => choice.value),
      );

      // The later `fuel` keeps its own name.
      expect(inventory.attributes).toEqual({
        fuelType: '"fuelType"',
        fuel: '"fuel"',
        color: '"color"',
        colour: '"colour"',
      });
      for (const [key, attribute] of Object.entries(inventory.attributes ?? {})) {
        const filter = inventory.filterableColumns?.[key];
        if (filter) expect(filter.column).toBe(attribute);
      }
      expect(inventory.filterableColumns?.['fuel']?.column).toBe('"fuel"');
      expect(inventory.filterableColumns).not.toHaveProperty('fuelType');
      consoleLog.mockRestore();
    }));

  it('turns on the fuelType filter when a rerun moves the attribute to fuel_type', () =>
    inTempDirectory(async () => {
      const columns = [column('fuel_economy', 'numeric'), column('fuel_type')];
      await runCars(columns);
      // What setup wrote before the fix.
      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      saved.resources.inventory.attributes = { fuelType: '"fuel_economy"' };
      delete saved.resources.inventory.filterableColumns?.['fuelType'];
      writeFileSync('connector.config.yml', yaml.dump(saved));

      const inventory = await runCars(columns);

      expect(inventory.attributes).toEqual({ fuelType: '"fuel_type"' });
      expect(inventory.filterableColumns?.['fuelType']?.column).toBe('"fuel_type"');
    }));
});

describe('runWizard lookup tables (#44260)', () => {
  const column = (name: string, type = 'text') => ({
    name,
    type,
    nullable: true,
    isPrimaryKey: name === 'id',
  });
  const table = (name: string, columns: IntrospectedColumn[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 2,
    columns,
  });

  /** Accepts every default except the confirmations named in `answers`. */
  async function runProducts(
    answers: Record<string, boolean> = {},
    extraColumns: IntrospectedColumn[] = [],
  ) {
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn().mockResolvedValue({ rows: [{ value: true }, { value: false }] }),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(
      ({ message, default: fallback }: { message: string; default?: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('products');
        if (message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
        if (message.startsWith('Which table or view holds related rows'))
          return Promise.resolve(fallback);
        const field = /^Which column contains the (\w+)\?$/.exec(message)?.[1];
        // With a status column on the table, its questions take their defaults.
        if (extraColumns.length > 0 && (field === 'status' || /status/.test(message)))
          return Promise.resolve(fallback);
        return Promise.resolve(
          field && ['title', 'price', 'currency'].includes(field) ? field : '\0unmapped',
        );
      },
    );
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve(message.startsWith('Port') ? '5432' : 'connector.merchant.example');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(
      ({ message, default: fallback }: { message: string; default?: boolean }) => {
        const answer = Object.entries(answers).find(([start]) => message.startsWith(start))?.[1];
        if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
        if (message.startsWith('Existing connector configuration')) return Promise.resolve(true);
        return Promise.resolve(answer ?? fallback ?? false);
      },
    );
    promptMocks.checkbox.mockImplementation(
      ({ choices }: { choices: { value: string; checked?: boolean }[] }) =>
        Promise.resolve(choices.filter((c) => c.checked).map((c) => c.value)),
    );
    const products = [
      column('id', 'integer'),
      column('title'),
      column('price', 'numeric'),
      column('currency'),
      column('brand_id', 'integer'),
      column('category_id', 'integer'),
      ...extraColumns,
    ];
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          table('products', products),
          table('brands', [column('id', 'integer'), column('name')]),
          table('categories', [column('id', 'integer'), column('name')]),
        ],
        foreignKeys: [
          ['brand_id', 'brands'],
          ['category_id', 'categories'],
        ].map(([fromColumn, toTable]) => ({
          constraintName: `${fromColumn}_fk`,
          fromTable: 'products',
          fromColumn: fromColumn!,
          toTable: toTable!,
          toColumn: 'id',
        })),
      },
      retriedWithTls: false,
    });
    await runWizard();
    return loadExistingSetupConfig('connector.config.yml', '.env').resources.inventory;
  }

  async function inTempDirectory(run: () => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await run();
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  const logged = () => vi.mocked(console.log).mock.calls.flat().join('\n');
  const brandLookup: RelationConfig = {
    schema: 'public',
    table: 'brands',
    foreignKey: '"id"',
    referenceKey: '"brand_id"',
    fields: { make: '"name"' },
    flatten: 'make',
    publishAs: 'make',
    lookup: true,
  };

  it('suggests is_sold as the status and reads true as sold (#44475)', () =>
    inTempDirectory(async () => {
      const inventory = await runProducts({}, [column('is_sold', 'boolean')]);

      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({ message: 'is_sold = true: which Kasbly status is that?' }),
      );
      expect(inventory.fields.status).toBe('"is_sold"');
      expect(inventory.statusValues).toEqual({ SOLD: ['true'], ACTIVE: ['false'] });
    }));

  it('publishes brand and category by default, and a rerun keeps them', () =>
    inTempDirectory(async () => {
      const inventory = await runProducts();

      expect(promptMocks.confirm).toHaveBeenCalledWith({
        message: 'Use categories.name as the category? (category_id points at it)',
        default: true,
      });
      expect(promptMocks.select).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Which column contains the category?' }),
      );
      expect(inventory.relations?.['brands__brand_id']).toEqual(brandLookup);
      expect(inventory.relations?.['categories__category_id']).toMatchObject({
        publishAs: 'category',
        lookup: true,
      });
      expect(logged()).not.toContain('left out of the catalog');
      const query = buildQuery({ 'filter.make': 'Nike', 'filter.category': 'Bags' }, inventory);
      expect(query.ignoredFilters).toEqual([]);

      // A filter written by hand has to outlive the rerun (#45974).
      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      saved.resources.inventory.relations!['brands__brand_id']!.filter = '"name" <> \'Hidden\'';
      writeFileSync('connector.config.yml', yaml.dump(saved));

      const rerun = await runProducts();
      expect(rerun.relations).toEqual(saved.resources.inventory.relations);
    }));

  it('names the id columns it leaves out when declined, and a rerun stays declined', () =>
    inTempDirectory(async () => {
      const declined = { 'Publish brands.name': false, 'Use categories.name': false };
      const inventory = await runProducts(declined);

      expect(inventory.relations).toBeUndefined();
      expect(inventory.skippedLookups).toEqual(['"brand_id"', '"category_id"']);
      expect(logged()).toContain('left out of the catalog: brand_id, category_id.');

      const rerun = await runProducts();
      expect(rerun.relations).toBeUndefined();
      expect(rerun.skippedLookups).toEqual(['"brand_id"', '"category_id"']);
    }));

  it('keeps a brand table added by hand unless the lookup replaces it', () =>
    inTempDirectory(async () => {
      await runProducts({ 'Publish brands.name': false, 'Use categories.name': false });
      const manual: RelationConfig = {
        schema: 'public',
        table: 'brands',
        foreignKey: '"id"',
        referenceKey: '"brand_id"',
        fields: { name: '"name"' },
        flatten: 'name',
        publishAs: 'brands',
      };
      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      delete saved.resources.inventory.skippedLookups;
      saved.resources.inventory.relations = { brands__id: manual };
      writeFileSync('connector.config.yml', yaml.dump(saved));

      const kept = await runProducts();
      expect(kept.relations?.['brands__id']).toEqual(manual);
      expect(kept.relations).not.toHaveProperty('brands__brand_id');

      writeFileSync('connector.config.yml', yaml.dump(saved));
      const replaced = await runProducts({ 'Publish brands.name': true });
      expect(replaced.relations).not.toHaveProperty('brands__id');
      expect(replaced.relations?.['brands__brand_id']).toEqual(brandLookup);
    }));

  it('keeps the operating settings a merchant changed when setup is rerun (#45972)', () =>
    inTempDirectory(async () => {
      type Saved = Record<'server' | 'database' | 'rateLimit' | 'audit', object>;
      const read = () => yaml.load(readFileSync('connector.config.yml', 'utf8')) as Saved;
      await runProducts();
      const saved = read();
      Object.assign(saved.server, { host: '127.0.0.1' });
      Object.assign(saved.database, { statementTimeoutMs: 30_000, pool: { min: 1, max: 4 } });
      Object.assign(saved.rateLimit, { maxRequests: 500 });
      Object.assign(saved.audit, { retentionDays: 365 });
      writeFileSync('connector.config.yml', yaml.dump(saved));

      await runProducts();
      const rerun = read();
      expect(rerun.server).toEqual(saved.server);
      expect(rerun.database).toEqual(saved.database);
      expect(rerun.rateLimit).toEqual(saved.rateLimit);
      expect(rerun.audit).toEqual(saved.audit);
    }));
});

describe('runWizard status lookup table (#44474)', () => {
  const column = (name: string, type = 'text') => ({
    name,
    type,
    nullable: true,
    isPrimaryKey: name === 'id',
  });

  /** Accepts every default, except a status-value answer given in `answers`. */
  async function setUp(
    options: {
      statusColumn?: string;
      names?: string[];
      answers?: Record<string, string>;
    } = {},
  ) {
    const { statusColumn = 'status_id', names = ['Available', 'Sold', 'Draft'] } = options;
    vi.clearAllMocks();
    const prompts: { message: string; default?: string; choices: { value: string }[] }[] = [];
    const logged: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    // bigint keys arrive from node-postgres as strings.
    const ids = names.map((_name, index) => String(index + 1));
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn(async (sql: string) => ({
        rows: sql.startsWith('SELECT DISTINCT')
          ? ids.map((value) => ({ value }))
          : names.map((label, index) => ({ value: ids[index], label })),
      })),
    });
    promptMocks.select.mockImplementation((prompt: (typeof prompts)[number]) => {
      prompts.push(prompt);
      const { message } = prompt;
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('none');
      if (message === 'Which column contains the title?') return Promise.resolve('title');
      if (message === 'Which column contains the price?') return Promise.resolve('price');
      if (message === 'Which column contains the currency?') return Promise.resolve('currency');
      const answer = Object.entries(options.answers ?? {}).find(([start]) =>
        message.startsWith(start),
      )?.[1];
      return Promise.resolve(answer ?? prompt.default ?? UNMAPPED_FIELD_VALUE);
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('database.example.com');
    });
    promptMocks.password.mockResolvedValue('password');
    promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
      Promise.resolve(!message.startsWith('Does this database require TLS')),
    );
    promptMocks.checkbox.mockImplementation(
      ({ choices }: { choices: { value: string; checked?: boolean }[] }) =>
        Promise.resolve(choices.filter((c) => c.checked).map((c) => c.value)),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 3,
            columns: [
              column('id', 'integer'),
              column('title'),
              column('price', 'numeric'),
              column('currency'),
              column(statusColumn, 'bigint'),
            ],
          },
          {
            name: 'statuses',
            kind: 'table',
            rowCount: names.length,
            columns: [column('id', 'bigint'), column('name')],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'status_fk',
            fromTable: 'products',
            fromColumn: statusColumn,
            toTable: 'statuses',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });
    try {
      await runWizard();
    } finally {
      log.mockRestore();
    }
    const inventory = loadExistingSetupConfig(
      join(process.cwd(), 'connector.config.yml'),
      join(process.cwd(), '.env'),
    ).resources.inventory;
    return {
      inventory,
      logged: logged.join('\n'),
      statusPrompt: prompts.find((p) => p.message === 'Which column contains the status?')!,
      valuePrompts: prompts
        .filter((p) => p.message.startsWith('Which Kasbly status matches'))
        .map((p) => [p.message, p.default]),
    };
  }

  async function inTempDirectory(run: () => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    try {
      process.chdir(directory);
      await run();
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it('suggests the lookup, shows each name and saves the source ids', () =>
    inTempDirectory(async () => {
      const { inventory, statusPrompt, valuePrompts, logged } = await setUp();

      expect(statusPrompt.default).toBe('status_id');
      expect(valuePrompts).toEqual([
        ['Which Kasbly status matches "1" (Available)?', 'ACTIVE'],
        ['Which Kasbly status matches "2" (Sold)?', 'SOLD'],
        ['Which Kasbly status matches "3" (Draft)?', 'DRAFT'],
      ]);
      expect(inventory.fields.status).toBe('"status_id"');
      expect(inventory.statusValues).toEqual({ ACTIVE: ['1'], SOLD: ['2'], DRAFT: ['3'] });
      expect(logged).not.toContain('left out of the catalog');
      expect(buildQuery({ 'filter.status': 'ACTIVE' }, inventory).ignoredFilters).toEqual([]);
    }));

  it('keeps saved answers on a rerun', () =>
    inTempDirectory(async () => {
      const first = await setUp({ answers: { 'Which Kasbly status matches "1"': 'RESERVED' } });
      const rerun = await setUp();

      expect(rerun.statusPrompt.default).toBe('status_id');
      expect(rerun.valuePrompts.map(([, fallback]) => fallback)).toEqual([
        'RESERVED',
        'SOLD',
        'DRAFT',
      ]);
      expect(rerun.inventory.statusValues).toEqual(first.inventory.statusValues);
    }));

  it('does not point to a lookup question when the status column is skipped', () =>
    inTempDirectory(async () => {
      const { logged } = await setUp({
        answers: { 'Which column contains the status?': UNMAPPED_FIELD_VALUE },
      });

      expect(logged).toContain(
        'left out of the catalog: status_id. To publish what an id column points at, ' +
          'expose the value through a view.',
      );
      expect(logged).not.toContain('accept its lookup table');
    }));

  it('preselects state_id only for a table of statuses, and names the values either way', () =>
    inTempDirectory(async () => {
      const statuses = await setUp({ statusColumn: 'state_id' });
      expect(statuses.statusPrompt.default).toBe('state_id');

      rmSync('connector.config.yml');
      rmSync('.env');
      const places = await setUp({ statusColumn: 'state_id', names: ['California', 'Texas'] });
      expect(places.statusPrompt.default).toBe(UNMAPPED_FIELD_VALUE);
      expect(places.statusPrompt.choices.map((choice) => choice.value)).toContain('state_id');
      expect(places.inventory.fields.status).toBeUndefined();

      rmSync('connector.config.yml');
      rmSync('.env');
      const byHand = await setUp({
        statusColumn: 'state_id',
        names: ['California', 'Texas'],
        answers: { 'Which column contains the status?': 'state_id' },
      });
      expect(byHand.valuePrompts[0]).toEqual([
        'Which Kasbly status matches "1" (California)?',
        UNMAPPED_FIELD_VALUE,
      ]);
    }));
});

describe('runWizard price unit (#44262)', () => {
  type UnitPrompt = { message: string; default?: string };

  async function setUp(
    priceColumn: string,
    answer?: 'minor' | 'whole',
    otherColumns: string[] = [],
    declineFallback = false,
  ) {
    vi.clearAllMocks();
    const unitPrompts: UnitPrompt[] = [];
    const logged: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn().mockResolvedValue({ rows: [] }),
    });
    promptMocks.select.mockImplementation((prompt: UnitPrompt) => {
      if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
      if (prompt.message.startsWith('Which table contains')) return Promise.resolve('products');
      if (prompt.message.startsWith('Which column is the unique listing id'))
        return Promise.resolve('id');
      if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
      if (prompt.message.startsWith(`Does ${priceColumn} hold`)) {
        unitPrompts.push(prompt);
        return Promise.resolve(answer ?? prompt.default);
      }
      if (prompt.message === 'Which column contains the title?') return Promise.resolve('title');
      if (prompt.message === 'Which column contains the price?')
        return Promise.resolve(otherColumns.length ? prompt.default : priceColumn);
      if (prompt.message === 'Which column contains the currency?')
        return Promise.resolve(FIXED_VALUE_FIELD_VALUE);
      return Promise.resolve(UNMAPPED_FIELD_VALUE);
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Fixed currency')) return Promise.resolve('SAR');
      if (message.startsWith('Host')) return Promise.resolve('database.example.com');
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('Database name')) return Promise.resolve('catalog');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('password');
    const offers: Array<{ message: string; default?: boolean }> = [];
    promptMocks.confirm.mockImplementation((prompt: { message: string; default?: boolean }) => {
      if (!prompt.message.endsWith(' is empty?'))
        return Promise.resolve(!prompt.message.startsWith('Does this database require TLS'));
      offers.push(prompt);
      return Promise.resolve(declineFallback ? false : prompt.default);
    });
    promptMocks.checkbox.mockImplementation(
      ({ choices }: { choices: Array<{ value: string; checked?: boolean }> }) =>
        Promise.resolve(choices.filter((c) => c.checked).map((c) => c.value)),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 1,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
              ...[...otherColumns, priceColumn].map((name) => ({
                name,
                type: 'integer',
                nullable: false,
                isPrimaryKey: false,
              })),
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    });
    const { probeInventoryResource: realProbe } = await vi.importActual<
      typeof import('../../routes/health.route.js')
    >('../../routes/health.route.js');
    resourceProbeMocks.probeInventoryResource.mockImplementationOnce((_adapter, resource) =>
      realProbe(
        {
          query: vi.fn().mockResolvedValue({
            rows: [{ id: 1, title: 'Pegasus 41', [priceColumn]: 49900 }],
            total: 1,
          }),
          probeSearchableColumns: vi.fn().mockResolvedValue(undefined),
        } as never,
        resource,
      ),
    );
    try {
      await runWizard();
    } finally {
      log.mockRestore();
    }
    const inventory = loadExistingSetupConfig(
      join(process.cwd(), 'connector.config.yml'),
      join(process.cwd(), '.env'),
    ).resources.inventory;
    return { inventory, unitPrompts, logged, offers };
  }

  async function inTempDirectory(run: () => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    try {
      process.chdir(directory);
      await run();
    } finally {
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  it('asks about a cents column, saves the answer and shows a whole-currency sample', () =>
    inTempDirectory(async () => {
      const { inventory, unitPrompts, logged } = await setUp('price_cents');

      expect(unitPrompts).toHaveLength(1);
      expect(unitPrompts[0]!.default).toBe('minor');
      expect(inventory.priceUnit).toBe('minor');
      const sample = logged.findIndex((line) =>
        line.includes('Sample listing: Pegasus 41 — 499 SAR'),
      );
      expect(sample).toBeGreaterThan(-1);
      expect(sample).toBeLessThan(logged.findIndex((line) => line.includes('Configuration saved')));
      const { conditions } = buildQuery({ 'filter.maxPrice': '500' }, inventory);
      expect(conditions[0]!.column).toContain('/ 100)');
    }));

  it('offers the saved answer again on a rerun', () =>
    inTempDirectory(async () => {
      const first = await setUp('price_cents', 'whole');
      expect(first.inventory.priceUnit).toBe('whole');
      expect(first.logged.join('\n')).toContain('Sample listing: Pegasus 41 — 49900 SAR');

      const rerun = await setUp('price_cents');
      expect(rerun.unitPrompts[0]!.default).toBe('whole');
      expect(rerun.inventory.priceUnit).toBe('whole');
    }));

  it('asks nothing about another column and keeps a unit added by hand', () =>
    inTempDirectory(async () => {
      const first = await setUp('price');
      expect(first.unitPrompts).toEqual([]);
      expect(first.inventory).not.toHaveProperty('priceUnit');
      expect(first.logged.join('\n')).toContain('Sample listing: Pegasus 41 — 49900 SAR');

      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      saved.resources.inventory.priceUnit = 'minor';
      writeFileSync('connector.config.yml', yaml.dump(saved));

      const rerun = await setUp('price');
      expect(rerun.unitPrompts).toEqual([]);
      expect(rerun.inventory.priceUnit).toBe('minor');

      const remapped = await setUp('selling_price');
      expect(remapped.inventory).not.toHaveProperty('priceUnit');
    }));

  it('offers the regular price behind a sale price and keeps the answer (#44473)', () =>
    inTempDirectory(async () => {
      const first = await setUp('sale_price', undefined, ['price']);
      expect(first.offers).toMatchObject([
        { message: 'Use price when sale_price is empty?', default: true },
      ]);
      expect(first.inventory.fields.price).toBe('"sale_price"');
      expect(first.inventory.priceFallback).toBe('"price"');
      expect(first.logged.join('\n')).toContain('Sale start and end dates are not read.');

      const declined = await setUp('sale_price', undefined, ['price'], true);
      expect(declined.inventory.priceFallback).toBe(false);
      const rerun = await setUp('sale_price', undefined, ['price']);
      expect(rerun.offers[0]!.default).toBe(false);
      expect(rerun.inventory.priceFallback).toBe(false);
    }));
});

describe('runWizard join tables (#44472)', () => {
  const table = (name: string, ...columns: string[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 2,
    columns: columns.map((column) => ({
      name: column,
      type: /(^id|_id|^position)$/.test(column) ? 'integer' : 'text',
      nullable: true,
      isPrimaryKey: column === 'id',
    })),
  });

  /** Accepts every default except the confirmations named in `answers`. */
  async function runProducts(answers: Record<string, boolean> = {}) {
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(
      ({ message, default: fallback }: { message: string; default?: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('products');
        if (message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
        if (message.startsWith('Which table or view holds related rows'))
          return Promise.resolve(fallback);
        const field = /^Which column contains the (\w+)\?$/.exec(message)?.[1];
        return Promise.resolve(
          field && ['title', 'price', 'currency'].includes(field) ? field : '\0unmapped',
        );
      },
    );
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve(message.startsWith('Port') ? '5432' : 'connector.merchant.example');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(
      ({ message, default: fallback }: { message: string; default?: boolean }) => {
        const answer = Object.entries(answers).find(([start]) => message.startsWith(start))?.[1];
        if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
        if (message.startsWith('Existing connector configuration')) return Promise.resolve(true);
        return Promise.resolve(answer ?? fallback ?? false);
      },
    );
    promptMocks.checkbox.mockImplementation(
      ({ choices }: { choices: { value: string; checked?: boolean }[] }) =>
        Promise.resolve(choices.filter((c) => c.checked).map((c) => c.value)),
    );
    const links = [
      ['product_categories', 'category_id', 'categories'],
      ['product_tags', 'tag_id', 'tags'],
      ['product_media', 'media_id', 'media'],
      ['product_files', 'file_id', 'files'],
    ] as const;
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          table('products', 'id', 'title', 'price', 'currency'),
          table('categories', 'id', 'name'),
          table('tags', 'id', 'name'),
          table('media', 'id', 'url'),
          table('files', 'id', 'path'),
          table('product_categories', 'product_id', 'category_id'),
          table('product_tags', 'id', 'product_id', 'tag_id'),
          table('product_media', 'product_id', 'media_id', 'position'),
          table('product_files', 'product_id', 'file_id'),
        ],
        foreignKeys: links.flatMap(([fromTable, farColumn, toTable]) =>
          [
            ['product_id', 'products'],
            [farColumn, toTable],
          ].map(([fromColumn, target]) => ({
            constraintName: `${fromTable}_${fromColumn}_fk`,
            fromTable,
            fromColumn: fromColumn!,
            toTable: target!,
            toColumn: 'id',
          })),
        ),
      },
      retriedWithTls: false,
    });
    await runWizard();
    return loadExistingSetupConfig('connector.config.yml', '.env').resources.inventory;
  }

  async function inTempDirectory(run: () => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await run();
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  const logged = () => vi.mocked(console.log).mock.calls.flat().join('\n');
  const childPrompts = () =>
    promptMocks.confirm.mock.calls
      .map(([prompt]) => (prompt as { message: string }).message)
      .filter((message) => message.startsWith('Add relation:'));

  it('publishes categories, tags and photos by default, and a rerun keeps them', () =>
    inTempDirectory(async () => {
      const inventory = await runProducts();

      expect(promptMocks.confirm).toHaveBeenCalledWith({
        message: 'Publish categories.name through product_categories?',
        default: true,
      });
      expect(promptMocks.select).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: 'Which column contains the category?' }),
      );
      expect(childPrompts()).toEqual([]);
      expect(inventory.relations).toEqual({
        product_categories__category_id: {
          schema: 'public',
          table: 'product_categories',
          foreignKey: '"product_id"',
          referenceKey: '"id"',
          fields: { category: '"name"' },
          flatten: 'category',
          publishAs: 'category',
          searchable: true,
          through: { table: 'categories', column: '"category_id"', key: '"id"' },
        },
        product_tags__tag_id: expect.objectContaining({ publishAs: 'tags' }),
        product_media__media_id: expect.objectContaining({
          imageUrlField: 'url',
          orderBy: { column: '"position"', direction: 'asc' },
        }),
      });
      expect(logged()).toContain(
        'cannot publish values through product_files: files has no name column or photo URL column.',
      );
      expect(logged()).toContain('expose them through a view');
      expect(logged()).not.toContain('looks like an image URL');
      const query = buildQuery({ 'filter.category': 'Bags', 'filter.tags': 'red' }, inventory);
      expect(query.ignoredFilters).toEqual([]);

      // A filter written by hand has to outlive the rerun (#45974).
      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      saved.resources.inventory.relations!['product_media__media_id']!.filter = '"position" > 0';
      writeFileSync('connector.config.yml', yaml.dump(saved));

      const rerun = await runProducts();
      expect(rerun.relations).toEqual(saved.resources.inventory.relations);
    }));

  it('notes what a declined table leaves out, and a rerun stays declined', () =>
    inTempDirectory(async () => {
      const inventory = await runProducts({
        'Publish categories.name': false,
        'Publish tags.name': false,
        'Use media.url': false,
      });

      expect(inventory.relations).toBeUndefined();
      expect(inventory.skippedJoins).toEqual([
        'product_categories__category_id',
        'product_tags__tag_id',
        'product_media__media_id',
      ]);
      expect(logged()).toContain('left out of the catalog: categories.name (through');

      const rerun = await runProducts();
      expect(rerun.relations).toBeUndefined();
      expect(rerun.skippedJoins).toEqual(inventory.skippedJoins);
    }));

  it('keeps a child relation saved on a join table', () =>
    inTempDirectory(async () => {
      await runProducts({
        'Publish categories.name': false,
        'Publish tags.name': false,
        'Use media.url': false,
      });
      const manual: RelationConfig = {
        schema: 'public',
        table: 'product_tags',
        foreignKey: '"product_id"',
        referenceKey: '"id"',
        fields: { tag_id: '"tag_id"' },
        publishAs: 'tags',
      };
      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      delete saved.resources.inventory.skippedJoins;
      saved.resources.inventory.relations = { product_tags__product_id: manual };
      writeFileSync('connector.config.yml', yaml.dump(saved));

      const inventory = await runProducts();

      expect(childPrompts()).toEqual(['Add relation: product_tags (features, FK: product_id)?']);
      expect(inventory.relations?.['product_tags__product_id']).toEqual(manual);
      expect(inventory.relations).not.toHaveProperty('product_tags__tag_id');
    }));
});

describe('runWizard with photos the listing points at (#44690)', () => {
  const table = (name: string, ...columns: string[]): IntrospectedTable => ({
    name,
    kind: 'table',
    rowCount: 2,
    columns: columns.map((column) => ({
      name: column,
      type: /(^id|_id)$/.test(column) ? 'integer' : 'text',
      nullable: true,
      isPrimaryKey: column === 'id',
    })),
  });

  /** Accepts every default except the confirmations named in `answers`. */
  async function setUp(
    tables: IntrospectedTable[],
    keys: [string, string, string][],
    answers: Record<string, boolean> = {},
  ) {
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      withSchema: vi.fn(() => ({
        table: vi.fn(() => ({ first: vi.fn().mockResolvedValue(null) })),
      })),
    });
    vi.clearAllMocks();
    promptMocks.select.mockImplementation(
      ({ message, default: fallback }: { message: string; default?: string }) => {
        if (message.startsWith('Database type')) return Promise.resolve('postgres');
        if (message.startsWith('Which table contains')) return Promise.resolve('products');
        if (message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (message.startsWith('Which reverse proxy')) return Promise.resolve('bundled');
        const field = /^Which column contains the (\w+)\?$/.exec(message)?.[1];
        if (field) {
          return Promise.resolve(
            ['title', 'price', 'currency'].includes(field) ? field : '\0unmapped',
          );
        }
        return Promise.resolve(fallback ?? '\0unmapped');
      },
    );
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve(message.startsWith('Port') ? '5432' : 'connector.merchant.example');
    });
    promptMocks.password.mockResolvedValue('p@ss#word');
    promptMocks.confirm.mockImplementation(
      ({ message, default: fallback }: { message: string; default?: boolean }) => {
        if (message.startsWith('Does this database require TLS')) return Promise.resolve(false);
        if (message.startsWith('Existing connector configuration')) return Promise.resolve(true);
        const answer = Object.entries(answers).find(([start]) => message.startsWith(start))?.[1];
        return Promise.resolve(answer ?? fallback ?? false);
      },
    );
    promptMocks.checkbox.mockImplementation(
      ({ choices }: { choices: { value: string; checked?: boolean }[] }) =>
        Promise.resolve(choices.filter((c) => c.checked).map((c) => c.value)),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables,
        foreignKeys: keys.map(([fromTable, fromColumn, toTable]) => ({
          constraintName: `${fromTable}_${fromColumn}_fk`,
          fromTable,
          fromColumn,
          toTable,
          toColumn: 'id',
        })),
      },
      retriedWithTls: false,
    });
    await runWizard();
    return loadExistingSetupConfig('connector.config.yml', '.env').resources.inventory;
  }

  async function inTempDirectory(run: () => Promise<void>) {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      process.chdir(directory);
      await run();
    } finally {
      consoleLog.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  }

  const logged = () => vi.mocked(console.log).mock.calls.flat().join('\n');
  const products = (...extra: string[]) =>
    table('products', 'id', 'title', 'price', 'currency', ...extra);
  const photoKey = {
    schema: 'public',
    table: 'media',
    foreignKey: '"id"',
    referenceKey: '"image_id"',
    fields: { url: '"url"' },
    imageUrlField: 'url',
  };

  it('joins products.image_id to media.url by default', () =>
    inTempDirectory(async () => {
      const tables = [products('image_id'), table('media', 'id', 'url')];
      const keys: [string, string, string][] = [['products', 'image_id', 'media']];
      const inventory = await setUp(tables, keys);

      expect(promptMocks.confirm).toHaveBeenCalledWith({
        message: 'Add relation: media (images, FK: products.image_id -> media.id)?',
        default: true,
      });
      expect(inventory.relations).toEqual({ media__image_id_photos: photoKey });
      expect(logged()).not.toContain('left out of the catalog');
      expect(logged()).not.toContain(EMPTY_RELATION_FK_HINT);

      expect((await setUp(tables, keys)).relations).toEqual(inventory.relations);
    }));

  it('repairs a saved media.id = products.id relation on a rerun', () =>
    inTempDirectory(async () => {
      const tables = [products('image_id'), table('media', 'id', 'url')];
      const keys: [string, string, string][] = [['products', 'image_id', 'media']];
      await setUp(tables, keys);
      const saved = yaml.load(readFileSync('connector.config.yml', 'utf8')) as {
        resources: { inventory: InventoryResourceConfig };
      };
      saved.resources.inventory.relations = {
        media__id: { ...photoKey, referenceKey: '"id"' },
      };
      writeFileSync('connector.config.yml', yaml.dump(saved));

      expect((await setUp(tables, keys)).relations).toEqual({ media__id: photoKey });
    }));

  it('still sets up a gallery table when the listing also points at one of its rows', () =>
    inTempDirectory(async () => {
      const inventory = await setUp(
        [products('image_id'), table('photos', 'id', 'product_id', 'url')],
        [['products', 'image_id', 'photos']],
      );

      expect(inventory.relations).toMatchObject({
        photos__image_id_photos: { foreignKey: '"id"', referenceKey: '"image_id"' },
        photos__product_id: { foreignKey: '"product_id"', referenceKey: '"id"' },
      });
    }));

  it('adds nothing by default when no column plausibly joins the photo table', () =>
    inTempDirectory(async () => {
      const inventory = await setUp([products(), table('media', 'id', 'url')], []);

      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on media joins to products?',
          default: '\0none',
        }),
      );
      expect(inventory.relations).toBeUndefined();
    }));

  it('does not default a chosen media.id to the listing id', () =>
    inTempDirectory(async () => {
      promptMocks.select.mockReset();
      const run = setUp([products(), table('media', 'id', 'url')], []);
      const answerDefaults = promptMocks.select.getMockImplementation()!;
      promptMocks.select.mockImplementation((prompt: { message: string; default?: string }) =>
        prompt.message.startsWith('Which column on media joins')
          ? Promise.resolve('id')
          : answerDefaults(prompt),
      );

      expect((await run).relations).toBeUndefined();
      expect(promptMocks.select).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Which column on products does media.id match?',
          default: '\0none',
        }),
      );
    }));

  it('keeps a declined photo table out on a rerun, but offers a new one by default', () =>
    inTempDirectory(async () => {
      const photos = (name: string) => table(name, 'id', 'product_id', 'url');
      const tables = [products(), photos('product_images'), photos('product_inspection_photos')];
      const keys: [string, string, string][] = [
        ['product_images', 'product_id', 'products'],
        ['product_inspection_photos', 'product_id', 'products'],
      ];
      const prompt = (name: string) => `Add relation: ${name} (images, FK: product_id)?`;

      const first = await setUp(tables, keys, { [prompt('product_inspection_photos')]: false });
      expect(Object.keys(first.relations!)).toEqual(['product_images__product_id']);
      expect(first.skippedRelations).toEqual(['product_inspection_photos__product_id']);

      const withGallery = [...tables, photos('product_gallery')];
      const withGalleryKey: typeof keys = [...keys, ['product_gallery', 'product_id', 'products']];
      // The second pass checks that the answer outlives more than one rerun.
      for (let pass = 0; pass < 2; pass++) {
        const rerun = await setUp(withGallery, withGalleryKey);
        expect(promptMocks.confirm).toHaveBeenCalledWith({
          message: prompt('product_inspection_photos'),
          default: false,
        });
        expect(Object.keys(rerun.relations!).sort()).toEqual([
          'product_gallery__product_id',
          'product_images__product_id',
        ]);
        expect(rerun.skippedRelations).toEqual(first.skippedRelations);
      }
    }));

  it('keeps declined listing-key photos out on a rerun', () =>
    inTempDirectory(async () => {
      const tables = [products('image_id'), table('media', 'id', 'url')];
      const keys: [string, string, string][] = [['products', 'image_id', 'media']];
      await setUp(tables, keys, { 'Add relation: media': false });

      const rerun = await setUp(tables, keys);
      expect(rerun.relations).toBeUndefined();
      expect(rerun.skippedRelations).toEqual(['media__id__image_id']);
    }));
});

/** Connection answers, the default confirms and the pre-ticked search columns. */
function answerConnectionPrompts() {
  promptMocks.input.mockImplementation(({ message }: { message: string }) => {
    if (message.startsWith('Host')) return Promise.resolve('database.example.com');
    if (message.startsWith('Port')) return Promise.resolve('5432');
    if (message.startsWith('Database name')) return Promise.resolve('catalog');
    if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
    if (message.startsWith('Fixed currency')) return Promise.resolve('SAR');
    return Promise.resolve('reader');
  });
  promptMocks.password.mockResolvedValue('password');
  promptMocks.confirm.mockImplementation(({ message }: { message: string }) =>
    Promise.resolve(!message.startsWith('Does this database require TLS')),
  );
  promptMocks.checkbox.mockImplementation(({ message, choices }) =>
    Promise.resolve(
      message.startsWith('Which columns should be searchable')
        ? choices
            .filter((choice: { checked: boolean }) => choice.checked)
            .map((choice: { value: string }) => choice.value)
        : [],
    ),
  );
}

describe('translated JSON columns (#44691)', () => {
  it('offers JSON names by language, asks which to publish and keeps the answer', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    const name = { ar: 'حذاء رياضي', en: 'Running shoe' };
    const db = Object.assign(vi.fn(), {
      destroy: vi.fn().mockResolvedValue(undefined),
      raw: vi.fn((sql: string) =>
        Promise.resolve({
          rows: sql.startsWith('SELECT "meta"') ? [{ value: { width: 1 } }] : [{ value: name }],
        }),
      ),
    });
    const languagePrompts: Array<{ default?: string; choices: Array<{ value: string }> }> = [];
    promptMocks.select.mockImplementation(
      (prompt: { message: string; default?: string; choices: Array<{ value: string }> }) => {
        if (prompt.message.startsWith('Database type')) return Promise.resolve('postgres');
        if (prompt.message.startsWith('Which table contains')) return Promise.resolve('products');
        if (prompt.message.startsWith('Which column is the unique listing id'))
          return Promise.resolve('id');
        if (prompt.message.startsWith('Which reverse proxy')) return Promise.resolve('none');
        if (prompt.message.startsWith('Which language should be published')) {
          languagePrompts.push(prompt);
          return Promise.resolve(languagePrompts.length === 1 ? 'en' : prompt.default);
        }
        const field = /^Which column contains the (\w+)\?$/.exec(prompt.message)?.[1];
        if (field === 'title') {
          expect(prompt.default).toBe('name');
          expect(prompt.choices.map((choice) => choice.value)).not.toContain('meta');
          return Promise.resolve('name');
        }
        if (field === 'price') return Promise.resolve('price');
        if (field === 'currency') return Promise.resolve(FIXED_VALUE_FIELD_VALUE);
        return Promise.resolve(UNMAPPED_FIELD_VALUE);
      },
    );
    answerConnectionPrompts();
    vi.mocked(introspectDatabase).mockImplementation(async () => ({
      db: db as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 2,
            columns: [
              { name: 'id', type: 'integer', nullable: false, isPrimaryKey: true },
              { name: 'name', type: 'jsonb', nullable: false, isPrimaryKey: false },
              { name: 'price', type: 'numeric', nullable: false, isPrimaryKey: false },
              { name: 'meta', type: 'jsonb', nullable: true, isPrimaryKey: false },
            ],
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      process.chdir(directory);
      for (let run = 0; run < 2; run++) {
        await runWizard();
        const inventory = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        ).resources.inventory;
        expect(inventory.translatedColumns).toEqual(['"name"']);
        expect(inventory.publishLanguage).toBe('en');
        expect(inventory.searchableColumns).toContain('"name"');
        expect(mapRowToInventoryItem({ id: 1, name, price: 5 }, inventory, new Map()).title).toBe(
          'Running shoe',
        );
      }
      expect(languagePrompts[0]!.default).toBe('ar');
      expect(languagePrompts[1]!.default).toBe('en');
      expect(log.mock.calls.flat().join('\n')).toContain(
        'products.meta: its key "width" is not a language code',
      );
    } finally {
      log.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('asks once which of two language columns to publish and searches both', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'kasbly-connector-wizard-'));
    const previousDirectory = process.cwd();
    vi.clearAllMocks();
    const localized = ['name', 'description', 'category'].flatMap((stem) => [
      `${stem}_en`,
      `${stem}_ar`,
    ]);
    let asked = 0;
    promptMocks.select.mockImplementation(({ message, default: preselected }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve('products');
      if (message.startsWith('Which column is the unique listing id')) return Promise.resolve('id');
      if (message.startsWith('Which reverse proxy')) return Promise.resolve('none');
      if (message.startsWith('Which language should be published')) {
        asked++;
        expect(preselected).toBe('ar');
        return Promise.resolve('en');
      }
      if (message === 'Which column contains the currency?')
        return Promise.resolve(FIXED_VALUE_FIELD_VALUE);
      return Promise.resolve(preselected ?? UNMAPPED_FIELD_VALUE);
    });
    answerConnectionPrompts();
    vi.mocked(introspectDatabase).mockImplementation(async () => ({
      db: Object.assign(vi.fn(), { destroy: vi.fn().mockResolvedValue(undefined) }) as never,
      result: {
        tables: [
          {
            name: 'products',
            kind: 'table',
            rowCount: 2,
            columns: ['id', ...localized, 'price'].map((name) => ({
              name,
              type: name === 'id' || name === 'price' ? 'integer' : 'text',
              nullable: false,
              isPrimaryKey: name === 'id',
            })),
          },
        ],
        foreignKeys: [],
      },
      retriedWithTls: false,
    }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);

    try {
      process.chdir(directory);
      for (let run = 0; run < 2; run++) {
        await runWizard();
        const inventory = loadExistingSetupConfig(
          join(directory, 'connector.config.yml'),
          join(directory, '.env'),
        ).resources.inventory;
        expect(inventory.fields).toMatchObject({
          title: '"name_en"',
          description: '"description_en"',
          category: '"category_en"',
        });
        expect(inventory.searchableColumns).toEqual(localized.map((name) => `"${name}"`));
        expect(inventory.publishLanguage).toBeUndefined();
      }
      // The rerun keeps the saved mappings without asking again.
      expect(asked).toBe(1);
    } finally {
      log.mockRestore();
      process.chdir(previousDirectory);
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('runWizard variants table (#44692)', () => {
  const column = (name: string, type = 'text') => ({
    name,
    type,
    nullable: true,
    isPrimaryKey: name === 'id',
  });

  /** Picks `selected` and keeps every default up to the first field question. */
  async function setUp(selected: string) {
    vi.clearAllMocks();
    const logged: string[] = [];
    const log = vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      logged.push(String(line));
    });
    const db = Object.assign(vi.fn(), { destroy: vi.fn().mockResolvedValue(undefined) });
    promptMocks.select.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Database type')) return Promise.resolve('postgres');
      if (message.startsWith('Which table contains')) return Promise.resolve(selected);
      return Promise.reject(new Error(`reached: ${message}`));
    });
    promptMocks.input.mockImplementation(({ message }: { message: string }) => {
      if (message.startsWith('Port')) return Promise.resolve('5432');
      if (message.startsWith('PostgreSQL schema')) return Promise.resolve('public');
      return Promise.resolve('reader');
    });
    promptMocks.password.mockResolvedValue('password');
    promptMocks.confirm.mockImplementation((prompt: { message: string; default?: boolean }) =>
      Promise.resolve(
        prompt.message.startsWith('Does this database require TLS') ? false : prompt.default,
      ),
    );
    vi.mocked(introspectDatabase).mockResolvedValueOnce({
      db: db as never,
      result: {
        tables: [
          {
            name: 'product_variants',
            kind: 'table',
            rowCount: 75,
            columns: [
              column('id', 'integer'),
              column('product_id', 'integer'),
              column('title'),
              column('price', 'numeric'),
              column('inventory_quantity', 'integer'),
            ],
          },
          {
            name: 'products',
            kind: 'table',
            rowCount: 25,
            columns: [column('id', 'integer'), column('title'), column('status')],
          },
        ],
        foreignKeys: [
          {
            constraintName: 'variant_product_fk',
            fromTable: 'product_variants',
            fromColumn: 'product_id',
            toTable: 'products',
            toColumn: 'id',
          },
        ],
      },
      retriedWithTls: false,
    });
    try {
      await expect(runWizard()).rejects.toThrow(
        'Setup stopped and saved nothing. Create the view products_listings',
      );
    } finally {
      log.mockRestore();
    }
    expect(db.destroy).toHaveBeenCalled();
    return logged.join('\n');
  }

  it.each(['product_variants', 'products'])(
    'prints the view and saves nothing when %s is picked',
    async (selected) => {
      const directory = mkdtempSync(join(tmpdir(), 'connector-variants-'));
      const previous = process.cwd();
      process.chdir(directory);
      try {
        const printed = await setUp(selected);

        expect(printed).toContain('CREATE VIEW "public"."products_listings" AS');
        expect(printed).toContain('GRANT SELECT ON "public"."products_listings" TO "reader";');
        expect(printed).not.toContain('Step 3: Field Mapping');
        expect(readdirSync(directory)).toEqual([]);
      } finally {
        process.chdir(previous);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
