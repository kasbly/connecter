import pg from 'pg';
import { describe, it, expect } from 'vitest';
import {
  getImageValueProblems,
  getMappedImageValues,
  getRelationConfigs,
  getRequiredColumns,
  getSourceStatusValues,
  getStatusFilterPredicate,
  hasUnreadableUpdatedAtText,
  mapRowToInventoryItem,
  normalizeImageUrls,
  normalizeListingUrl,
  getSampleListingUrl,
  getUnservableListingUrlValues,
  normalizeStatusValue,
  resolveColumnValue,
  resolveInventoryStatus,
  statusValueCaseFoldSql,
  toStatusValueToken,
  validateInventoryItemWireContract,
} from '../field-mapper.js';
import { parseDateAsUtcMidnight, parseZoneLessTimestampAsUtc } from '../../db/postgres.adapter.js';
import type { InventoryResourceConfig, StatusValuesConfig } from '../../config/config.types.js';

const baseConfig: InventoryResourceConfig = {
  table: 'Car',
  idColumn: 'id',
  updatedAtColumn: 'updatedAt',
  fields: {
    externalId: 'id',
    title: 'title',
    description: 'description',
    price: 'price',
    currency: "'KRW'",
    category: "'car'",
  },
  attributes: {
    makeEn: '"makeEn"',
    year: 'year',
  },
};

