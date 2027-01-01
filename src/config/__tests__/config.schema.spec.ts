import { describe, expect, it } from 'vitest';
import { connectorConfigSchema } from '../config.schema.js';

function createConfigInput(databaseOverrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    auth: {
      apiKeys: [{ key: 'test-key', label: 'test' }],
    },
    database: {
      type: 'postgres',
      host: 'database.internal',
      database: 'inventory',
      user: 'connector',
      password: 'password',
      ...databaseOverrides,
    },
    resources: {
      inventory: {
        table: 'cars',
        idColumn: 'id',
        fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
      },
    },
  };
}

describe('connectorConfigSchema auth.apiKeys', () => {
  it('accepts independently labeled keys alongside the current key', () => {
    const config = connectorConfigSchema.parse({
      ...createConfigInput(),
      auth: {
        apiKeys: [
          { key: 'kc_current', label: 'kasbly-current' },
          { key: 'kc_reporting', label: 'reporting' },
        ],
      },
    });
    expect(config.auth.apiKeys).toEqual([
      { key: 'kc_current', label: 'kasbly-current' },
      { key: 'kc_reporting', label: 'reporting' },
    ]);
  });
});

describe('connectorConfigSchema database TLS options', () => {
  it('defaults certificate verification to enabled', () => {
    const config = connectorConfigSchema.parse(createConfigInput({ ssl: true }));

    expect(config.database.sslRejectUnauthorized).toBe(true);
    expect(config.database.sslCa).toBeUndefined();
  });

  it('accepts a pinned CA bundle and an explicit verification escape hatch', () => {
    const sslCa = '-----BEGIN CERTIFICATE-----\nprivate-ca\n-----END CERTIFICATE-----';
    const config = connectorConfigSchema.parse(
      createConfigInput({
        ssl: true,
        sslCa,
        sslRejectUnauthorized: false,
      }),
    );

    expect(config.database).toMatchObject({
      ssl: true,
      sslCa,
      sslRejectUnauthorized: false,
    });
  });

  it('rejects an empty CA bundle', () => {
    expect(() =>
      connectorConfigSchema.parse(createConfigInput({ ssl: true, sslCa: '' })),
    ).toThrow();
  });
});