describe('mapRowToInventoryItem', () => {
  it('maps a basic row with fixed fields and attributes', () => {
    const row = {
      id: '123',
      title: '2024 Hyundai Sonata',
      description: 'Comfortable, low-mileage sedan',
      price: 15000000,
      makeEn: 'Hyundai',
      year: 2024,
      updatedAt: new Date('2026-01-15T10:00:00Z'),
    };

    const result = mapRowToInventoryItem(row, baseConfig, new Map());

    expect(result.externalId).toBe('123');
    expect(result.title).toBe('2024 Hyundai Sonata');
    expect(result.description).toBe('Comfortable, low-mileage sedan');
    expect(result.price).toBe(15000000);
    expect(result.currency).toBe('KRW');
    expect(result.category).toBe('car');
    expect(result.attributes.makeEn).toBe('Hyundai');
    expect(result.attributes.year).toBe(2024);
    expect(result.updatedAt).toBe('2026-01-15T10:00:00.000Z');
  });

  it('resolves relative listing URL attributes against imageUrlPrefix and drops schemeless hosts', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      imageUrlPrefix: 'https://shop.example.com',
      attributes: { url: 'permalink', listingUrl: 'alternate_permalink' },
    };

    expect(
      mapRowToInventoryItem(
        {
          id: '1',
          title: 'Test',
          price: 100,
          permalink: '/product/honda-civic/',
          alternate_permalink: '//untrusted.example/product/honda-civic/',
        },
        config,
        new Map(),
      ).attributes,
    ).toEqual({ url: 'https://shop.example.com/product/honda-civic/' });
    expect(normalizeListingUrl('honda-civic', 'https://shop.example.com')).toBe(
      'https://shop.example.com/honda-civic',
    );
    expect(
      normalizeListingUrl('https://catalog.example/honda-civic', 'https://shop.example.com'),
    ).toBe('https://catalog.example/honda-civic');
    expect(
      normalizeListingUrl('//untrusted.example/honda-civic', 'https://shop.example.com'),
    ).toBeUndefined();
  });

  it('publishes a handle unchanged instead of joining it to the origin', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      attributes: { handle: 'slug' },
    };
    const row = { id: '1', title: 'Test', price: 100, slug: 'blue-shirt' };

    for (const imageUrlPrefix of ['https://shop.example.com', undefined]) {
      const resource = { ...config, imageUrlPrefix };
      expect(mapRowToInventoryItem(row, resource, new Map()).attributes).toEqual({
        handle: 'blue-shirt',
      });
      expect(getUnservableListingUrlValues(row, resource)).toEqual(['blue-shirt']);
    }
    expect(
      getUnservableListingUrlValues({ ...row, slug: 'https://shop.example.com/p/1' }, config),
    ).toEqual([]);
    // A working permalink makes the slug harmless.
    expect(
      getUnservableListingUrlValues(
        { ...row, permalink: 'https://shop.example.com/products/blue-shirt' },
        { ...config, attributes: { url: 'permalink', handle: 'slug' } },
      ),
    ).toEqual([]);
  });

  it('handles literal string values in config', () => {
    const row = { id: '1', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, baseConfig, new Map());
    expect(result.currency).toBe('KRW');
    expect(result.category).toBe('car');
  });

  it('handles quoted column names', () => {
    const row = { id: '1', title: 'Test', price: 100, makeEn: 'Toyota', year: 2023 };
    const result = mapRowToInventoryItem(row, baseConfig, new Map());
    expect(result.attributes.makeEn).toBe('Toyota');
  });

  it('unwraps quoted ID and updated-at columns when reading database row keys', () => {
    const config = {
      ...baseConfig,
      idColumn: '"externalId"',
      updatedAtColumn: '"updatedAt"',
    };
    const row = {
      externalId: 'quoted-123',
      title: 'Test',
      price: 100,
      updatedAt: new Date('2026-03-01T12:00:00Z'),
    };

    const result = mapRowToInventoryItem(row, config, new Map());

    expect(result.externalId).toBe('quoted-123');
    expect(result.updatedAt).toBe('2026-03-01T12:00:00.000Z');
  });

  it.each([
    [1710000000, '2024-03-09T16:00:00.000Z'],
    ['1710000000', '2024-03-09T16:00:00.000Z'],
    [1710000000.25, '2024-03-09T16:00:00.250Z'],
    [1710000000.5, '2024-03-09T16:00:00.500Z'],
    [1710000000.75, '2024-03-09T16:00:00.750Z'],
    ['1710000000.500', '2024-03-09T16:00:00.500Z'],
    [1710000000000, '2024-03-09T16:00:00.000Z'],
    ['1710000000000', '2024-03-09T16:00:00.000Z'],
    [0, '1970-01-01T00:00:00.000Z'],
    ['0', '1970-01-01T00:00:00.000Z'],
    [-1, '1969-12-31T23:59:59.000Z'],
    ['2026-01-15T10:00:00Z', '2026-01-15T10:00:00Z'],
    [null, null],
  ])('emits a wire-valid updatedAt for %j', (updatedAt, expected) => {
    const item = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 100, updatedAt },
      baseConfig,
      new Map(),
    );
    expect(item.updatedAt).toBe(expected);
    expect(() => validateInventoryItemWireContract(item)).not.toThrow();
  });

  it('uses configured epoch units even for early millisecond timestamps', () => {
    const item = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 100, updatedAt: '1000' },
      { ...baseConfig, updatedAtEpoch: 'ms' },
      new Map(),
    );
    expect(item.updatedAt).toBe('1970-01-01T00:00:01.000Z');
  });

  it('rejects a millisecond timestamp read as seconds (year +056157)', () => {
    const item = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 100, updatedAt: 1710000000000 },
      { ...baseConfig, updatedAtEpoch: 's' },
      new Map(),
    );
    expect(item.updatedAt).toBe('+056157-09-28T16:00:00.000Z');
    expect(() => validateInventoryItemWireContract(item)).toThrow(
      /updatedAt is more than 1 day in the future/,
    );
  });

  it.each([Infinity, '999999999999999999999', '2026-13-45'])(
    'keeps invalid updatedAt %j subject to wire validation',
    (updatedAt) => {
      const item = mapRowToInventoryItem(
        { id: '1', title: 'Test', price: 100, updatedAt },
        baseConfig,
        new Map(),
      );
      expect(() => validateInventoryItemWireContract(item)).toThrow('Invalid updatedAt date');
    },
  );

  it.each([
    ['2026-01-15T18:08:24+03', '2026-01-15T18:08:24+03:00', '2026-01-15T15:08:24.000Z'],
    [
      '2026-01-15T18:08:24.123456+03',
      '2026-01-15T18:08:24.123456+03:00',
      '2026-01-15T15:08:24.123Z',
    ],
    ['2026-01-15T18:08-05', '2026-01-15T18:08-05:00', '2026-01-15T23:08:00.000Z'],
    ['2026-01-15 18:08:24+03', '2026-01-15 18:08:24+03:00', '2026-01-15T15:08:24.000Z'],
    [' 2026-01-15T18:08:24+03  ', '2026-01-15T18:08:24+03:00', '2026-01-15T15:08:24.000Z'],
    ['2026-01-15T10:00:00Z   ', '2026-01-15T10:00:00Z', '2026-01-15T10:00:00.000Z'],
  ])('publishes text updatedAt %j as a readable instant (#44054)', (updatedAt, expected, utc) => {
    const item = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 100, updatedAt },
      baseConfig,
      new Map(),
    );
    expect(item.updatedAt).toBe(expected);
    expect(new Date(item.updatedAt!).toISOString()).toBe(utc);
    expect(() => validateInventoryItemWireContract(item)).not.toThrow();
  });

  it.each(['2026-01-15', '2026-01-15 18:08:24', '2026-01-15T18:08:24+0300'])(
    'publishes already-readable text updatedAt %j unchanged (#44054)',
    (updatedAt) => {
      const item = mapRowToInventoryItem(
        { id: '1', title: 'Test', price: 100, updatedAt },
        baseConfig,
        new Map(),
      );
      expect(item.updatedAt).toBe(updatedAt);
    },
  );

  it.each(['2026-13-45T10:00:00+03', '2026-02-30T10:00:00+03', '2026-01-15T10:00:00+15'])(
    'keeps impossible updatedAt %j subject to wire validation (#44054)',
    (updatedAt) => {
      const item = mapRowToInventoryItem(
        { id: '1', title: 'Test', price: 100, updatedAt },
        baseConfig,
        new Map(),
      );
      expect(item.updatedAt).toBe(updatedAt);
      expect(() => validateInventoryItemWireContract(item)).toThrow('Invalid updatedAt date');
    },
  );

  it.each(['25/12/2026', '03/10/2026', '25.12.2026', 'not-a-date', '31/12/2026 10:00'])(
    'publishes updatedAt null for unreadable text date %j instead of withholding the listing (#36440)',
    (updatedAt) => {
      const row = { id: '1', title: 'Test', price: 100, updatedAt };
      const item = mapRowToInventoryItem(row, baseConfig, new Map());
      expect(item.updatedAt).toBeNull();
      expect(() => validateInventoryItemWireContract(item)).not.toThrow();
      expect(hasUnreadableUpdatedAtText(row, baseConfig)).toBe(true);
    },
  );

  it.each([
    '2026-12-25',
    '2026-12-25 10:00:00',
    '2026-12-25T10:00:00Z',
    'Fri, 25 Dec 2026 10:00:00 GMT',
    '1710000000',
    1710000000,
    new Date('2026-01-15T10:00:00Z'),
    null,
    '',
  ])('does not report readable updatedAt %j as unreadable (#36440)', (updatedAt) => {
    expect(
      hasUnreadableUpdatedAtText({ id: '1', title: 'Test', price: 100, updatedAt }, baseConfig),
    ).toBe(false);
  });

  it('handles missing updatedAt', () => {
    const configNoUpdate = { ...baseConfig, updatedAtColumn: undefined };
    const row = { id: '1', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configNoUpdate, new Map());
    expect(result.updatedAt).toBeNull();
  });

  it('returns null when no description field is configured', () => {
    const { description: _description, ...fields } = baseConfig.fields;
    const result = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 100 },
      { ...baseConfig, fields },
      new Map(),
    );

    expect(result.description).toBeNull();
  });

  it('does not coerce a NULL or missing price to 0', () => {
    const nullPrice = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: null },
      baseConfig,
      new Map(),
    );
    const missingPrice = mapRowToInventoryItem({ id: '1', title: 'Test' }, baseConfig, new Map());

    expect(nullPrice.price).not.toBe(0);
    expect(Number.isFinite(nullPrice.price)).toBe(false);
    expect(missingPrice.price).not.toBe(0);
    expect(Number.isFinite(missingPrice.price)).toBe(false);
    expect(() => validateInventoryItemWireContract(nullPrice)).toThrow(/price/);
    expect(() => validateInventoryItemWireContract(missingPrice)).toThrow(/price/);
  });

  it('parses a numeric-looking text price instead of leaving it unusable (#38635)', () => {
    const result = mapRowToInventoryItem(
      { id: 42, title: 'Desk lamp', price: '149', currency: 'SAR' },
      {
        ...baseConfig,
        fields: { ...baseConfig.fields, currency: 'currency' },
      },
      new Map(),
    );

    expect(result.price).toBe(149);
    expect(result.currency).toBe('SAR');
    expect(() => validateInventoryItemWireContract(result)).not.toThrow();
  });

  it.each(['', '   ', '\t\n'])('does not coerce a blank price string %j to 0', (blank) => {
    const result = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: blank },
      baseConfig,
      new Map(),
    );

    expect(result.price).not.toBe(0);
    expect(Number.isFinite(result.price)).toBe(false);
    expect(() => validateInventoryItemWireContract(result)).toThrow(/price/);
  });

  it('rejects locale-formatted PostgreSQL money values as invalid prices', () => {
    const result = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: '$1,234.56' },
      baseConfig,
      new Map(),
    );

    expect(Number.isFinite(result.price)).toBe(false);
    expect(() => validateInventoryItemWireContract(result)).toThrow(/price/);
  });

  it('keeps an explicit 0 price as a finite 0', () => {
    const result = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 0 },
      baseConfig,
      new Map(),
    );

    expect(result.price).toBe(0);
    expect(() => validateInventoryItemWireContract(result)).not.toThrow();
  });

  it('keeps mapping when the configured currency column is null for a row', () => {
    const config = {
      ...baseConfig,
      fields: { ...baseConfig.fields, currency: 'currency' },
    };

    const result = mapRowToInventoryItem(
      { id: '1', title: 'Test', price: 100, currency: null },
      config,
      new Map(),
    );

    expect(result.currency).toBe('');
  });

  it('rejects object-valued title, currency, and category fields instead of stringifying them', () => {
    const config = {
      ...baseConfig,
      fields: { ...baseConfig.fields, currency: 'currency', category: 'category' },
    };
    const result = mapRowToInventoryItem(
      {
        id: '1',
        title: { en: '2024 Hyundai Sonata', ar: 'هيونداي سوناتا 2024' },
        price: 100,
        currency: { code: 'SAR' },
        category: { en: 'SUV', ar: 'رياضية' },
      },
      config,
      new Map(),
    );

    expect(result.title).toBe('');
    expect(result.currency).toBe('');
    expect(result.category).toBe('');
    expect(() => validateInventoryItemWireContract(result)).toThrow(/title.*currency/);
  });

  it('maps an object-valued (jsonb) description column to null instead of "[object Object]" (#28394)', () => {
    // A multi-locale jsonb description, e.g. {"en": "...", "ar": "..."} — the
    // same shape #23937 already guards title/currency/category against. Unlike
    // those fields, description is nullable on the wire contract, so this
    // mapping choice (null, not a stringified object) is what keeps a
    // hand-written config from ever shipping "[object Object]" to a listing.
    const config = {
      ...baseConfig,
      fields: { ...baseConfig.fields, description: 'description' },
    };
    const result = mapRowToInventoryItem(
      {
        id: '1',
        title: 'Test',
        price: 100,
        description: { en: 'Low-mileage sedan', ar: 'سيارة سيدان منخفضة الأميال' },
      },
      config,
      new Map(),
    );

    expect(result.description).toBeNull();
    expect(() => validateInventoryItemWireContract(result)).not.toThrow();
  });

  it('maps configured source statuses to Kasbly status tokens', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, status: 'availability' },
      statusValues: { ACTIVE: ['for_sale'], SOLD: ['sold_out'] },
    };

    expect(
      mapRowToInventoryItem(
        { id: '1', title: 'Test', price: 100, availability: 'sold_out' },
        config,
        new Map(),
      ).status,
    ).toBe('SOLD');
    expect(
      mapRowToInventoryItem(
        { id: '2', title: 'Test', price: 100, availability: 'for_sale' },
        config,
        new Map(),
      ).status,
    ).toBe('ACTIVE');
  });

  it('reports every listing as ACTIVE when fields.status is not mapped at all', () => {
    // baseConfig has no `status` key: the configuration the README and
    // connector.config.example.yml tell merchants to use when their whole
    // catalog is live. An absent mapping is that assertion, not source drift.
    expect(baseConfig.fields['status']).toBeUndefined();
    expect(
      mapRowToInventoryItem({ id: '1', title: 'Test', price: 100 }, baseConfig, new Map()).status,
    ).toBe('ACTIVE');

    // The row may still carry a status column the config never mapped, and the
    // unknown-status policy governs mapped columns only — neither may pull an
    // unmapped catalog back to a non-sellable token.
    expect(
      mapRowToInventoryItem(
        { id: '2', title: 'Test', price: 100, status: 'draft' },
        { ...baseConfig, unknownStatusPolicy: 'EXPIRED' },
        new Map(),
      ).status,
    ).toBe('ACTIVE');
  });

  it('uses a non-sellable fallback for new source statuses until they are mapped', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, status: 'availability' },
      statusValues: { ACTIVE: ['for_sale'], SOLD: ['sold_out'] },
      unknownStatusPolicy: 'EXPIRED',
    };

    expect(
      mapRowToInventoryItem(
        { id: '1', title: 'Test', price: 100, availability: 'discontinued' },
        config,
        new Map(),
      ).status,
    ).toBe('EXPIRED');
    expect(
      mapRowToInventoryItem(
        { id: '2', title: 'Test', price: 100, availability: 'backorder' },
        { ...config, unknownStatusPolicy: undefined },
        new Map(),
      ).status,
    ).toBe('DRAFT');
    // A mapped column that is NULL on a row is drift too, not the "everything is
    // active" declaration an entirely absent mapping makes.
    expect(
      mapRowToInventoryItem(
        { id: '3', title: 'Test', price: 100, availability: null },
        config,
        new Map(),
      ).status,
    ).toBe('EXPIRED');
  });

  it('uses the documented case-insensitive defaults for canonical status values', () => {
    expect(resolveInventoryStatus('sold', undefined)).toBe('SOLD');
    expect(getSourceStatusValues('SOLD', undefined)).toEqual(['SOLD', 'sold']);
    // Same charset as the filter-path `btrim(..., E' \t\n\r\f\x0B' || chr(160) || chr(65279))`
    // (`chr(...)` guarded by getdatabaseencoding() = 'UTF8', #36278) — a CRLF
    // leftover must still resolve, not only a space (#35432).
    expect(resolveInventoryStatus('active\r', undefined)).toBe('ACTIVE');
    expect(resolveInventoryStatus('active\u00A0', undefined)).toBe('ACTIVE');
  });

  it('folds dotted capital I the same way PostgreSQL lower() does (#40409)', () => {
    // JS `toLowerCase()` of U+0130 is i + combining dot; PG `lower()` is i.
    expect('İLANDA'.toLowerCase()).toBe('i\u0307landa');
    expect(normalizeStatusValue('İLANDA')).toBe('ilanda');
    expect(normalizeStatusValue('i\u0307landa')).toBe('ilanda');
    expect(normalizeStatusValue('ACTIVE')).toBe('active');

    const statusValues: StatusValuesConfig = { ACTIVE: ['İLANDA', 'ACTIVE'] };
    expect(resolveInventoryStatus('İLANDA', statusValues)).toBe('ACTIVE');
    expect(resolveInventoryStatus('Active', statusValues)).toBe('ACTIVE');
    expect(
      mapRowToInventoryItem(
        { id: '1', title: 'Dotted I', price: 100, availability: 'İLANDA' },
        {
          ...baseConfig,
          fields: { ...baseConfig.fields, status: 'availability' },
          statusValues,
          unknownStatusPolicy: 'DRAFT',
        },
        new Map(),
      ).status,
    ).toBe('ACTIVE');
  });

  // A Turkish `lower()` turns `I` into `ı`, so both sides fold `I` and `ı` to `i`.
  it('reads I, dotless i and i as one letter in status values (#45334)', () => {
    for (const value of ['SATILDI', 'Satıldı', 'satildi']) {
      expect(normalizeStatusValue(value)).toBe('satildi');
    }
    const sql = statusValueCaseFoldSql('status');
    expect(sql).toContain(`'I', 'i'), chr(CASE getdatabaseencoding() WHEN 'UTF8' THEN 305 `);
    expect(sql.indexOf("'I', 'i')")).toBeGreaterThan(sql.indexOf('lower('));
  });

  it('agrees with the filter direction on a statusValues block that omits ACTIVE', () => {
    // README:352-355 — a present `statusValues` block is read literally; a key
    // left out means "no listings in that status", never filled in from the
    // built-in English defaults. `resolveInventoryStatus` (reads) and
    // `getSourceStatusValues` (filter.status compilation) must reach the same
    // verdict for the same partial block, or an unfiltered read reports rows
    // as ACTIVE while `filter.status=ACTIVE` compiles to `WHERE 1 = 0`.
    const partialStatusValues: StatusValuesConfig = { SOLD: ['sold'], RESERVED: ['reserved'] };

    expect(resolveInventoryStatus('active', partialStatusValues)).toBeUndefined();
    expect(getSourceStatusValues('ACTIVE', partialStatusValues)).toBeUndefined();
    expect(getStatusFilterPredicate('ACTIVE', partialStatusValues, 'DRAFT')).toEqual({
      kind: 'none',
    });

    // Keys the block does provide still resolve normally.
    expect(resolveInventoryStatus('sold', partialStatusValues)).toBe('SOLD');
    expect(getSourceStatusValues('SOLD', partialStatusValues)).toEqual(['sold']);
    expect(getStatusFilterPredicate('SOLD', partialStatusValues, 'DRAFT')).toEqual({
      kind: 'in',
      values: ['sold'],
    });
  });

  it('selects fallback-mapped rows with the same effective status list and detail publish', () => {
    // Operator maps `held` → RESERVED, `available` → ACTIVE, and chooses
    // RESERVED for newly observed statuses. Item 3 (`pending_review`) reads as
    // RESERVED; `filter.status=RESERVED` must keep it alongside the explicit
    // `held` rows, while ACTIVE stays only the mapped `available` row (#38179).
    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, status: 'availability' },
      statusValues: { ACTIVE: ['available'], RESERVED: ['held'] },
      unknownStatusPolicy: 'RESERVED',
    };
    const fixture = [
      { id: '1', title: 'Live', price: 100, availability: 'available' },
      { id: '2', title: 'Held', price: 100, availability: 'held' },
      { id: '3', title: 'Review', price: 100, availability: 'pending_review' },
      { id: '4', title: 'Held too', price: 100, availability: 'held' },
    ];

    expect(fixture.map((row) => mapRowToInventoryItem(row, config, new Map()).status)).toEqual([
      'ACTIVE',
      'RESERVED',
      'RESERVED',
      'RESERVED',
    ]);
    expect(getStatusFilterPredicate('RESERVED', config.statusValues, 'RESERVED')).toEqual({
      kind: 'not-in',
      values: ['available'],
    });
    expect(getStatusFilterPredicate('ACTIVE', config.statusValues, 'RESERVED')).toEqual({
      kind: 'in',
      values: ['available'],
    });
    expect(getStatusFilterPredicate('SOLD', config.statusValues, 'RESERVED')).toEqual({
      kind: 'none',
    });
    expect(getStatusFilterPredicate('DRAFT', config.statusValues, 'RESERVED')).toEqual({
      kind: 'none',
    });
  });

  it('treats every unmapped row as the fallback when no other status has source values', () => {
    expect(getStatusFilterPredicate('DRAFT', {}, 'DRAFT')).toEqual({ kind: 'all' });
    expect(getStatusFilterPredicate('ACTIVE', {}, 'DRAFT')).toEqual({ kind: 'none' });
    expect(getStatusFilterPredicate('RESERVED', { ACTIVE: ['available'] }, 'DRAFT')).toEqual({
      kind: 'none',
    });
    expect(
      getStatusFilterPredicate('DRAFT', { ACTIVE: ['available'], DRAFT: ['draft'] }, 'DRAFT'),
    ).toEqual({
      kind: 'not-in',
      values: ['available'],
    });
  });

  it('maps a blank cell to the status the merchant assigned to blank', () => {
    expect(toStatusValueToken(null)).toBe('');
    expect(toStatusValueToken(undefined)).toBe('');
    expect(toStatusValueToken('   ')).toBe('');
    expect(toStatusValueToken('\t')).toBe('');
    expect(toStatusValueToken('\r')).toBe('');
    expect(toStatusValueToken('\u00A0')).toBe('');
    expect(toStatusValueToken('for_sale')).toBe('for_sale');

    const blankMapped: StatusValuesConfig = { ACTIVE: [''] };
    expect(resolveInventoryStatus(null, blankMapped)).toBe('ACTIVE');
    expect(resolveInventoryStatus(undefined, blankMapped)).toBe('ACTIVE');
    expect(resolveInventoryStatus('', blankMapped)).toBe('ACTIVE');
    expect(resolveInventoryStatus('   ', blankMapped)).toBe('ACTIVE');
    expect(resolveInventoryStatus('\t', blankMapped)).toBe('ACTIVE');
    expect(getSourceStatusValues('ACTIVE', blankMapped)).toEqual(['']);

    // Unmapped blank stays unknown so the unknown-status policy still applies.
    expect(resolveInventoryStatus(null, { ACTIVE: ['for_sale'] })).toBeUndefined();
    expect(resolveInventoryStatus('', undefined)).toBeUndefined();

    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, status: 'availability' },
      statusValues: { ACTIVE: [''] },
      unknownStatusPolicy: 'DRAFT',
    };
    expect(
      mapRowToInventoryItem(
        { id: '1', title: 'Test', price: 100, availability: null },
        config,
        new Map(),
      ).status,
    ).toBe('ACTIVE');
  });

  it('processes image relations', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: '"carId"',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };

    const imageData = new Map<string, Record<string, unknown>[]>();
    imageData.set('123', [{ url: 'http://img1.jpg' }, { url: 'http://img2.jpg' }]);
    const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
    relationData.set('images', imageData);

    const row = { id: '123', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configWithRelations, relationData);
    expect(result.images).toEqual(['http://img1.jpg', 'http://img2.jpg']);
  });

  it('resolves relative photo paths from a related table against imageUrlPrefix (#45971)', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      imageUrlPrefix: 'https://cdn.example.com/media/',
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'carId',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const relationData = new Map([['images', new Map([['123', [{ url: 'products/a.jpg' }]]])]]);

    const result = mapRowToInventoryItem(
      { id: '123', title: 'Test', price: 100 },
      config,
      relationData,
    );

    expect(result.images).toEqual(['https://cdn.example.com/media/products/a.jpg']);
  });

  it('merges images from every named image relation', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        product_images: {
          table: 'ProductImage',
          foreignKey: 'productId',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
        variant_images: {
          table: 'VariantImage',
          foreignKey: 'productId',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const relationData = new Map([
      ['product_images', new Map([['123', [{ url: 'http://product.jpg' }]]])],
      ['variant_images', new Map([['123', [{ url: 'http://variant.jpg' }]]])],
    ]);

    const result = mapRowToInventoryItem(
      { id: '123', title: 'Test', price: 100 },
      configWithRelations,
      relationData,
    );

    expect(result.images).toEqual(['http://product.jpg', 'http://variant.jpg']);
  });

  it('normalizes a single URL, PostgreSQL array, and JSON array from the inventory row', () => {
    expect(normalizeImageUrls(' https://example.com/primary.jpg ')).toEqual([
      'https://example.com/primary.jpg',
    ]);
    expect(
      normalizeImageUrls(['https://example.com/one.jpg', '', 'https://example.com/two.jpg']),
    ).toEqual(['https://example.com/one.jpg', 'https://example.com/two.jpg']);
    expect(
      normalizeImageUrls('["https://example.com/one.jpg", "https://example.com/two.jpg"]'),
    ).toEqual(['https://example.com/one.jpg', 'https://example.com/two.jpg']);
  });

  it('drops relative paths and bare filenames instead of emitting them as URLs', () => {
    expect(normalizeImageUrls('/wp-content/uploads/2026/03/car-123.jpg')).toEqual([]);
    expect(normalizeImageUrls('car-123.jpg')).toEqual([]);
    expect(
      normalizeImageUrls([
        'https://example.com/one.jpg',
        '/wp-content/uploads/2026/03/car-123.jpg',
        'car-123.jpg',
      ]),
    ).toEqual(['https://example.com/one.jpg']);
    expect(normalizeImageUrls('["https://example.com/one.jpg", "car-123.jpg"]')).toEqual([
      'https://example.com/one.jpg',
    ]);
  });

  it('extracts the URL from jsonb image objects ({src, alt}) and applies the prefix rules (#27421, #32982)', () => {
    const prefix = 'https://shop.example.com';
    expect(normalizeImageUrls([{ src: 'https://cdn.example/coffee.jpg', alt: 'Coffee' }])).toEqual([
      'https://cdn.example/coffee.jpg',
    ]);
    expect(
      normalizeImageUrls([{ src: '/media/catalog/product/c/o/coffee.jpg', alt: 'Coffee' }]),
    ).toEqual([]);
    expect(
      normalizeImageUrls([{ src: '/media/catalog/product/c/o/coffee.jpg', alt: 'Coffee' }], prefix),
    ).toEqual(['https://shop.example.com/media/catalog/product/c/o/coffee.jpg']);
    expect(
      normalizeImageUrls(
        '[{"url": "a.jpg"}, {"href": "https://cdn.example/b.jpg"}, {"path": "/c.jpg"}]',
        prefix,
      ),
    ).toEqual([
      'https://shop.example.com/a.jpg',
      'https://cdn.example/b.jpg',
      'https://shop.example.com/c.jpg',
    ]);
    expect(normalizeImageUrls({ src: '  ', url: 'https://cdn.example/d.jpg' })).toEqual([
      'https://cdn.example/d.jpg',
    ]);
    expect(normalizeImageUrls([{ alt: 'no url' }, { src: 42 }, 7, true])).toEqual([]);
  });

  it('resolves site-relative paths and bare filenames against imageUrlPrefix', () => {
    const prefix = 'https://shop.example.com';
    expect(normalizeImageUrls('/wp-content/uploads/2026/03/car-123.jpg', prefix)).toEqual([
      'https://shop.example.com/wp-content/uploads/2026/03/car-123.jpg',
    ]);
    expect(normalizeImageUrls('car-123.jpg', prefix)).toEqual([
      'https://shop.example.com/car-123.jpg',
    ]);
    expect(normalizeImageUrls('["/one.jpg", "two.jpg"]', prefix)).toEqual([
      'https://shop.example.com/one.jpg',
      'https://shop.example.com/two.jpg',
    ]);
    expect(normalizeImageUrls('//untrusted.example/image.jpg', prefix)).toEqual([]);
  });

  it.each(['https://shop.example.com/media', 'https://shop.example.com/media/'])(
    'keeps the folder of the photo base %s without doubling or losing slashes (#44261)',
    (prefix) => {
      expect(normalizeImageUrls(['products/a.jpg', '/products/b.jpg'], prefix)).toEqual([
        'https://shop.example.com/media/products/a.jpg',
        'https://shop.example.com/media/products/b.jpg',
      ]);
    },
  );

  it('joins product links to an origin, separate from the photo base when set (#44261)', () => {
    const config = {
      ...baseConfig,
      fields: { ...baseConfig.fields, images: 'image' },
      attributes: { url: 'permalink' },
      imageUrlPrefix: 'https://cdn.example.com/media/',
    };
    const row = { id: '1', title: 'Test', price: 100, image: 'a.jpg', permalink: '/p/1' };

    const onCdn = mapRowToInventoryItem(
      row,
      { ...config, listingUrlOrigin: 'https://shop.example.com' },
      new Map(),
    );
    expect(onCdn.images).toEqual(['https://cdn.example.com/media/a.jpg']);
    expect(onCdn.attributes).toEqual({ url: 'https://shop.example.com/p/1' });
    // Without a link origin, links take the photo base's origin but not its folder.
    expect(mapRowToInventoryItem(row, config, new Map()).attributes).toEqual({
      url: 'https://cdn.example.com/p/1',
    });
  });

  it.each(['https://shop.example.com/products', 'https://shop.example.com/products/'])(
    'appends a bare slug to the link folder %s (#45531)',
    (listingUrlOrigin) => {
      expect(normalizeListingUrl('blue-shirt', listingUrlOrigin)).toBe(
        'https://shop.example.com/products/blue-shirt',
      );
      expect(normalizeListingUrl('/p/1', listingUrlOrigin)).toBe('https://shop.example.com/p/1');
      expect(normalizeListingUrl('https://catalog.example/p/1', listingUrlOrigin)).toBe(
        'https://catalog.example/p/1',
      );
      expect(normalizeListingUrl('//evil.host/x', listingUrlOrigin)).toBeUndefined();
      for (const hostile of ['/\\evil.host/x', '\\\\evil.host/x', '../../x', '@evil.host/x']) {
        const url = normalizeListingUrl(hostile, listingUrlOrigin)!;
        expect(new URL(url).origin).toBe('https://shop.example.com');
      }

      const resource = { ...baseConfig, attributes: { url: 'slug' }, listingUrlOrigin };
      const row = { id: '1', title: 'Test', price: 100, slug: 'blue-shirt' };
      expect(mapRowToInventoryItem(row, resource, new Map()).attributes).toEqual({
        url: 'https://shop.example.com/products/blue-shirt',
      });
      expect(getSampleListingUrl(row, resource)).toEqual({
        url: 'https://shop.example.com/products/blue-shirt',
        joined: true,
      });
      // A handle that was not chosen as the listing page stays a plain value.
      const handleOnly = { ...resource, attributes: { handle: 'slug' } };
      expect(mapRowToInventoryItem(row, handleOnly, new Map()).attributes).toEqual({
        handle: 'blue-shirt',
      });
      expect(getSampleListingUrl(row, handleOnly)).toBeUndefined();
    },
  );

  it('serves valid URLs when the mapped images column mixes URLs with numeric ids (#28747)', () => {
    const config = {
      ...baseConfig,
      fields: { ...baseConfig.fields, images: 'image_urls' },
    };
    const mixedRow = { id: '1', title: 'Test', price: 100, image_urls: ['https://a/1.jpg', 102] };
    const idsRow = { id: '2', title: 'Test', price: 100, image_urls: [101, 102] };
    const mixed = mapRowToInventoryItem(mixedRow, config, new Map());
    const idsOnly = mapRowToInventoryItem(idsRow, config, new Map());

    expect(mixed.images).toEqual(['https://a/1.jpg']);
    expect(idsOnly.images).toEqual([]);
    expect(() =>
      validateInventoryItemWireContract(mixed, getMappedImageValues(mixedRow, config, new Map())),
    ).not.toThrow();
    expect(() =>
      validateInventoryItemWireContract(idsOnly, getMappedImageValues(idsRow, config, new Map())),
    ).not.toThrow();
  });

  it('places inventory-row images before related-table images', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, images: 'image_urls' },
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'carId',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const relationData = new Map([
      ['images', new Map([['123', [{ url: 'https://example.com/relation.jpg' }]]])],
    ]);

    const result = mapRowToInventoryItem(
      {
        id: '123',
        title: 'Test',
        price: 100,
        image_urls: '["https://example.com/primary.jpg"]',
      },
      config,
      relationData,
    );

    expect(result.images).toEqual([
      'https://example.com/primary.jpg',
      'https://example.com/relation.jpg',
    ]);
  });

  it('groups relation rows by the configured parent reference key', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'carSlug',
          referenceKey: '"slug"',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };
    const imageData = new Map<string, Record<string, unknown>[]>([
      ['sonata-2024', [{ url: 'http://img.jpg' }]],
    ]);
    const relationData = new Map([['images', imageData]]);

    const result = mapRowToInventoryItem(
      { id: '123', slug: 'sonata-2024', title: 'Test', price: 100 },
      configWithRelations,
      relationData,
    );

    expect(result.images).toEqual(['http://img.jpg']);
  });

  it('processes flatten relations', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        features: {
          table: 'CarFeatures',
          foreignKey: '"carId"',
          referenceKey: 'id',
          fields: { name: '"featureName"' },
          flatten: 'name',
        },
      },
    };

    const featureData = new Map<string, Record<string, unknown>[]>();
    featureData.set('123', [{ name: 'ABS' }, { name: 'Airbag' }]);
    const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
    relationData.set('features', featureData);

    const row = { id: '123', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configWithRelations, relationData);
    expect(result.attributes.features).toEqual(['ABS', 'Airbag']);
  });

  it('publishes integer, real, and boolean flattened feature values as text (#34299)', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        features: {
          table: 'feature_values',
          foreignKey: '"product_id"',
          referenceKey: 'id',
          fields: { value: 'value' },
          flatten: 'value',
        },
      },
    };

    const featureData = new Map<string, Record<string, unknown>[]>();
    featureData.set('123', [
      { value: 12 },
      { value: 0 },
      { value: -3 },
      { value: 1.5 },
      { value: true },
      { value: false },
      { value: 'kept' },
      { value: null },
      { value: undefined },
      { value: Number.NaN },
      { value: Number.POSITIVE_INFINITY },
      { value: Number.NEGATIVE_INFINITY },
      { value: { code: 1 } },
      { value: ['nested'] },
    ]);
    const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
    relationData.set('features', featureData);

    const row = { id: '123', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configWithRelations, relationData);
    expect(result.attributes.features).toEqual(['12', '0', '-3', '1.5', 'true', 'false', 'kept']);
  });

  it('publishes a flattened wizard-generated relation under publishAs, not the disambiguated table__fk map key (#27613)', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        CarFeatures__carId: {
          table: 'CarFeatures',
          foreignKey: '"carId"',
          referenceKey: 'id',
          fields: { name: '"featureName"' },
          flatten: 'name',
          publishAs: 'features',
        },
      },
    };

    const featureData = new Map<string, Record<string, unknown>[]>();
    featureData.set('123', [{ name: 'ABS' }, { name: 'Airbag' }]);
    const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
    relationData.set('CarFeatures__carId', featureData);

    const row = { id: '123', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configWithRelations, relationData);
    expect(result.attributes.features).toEqual(['ABS', 'Airbag']);
    expect(result.attributes.CarFeatures__carId).toBeUndefined();
  });

  it('publishes a non-flatten wizard-generated relation under publishAs, not the disambiguated table__fk map key (#27613)', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        CarFeatures__carId: {
          table: 'CarFeatures',
          foreignKey: '"carId"',
          referenceKey: 'id',
          fields: { name: '"featureName"' },
          publishAs: 'features',
        },
      },
    };

    const featureData = new Map<string, Record<string, unknown>[]>();
    featureData.set('123', [{ name: 'ABS' }, { name: 'Airbag' }]);
    const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
    relationData.set('CarFeatures__carId', featureData);

    const row = { id: '123', title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configWithRelations, relationData);
    expect(result.attributes.features).toEqual([{ name: 'ABS' }, { name: 'Airbag' }]);
    expect(result.attributes.CarFeatures__carId).toBeUndefined();
  });

  it('joins image relations when the child FK is a string and the parent key is a number', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: '"carId"',
          referenceKey: 'id',
          fields: { url: 'url' },
          imageUrlField: 'url',
        },
      },
    };

    const imageData = new Map<string, Record<string, unknown>[]>();
    imageData.set('1', [{ url: 'https://x/1.jpg' }]);
    const relationData = new Map<string, Map<string, Record<string, unknown>[]>>();
    relationData.set('images', imageData);

    const row = { id: 1, title: 'Test', price: 100 };
    const result = mapRowToInventoryItem(row, configWithRelations, relationData);
    expect(result.images).toEqual(['https://x/1.jpg']);
    expect(getMappedImageValues(row, configWithRelations, relationData)).toEqual([
      'https://x/1.jpg',
    ]);
  });

  it.each([
    { reference: 'SKU', features: ['ABS'] },
    { reference: 'SKU ', features: [] },
  ])(
    'looks relations up by the exact parent reference "$reference" (#40616)',
    ({ reference, features }) => {
      const config: InventoryResourceConfig = {
        ...baseConfig,
        relations: {
          features: {
            table: 'Feature',
            foreignKey: 'car_sku',
            referenceKey: 'sku',
            fields: { name: 'name' },
            flatten: 'name',
          },
        },
      };
      const relations = new Map([['features', new Map([['SKU', [{ name: 'ABS' }]]])]]);

      expect(
        mapRowToInventoryItem(
          { id: 1, sku: reference, title: 'Car', price: 100 },
          config,
          relations,
        ).attributes.features,
      ).toEqual(features);
    },
  );
});

describe('a cover key beside a gallery (#44690)', () => {
  it('lists a photo both relations reach once', () => {
    const cover = 'https://shop.example.com/cover.jpg';
    const photos = (referenceKey: string) => ({
      table: 'media',
      foreignKey: 'id',
      referenceKey,
      fields: { url: 'url' },
      imageUrlField: 'url',
    });

    const item = mapRowToInventoryItem(
      { id: 1, image_id: 7 },
      {
        table: 'products',
        idColumn: 'id',
        fields: {},
        relations: { cover: photos('image_id'), gallery: photos('id') },
      } as never,
      new Map([
        ['cover', new Map([['7', [{ url: cover }]]])],
        ['gallery', new Map([['1', [{ url: cover }]]])],
      ]),
    );

    expect(item.images).toEqual([cover]);
  });
});

describe('lookup relations (#44260)', () => {
  const lookup = (table: string, column: string, publishAs: string) => ({
    table,
    foreignKey: '"id"',
    referenceKey: `"${column}"`,
    fields: { [publishAs]: '"name"' },
    flatten: publishAs,
    publishAs,
    lookup: true,
  });
  const config: InventoryResourceConfig = {
    ...baseConfig,
    fields: { title: 'title', price: 'price', currency: "'SAR'" },
    relations: {
      categories__category_id: lookup('categories', 'category_id', 'category'),
      brands__brand_id: lookup('brands', 'brand_id', 'make'),
    },
  };
  const relationData = new Map<string, Map<string, Record<string, unknown>[]>>([
    ['categories__category_id', new Map([['1', [{ category: 'Bags' }]]])],
    ['brands__brand_id', new Map([['2', [{ make: 'Nike' }]]])],
  ]);

  it('publishes one value under the canonical name', () => {
    const item = mapRowToInventoryItem(
      { id: 1, title: 'Tote', price: 5, category_id: 1, brand_id: 2 },
      config,
      relationData,
    );

    expect(item.category).toBe('Bags');
    expect(item.attributes['make']).toBe('Nike');
  });

  it('serves a listing with a NULL or unmatched key without that value', () => {
    const item = mapRowToInventoryItem(
      { id: 1, title: 'Tote', price: 5, category_id: null, brand_id: 99 },
      config,
      relationData,
    );

    expect(item.category).toBe('');
    expect(item.attributes).not.toHaveProperty('make');
    expect(() => validateInventoryItemWireContract(item)).not.toThrow();
  });

  it('selects the listing key columns', () => {
    expect(getRequiredColumns(config)).toEqual(
      expect.arrayContaining(['"category_id"', '"brand_id"']),
    );
  });
});