describe('connectorConfigSchema inventory fields', () => {
  it('accepts a photo base with a folder, keeps the link address an origin', () => {
    const withPrefix = {
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          imageUrlPrefix: 'https://shop.example.com',
        },
      },
    };

    expect(connectorConfigSchema.parse(withPrefix).resources.inventory.imageUrlPrefix).toBe(
      'https://shop.example.com',
    );
    const parseWith = (urls: Record<string, string>) =>
      connectorConfigSchema.parse({
        ...withPrefix,
        resources: { inventory: { ...withPrefix.resources.inventory, ...urls } },
      }).resources.inventory;

    expect(
      parseWith({
        imageUrlPrefix: 'https://cdn.example.com/media/',
        listingUrlOrigin: 'https://shop.example.com',
      }),
    ).toMatchObject({
      imageUrlPrefix: 'https://cdn.example.com/media/',
      listingUrlOrigin: 'https://shop.example.com',
    });
    for (const rejected of [
      'ftp://shop.example.com',
      'https://user@shop.example.com/media/',
      'https://shop.example.com/media/?size=1',
      'https://shop.example.com/media/#a',
    ]) {
      expect(() => parseWith({ imageUrlPrefix: rejected })).toThrow();
    }
    expect(
      parseWith({ listingUrlOrigin: ' https://shop.example.com/products/ ' }).listingUrlOrigin,
    ).toBe('https://shop.example.com/products/');
    for (const rejected of [
      'shop.example.com/products/',
      'ftp://shop.example.com/products/',
      'https://user@shop.example.com/products/',
      'https://shop.example.com/products/?id=1',
      'https://shop.example.com/products/#a',
    ]) {
      expect(() => parseWith({ listingUrlOrigin: rejected })).toThrow();
    }
  });

  it('defaults schemas to public and keeps schemas separate from table names', () => {
    const config = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          schema: 'catalog',
          relations: {
            images: {
              schema: 'media',
              table: 'images',
              foreignKey: 'product_id',
              referenceKey: 'id',
              fields: { url: 'url' },
            },
          },
        },
      },
    });

    expect(config.resources.inventory.schema).toBe('catalog');
    expect(config.resources.inventory.relations?.images?.schema).toBe('media');
    expect(connectorConfigSchema.parse(createConfigInput()).resources.inventory.schema).toBe(
      'public',
    );
  });

  it.each([
    'shop-west',
    'car-listings',
    'Inventory Items',
    'prodüct',
    'المنتجات',
    'a"b',
    '1catalog',
  ])('accepts quoted PostgreSQL schema and table names: %s', (name) => {
    const config = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          schema: name,
          table: name,
          relations: {
            features: {
              schema: name,
              table: name,
              foreignKey: 'product_id',
              referenceKey: 'id',
              fields: { name: 'name' },
            },
          },
        },
      },
    });
    expect(config.resources.inventory).toMatchObject({
      schema: name,
      table: name,
      relations: { features: { schema: name, table: name } },
    });
  });

  it('stores a dotted name as one identifier rather than schema.table', () => {
    const config = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          schema: 'catalog.products',
          table: 'listings',
        },
      },
    });
    expect(config.resources.inventory.schema).toBe('catalog.products');
    expect(config.resources.inventory.table).toBe('listings');
  });

  it.each(['', 'invalid\0name'])('rejects an invalid PostgreSQL identifier: %j', (name) => {
    for (const field of ['schema', 'table']) {
      expect(() =>
        connectorConfigSchema.parse({
          ...createConfigInput(),
          resources: { inventory: { ...createConfigInput().resources.inventory, [field]: name } },
        }),
      ).toThrow();
    }
  });

  it.each(['title', 'price', 'currency'])('requires a %s mapping', (field) => {
    const config = createConfigInput();
    const fields = config.resources.inventory.fields as Record<string, string>;
    delete fields[field];

    expect(() => connectorConfigSchema.parse(config)).toThrow();
  });

  it('requires plain column names on a relation through a join table', () => {
    const parse = (foreignKey: string) => {
      const input = createConfigInput();
      return connectorConfigSchema.parse({
        ...input,
        resources: {
          inventory: {
            ...input.resources.inventory,
            relations: {
              tags: {
                table: 'product_tags',
                foreignKey,
                referenceKey: 'id',
                fields: { tags: '"name"' },
                flatten: 'tags',
                through: { table: 'tags', column: '"tag_id"', key: '"id"' },
              },
            },
            skippedJoins: ['product_media__media_id'],
            skippedRelations: ['product_inspection_photos__product_id'],
          },
        },
      }).resources.inventory;
    };

    expect(parse('"product_id"')).toMatchObject({
      relations: { tags: { through: { table: 'tags' } } },
      skippedJoins: ['product_media__media_id'],
      skippedRelations: ['product_inspection_photos__product_id'],
    });
    expect(() => parse('lower(product_id)')).toThrow(/must each name one column/);
  });

  it('accepts an optional relation orderBy', () => {
    const config = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          relations: {
            images: {
              table: 'images',
              foreignKey: 'product_id',
              referenceKey: 'id',
              fields: { url: 'url' },
              orderBy: { column: 'position', direction: 'asc' },
            },
          },
        },
      },
    });

    expect(config.resources.inventory.relations?.images?.orderBy).toEqual({
      column: 'position',
      direction: 'asc',
    });
  });

  describe('relation selectors', () => {
    const parseRelation = (relation: Record<string, unknown>) =>
      connectorConfigSchema.safeParse({
        ...createConfigInput(),
        resources: {
          inventory: {
            ...createConfigInput().resources.inventory,
            relations: {
              photos: {
                table: 'photos',
                foreignKey: 'listing_id',
                referenceKey: 'id',
                fields: { url: 'address', label: 'caption' },
                ...relation,
              },
            },
          },
        },
      });

    it('rejects an imageUrlField that names the physical column instead of the alias', () => {
      const result = parseRelation({ imageUrlField: 'address' });

      expect(result.success).toBe(false);
      const message = result.error?.issues[0]?.message ?? '';
      expect(result.error?.issues[0]?.path).toEqual([
        'resources',
        'inventory',
        'relations',
        'photos',
        'imageUrlField',
      ]);
      expect(message).toContain('"photos"');
      expect(message).toContain('"address"');
      expect(message).toContain('url, label');
    });

    it('rejects a flatten that names a missing alias', () => {
      const result = parseRelation({ flatten: 'caption' });

      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toContain('flatten "caption"');
    });

    it('accepts selectors that name an alias differing from its column', () => {
      expect(parseRelation({ imageUrlField: 'url' }).success).toBe(true);
      expect(parseRelation({ flatten: 'label' }).success).toBe(true);
    });
  });

  it('rejects one source code listed under two statuses once case and spacing are ignored', () => {
    const parseWith = (statusValues: Record<string, string[]>) =>
      connectorConfigSchema.safeParse({
        ...createConfigInput(),
        resources: {
          inventory: { ...createConfigInput().resources.inventory, statusValues },
        },
      });

    const conflict = parseWith({ ACTIVE: ['R'], SOLD: ['r'] });
    expect(conflict.success).toBe(false);
    expect(conflict.error?.issues[0]?.message).toContain('same status code');
    expect(parseWith({ ACTIVE: ['R'], SOLD: [' r '] }).success).toBe(false);
    expect(parseWith({ ACTIVE: ['', 'x'], SOLD: ['  '] }).success).toBe(false);
    // The same code spelled twice under one status is harmless.
    expect(parseWith({ ACTIVE: ['R', 'r'], SOLD: ['sold'] }).success).toBe(true);
  });

  it('defaults and accepts source values for the closed inventory status vocabulary', () => {
    const defaults = connectorConfigSchema.parse(createConfigInput());
    expect(defaults.resources.inventory.statusValues.SOLD).toEqual(['SOLD', 'sold']);
    expect(defaults.resources.inventory.unknownStatusPolicy).toBe('DRAFT');

    const configured = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          statusValues: { ACTIVE: ['for_sale'], SOLD: ['sold_out'] },
        },
      },
    });
    // A partially mapped block must not inherit Kasbly's English word list for
    // the keys the merchant left out: those words reach the merchant's status
    // column as comparison values (#25114).
    expect(configured.resources.inventory.statusValues).toEqual({
      ACTIVE: ['for_sale'],
      SOLD: ['sold_out'],
    });
    const unmapped = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: { ...createConfigInput().resources.inventory, statusValues: {} },
      },
    });
    expect(unmapped.resources.inventory.statusValues).toEqual({});

    const blankMapped = connectorConfigSchema.parse({
      ...createConfigInput(),
      resources: {
        inventory: {
          ...createConfigInput().resources.inventory,
          statusValues: { ACTIVE: [''] },
        },
      },
    });
    expect(blankMapped.resources.inventory.statusValues).toEqual({ ACTIVE: [''] });
  });

  it.each(['ACTIVE', 'unknown'])('rejects an unsafe unknown-status policy: %s', (policy) => {
    expect(() =>
      connectorConfigSchema.parse({
        ...createConfigInput(),
        resources: {
          inventory: { ...createConfigInput().resources.inventory, unknownStatusPolicy: policy },
        },
      }),
    ).toThrow();
  });
});