describe('validateInventoryItemWireContract', () => {
  it('reports the mapped price field when JSON serialization turns NaN into null', () => {
    expect(() =>
      validateInventoryItemWireContract({
        externalId: 'sku-1',
        title: 'Coffee',
        description: null,
        price: Number.NaN,
        currency: 'SAR',
        category: '',
        status: 'ACTIVE',
        images: [],
        attributes: {},
        updatedAt: null,
      }),
    ).toThrow(/price/);
  });

  it('rejects updatedAt more than a day ahead and keeps epoch 0, the past, and near-future dates', () => {
    const item = (updatedAt: string | null) => ({
      externalId: 'sku-1',
      title: 'Coffee',
      description: null,
      price: 1,
      currency: 'SAR',
      category: '',
      status: 'ACTIVE',
      images: [],
      attributes: {},
      updatedAt,
    });
    const day = 24 * 60 * 60 * 1000;

    expect(() =>
      validateInventoryItemWireContract(item(new Date(Date.now() + day + 1000).toISOString())),
    ).toThrow(/updatedAt is more than 1 day in the future/);
    expect(() => validateInventoryItemWireContract(item('+056157-09-28T16:00:00.000Z'))).toThrow(
      /updatedAt is more than 1 day in the future/,
    );

    for (const updatedAt of [
      new Date(Date.now() + day).toISOString(),
      new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString(),
      new Date().toISOString(),
      '1970-01-01T00:00:00.000Z',
      '1969-12-31T23:59:59.000Z',
      '2024-03-09T16:00:00.000Z',
      null,
    ]) {
      expect(() => validateInventoryItemWireContract(item(updatedAt))).not.toThrow();
    }
  });

  it('reports missing identifiers, titles, currencies, and invalid dates by field', () => {
    expect(() =>
      validateInventoryItemWireContract({
        externalId: '',
        title: '',
        description: null,
        price: 1,
        currency: '',
        category: '',
        status: 'ACTIVE',
        images: [],
        attributes: {},
        updatedAt: 'not-a-date',
      }),
    ).toThrow(/externalId.*title.*currency.*updatedAt/);
  });

  it('reports malformed image values even when mapping would otherwise discard them', () => {
    expect(() =>
      validateInventoryItemWireContract(
        {
          externalId: 'sku-1',
          title: 'Coffee',
          description: null,
          price: 1,
          currency: 'SAR',
          category: '',
          status: 'ACTIVE',
          images: [],
          attributes: {},
          updatedAt: null,
        },
        ['[not json'],
      ),
    ).toThrow(/images/);
  });

  it('serves a listing whose only image value is a relative path or a bare filename', () => {
    // The photo is unusable and already dropped by `normalizeImageUrls`, but
    // title/price/currency are valid, so withholding the listing would take a
    // whole WordPress-shaped catalog offline (#25790).
    const item = {
      externalId: 'sku-1',
      title: 'Coffee',
      description: null,
      price: 1,
      currency: 'SAR',
      category: '',
      status: 'ACTIVE',
      images: [],
      attributes: {},
      updatedAt: null,
    };

    expect(() =>
      validateInventoryItemWireContract(item, ['/wp-content/uploads/2026/03/car-123.jpg']),
    ).not.toThrow();
    expect(() => validateInventoryItemWireContract(item, ['car-123.jpg'])).not.toThrow();
  });

  it('serves a listing whose only image value is an object shape, e.g. a jsonb column of {src, alt} objects (#27421)', () => {
    const item = {
      externalId: 'sku-1',
      title: 'Coffee',
      description: null,
      price: 1,
      currency: 'SAR',
      category: '',
      status: 'ACTIVE',
      images: [],
      attributes: {},
      updatedAt: null,
    };

    expect(() =>
      validateInventoryItemWireContract(item, [
        [{ src: 'https://example.com/coffee.jpg', alt: 'Coffee' }],
      ]),
    ).not.toThrow();
    // An object with no usable URL key stays an advisory, never a 503.
    expect(() => validateInventoryItemWireContract(item, [[{ alt: 'Coffee' }]])).not.toThrow();
  });

  it('maps jsonb {src, alt} image objects to photos, resolving relative src against imageUrlPrefix (#32982)', () => {
    const config: InventoryResourceConfig = {
      ...baseConfig,
      fields: { ...baseConfig.fields, images: 'images' },
    };
    const mapImages = (images: unknown, cfg = config) =>
      mapRowToInventoryItem({ id: '1', title: 'Coffee', price: 5, images }, cfg, new Map()).images;

    expect(mapImages([{ src: 'https://cdn.example/coffee.jpg', alt: 'Coffee' }])).toEqual([
      'https://cdn.example/coffee.jpg',
    ]);
    expect(mapImages([{ src: '/media/catalog/product/c/o/coffee.jpg', alt: 'Coffee' }])).toEqual(
      [],
    );
    expect(
      mapImages([{ src: '/media/catalog/product/c/o/coffee.jpg', alt: 'Coffee' }], {
        ...config,
        imageUrlPrefix: 'https://shop.example.com',
      }),
    ).toEqual(['https://shop.example.com/media/catalog/product/c/o/coffee.jpg']);
  });

  it('serves a listing whose images mix a valid URL with leftover numeric ids (#28747)', () => {
    const item = {
      externalId: 'sku-1',
      title: 'Coffee',
      description: null,
      price: 1,
      currency: 'SAR',
      category: '',
      status: 'ACTIVE',
      images: ['https://example.com/coffee.jpg'],
      attributes: {},
      updatedAt: null,
    };

    expect(() =>
      validateInventoryItemWireContract(item, ['["https://example.com/coffee.jpg", 42]']),
    ).not.toThrow();
    expect(() => validateInventoryItemWireContract(item, [[101, 102, 103]])).not.toThrow();
    expect(() => validateInventoryItemWireContract(item, ['[true, false]'])).not.toThrow();
  });
});

describe('getImageValueProblems', () => {
  it('does not flag relative paths when imageUrlPrefix can resolve them', () => {
    expect(
      getImageValueProblems(
        ['/wp-content/uploads/2026/03/car-123.jpg', 'car-123.jpg'],
        'https://shop.example.com',
      ),
    ).toEqual({ malformed: [], unservable: [] });
  });

  it('reports a relative path or bare filename as unservable, not malformed', () => {
    expect(getImageValueProblems(['/wp-content/uploads/2026/03/car-123.jpg'])).toEqual({
      malformed: [],
      unservable: [
        'images: image values must be absolute http(s) URLs (got "/wp-content/uploads/2026/03/car-123.jpg")',
      ],
    });
    expect(getImageValueProblems(['car-123.jpg']).unservable).toHaveLength(1);
    expect(getImageValueProblems(['car-123.jpg']).malformed).toEqual([]);
  });

  it('keeps structurally unusable image values malformed', () => {
    expect(getImageValueProblems(['[not json']).malformed).toEqual([
      'images: invalid JSON image array',
    ]);
    expect(getImageValueProblems(['{"a":1}']).malformed).toEqual([]);
  });

  it('reports an object-shaped image value with no URL key as unservable, not malformed (#27421)', () => {
    // A jsonb images column storing objects the mapper cannot read a URL from,
    // e.g. `[{"id": 7, "alt": "Car"}]`. `normalizeImageUrls` drops it, so it
    // belongs in the same advisory tier as a relative path (#25790), not the
    // tier that withholds the whole listing.
    expect(getImageValueProblems([[{ id: 7, alt: 'Car' }]])).toEqual({
      malformed: [],
      unservable: ['images[0]: image values must be URL strings (got object)'],
    });

    expect(getImageValueProblems([{ src: 42 }])).toEqual({
      malformed: [],
      unservable: ['images: image values must be URL strings (got object)'],
    });
  });

  it('judges the URL inside an image object like a plain string (#32982)', () => {
    expect(getImageValueProblems([[{ src: 'https://example.com/a.jpg', alt: 'Car' }]])).toEqual({
      malformed: [],
      unservable: [],
    });
    expect(getImageValueProblems([{ url: '/media/a.jpg' }])).toEqual({
      malformed: [],
      unservable: ['images.url: image values must be absolute http(s) URLs (got "/media/a.jpg")'],
    });
    expect(getImageValueProblems([{ url: '/media/a.jpg' }], 'https://shop.example.com')).toEqual({
      malformed: [],
      unservable: [],
    });
  });

  it('reports numeric image ids as unservable, not malformed (#28747)', () => {
    // jsonb array of attachment ids, and a native pg int[] column. The
    // connector cannot resolve ids to URLs, but title/price/currency are still
    // valid, so the listing must be served without those photos.
    expect(getImageValueProblems(['[101,102,103]'])).toEqual({
      malformed: [],
      unservable: [
        'images[0]: image values must be URL strings (got number)',
        'images[1]: image values must be URL strings (got number)',
        'images[2]: image values must be URL strings (got number)',
      ],
    });
    expect(getImageValueProblems([[101, 102]])).toEqual({
      malformed: [],
      unservable: [
        'images[0]: image values must be URL strings (got number)',
        'images[1]: image values must be URL strings (got number)',
      ],
    });
    expect(normalizeImageUrls([101, 102])).toEqual([]);
    expect(normalizeImageUrls('[101,102,103]')).toEqual([]);
  });

  it('keeps valid URLs and reports leftover numeric ids as unservable (#28747)', () => {
    expect(getImageValueProblems(['["https://a/1.jpg",102]'])).toEqual({
      malformed: [],
      unservable: ['images[1]: image values must be URL strings (got number)'],
    });
    expect(getImageValueProblems([['https://a/1.jpg', 102]])).toEqual({
      malformed: [],
      unservable: ['images[1]: image values must be URL strings (got number)'],
    });
    expect(normalizeImageUrls('["https://a/1.jpg",102]')).toEqual(['https://a/1.jpg']);
    expect(normalizeImageUrls(['https://a/1.jpg', 102])).toEqual(['https://a/1.jpg']);
  });

  it('reports boolean image entries as unservable, not malformed (#28747)', () => {
    expect(getImageValueProblems(['[true,false]'])).toEqual({
      malformed: [],
      unservable: [
        'images[0]: image values must be URL strings (got boolean)',
        'images[1]: image values must be URL strings (got boolean)',
      ],
    });
    expect(getImageValueProblems([[true, false]])).toEqual({
      malformed: [],
      unservable: [
        'images[0]: image values must be URL strings (got boolean)',
        'images[1]: image values must be URL strings (got boolean)',
      ],
    });
    expect(normalizeImageUrls([true, false])).toEqual([]);
  });

  it('reports nothing for absolute URLs, empty values, and nested arrays', () => {
    expect(
      getImageValueProblems([
        ['https://example.com/a.jpg'],
        '["https://example.com/b.jpg"]',
        '',
        null,
        undefined,
      ]),
    ).toEqual({ malformed: [], unservable: [] });
  });
});