describe('connectorConfigSchema database statement timeout', () => {
  it('defaults queries to a bounded ten-second timeout', () => {
    const config = connectorConfigSchema.parse(createConfigInput());

    expect(config.database.statementTimeoutMs).toBe(10_000);
  });

  it('accepts a configured timeout within the safety bounds', () => {
    const config = connectorConfigSchema.parse(createConfigInput({ statementTimeoutMs: 2_500 }));

    expect(config.database.statementTimeoutMs).toBe(2_500);
  });

  it.each([0, 99, 120_001])('rejects an unsafe timeout of %dms', (statementTimeoutMs) => {
    expect(() => connectorConfigSchema.parse(createConfigInput({ statementTimeoutMs }))).toThrow();
  });
});

describe('connectorConfigSchema database pool', () => {
  it.each([{ max: 1 }, { min: 10, max: 1 }])(
    'rejects a pool whose maximum is below its minimum: %o',
    (pool) => {
      expect(() => connectorConfigSchema.parse(createConfigInput({ pool }))).toThrow(
        'must be greater than or equal to pool.min',
      );
    },
  );
});

describe('connectorConfigSchema audit file size', () => {
  it('defaults the number of retained rotated audit files to ten', () => {
    expect(connectorConfigSchema.parse(createConfigInput()).audit.maxFiles).toBe(10);
  });

  it('accepts a configured number of retained rotated audit files', () => {
    expect(
      connectorConfigSchema.parse({ ...createConfigInput(), audit: { maxFiles: 25 } }).audit
        .maxFiles,
    ).toBe(25);
  });

  it.each([0, 1.5])('rejects an invalid number of rotated audit files: %d', (maxFiles) => {
    expect(() =>
      connectorConfigSchema.parse({ ...createConfigInput(), audit: { maxFiles } }),
    ).toThrow();
  });

  it('rejects audit rotation thresholds above the safety cap', () => {
    expect(() =>
      connectorConfigSchema.parse({ ...createConfigInput(), audit: { maxFileSizeMB: 501 } }),
    ).toThrow();
  });
});