describe('several photo links in one text value (#45755)', () => {
  const links = ['https://s.com/a.jpg', 'https://s.com/b.jpg'];
  const prefix = 'https://shop.example.com/media/';

  it.each([', ', ',', '\n', '\r\n', '|', ' | '])('splits links separated by %j', (separator) => {
    const value = links.join(separator);
    expect(normalizeImageUrls(value)).toEqual(links);
    expect(getImageValueProblems([value])).toEqual({ malformed: [], unservable: [] });
  });

  it('keeps one link that contains a comma whole', () => {
    const link = 'https://cdn.example/w_300,h_200/a.jpg?tags=x,y';
    expect(normalizeImageUrls(link)).toEqual([link]);
    expect(getImageValueProblems([link]).unservable).toEqual([]);
  });

  it('joins each piped file name to the prefix', () => {
    expect(normalizeImageUrls('a.jpg|b.jpg', prefix)).toEqual([`${prefix}a.jpg`, `${prefix}b.jpg`]);
  });

  it('reports comma-joined relative file names instead of guessing', () => {
    expect(normalizeImageUrls('a.jpg,b.jpg', prefix)).toEqual([]);
    expect(getImageValueProblems(['a.jpg,b.jpg'], prefix).unservable).toHaveLength(1);
    expect(normalizeImageUrls('Front, left.jpg', prefix)).toEqual([`${prefix}Front, left.jpg`]);
  });

  it('reports a bad entry beside a good link', () => {
    const value = `${links[0]}|b.jpg`;
    expect(normalizeImageUrls(value)).toEqual([links[0]]);
    expect(getImageValueProblems([value]).unservable).toHaveLength(1);
  });
});

describe('getRelationConfigs', () => {
  it('returns empty array when no relations', () => {
    expect(getRelationConfigs(baseConfig)).toEqual([]);
  });

  it('returns relation entries', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'carId',
          referenceKey: 'id',
          fields: { url: 'url' },
        },
      },
    };
    const result = getRelationConfigs(configWithRelations);
    expect(result).toHaveLength(1);
    expect(result[0]![0]).toBe('images');
  });
});

describe('getRequiredColumns', () => {
  it('extracts columns from fields, attributes, id, and updatedAt', () => {
    const cols = getRequiredColumns(baseConfig);
    expect(cols).toContain('id');
    expect(cols).toContain('updatedAt');
    expect(cols).toContain('title');
    expect(cols).toContain('price');
    expect(cols).toContain('"makeEn"');
    expect(cols).toContain('year');
  });

  it('skips literal values', () => {
    const cols = getRequiredColumns(baseConfig);
    // "'KRW'" and "'car'" are literals, should not appear
    expect(cols).not.toContain("'KRW'");
    expect(cols).not.toContain("'car'");
  });

  it('includes parent columns referenced by relations', () => {
    const configWithRelations: InventoryResourceConfig = {
      ...baseConfig,
      relations: {
        images: {
          table: 'Image',
          foreignKey: 'carSlug',
          referenceKey: '"slug"',
          fields: { url: 'url' },
        },
      },
    };

    expect(getRequiredColumns(configWithRelations)).toContain('"slug"');
  });
});