// Issue #15729 — trustedProxies gates whether forwarded headers (X-Forwarded-For,
// X-Real-IP) are honored for rate-limiting and audit-log IP attribution.
describe('connectorConfigSchema server.trustedProxies', () => {
  it('defaults to unset (forwarded headers are never trusted)', () => {
    const config = connectorConfigSchema.parse(createConfigInput());

    expect(config.server.trustedProxies).toBeUndefined();
  });

  it('accepts a comma-separated IP/CIDR allowlist', () => {
    const config = connectorConfigSchema.parse({
      ...createConfigInput(),
      server: { trustedProxies: '10.0.0.0/8,203.0.113.5' },
    });

    expect(config.server.trustedProxies).toBe('10.0.0.0/8,203.0.113.5');
  });

  it('rejects an empty trustedProxies string', () => {
    expect(() =>
      connectorConfigSchema.parse({
        ...createConfigInput(),
        server: { trustedProxies: '' },
      }),
    ).toThrow();
  });
});

describe('connectorConfigSchema inventory priceUnit (#44262)', () => {
  const parse = (priceUnit?: unknown) => {
    const input = createConfigInput();
    return connectorConfigSchema.parse({
      ...input,
      resources: {
        inventory: {
          ...input.resources.inventory,
          ...(priceUnit === undefined ? {} : { priceUnit }),
        },
      },
    }).resources.inventory;
  };

  it('keeps a saved answer and adds none to a config without one', () => {
    expect(parse('minor').priceUnit).toBe('minor');
    expect(parse('whole').priceUnit).toBe('whole');
    expect(parse()).not.toHaveProperty('priceUnit');
  });

  it('rejects an unknown unit', () => {
    expect(() => parse('cents')).toThrow();
  });
});

describe('connectorConfigSchema inventory priceFallback (#44473)', () => {
  const parse = (priceFallback: unknown) => {
    const input = createConfigInput();
    return connectorConfigSchema.parse({
      ...input,
      resources: { inventory: { ...input.resources.inventory, priceFallback } },
    }).resources.inventory.priceFallback;
  };

  it('accepts a column name or a declined offer', () => {
    expect(parse('"Regular Price"')).toBe('"Regular Price"');
    expect(parse(false)).toBe(false);
  });

  it('rejects SQL and true', () => {
    expect(() => parse('COALESCE(sale_price, regular_price)')).toThrow(/one column name/);
    expect(() => parse(true)).toThrow();
  });
});