describe('date and time values (#43659)', () => {
  const config: InventoryResourceConfig = {
    ...baseConfig,
    updatedAtColumn: 'updated_on',
    attributes: { available_from: 'available_from', starts: 'starts' },
    relations: {
      sessions: {
        table: 'sessions',
        foreignKey: 'car_id',
        referenceKey: 'id',
        fields: { day: 'day' },
      },
      features: {
        table: 'open_days',
        foreignKey: 'car_id',
        referenceKey: 'id',
        fields: { day: 'day' },
        flatten: 'day',
      },
    },
  };
  const map = (row: Record<string, unknown>, day: unknown) =>
    mapRowToInventoryItem(
      { id: '1', title: 'Tour', price: 10, ...row },
      config,
      new Map([
        ['sessions', new Map([['1', [{ day }]]])],
        ['features', new Map([['1', [{ day }]]])],
      ]),
    );

  it('publishes a DATE as a calendar day and leaves timestamps as instants', () => {
    const day = parseDateAsUtcMidnight('2027-01-05');
    const result = map(
      {
        available_from: day,
        starts: parseZoneLessTimestampAsUtc('2027-01-05 00:00:00'),
        updated_on: day,
      },
      day,
    );

    expect(JSON.parse(JSON.stringify(result.attributes))).toEqual({
      available_from: '2027-01-05',
      starts: '2027-01-05T00:00:00.000Z',
      sessions: [{ day: '2027-01-05' }],
      features: ['2027-01-05'],
    });
    expect(result.updatedAt).toBe('2027-01-05T00:00:00.000Z');
  });

  it('publishes array columns as lists, a date[] as calendar days (#45124)', () => {
    const parse = (value: string): unknown =>
      pg.types.getTypeParser(1182 as Parameters<typeof pg.types.getTypeParser>[0], 'text')(value);
    const result = map(
      { available_from: parse('{2027-01-05,2027-01-12}'), starts: ['GPS', 'SUNROOF'] },
      null,
    );

    expect(JSON.parse(JSON.stringify(result.attributes))).toMatchObject({
      available_from: ['2027-01-05', '2027-01-12'],
      starts: ['GPS', 'SUNROOF'],
    });
  });

  it('publishes a flattened timestamp as an ISO instant and drops an invalid date', () => {
    const at = (day: unknown) => map({}, day).attributes['features'];
    expect(at(new Date('2027-01-05T10:30:00Z'))).toEqual(['2027-01-05T10:30:00.000Z']);
    expect(at(new Date(Number.NaN))).toEqual([]);
  });

  it('leaves infinity and out-of-range dates to serialise as null', () => {
    for (const value of ['infinity', '300000-01-01']) {
      const result = map({ available_from: parseDateAsUtcMidnight(value) }, null);
      expect(JSON.parse(JSON.stringify(result.attributes)).available_from).toBeNull();
    }
  });
});

describe('resolveColumnValue', () => {
  it('unescapes doubled quotes in a quoted column name', () => {
    expect(resolveColumnValue({ 'merchant"sku': 'A1' }, '"merchant""sku"')).toBe('A1');
    expect(resolveColumnValue({ makeEn: 'Kia' }, '"makeEn"')).toBe('Kia');
  });
});

describe('priceUnit (#44262)', () => {
  const publish = (price: unknown, currency: string, priceUnit?: 'whole' | 'minor') =>
    mapRowToInventoryItem(
      { id: '1', title: 'Pegasus 41', price_cents: price, currency },
      {
        table: 'products',
        idColumn: 'id',
        fields: { title: 'title', price: 'price_cents', currency: 'currency' },
        ...(priceUnit ? { priceUnit } : {}),
      },
      new Map(),
    ).price;

  it.each([
    ['SAR', 499],
    ['USD', 499],
    ['KWD', 49.9],
    ['BHD', 49.9],
    [' omr ', 49.9],
    ['KRW', 49900],
    ['JPY', 49900],
    ['riyal', 499],
  ])('converts 49900 smallest units in %s to %d', (currency, expected) => {
    expect(publish(49900, currency, 'minor')).toBe(expected);
  });

  it('keeps the fraction and reads a bigint or text value', () => {
    expect(publish('49999', 'SAR', 'minor')).toBe(499.99);
  });

  it('publishes the column as it is without an answer or for whole currency', () => {
    expect(publish(49900, 'SAR')).toBe(49900);
    expect(publish(49900, 'KWD')).toBe(49900);
    expect(publish(49900, 'SAR', 'whole')).toBe(49900);
  });

  it('keeps an unpriced listing unpriced', () => {
    expect(publish(null, 'SAR', 'minor')).toBeNaN();
    expect(publish(' ', 'SAR', 'minor')).toBeNaN();
  });
});

describe('priceFallback (#44473)', () => {
  const config: InventoryResourceConfig = {
    table: 'products',
    idColumn: 'id',
    fields: { title: 'title', price: '"sale_price"', currency: "'SAR'" },
    priceFallback: '"regular_price"',
  };
  const publish = (sale: unknown, regular: unknown, extra?: Partial<InventoryResourceConfig>) =>
    mapRowToInventoryItem(
      { id: '1', title: 'Pegasus 41', sale_price: sale, regular_price: regular },
      { ...config, ...extra },
      new Map(),
    ).price;

  it.each([
    ['80', 80],
    [null, 100],
    ['  ', 100],
    ['0.00', 100],
    [0, 100],
    [-1, 100],
  ])('publishes a sale price of %j as %d', (sale, expected) => {
    expect(publish(sale, '100')).toBe(expected);
  });

  it('withholds an unreadable sale price and a listing with no price at all', () => {
    expect(publish('80 SAR', '100')).toBeNaN();
    expect(publish(null, null)).toBeNaN();
  });

  it('converts either column from the smallest unit', () => {
    expect(publish(null, 10000, { priceUnit: 'minor' })).toBe(100);
    expect(publish(8000, 10000, { priceUnit: 'minor' })).toBe(80);
  });

  it('keeps the sale column as it is when declined', () => {
    expect(publish(null, '100', { priceFallback: false })).toBeNaN();
  });

  it('selects the regular-price column', () => {
    expect(getRequiredColumns(config)).toContain('"regular_price"');
    expect(getRequiredColumns({ ...config, priceFallback: false })).not.toContain(false);
  });
});

describe('lists through a join table (#44472)', () => {
  const list = (publishAs: string) => ({
    table: `product_${publishAs}`,
    foreignKey: '"product_id"',
    referenceKey: 'id',
    fields: { [publishAs]: '"name"' },
    flatten: publishAs,
    publishAs,
    through: { table: publishAs, column: '"far_id"', key: '"id"' },
  });
  const config: InventoryResourceConfig = {
    ...baseConfig,
    table: 'products',
    relations: { categories: list('category'), tags: list('tags') },
  };
  const map = (categories: unknown[], tags: unknown[]) =>
    mapRowToInventoryItem(
      { id: 1, title: 'Runner', price: 10 },
      config,
      new Map<string, Map<string, Record<string, unknown>[]>>([
        ['categories', new Map([['1', categories.map((category) => ({ category }))]])],
        ['tags', new Map([['1', tags.map((value) => ({ tags: value }))]])],
      ]),
    );

  it('fills category with the first name and publishes every name once', () => {
    const item = map([null, 'Shoes', 'Sale', 'Shoes'], ['red']);

    expect(item.category).toBe('Shoes');
    expect(item.attributes).toEqual({ categories: ['Shoes', 'Sale'], tags: ['red'] });
  });

  it('leaves category as the row mapping set it for a listing with no rows', () => {
    const item = map([], []);

    expect(item.category).toBe(baseConfig.fields['category']?.replaceAll("'", '') ?? '');
    expect(item.attributes).toEqual({ categories: [], tags: [] });
  });
});

describe('translated JSON columns (#44691)', () => {
  const config: InventoryResourceConfig = {
    table: 'products',
    idColumn: 'id',
    publishLanguage: 'ar',
    translatedColumns: ['"name"', 'description'],
    fields: {
      title: '"name"',
      description: 'description',
      price: 'price',
      currency: "'SAR'",
    },
  };
  const row = {
    id: 1,
    price: 125,
    name: { ar: 'حذاء رياضي', en: 'Running shoe' },
    description: { ar: ' \u00a0', fr: 'Léger', en: 'Light' },
  };

  it('publishes the chosen language and falls back by language code', () => {
    const item = mapRowToInventoryItem(row, config, new Map());
    expect(item.title).toBe('حذاء رياضي');
    expect(item.description).toBe('Light');
  });

  it('keeps a plain value and publishes nothing for a value with no text', () => {
    const item = mapRowToInventoryItem(
      { ...row, name: 'Sandal', description: { ar: '', en: null } },
      config,
      new Map(),
    );
    expect(item.title).toBe('Sandal');
    expect(item.description).toBeNull();
  });

  it('reads translated lookup and list values', () => {
    const relation = {
      foreignKey: 'id',
      referenceKey: 'id',
      translated: true,
    };
    const item = mapRowToInventoryItem(
      row,
      {
        ...config,
        relations: {
          category: {
            ...relation,
            table: 'categories',
            fields: { category: 'name' },
            flatten: 'category',
            lookup: true,
          },
          tags: {
            ...relation,
            table: 'product_tags',
            fields: { tags: 'name' },
            flatten: 'tags',
            through: { table: 'tags', column: 'tag_id', key: 'id' },
          },
        },
      },
      new Map<string, Map<string, Record<string, unknown>[]>>([
        ['category', new Map([['1', [{ category: { ar: 'أحذية', en: 'Shoes' } }]]])],
        ['tags', new Map([['1', [{ tags: { en: 'new' } }, { tags: {} }]]])],
      ]),
    );
    expect(item.category).toBe('أحذية');
    expect(item.attributes['tags']).toEqual(['new']);
  });
});
