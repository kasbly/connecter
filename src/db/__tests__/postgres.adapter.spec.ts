import pg from 'pg';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseConfig, InventoryResourceConfig } from '../../config/config.types.js';
import {
  PostgresAdapter,
  isSafeOrderByColumn,
  buildOrderByClause,
  resolveCountLimit,
  DEFAULT_COUNT_LIMIT,
  RELATION_ROWS_PER_PARENT_LIMIT,
  parseDateAsUtcMidnight,
  parseZoneLessTimestampAsUtc,
  QUERY_DEADLINE_GRACE_MS,
  isClientQueryDeadlineError,
} from '../postgres.adapter.js';
import type { QueryCondition, SortOptions } from '../adapter.interface.js';
import { buildQuery } from '../../mapping/query-builder.js';
import { isoTextInstantExpression, isTextColumnExpression } from '../../mapping/instant-text.js';
import { safeNumericRangeExpression } from '../../mapping/numeric-range.js';
import { arabicFoldFor } from '../../mapping/search-fold.js';
import {
  getMappedImageValues,
  mapRowToInventoryItem,
  STATUS_VALUE_BTRIM_CHARS_SQL,
  STATUS_VALUE_COMBINING_DOT_REPLACEMENT_SQL,
  STATUS_VALUE_COMBINING_DOT_SQL,
  STATUS_VALUE_DOTTED_CAPITAL_I_SQL,
  statusValueCaseFoldSql,
} from '../../mapping/field-mapper.js';

// Pinned literal (#36278): `\v` is not a PostgreSQL escape and a bare
// `chr(65279)` / `chr(160)` raises SQLSTATE 54000 on a non-UTF8 database.
const STATUS_BTRIM_CHARS_SQL =
  "E' \\t\\n\\r\\f\\x0B' || chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 160 ELSE 32 END) || chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 65279 ELSE 32 END)";

function foldedStatusPredicate(
  column: string,
  operator: 'IN' | 'NOT IN',
  placeholders: string,
): string {
  return `${statusValueCaseFoldSql(`btrim(${column}::text COLLATE "default", ${STATUS_BTRIM_CHARS_SQL})`)} ${operator} (${placeholders})`;
}

/** Filter columns are compared without import padding (#46217). */
function trimmed(expression: string): string {
  return `btrim(${expression}, ${STATUS_BTRIM_CHARS_SQL})`;
}

const CASING_PROBE_SQL = `SELECT lower('I') <> 'i' AS "turkic"`;

/** The `LIKE` predicate for `term`; with no term, the health probe's every-fold form. */
function textMatch(expression: string, term?: string): string {
  const fold = arabicFoldFor(term);
  if (!fold) return `${expression} ILIKE ? ESCAPE '\\'`;
  return `${fold(expression)} ILIKE (SELECT ${fold('?::text')}) ESCAPE '\\'`;
}

/** Shows each encoding-guarded constant as the UTF8 text it decodes to. */
function readableFold(sql: string): string {
  return sql.replace(
    /CASE WHEN getdatabaseencoding\(\).*?decode\('([0-9a-f]+)'.*?ELSE '' END/g,
    (_match, hex: string) => `'${Buffer.from(hex, 'hex').toString('utf8')}'`,
  );
}

const { knexMock, rawMock, onMock, transactionMock, localSettingMock, fakeTransaction } =
  vi.hoisted(() => {
    const rawMock = vi.fn().mockResolvedValue(undefined);
    const onMock = vi.fn();
    const localSettingMock = vi.fn().mockResolvedValue(undefined);
    // `SET LOCAL` statements are recorded apart so `rawMock` sees only reads.
    const fakeTransaction = (raw: (...args: unknown[]) => unknown) =>
      vi.fn(async (run: (trx: unknown) => unknown, _config?: unknown) =>
        run({
          raw: (...args: unknown[]) =>
            String(args[0]).startsWith('SET LOCAL') ? localSettingMock(...args) : raw(...args),
        }),
      );
    const transactionMock = fakeTransaction(rawMock);
    const knexMock = vi.fn(() => ({
      raw: rawMock,
      on: onMock,
      transaction: transactionMock,
      destroy: vi.fn().mockResolvedValue(undefined),
    }));
    return { knexMock, rawMock, onMock, transactionMock, localSettingMock, fakeTransaction };
  });

vi.mock('knex', () => ({ default: knexMock }));

function createDatabaseConfig(overrides: Partial<DatabaseConfig> = {}): DatabaseConfig {
  return {
    type: 'postgres',
    host: 'database.internal',
    port: 5432,
    database: 'inventory',
    user: 'connector',
    password: 'password',
    ssl: true,
    statementTimeoutMs: 10_000,
    pool: { min: 0, max: 5 },
    ...overrides,
  };
}

describe('PostgresAdapter TLS configuration', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('verifies the server certificate by default when SSL is enabled', async () => {
    await new PostgresAdapter(createDatabaseConfig()).connect();

    expect(knexMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: expect.objectContaining({
          ssl: { rejectUnauthorized: true },
        }),
      }),
    );
  });

  it('passes a configured CA bundle to Postgres while keeping verification enabled', async () => {
    const sslCa = '-----BEGIN CERTIFICATE-----\nprivate-ca\n-----END CERTIFICATE-----';

    await new PostgresAdapter(createDatabaseConfig({ sslCa })).connect();

    expect(knexMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: expect.objectContaining({
          ssl: { rejectUnauthorized: true, ca: sslCa },
        }),
      }),
    );
  });

  it('allows certificate verification to be disabled only through the explicit escape hatch', async () => {
    await new PostgresAdapter(createDatabaseConfig({ sslRejectUnauthorized: false })).connect();

    expect(knexMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: expect.objectContaining({
          ssl: { rejectUnauthorized: false },
        }),
      }),
    );
  });

  it('does not configure TLS when SSL is disabled', async () => {
    await new PostgresAdapter(
      createDatabaseConfig({
        ssl: false,
        sslCa: 'ignored-ca',
        sslRejectUnauthorized: false,
      }),
    ).connect();

    expect(knexMock).toHaveBeenCalledWith(
      expect.objectContaining({
        connection: expect.objectContaining({ ssl: false }),
      }),
    );
  });
});

describe('PostgresAdapter pool configuration', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('honours the configured pool bounds when connecting', async () => {
    await new PostgresAdapter(createDatabaseConfig({ pool: { min: 1, max: 2 } })).connect();

    expect(knexMock).toHaveBeenCalledWith(
      expect.objectContaining({ pool: expect.objectContaining({ min: 1, max: 2 }) }),
    );
    expect(rawMock).toHaveBeenCalledTimes(2);
  });
});

describe('PostgresAdapter relation probes', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('validates relation expressions even when the parent resource has no rows', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.queryRelation({
      table: 'images',
      foreignKey: 'inventory_id',
      parentIds: [],
      fields: { url: 'url' },
      filter: 'published = true',
      orderBy: { column: 'position', direction: 'asc' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT url as "url", inventory_id as "__fk" FROM "public"."images" WHERE FALSE AND (published = true) ORDER BY position ASC NULLS LAST',
    );
  });

  it('escapes embedded double quotes in relation field aliases', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.queryRelation({
      table: 'images',
      foreignKey: 'inventory_id',
      parentIds: [],
      fields: { 'say "hi"': '"say ""hi"""' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT "say ""hi""" as "say ""hi""", inventory_id as "__fk" FROM "public"."images" WHERE FALSE ORDER BY inventory_id ASC NULLS LAST, ("say ""hi""")::text ASC NULLS LAST',
    );
  });

  it('preserves an escaped SQL string literal in a relation filter', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.queryRelation({
      table: 'images',
      foreignKey: 'inventory_id',
      parentIds: [],
      fields: { url: 'url' },
      filter: `"type" = 'Men''s'`,
    });

    expect(rawMock).toHaveBeenCalledWith(
      `SELECT url as "url", inventory_id as "__fk" FROM "public"."images" WHERE FALSE AND ("type" = 'Men''s') ORDER BY inventory_id ASC NULLS LAST, (url)::text ASC NULLS LAST`,
    );
  });

  it.each([
    {
      fields: { 'say "hi"': '"say ""hi"""' },
      projection: '"say ""hi""", "__fk"',
      innerProjection: '"say ""hi""" as "say ""hi""", inventory_id as "__fk"',
      row: { 'say "hi"': 'hello', __fk: 1 },
      expectedRow: { 'say "hi"': 'hello' },
    },
    {
      fields: {} as Record<string, string>,
      projection: '"__fk"',
      innerProjection: 'inventory_id as "__fk"',
      row: { __fk: 1 },
      expectedRow: {},
    },
  ])(
    'builds a valid bounded projection for $projection with populated parents',
    async (testCase) => {
      const adapter = new PostgresAdapter(createDatabaseConfig());
      await adapter.connect();
      rawMock.mockClear();
      rawMock.mockResolvedValueOnce({ rows: [testCase.row] });

      const result = await adapter.queryRelation({
        table: 'images',
        foreignKey: 'inventory_id',
        parentIds: [1],
        fields: testCase.fields,
        orderBy: { column: 'position', direction: 'asc' },
      });

      expect(rawMock).toHaveBeenCalledWith(
        `SELECT ${testCase.projection} FROM (SELECT ${testCase.innerProjection}, ROW_NUMBER() OVER (PARTITION BY inventory_id ORDER BY position ASC NULLS LAST) as "__rn" FROM "public"."images" WHERE inventory_id IN (?)) AS "__bounded" WHERE "__rn" <= ${RELATION_ROWS_PER_PARENT_LIMIT} ORDER BY "__fk", "__rn"`,
        [1],
      );
      expect(result.get('1')).toEqual([testCase.expectedRow]);
    },
  );

  // #28097: a jsonb key-exists `?` operator in a relation `filter` hits the
  // same knex positional-binding desync as a baseFilter `?` — escape it here
  // too, even on the zero-parentIds probe branch (which passes no bindings
  // array to db.raw, but should still keep parity with the paged branch).
  it('escapes a jsonb key-exists `?` operator in a relation filter with no parent rows', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.queryRelation({
      table: 'images',
      foreignKey: 'inventory_id',
      parentIds: [],
      fields: { url: 'url' },
      filter: "metadata ? 'published'",
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT url as "url", inventory_id as "__fk" FROM "public"."images" WHERE FALSE AND (metadata \\? \'published\') ORDER BY inventory_id ASC NULLS LAST, (url)::text ASC NULLS LAST',
    );
  });
});

describe('PostgresAdapter searchable-column probe', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('issues a single WHERE-FALSE statement instead of scanning any rows (#26342)', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      table: 'cars',
      // `text[] ~~* text` does not exist, so the probe casts like search (#43657).
      columns: ['make', '"tags"'],
      probeTerm: '\\0probe',
      baseFilter: 'published = true',
    });

    expect(rawMock).toHaveBeenCalledTimes(1);
    expect(rawMock).toHaveBeenCalledWith(
      `SELECT 1 FROM "public"."cars" WHERE FALSE AND (${textMatch('(make)::text COLLATE "default"')} OR ${textMatch('("tags")::text COLLATE "default"')}) AND (published = true)`,
      ['%\\\\0probe%', '%\\\\0probe%'],
    );
  });

  it('qualifies the probe with the configured schema', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      schema: 'catalog',
      table: 'products',
      columns: ['sku'],
      probeTerm: '\\0probe',
    });

    expect(rawMock).toHaveBeenCalledWith(
      `SELECT 1 FROM "catalog"."products" WHERE FALSE AND (${textMatch('(sku)::text COLLATE "default"')})`,
      ['%\\\\0probe%'],
    );
  });

  it('does nothing when no searchable columns are configured', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({ table: 'cars', columns: [], probeTerm: '\\0probe' });

    expect(rawMock).not.toHaveBeenCalled();
  });

  it('casts string-filter columns to text for ILIKE, matching the live `=` branch (#27056)', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      table: 'cars',
      columns: ['make'],
      filterColumns: ['fuel', 'status'],
      probeTerm: '\\0probe',
    });

    expect(rawMock).toHaveBeenCalledWith(
      `SELECT 1 FROM "public"."cars" WHERE FALSE AND (${textMatch('(make)::text COLLATE "default"')} OR ${textMatch(trimmed('fuel::text COLLATE "default"'))} OR ${textMatch(trimmed('status::text COLLATE "default"'))})`,
      ['%\\\\0probe%', '%\\\\0probe%', '%\\\\0probe%'],
    );
  });

  it('still probes when only string-filter columns are configured', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      table: 'cars',
      columns: [],
      filterColumns: ['fuel'],
      probeTerm: '\\0probe',
    });

    expect(rawMock).toHaveBeenCalledWith(
      `SELECT 1 FROM "public"."cars" WHERE FALSE AND (${textMatch(trimmed('fuel::text COLLATE "default"'))})`,
      ['%\\\\0probe%'],
    );
  });

  it('probes guarded numeric range expressions without casting dirty text rows (#29552)', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      table: 'cars',
      columns: [],
      rangeColumns: ['model_year'],
      probeTerm: '\\0probe',
    });

    expect(rawMock).toHaveBeenCalledWith(
      `SELECT 1 FROM "public"."cars" WHERE FALSE AND (CASE WHEN btrim(model_year::text COLLATE "default", ${STATUS_BTRIM_CHARS_SQL}) ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN btrim(model_year::text COLLATE "default", ${STATUS_BTRIM_CHARS_SQL})::numeric END IS NOT NULL)`,
      [],
    );
  });

  // #28097: probeSearchableColumns passes the ILIKE placeholders' bindings
  // array into the same `db.raw(sql, bindings)` call the baseFilter is
  // appended to. An unescaped jsonb `?` operator here is exactly the failure
  // the issue reports at `/health`: "Expected N bindings, saw M", which
  // 503s every `/inventory` request through requireReadyInventoryResource.
  it('escapes a jsonb key-exists `?` operator in the base filter without shifting the ILIKE bindings', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      table: 'cars',
      columns: ['make'],
      probeTerm: '\\0probe',
      baseFilter: "metadata ? 'published'",
    });

    expect(rawMock).toHaveBeenCalledWith(
      `SELECT 1 FROM "public"."cars" WHERE FALSE AND (${textMatch('(make)::text COLLATE "default"')}) AND (metadata \\? 'published')`,
      ['%\\\\0probe%'],
    );
  });
});

describe('PostgresAdapter distinct status probe', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('de-duplicates inside a bounded subquery instead of scanning the whole table', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [{ value: 'for_sale' }, { value: 'under_offer' }] });

    const values = await adapter.distinctValues({
      table: 'cars',
      column: 'availability',
      limit: 50,
      scanLimit: 5000,
      baseFilter: 'published = true',
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT DISTINCT "value" FROM (SELECT availability AS "value" ' +
        'FROM "public"."cars" WHERE (published = true) LIMIT ?) AS "sampled_rows" LIMIT ?',
      [5000, 50],
    );
    expect(values).toEqual(['for_sale', 'under_offer']);
  });

  it('reads the column type once, then samples a native column in its own order (#45123)', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [{ type: 'timestamp with time zone' }] });
    const query = {
      table: 'cars',
      column: 'availability',
      limit: 50,
      scanLimit: 5000,
      orderBy: { column: 'updatedAt', direction: 'desc', isoTextInstant: true } as const,
    };

    await adapter.distinctValues(query);
    await adapter.distinctValues(query);

    expect(rawMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'SELECT pg_typeof((SELECT updatedAt FROM "public"."cars" LIMIT 0))::text AS "type"',
      expect.stringContaining('ORDER BY updatedAt DESC NULLS LAST LIMIT ?'),
      expect.stringContaining('ORDER BY updatedAt DESC NULLS LAST LIMIT ?'),
    ]);
  });

  it('orders the bounded scan by recency so a status that only landed on recently-changed rows is not hidden behind heap order (#25985)', async () => {
    // An unordered `LIMIT` is served in physical heap order, which is biased
    // toward old/never-updated rows: an `UPDATE` writes its new tuple version
    // at the heap tail, so a status that just changed on a row past the scan
    // cap is exactly the kind of value an unordered scan misses. Passing
    // `orderBy` (the resource's default sort) must push those recently
    // touched rows to the front of the scan instead.
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [{ value: 'for_sale' }, { value: 'under_offer' }] });

    const values = await adapter.distinctValues({
      table: 'cars',
      column: 'availability',
      limit: 50,
      scanLimit: 5000,
      baseFilter: 'published = true',
      orderBy: { column: 'updatedAt', direction: 'desc', tiebreaker: 'id' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT DISTINCT "value" FROM (SELECT availability AS "value" ' +
        'FROM "public"."cars" WHERE (published = true) ' +
        'ORDER BY updatedAt DESC NULLS LAST, id DESC LIMIT ?) AS "sampled_rows" LIMIT ?',
      [5000, 50],
    );
    expect(values).toEqual(['for_sale', 'under_offer']);
  });

  it('falls back to id-ordered when no updatedAt column is configured', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [{ value: 'sold' }] });

    await adapter.distinctValues({
      table: 'cars',
      column: 'availability',
      limit: 50,
      scanLimit: 5000,
      orderBy: { column: 'id', direction: 'desc' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT DISTINCT "value" FROM (SELECT availability AS "value" ' +
        'FROM "public"."cars" ORDER BY id DESC NULLS LAST LIMIT ?) AS "sampled_rows" LIMIT ?',
      [5000, 50],
    );
  });

  // #28097: distinctValues' `scanLimit`/`limit` bounds are bound parameters
  // appended after the interpolated baseFilter — an unescaped jsonb `?`
  // operator would desync those against the two real `LIMIT ?` placeholders.
  it('escapes a jsonb key-exists `?` operator in the base filter without shifting the LIMIT bindings', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [{ value: 'for_sale' }] });

    const values = await adapter.distinctValues({
      table: 'cars',
      column: 'availability',
      limit: 50,
      scanLimit: 5000,
      baseFilter: "metadata ? 'published'",
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT DISTINCT "value" FROM (SELECT availability AS "value" ' +
        'FROM "public"."cars" WHERE (metadata \\? \'published\') LIMIT ?) AS "sampled_rows" LIMIT ?',
      [5000, 50],
    );
    expect(values).toEqual(['for_sale']);
  });
});

describe('PostgresAdapter read-only transactions (#44689)', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockReset().mockResolvedValue({ rows: [] });
    transactionMock.mockClear();
    localSettingMock.mockClear();
  });

  type AfterCreate = (
    connection: { query: (sql: string) => void },
    done: (error: unknown) => void,
  ) => void;

  it('leaves no session setting on a new pool connection', async () => {
    await new PostgresAdapter(createDatabaseConfig()).connect();

    const knexConfig = Reflect.get(knexMock.mock.calls[0] ?? [], 0) as {
      pool: { afterCreate: AfterCreate };
      searchPath?: unknown;
    };
    const query = vi.fn();
    const done = vi.fn();

    knexConfig.pool.afterCreate({ query }, done);

    expect(query).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith(null);
    expect(knexConfig.searchPath).toBeUndefined();
  });

  it('runs every read in its own read-only transaction with a local timeout', async () => {
    const adapter = new PostgresAdapter(
      createDatabaseConfig({ statementTimeoutMs: 2_500, pool: { min: 1, max: 5 } }),
    );

    await adapter.connect();
    await adapter.healthCheck();
    await adapter.distinctValues({ table: 'cars', column: 'status', scanLimit: 10, limit: 5 });
    await adapter.probeSearchableColumns({ table: 'cars', columns: ['title'], probeTerm: 'x' });
    await adapter.queryRelation({
      table: 'images',
      foreignKey: 'car_id',
      fields: { url: 'url' },
      parentIds: [],
    });
    await adapter.queryRelation({
      table: 'images',
      foreignKey: 'car_id',
      fields: { url: 'url' },
      parentIds: ['1'],
    });
    await adapter.introspect();

    expect(rawMock).toHaveBeenCalledTimes(8);
    expect(transactionMock).toHaveBeenCalledTimes(8);
    for (const [, config] of transactionMock.mock.calls) {
      expect(config).toEqual({ readOnly: true });
    }
    expect(localSettingMock.mock.calls).toEqual(
      Array.from({ length: 8 }, () => ['SET LOCAL statement_timeout = 2500']),
    );
  });

  it('retries an uncoercible relation id in a new transaction and keeps the error', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    transactionMock.mockClear();
    const uncoercible = Object.assign(new Error('invalid input syntax'), { code: '22P02' });
    const denied = Object.assign(new Error('permission denied'), { code: '42501' });
    rawMock.mockRejectedValueOnce(uncoercible).mockRejectedValueOnce(denied);
    transactionMock.mockImplementationOnce(async (run) => {
      // A failed ROLLBACK rejects with its own error.
      await Promise.resolve(run({ raw: rawMock })).catch(() => {});
      throw new Error('rollback failed');
    });

    await expect(
      adapter.queryRelation({
        table: 'images',
        foreignKey: 'car_id',
        fields: { url: 'url' },
        parentIds: ['DRAFT-99'],
      }),
    ).rejects.toBe(denied);
    expect(transactionMock).toHaveBeenCalledTimes(2);
  });
});

// #43246: `statement_timeout` is enforced by the server, so a reply that never
// arrives (host lost power mid-query, NAT state dropped) hung every caller.
describe('PostgresAdapter client-side query deadline (#43246)', () => {
  type AfterCreate = (connection: Record<string, unknown>, done: (error: unknown) => void) => void;

  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
    onMock.mockClear();
  });

  async function connectAdapter() {
    await new PostgresAdapter(createDatabaseConfig({ statementTimeoutMs: 2_500 })).connect();
    const knexConfig = Reflect.get(knexMock.mock.calls[0] ?? [], 0) as {
      connection: Record<string, unknown>;
      pool: { afterCreate: AfterCreate };
    };
    const queryError = onMock.mock.calls.find(([event]) => event === 'query-error')?.[1] as (
      error: unknown,
      query: { __knexUid?: string },
    ) => void;
    return { knexConfig, queryError };
  }

  function createPooledConnection(uid: string) {
    const destroy = vi.fn();
    const connection: Record<string, unknown> = {
      __knexUid: uid,
      query: (_sql: string, callback: (error: unknown) => void) => callback(null),
      on: vi.fn(),
      connection: { stream: { destroy } },
    };
    return { connection, destroy };
  }

  it('gives every query a deadline just above statement_timeout and enables TCP keepalive', async () => {
    const { knexConfig } = await connectAdapter();

    expect(knexConfig.connection).toMatchObject({
      query_timeout: 2_500 + QUERY_DEADLINE_GRACE_MS,
      keepAlive: true,
    });
    expect(QUERY_DEADLINE_GRACE_MS).toBeGreaterThan(0);
  });

  it('discards the connection whose query hit the client deadline instead of pooling it', async () => {
    const { knexConfig, queryError } = await connectAdapter();
    const stalled = createPooledConnection('uid-stalled');
    const healthy = createPooledConnection('uid-healthy');
    knexConfig.pool.afterCreate(stalled.connection, vi.fn());
    knexConfig.pool.afterCreate(healthy.connection, vi.fn());

    queryError(new Error('select 1 - Query read timeout'), { __knexUid: 'uid-stalled' });

    // Knex's pool validation drops a connection flagged `__knex__disposed`.
    expect(stalled.connection.__knex__disposed).toBeTruthy();
    expect(stalled.destroy).toHaveBeenCalledTimes(1);
    expect(healthy.connection.__knex__disposed).toBeUndefined();
    expect(healthy.destroy).not.toHaveBeenCalled();
  });

  it('keeps the connection after an ordinary query error', async () => {
    const { knexConfig, queryError } = await connectAdapter();
    const conn = createPooledConnection('uid-1');
    knexConfig.pool.afterCreate(conn.connection, vi.fn());

    queryError(
      Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }),
      {
        __knexUid: 'uid-1',
      },
    );

    expect(conn.connection.__knex__disposed).toBeUndefined();
    expect(conn.destroy).not.toHaveBeenCalled();
  });

  it('recognises the pg read-timeout error through knex message prefixing', () => {
    expect(isClientQueryDeadlineError(new Error('select 1 - Query read timeout'))).toBe(true);
    expect(isClientQueryDeadlineError(new Error('Query read timeout'))).toBe(true);
    expect(isClientQueryDeadlineError(new Error('read ECONNRESET'))).toBe(false);
    expect(isClientQueryDeadlineError('Query read timeout')).toBe(false);
  });
});

describe('PostgresAdapter pool configuration', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('honors configured pool bounds without raising them', async () => {
    await new PostgresAdapter(createDatabaseConfig({ pool: { min: 1, max: 2 } })).connect();

    expect(knexMock).toHaveBeenCalledWith(
      expect.objectContaining({
        pool: expect.objectContaining({ min: 1, max: 2 }),
      }),
    );
    expect(rawMock).toHaveBeenCalledTimes(2);
  });
});

describe('isSafeOrderByColumn', () => {
  it('accepts bare identifiers', () => {
    expect(isSafeOrderByColumn('price')).toBe(true);
    expect(isSafeOrderByColumn('updatedAt')).toBe(true);
    expect(isSafeOrderByColumn('id')).toBe(true);
    expect(isSafeOrderByColumn('_id')).toBe(true);
  });

  it('accepts a single double-quoted identifier', () => {
    expect(isSafeOrderByColumn('"makeEn"')).toBe(true);
    expect(isSafeOrderByColumn('"fuelType"')).toBe(true);
  });

  // #27420: `quoteIfNeeded` (setup/wizard.ts) always double-quotes generated
  // identifiers, including ones that only needed quoting for something other
  // than case — a space, a hyphen, non-ASCII scripts. Those are not valid bare
  // identifiers, but a correctly quoted-and-escaped form of them is safe to
  // interpolate, and the wizard never produces anything else.
  it('accepts quoted identifiers that needed quoting for a reason other than case', () => {
    expect(isSafeOrderByColumn('"Item Number"')).toBe(true);
    expect(isSafeOrderByColumn('"제목"')).toBe(true);
    expect(isSafeOrderByColumn('"العنوان"')).toBe(true);
    expect(isSafeOrderByColumn('"make-en"')).toBe(true);
    expect(isSafeOrderByColumn('"1stColumn"')).toBe(true);
    expect(isSafeOrderByColumn('"$price"')).toBe(true);
  });

  it('accepts a quoted identifier containing a properly escaped double quote', () => {
    expect(isSafeOrderByColumn('"say ""hi"""')).toBe(true);
  });

  it.each([
    ['empty string', ''],
    [
      'CASE-based boolean/error-based injection',
      '(CASE WHEN (SELECT 1)=1 THEN price ELSE 1/0 END)',
    ],
    ['stacked query', 'price; DROP TABLE "Car"; --'],
    ['subquery via comma', 'price, (SELECT pg_sleep(5))'],
    ['bare subquery', '(SELECT pg_sleep(5))'],
    ['quote-breakout', "price' OR '1'='1"],
    ['block-comment obfuscation', 'price/**/OR/**/1=1'],
    ['trailing statement', 'price ASC; SELECT pg_sleep(5)'],
    ['leading digit', '1=1'],
    ['whitespace inside identifier', 'price updatedAt'],
    ['unterminated quote', '"price'],
    ['another unterminated quote', '"unterminated'],
    ['nested quotes with content', '"price" OR "1"="1"'],
    ['stacked query, unquoted', 'id; DROP TABLE x'],
    ['stacked query appended after a quoted identifier', '"id"; DROP TABLE x; --'],
  ])('rejects %s (%j)', (_label, payload) => {
    expect(isSafeOrderByColumn(payload)).toBe(false);
  });
});

describe('buildOrderByClause', () => {
  it('orders a numeric sort by the validated numeric value, keeping the tiebreaker', () => {
    const clause = buildOrderByClause({
      column: 'price',
      direction: 'asc',
      numeric: true,
      tiebreaker: 'id',
    });
    expect(clause).toBe(`${safeNumericRangeExpression('price')} ASC NULLS LAST, id DESC`);
    expect(clause).toContain('::numeric');
  });

  it('orders an ISO text timestamp column by instant before its native order (#39099)', () => {
    const clause = buildOrderByClause({
      column: '"updated_at"',
      direction: 'desc',
      isoTextInstant: true,
      tiebreaker: 'id',
    });
    expect(clause).toBe(
      `${isoTextInstantExpression('"updated_at"')} DESC NULLS LAST, "updated_at" DESC NULLS LAST, id DESC`,
    );
    expect(clause).toContain('::timestamptz');
    expect(clause).not.toContain('?');
  });

  it.each(['desc', 'asc'] as const)(
    'orders epoch text by its numeric value before its native order, %s',
    (direction) => {
      const sort = { column: '"updated_at"', direction, epochText: true, tiebreaker: 'id' };
      const dir = direction.toUpperCase();
      const epoch = `CASE WHEN ${isTextColumnExpression('"updated_at"')} THEN ${safeNumericRangeExpression('"updated_at"')} END`;
      expect(buildOrderByClause(sort)).toBe(
        `${epoch} ${dir} NULLS LAST, "updated_at" ${dir} NULLS LAST, id DESC`,
      );
      expect(() => buildOrderByClause({ ...sort, column: 'x; DROP TABLE t' })).toThrow(/unsafe/);
    },
  );

  it('still refuses an unsafe column on an ISO text instant sort', () => {
    expect(() =>
      buildOrderByClause({ column: 'x; DROP TABLE t', direction: 'desc', isoTextInstant: true }),
    ).toThrow(/unsafe column expression/);
  });

  it('still refuses an unsafe column on a numeric sort', () => {
    expect(() =>
      buildOrderByClause({
        column: 'price; DROP TABLE "Car"; --',
        direction: 'asc',
        numeric: true,
      }),
    ).toThrow(/unsafe column expression/);
  });

  it('builds an ORDER BY fragment for a safe ascending column', () => {
    const sort: SortOptions = { column: 'price', direction: 'asc' };
    expect(buildOrderByClause(sort)).toBe('price ASC NULLS LAST');
  });

  it('builds an ORDER BY fragment for a safe descending quoted column', () => {
    const sort: SortOptions = { column: '"makeEn"', direction: 'desc' };
    expect(buildOrderByClause(sort)).toBe('"makeEn" DESC NULLS LAST');
  });

  it('treats any direction other than asc as desc, matching the pre-existing contract', () => {
    const sort = { column: 'price', direction: 'sideways' } as unknown as SortOptions;
    expect(buildOrderByClause(sort)).toBe('price DESC NULLS LAST');
  });

  it('throws instead of interpolating an unsafe column expression into raw SQL', () => {
    const sort: SortOptions = {
      column: '(CASE WHEN (SELECT 1)=1 THEN price ELSE 1/0 END)',
      direction: 'asc',
    };
    expect(() => buildOrderByClause(sort)).toThrow(/unsafe column expression/);
  });

  it('throws for a stacked-query payload rather than ever returning a clause containing it', () => {
    const sort: SortOptions = { column: 'price; DROP TABLE "Car"; --', direction: 'asc' };
    expect(() => buildOrderByClause(sort)).toThrow();
  });

  it('appends the tiebreaker so tied rows keep one order across paged requests (#24914)', () => {
    const sort: SortOptions = { column: 'updatedAt', direction: 'desc', tiebreaker: 'id' };
    expect(buildOrderByClause(sort)).toBe('updatedAt DESC NULLS LAST, id DESC');
  });

  it('appends the tiebreaker to an ascending sort too', () => {
    const sort: SortOptions = { column: 'price', direction: 'asc', tiebreaker: '"id"' };
    expect(buildOrderByClause(sort)).toBe('price ASC NULLS LAST, "id" DESC');
  });

  it('omits the tiebreaker when it is the sort column, which is already unique', () => {
    const sort: SortOptions = { column: 'id', direction: 'desc', tiebreaker: 'id' };
    expect(buildOrderByClause(sort)).toBe('id DESC NULLS LAST');
  });

  it('throws instead of interpolating an unsafe tiebreaker into raw SQL', () => {
    const sort: SortOptions = {
      column: 'updatedAt',
      direction: 'desc',
      tiebreaker: 'id; DROP TABLE "Car"; --',
    };
    expect(() => buildOrderByClause(sort)).toThrow(/unsafe column expression/);
  });
});

describe('PostgresAdapter relation ordering', () => {
  beforeEach(() => {
    rawMock.mockClear();
    rawMock.mockResolvedValue({ rows: [] });
  });

  function createAdapterForRelationQuery() {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    (adapter as unknown as { db: object }).db = { raw: rawMock, transaction: transactionMock };
    return adapter;
  }

  it('uses the configured safe relation order', async () => {
    const adapter = createAdapterForRelationQuery();

    await adapter.queryRelation({
      table: 'Image',
      foreignKey: 'carId',
      parentIds: ['car-1'],
      fields: { url: 'url' },
      orderBy: { column: 'position', direction: 'asc' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT "url", "__fk" FROM (SELECT url as "url", carId as "__fk", ROW_NUMBER() OVER (PARTITION BY carId ORDER BY position ASC NULLS LAST) as "__rn" FROM "public"."Image" WHERE carId IN (?)) AS "__bounded" WHERE "__rn" <= 100 ORDER BY "__fk", "__rn"',
      ['car-1'],
    );
  });

  it('qualifies relation reads with the configured schema and table separately', async () => {
    const adapter = createAdapterForRelationQuery();

    await adapter.queryRelation({
      schema: 'catalog',
      table: 'product_images',
      foreignKey: 'product_id',
      parentIds: ['product-1'],
      fields: { url: 'url' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT "url", "__fk" FROM (SELECT url as "url", product_id as "__fk", ROW_NUMBER() OVER (PARTITION BY product_id ORDER BY product_id ASC NULLS LAST, (url)::text ASC NULLS LAST) as "__rn" FROM "catalog"."product_images" WHERE product_id IN (?)) AS "__bounded" WHERE "__rn" <= 100 ORDER BY "__fk", "__rn"',
      ['product-1'],
    );
  });

  it('falls back to the foreign key and first field for deterministic relation order', async () => {
    const adapter = createAdapterForRelationQuery();

    await adapter.queryRelation({
      table: 'Image',
      foreignKey: 'carId',
      parentIds: ['car-1'],
      fields: { url: 'url' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT "url", "__fk" FROM (SELECT url as "url", carId as "__fk", ROW_NUMBER() OVER (PARTITION BY carId ORDER BY carId ASC NULLS LAST, (url)::text ASC NULLS LAST) as "__rn" FROM "public"."Image" WHERE carId IN (?)) AS "__bounded" WHERE "__rn" <= 100 ORDER BY "__fk", "__rn"',
      ['car-1'],
    );
  });

  it.each([{ parentIds: [] }, { parentIds: ['1'] }])(
    'sorts generic JSON payloads as text for parents $parentIds',
    async ({ parentIds }) => {
      const adapter = createAdapterForRelationQuery();
      rawMock.mockResolvedValue({ rows: [{ payload: { color: 'red' }, __fk: 1 }] });

      const result = await adapter.queryRelation({
        table: 'metadata',
        foreignKey: 'product_id',
        parentIds,
        fields: { payload: 'payload' },
      });

      const sql = rawMock.mock.calls[0]?.[0] as string;
      expect(sql).toContain('ORDER BY product_id ASC NULLS LAST, (payload)::text ASC NULLS LAST');
      expect(sql).toContain('payload as "payload"');
      if (parentIds.length === 0) {
        expect(sql).toContain('WHERE FALSE');
        expect(result.size).toBe(0);
      } else {
        expect(sql).toContain(`WHERE "__rn" <= ${RELATION_ROWS_PER_PARENT_LIMIT}`);
        expect(result.get('1')).toEqual([{ payload: { color: 'red' } }]);
      }
    },
  );

  it.each([{ parentIds: [] }, { parentIds: ['1'] }])(
    'refuses unsafe implicit payload ordering for parents $parentIds',
    async ({ parentIds }) => {
      const adapter = createAdapterForRelationQuery();

      await expect(
        adapter.queryRelation({
          table: 'metadata',
          foreignKey: 'product_id',
          parentIds,
          fields: { payload: 'payload; DROP TABLE metadata' },
        }),
      ).rejects.toThrow(/unsafe column expression/);
      expect(rawMock).not.toHaveBeenCalled();
    },
  );

  it('refuses unsafe configured relation ordering', async () => {
    const adapter = createAdapterForRelationQuery();

    await expect(
      adapter.queryRelation({
        table: 'Image',
        foreignKey: 'carId',
        parentIds: ['car-1'],
        fields: { url: 'url' },
        orderBy: { column: 'position; DROP TABLE "Image"', direction: 'asc' },
      }),
    ).rejects.toThrow(/unsafe column expression/);
    expect(rawMock).not.toHaveBeenCalled();
  });

  // #28097: with parent rows present, the relation filter's `?` operator is
  // interpolated into the same `db.raw(sql, parentIds)` call as the `IN (?)`
  // placeholders — if left unescaped, knex counts 2 placeholders (1 IN + 1
  // jsonb operator) against only 1 binding (parentIds) and throws "Expected
  // 1 bindings, saw 2" before the query ever reaches Postgres.
  it('escapes a jsonb key-exists `?` operator in a relation filter without shifting the IN-clause bindings', async () => {
    const adapter = createAdapterForRelationQuery();

    await adapter.queryRelation({
      table: 'Image',
      foreignKey: 'carId',
      parentIds: ['car-1', 'car-2'],
      fields: { url: 'url' },
      filter: "metadata ? 'published'",
      orderBy: { column: 'position', direction: 'asc' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT "url", "__fk" FROM (SELECT url as "url", carId as "__fk", ROW_NUMBER() OVER (PARTITION BY carId ORDER BY position ASC NULLS LAST) as "__rn" FROM "public"."Image" WHERE carId IN (?, ?) AND (metadata \\? \'published\')) AS "__bounded" WHERE "__rn" <= 100 ORDER BY "__fk", "__rn"',
      ['car-1', 'car-2'],
    );
  });

  // #32165: a parent id that cannot coerce onto the child FK type aborts the
  // whole statement. Retry comparing as text so the dirty id is just a miss.
  it.each(['22P02', '22003'])(
    'retries with a text comparison when a parent id cannot coerce (%s) (#32165)',
    async (code) => {
      const adapter = createAdapterForRelationQuery();
      rawMock.mockReset();
      rawMock
        .mockRejectedValueOnce(Object.assign(new Error('invalid input syntax'), { code }))
        .mockResolvedValueOnce({ rows: [{ url: 'https://x/1.jpg', __fk: 1 }] });

      const result = await adapter.queryRelation({
        table: 'Image',
        foreignKey: 'productId',
        parentIds: [1, 'DRAFT-99'],
        fields: { url: 'url' },
      });

      expect(rawMock).toHaveBeenCalledTimes(2);
      expect(rawMock).toHaveBeenNthCalledWith(
        1,
        'SELECT "url", "__fk" FROM (SELECT url as "url", productId as "__fk", ROW_NUMBER() OVER (PARTITION BY productId ORDER BY productId ASC NULLS LAST, (url)::text ASC NULLS LAST) as "__rn" FROM "public"."Image" WHERE productId IN (?, ?)) AS "__bounded" WHERE "__rn" <= 100 ORDER BY "__fk", "__rn"',
        [1, 'DRAFT-99'],
      );
      expect(rawMock).toHaveBeenNthCalledWith(
        2,
        'SELECT "url", "__fk" FROM (SELECT url as "url", productId as "__fk", ROW_NUMBER() OVER (PARTITION BY productId::text ORDER BY productId ASC NULLS LAST, (url)::text ASC NULLS LAST) as "__rn" FROM "public"."Image" WHERE productId::text IN (?, ?)) AS "__bounded" WHERE "__rn" <= 100 ORDER BY "__fk", "__rn"',
        ['1', 'DRAFT-99'],
      );
      expect(result.get('1')).toEqual([{ url: 'https://x/1.jpg' }]);
      expect(result.has('DRAFT-99')).toBe(false);
    },
  );

  it('does not retry on an unrelated relation query error (#32165)', async () => {
    const adapter = createAdapterForRelationQuery();
    rawMock.mockReset();
    rawMock.mockRejectedValue(Object.assign(new Error('missing table'), { code: '42P01' }));

    await expect(
      adapter.queryRelation({
        table: 'Image',
        foreignKey: 'productId',
        parentIds: ['1'],
        fields: { url: 'url' },
      }),
    ).rejects.toThrow('missing table');
    expect(rawMock).toHaveBeenCalledTimes(1);
  });

  // #32461: one parent with tens of thousands of child rows must not time out
  // (503 on /inventory and /health) or buffer the whole child table.
  it('bounds relation rows per parent so one huge join cannot scan the child table (#32461)', async () => {
    const adapter = createAdapterForRelationQuery();

    await adapter.queryRelation({
      table: 'Image',
      foreignKey: 'carId',
      parentIds: ['car-1'],
      fields: { url: 'url' },
    });

    const sql = rawMock.mock.calls[0]?.[0] as string;
    expect(sql).toContain(`PARTITION BY carId`);
    expect(sql).toContain(`WHERE "__rn" <= ${RELATION_ROWS_PER_PARENT_LIMIT}`);
    expect(RELATION_ROWS_PER_PARENT_LIMIT).toBe(100);
  });

  it('keys relation rows by the string form of mixed-width foreign keys', async () => {
    const adapter = createAdapterForRelationQuery();
    rawMock.mockResolvedValue({
      rows: [{ url: 'https://x/1.jpg', __fk: '1' }],
    });

    const result = await adapter.queryRelation({
      table: 'Image',
      foreignKey: 'carId',
      parentIds: [1],
      fields: { url: 'url' },
    });

    expect(result.get('1')).toEqual([{ url: 'https://x/1.jpg' }]);
    expect([...result.keys()]).toEqual(['1']);
  });

  it.each([
    { parentId: 'AB12', childKey: 'AB12      ' },
    { parentId: 'AB12    ', childKey: 'AB12      ' },
    { parentId: ' AB12    ', childKey: ' AB12     ' },
    { parentId: 'AB12\t', childKey: 'AB12\t     ' },
    { parentId: 'AB12\u00a0', childKey: 'AB12\u00a0     ' },
  ])(
    'maps padded character foreign keys to photos for parent $parentId',
    async ({ parentId, childKey }) => {
      const adapter = createAdapterForRelationQuery();
      rawMock.mockResolvedValue({
        rows: [{ url: 'https://x/1.jpg', __fk: childKey }],
        fields: [{ name: '__fk', dataTypeID: pg.types.builtins.BPCHAR }],
      });
      const config: InventoryResourceConfig = {
        table: 'cars',
        idColumn: 'id',
        fields: { title: 'title', price: 'price' },
        relations: {
          photos: {
            table: 'car_photos',
            foreignKey: 'car_sku',
            referenceKey: 'sku',
            fields: { url: 'url' },
            imageUrlField: 'url',
          },
        },
      };
      const photos = await adapter.queryRelation({
        table: 'car_photos',
        foreignKey: 'car_sku',
        parentIds: [parentId],
        fields: { url: 'url' },
      });
      const row = { id: 1, sku: parentId, title: 'Car', price: 100 };
      const relations = new Map([['photos', photos]]);

      expect([...photos.keys()]).toEqual([parentId]);
      expect(mapRowToInventoryItem(row, config, relations).images).toEqual(['https://x/1.jpg']);
      expect(getMappedImageValues(row, config, relations)).toEqual(['https://x/1.jpg']);
    },
  );

  const { TEXT, VARCHAR, BPCHAR, INT4 } = pg.types.builtins;

  // #40616: only the child key type says whether a trailing space is identity.
  // `owners` maps each parent that must receive rows to the child key it owns.
  it.each<{ oid: number; keys: unknown[]; parents: string[]; owners: Record<string, unknown> }>([
    {
      oid: TEXT,
      keys: ['SKU', 'SKU '],
      parents: ['SKU', 'SKU '],
      owners: { SKU: 'SKU', 'SKU ': 'SKU ' },
    },
    {
      oid: VARCHAR,
      keys: ['SKU', 'SKU '],
      parents: ['SKU', 'SKU '],
      owners: { SKU: 'SKU', 'SKU ': 'SKU ' },
    },
    { oid: TEXT, keys: ['SKU'], parents: ['SKU ', 'SKU'], owners: { SKU: 'SKU' } },
    {
      oid: BPCHAR,
      keys: ['SKU  '],
      parents: ['SKU', 'SKU '],
      owners: { SKU: 'SKU  ', 'SKU ': 'SKU  ' },
    },
    { oid: BPCHAR, keys: ['SKU  '], parents: [' SKU', 'SKU\t', 'SKU\u00a0'], owners: {} },
    { oid: INT4, keys: [7], parents: ['7 '], owners: { '7 ': 7 } },
  ])('matches type $oid child keys $keys to parents $parents', async (testCase) => {
    const adapter = createAdapterForRelationQuery();
    rawMock.mockResolvedValue({
      rows: testCase.keys.map((key) => ({ key, __fk: key })),
      fields: [
        { name: 'key', dataTypeID: TEXT },
        { name: '__fk', dataTypeID: testCase.oid },
      ],
    });

    const related = await adapter.queryRelation({
      table: 'Image',
      foreignKey: 'sku',
      parentIds: testCase.parents,
      fields: { key: 'sku' },
    });

    expect(Object.fromEntries(related)).toEqual(
      Object.fromEntries(
        Object.entries(testCase.owners).map(([parent, key]) => [parent, [{ key }]]),
      ),
    );
  });
});

describe('resolveCountLimit', () => {
  it('caps the first page at the default limit', () => {
    expect(resolveCountLimit({ page: 1, pageSize: 20 })).toBe(DEFAULT_COUNT_LIMIT);
    expect(resolveCountLimit({ page: 5, pageSize: 100 })).toBe(DEFAULT_COUNT_LIMIT);
  });

  it('never counts fewer rows than the requested page needs, plus one', () => {
    // offset 4000 + pageSize 20 => the page itself ends at row 4020, so the cap
    // must reach 4021 for `totalPages` to still advertise a further page.
    expect(resolveCountLimit({ page: 201, pageSize: 20 })).toBe(4021);
  });

  it('honours an explicit cap override', () => {
    expect(resolveCountLimit({ page: 1, pageSize: 20 }, 50)).toBe(50);
    expect(resolveCountLimit({ page: 1, pageSize: 20 }, 5)).toBe(21);
  });
});

const { default: realKnex } = await vi.importActual<typeof import('knex')>('knex');

interface CompiledQuery {
  sql: string;
  bindings: readonly unknown[];
  method: string;
}

/**
 * A real Knex `pg` instance whose execution layer is replaced, so specs assert
 * on the SQL the adapter actually compiles instead of on a hand-rolled builder
 * mock that could not tell an exact COUNT(*) from a bounded one.
 */
function createRecordingKnex(options: {
  dataRows: Record<string, unknown>[];
  count: number;
  columnType?: string;
  turkic?: boolean;
}) {
  const captured: CompiledQuery[] = [];
  const db = realKnex({ client: 'pg' });
  const client = db.client as unknown as {
    runner: (builder: { toSQL: () => CompiledQuery }) => { run: () => Promise<unknown> };
  };

  client.runner = (builder) => ({
    run: async () => {
      const compiled = builder.toSQL();
      captured.push(compiled);
      if (compiled.sql.startsWith('SELECT pg_typeof(')) {
        return { rows: options.columnType ? [{ type: options.columnType }] : [] };
      }
      if (compiled.sql === CASING_PROBE_SQL) return { rows: [{ turkic: options.turkic === true }] };
      const rows: Record<string, unknown>[] = compiled.sql.includes('count(*)')
        ? [{ count: String(options.count) }]
        : options.dataRows;
      return compiled.method === 'first' ? rows[0] : rows;
    },
  });
  // Knex's own `transaction` is read-only and would open a real connection.
  const recording = {
    raw: db.raw.bind(db),
    from: db.from.bind(db),
    count: db.count.bind(db),
    on: db.on.bind(db),
    transaction: fakeTransaction((...args) => db.raw(args[0] as string, args[1] as never)),
  } as unknown as typeof db;

  return { db: recording, captured };
}

async function runListQuery(options: {
  dataRows?: Record<string, unknown>[];
  count: number;
  conditions?: QueryCondition[];
  page?: number;
  pageSize?: number;
  baseFilter?: string;
  schema?: string;
  table?: string;
  sort?: SortOptions;
  skipCount?: boolean;
  selectColumns?: string[];
  columnType?: string;
  turkic?: boolean;
}) {
  const { db, captured } = createRecordingKnex({
    dataRows: options.dataRows ?? [],
    count: options.count,
    ...(options.columnType ? { columnType: options.columnType } : {}),
    ...(options.turkic ? { turkic: true } : {}),
  });
  knexMock.mockReturnValueOnce(db as unknown as ReturnType<typeof knexMock>);

  const adapter = new PostgresAdapter(createDatabaseConfig());
  await adapter.connect();
  captured.length = 0; // drop the pool warm-up `SELECT 1`s

  const result = await adapter.query(
    options.table ?? 'Car',
    options.conditions ?? [],
    {
      page: options.page ?? 1,
      pageSize: options.pageSize ?? 20,
      ...(options.skipCount !== undefined ? { skipCount: options.skipCount } : {}),
    },
    options.sort ?? { column: 'price', direction: 'asc' },
    options.baseFilter ?? 'published = true',
    options.selectColumns ?? ['id', 'price'],
    options.schema,
  );

  const countQuery = captured.find((query) => query.sql.includes('count(*)'));
  const dataQuery = captured.find(
    (query) =>
      !query.sql.includes('count(*)') &&
      !query.sql.startsWith('SELECT pg_typeof(') &&
      query.sql !== CASING_PROBE_SQL,
  );
  if (!dataQuery) {
    throw new Error(`Expected a data query, got: ${JSON.stringify(captured)}`);
  }
  if (!options.skipCount && !countQuery) {
    throw new Error(`Expected a count and a data query, got: ${JSON.stringify(captured)}`);
  }

  return { result, countQuery: countQuery as CompiledQuery, dataQuery, allQueries: captured };
}

async function runQueryById(options: {
  dataRows?: Record<string, unknown>[];
  id?: string;
  baseFilter?: string;
  schema?: string;
  table?: string;
}) {
  const { db, captured } = createRecordingKnex({
    dataRows: options.dataRows ?? [],
    count: 0,
  });
  knexMock.mockReturnValueOnce(db as unknown as ReturnType<typeof knexMock>);

  const adapter = new PostgresAdapter(createDatabaseConfig());
  await adapter.connect();
  captured.length = 0; // drop the pool warm-up `SELECT 1`s

  await adapter.queryById(
    options.table ?? 'Car',
    'id',
    options.id ?? '123',
    options.baseFilter ?? 'published = true',
    undefined,
    options.schema,
  );

  const query = captured[0];
  if (!query) {
    throw new Error('Expected an ID query to be captured');
  }

  return query;
}

describe('PostgresAdapter list count (#17420)', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('counts through a LIMITed subquery instead of scanning every matching row', async () => {
    const { countQuery } = await runListQuery({ count: 20 });

    expect(countQuery.sql).toBe(
      'select count(*) as "count" from (select 1 from "public"."Car" where (published = true) limit ?) as "bounded_count" limit ?',
    );
    expect(countQuery.bindings).toContain(DEFAULT_COUNT_LIMIT);
    // The pre-#17420 shape: an unbounded exact count over the merchant table.
    expect(countQuery.sql).not.toBe(
      'select count(*) as "count" from "Car" where (published = true)',
    );
  });

  it('qualifies list and item reads with the configured schema', async () => {
    const { dataQuery } = await runListQuery({ count: 1, schema: 'catalog' });
    const itemQuery = await runQueryById({ schema: 'catalog' });

    expect(dataQuery.sql).toContain('from "catalog"."Car"');
    expect(itemQuery.sql).toContain('from "catalog"."Car"');
  });

  it('reads a foreign catalog relation on list and detail from the setup config', async () => {
    const { countQuery, dataQuery } = await runListQuery({
      count: 2,
      schema: 'bridge',
      table: 'products',
    });
    const itemQuery = await runQueryById({ schema: 'bridge', table: 'products', id: 'new' });

    expect(dataQuery.sql).toContain('from "bridge"."products"');
    expect(countQuery.sql).toContain('from "bridge"."products"');
    expect(itemQuery.sql).toContain('from "bridge"."products"');
  });

  it('still applies the same filter and ILIKE search predicates to the bounded count', async () => {
    const conditions: QueryCondition[] = [
      { column: 'year', operator: '=', value: 2024 },
      { column: 'title', operator: 'ILIKE', value: 'sonata', _group: 'sonata' },
      { column: '"makeEn"', operator: 'ILIKE', value: 'sonata', _group: 'sonata' },
    ];

    const { countQuery, dataQuery } = await runListQuery({ count: 3, conditions });

    expect(countQuery.sql).toContain('where (published = true) and year = ?');
    expect(countQuery.sql).toContain(
      `((title)::text COLLATE "default" ILIKE ? ESCAPE '\\' or ("makeEn")::text COLLATE "default" ILIKE ? ESCAPE '\\')`,
    );
    expect(countQuery.bindings).toEqual([2024, '%sonata%', '%sonata%', DEFAULT_COUNT_LIMIT, 1]);
    // Same predicates as the data query — the count must not silently widen or
    // narrow the result set it reports on.
    expect(dataQuery.bindings.slice(0, 3)).toEqual([2024, '%sonata%', '%sonata%']);
  });

  it('AND-separates a two-term search into two parenthesized ILIKE groups, not one flat OR (#27614)', async () => {
    // Free-text search is documented as AND-between-terms, OR-between-columns
    // (query-builder.ts:174). buildQuery is what tags each term's conditions
    // with a distinct `_group`; the adapter is what turns that into separate
    // `.where()` calls instead of one OR of every ILIKE. Going through
    // buildQuery here — rather than hand-writing two `_group` values — means
    // dropping `_group: term` from the producer fails this test too.
    const searchConfig: InventoryResourceConfig = {
      table: 'Car',
      idColumn: 'id',
      fields: { title: 'title', price: 'price' },
      searchableColumns: ['title', '"makeEn"'],
    };
    const { conditions } = buildQuery({ search: 'Hyundai Sonata' }, searchConfig);

    const { countQuery, dataQuery } = await runListQuery({ count: 3, conditions });

    // Two AND-ed parenthesized ILIKE groups — one per search term — not a
    // single flat OR of all four column/term ILIKE predicates.
    const expectedGroups =
      `((title)::text COLLATE "default" ILIKE ? ESCAPE '\\' or ("makeEn")::text COLLATE "default" ILIKE ? ESCAPE '\\') and ` +
      `((title)::text COLLATE "default" ILIKE ? ESCAPE '\\' or ("makeEn")::text COLLATE "default" ILIKE ? ESCAPE '\\')`;
    expect(dataQuery.sql).toContain(expectedGroups);
    expect(countQuery.sql).toContain(expectedGroups);
    expect(dataQuery.bindings.slice(0, 4)).toEqual([
      '%Hyundai%',
      '%Hyundai%',
      '%Sonata%',
      '%Sonata%',
    ]);
    // Same predicates as the data query — the count must not silently widen or
    // narrow the result set it reports on.
    expect(countQuery.bindings.slice(0, 4)).toEqual(dataQuery.bindings.slice(0, 4));
  });

  it('applies flattened feature search to both list and count queries (#30073)', async () => {
    const { conditions } = buildQuery(
      { search: 'leather' },
      {
        table: 'Car',
        idColumn: 'id',
        fields: { title: 'title', price: 'price' },
        relations: {
          features: {
            table: 'CarFeature',
            foreignKey: 'carId',
            referenceKey: 'id',
            // A child id must not shadow the parent reference key in the
            // correlated search subquery.
            fields: { id: 'id', name: 'name' },
            flatten: 'name',
          },
        },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });
    const featureSearch =
      '(COALESCE((SELECT string_agg(__kasbly_search_relation_bounded.value, \' \') FROM (SELECT __kasbly_search_relation.name::text AS value FROM "public"."CarFeature" AS __kasbly_search_relation WHERE __kasbly_search_relation.carId = "public"."Car".id ORDER BY __kasbly_search_relation.carId ASC NULLS LAST, (__kasbly_search_relation.name)::text ASC NULLS LAST LIMIT 100) AS __kasbly_search_relation_bounded), \'\'))::text COLLATE "default" ILIKE ? ESCAPE \'\\\'';

    expect(dataQuery.sql).toContain(featureSearch);
    expect(countQuery.sql).toContain(featureSearch);
    expect(dataQuery.bindings).toContain('%leather%');
    expect(countQuery.bindings).toContain('%leather%');
  });

  it('matches filter.color=white against a stored White value via case-insensitive exact ILIKE', async () => {
    const conditions: QueryCondition[] = [{ column: 'color', operator: '=', value: 'white' }];

    const { countQuery, dataQuery, result } = await runListQuery({
      count: 1,
      conditions,
      dataRows: [{ id: '1', price: 10, color: 'White' }],
    });

    const match = textMatch(trimmed('color::text COLLATE "default"'), 'white');
    expect(dataQuery.sql).toContain(match);
    expect(countQuery.sql).toContain(match);
    expect(dataQuery.sql).not.toContain('color = ?');
    expect(countQuery.sql).not.toContain('color = ?');
    // ILIKE with no %/_ wildcards is exact equality, case-insensitive (#25604).
    expect(dataQuery.bindings[0]).toBe('white');
    expect(countQuery.bindings[0]).toBe('white');
    expect(result.rows).toEqual([{ id: '1', price: 10, color: 'White' }]);
  });

  it('escapes LIKE metacharacters in string equality so the match stays exact', async () => {
    const conditions: QueryCondition[] = [
      { column: 'color', operator: '=', value: String.raw`50%_off\white` },
    ];

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    const match = textMatch(trimmed('color::text COLLATE "default"'), String.raw`50%_off\white`);
    expect(dataQuery.sql).toContain(match);
    expect(countQuery.sql).toContain(match);
    expect(dataQuery.bindings[0]).toBe(String.raw`50\%\_off\\white`);
    expect(countQuery.bindings[0]).toBe(String.raw`50\%\_off\\white`);
  });

  it.each([' ', '\r', '\u00A0'])(
    'ignores %j around the stored and requested value of a string or list filter (#46217)',
    async (padding) => {
      const conditions: QueryCondition[] = [
        { column: 'color', operator: '=', value: `${padding}White${padding}` },
        {
          column: 'SELECT name AS value FROM tags',
          operator: 'ANY ILIKE',
          value: `gps${padding}`,
        },
      ];

      const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

      for (const query of [dataQuery, countQuery]) {
        expect(query.sql).toContain(textMatch(trimmed('color::text COLLATE "default"'), 'White'));
        expect(query.sql).toContain(
          textMatch(trimmed('"__kasbly_any".value::text COLLATE "default"'), 'gps'),
        );
        expect(query.bindings.slice(0, 2)).toEqual(['White', 'gps']);
      }
    },
  );

  it('casts the column to text for a `type: string` filter against an enum column, so ILIKE has an operator to resolve (#26694)', async () => {
    // Postgres has no `~~*` operator for an enum column (e.g. `fuel_kind`):
    // `fuel ILIKE 'petrol'` raises 42883, even though plain `fuel = 'petrol'`
    // works because Postgres coerces the unknown literal. `::text` mirrors the
    // cast the `IN` branch already applies for enum/integer status columns.
    const conditions: QueryCondition[] = [{ column: 'fuel', operator: '=', value: 'petrol' }];

    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      conditions,
      dataRows: [{ id: '1', price: 10, fuel: 'Petrol' }],
    });

    const match = textMatch(trimmed('fuel::text COLLATE "default"'), 'petrol');
    expect(dataQuery.sql).toContain(match);
    expect(countQuery.sql).toContain(match);
    expect(dataQuery.bindings[0]).toBe('petrol');
    expect(countQuery.bindings[0]).toBe('petrol');
  });

  it('uses a guarded numeric cast for range filters so text years can coexist with N/A values (#29552)', async () => {
    const conditions = buildQuery({ 'filter.minYear': '2020', 'filter.maxYear': '2024' }, {
      table: 'cars',
      idColumn: 'id',
      fields: { title: 'title', price: 'price' },
      filterableColumns: {
        minYear: { column: 'model_year', type: 'gte' },
        maxYear: { column: 'model_year', type: 'lte' },
      },
    } satisfies InventoryResourceConfig).conditions;

    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      conditions,
      dataRows: [
        { id: '1', price: 10, model_year: '2024' },
        { id: '2', price: 10, model_year: 'N/A' },
      ],
    });

    const guardedYear = `CASE WHEN btrim(model_year::text COLLATE "default", ${STATUS_BTRIM_CHARS_SQL}) ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN btrim(model_year::text COLLATE "default", ${STATUS_BTRIM_CHARS_SQL})::numeric END`;
    expect(dataQuery.sql).toContain(`${guardedYear} >= ?`);
    expect(dataQuery.sql).toContain(`${guardedYear} <= ?`);
    expect(countQuery.sql).toContain(`${guardedYear} >= ?`);
    expect(dataQuery.bindings).toContain(2020);
  });

  const dateAwareUpdatedSince = (column: string) =>
    `(CASE WHEN pg_typeof(${column}) IN ('date'::regtype, 'timestamp without time zone'::regtype) THEN (${column}::timestamp AT TIME ZONE 'UTC') >= ?::timestamptz ` +
    `WHEN ${isTextColumnExpression(column)} THEN COALESCE(${isoTextInstantExpression(column)} >= ?::timestamptz, ${column} >= ?) ` +
    `ELSE ${column} >= ? END)`;

  function withProcessTimeZone<T>(timeZone: string, fn: () => T): T {
    const previous = process.env.TZ;
    process.env.TZ = timeZone;
    try {
      return fn();
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
    }
  }

  it("promotes DATE updatedAt to midnight UTC so a noon cutoff excludes that day's listing (#38180)", async () => {
    const { conditions } = buildQuery(
      { updatedSince: '2026-10-03T12:00:00Z' },
      {
        table: 'Car',
        idColumn: 'id',
        updatedAtColumn: 'updatedAt',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    const comparison = dateAwareUpdatedSince('updatedAt');
    expect(dataQuery.sql).toContain(comparison);
    expect(countQuery.sql).toContain(comparison);
    expect(dataQuery.bindings.slice(0, 4)).toEqual(Array(4).fill('2026-10-03T12:00:00.000Z'));
    expect(countQuery.bindings.slice(0, 4)).toEqual(dataQuery.bindings.slice(0, 4));
  });

  it('promotes zone-less timestamps to UTC so cutoff matches published updatedAt (#40408)', async () => {
    const { conditions } = buildQuery(
      { updatedSince: '2026-11-28T12:00:00Z' },
      {
        table: 'Car',
        idColumn: 'id',
        updatedAtColumn: 'updatedAt',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    const comparison = dateAwareUpdatedSince('updatedAt');
    expect(dataQuery.sql).toContain(comparison);
    expect(countQuery.sql).toContain(comparison);
    expect(dataQuery.sql).toContain("'timestamp without time zone'::regtype");
    expect(dataQuery.bindings.slice(0, 4)).toEqual(Array(4).fill('2026-11-28T12:00:00.000Z'));
    expect(countQuery.bindings.slice(0, 4)).toEqual(dataQuery.bindings.slice(0, 4));
  });

  it.each(['Asia/Riyadh', 'America/New_York', 'UTC'] as const)(
    'parses a zone-less timestamp as UTC under TZ=%s (#40408)',
    (timeZone) => {
      withProcessTimeZone(timeZone, () => {
        expect(parseZoneLessTimestampAsUtc('2026-11-28 14:00:00')).toEqual(
          new Date('2026-11-28T14:00:00.000Z'),
        );
        expect(parseZoneLessTimestampAsUtc('2026-11-28 12:00:00')).toEqual(
          new Date('2026-11-28T12:00:00.000Z'),
        );
        const item = mapRowToInventoryItem(
          {
            id: '1',
            title: 'On checkpoint',
            price: 10,
            updatedAt: parseZoneLessTimestampAsUtc('2026-11-28 12:00:00'),
          },
          {
            table: 'Car',
            idColumn: 'id',
            updatedAtColumn: 'updatedAt',
            fields: { title: 'title', price: 'price' },
          },
          new Map(),
        );
        expect(item.updatedAt).toBe('2026-11-28T12:00:00.000Z');
      });
    },
  );

  const springForwardResource = {
    table: 'Car',
    idColumn: 'id',
    updatedAtColumn: 'updatedAt',
    fields: { title: 'title', price: 'price' },
  } satisfies InventoryResourceConfig;

  it('publishes a spring-forward zone-less clock as the original UTC clock (#40823)', () => {
    withProcessTimeZone('America/New_York', () => {
      expect(parseZoneLessTimestampAsUtc('infinity')).toBe(Number.POSITIVE_INFINITY);
      expect(parseZoneLessTimestampAsUtc('-infinity')).toBe(Number.NEGATIVE_INFINITY);
      expect(parseZoneLessTimestampAsUtc('2026-03-08 02:30:00')).toEqual(
        new Date('2026-03-08T02:30:00.000Z'),
      );
      expect(parseZoneLessTimestampAsUtc('2026-03-08 03:15:00')).toEqual(
        new Date('2026-03-08T03:15:00.000Z'),
      );
      const item = mapRowToInventoryItem(
        {
          id: '1',
          title: 'Gap',
          price: 10,
          updatedAt: parseZoneLessTimestampAsUtc('2026-03-08 02:30:00'),
        },
        springForwardResource,
        new Map(),
      );
      expect(item.updatedAt).toBe('2026-03-08T02:30:00.000Z');
      expect(item.updatedAt).not.toBe('2026-03-08T03:30:00.000Z');
    });
  });

  it('returns a later zone-less row after a spring-forward checkpoint (#40823)', () => {
    withProcessTimeZone('America/New_York', () => {
      const rows = [
        { id: '1', title: 'Gap', price: 10, clock: '2026-03-08 02:30:00' },
        { id: '2', title: 'After gap', price: 10, clock: '2026-03-08 03:15:00' },
        { id: '3', title: 'Later', price: 10, clock: '2026-03-08 03:20:00' },
      ].map((row) => ({
        ...row,
        updatedAt: parseZoneLessTimestampAsUtc(row.clock),
      }));
      const published = rows.map((row) =>
        mapRowToInventoryItem(row, springForwardResource, new Map()),
      );
      expect(published.map((item) => item.updatedAt)).toEqual([
        '2026-03-08T02:30:00.000Z',
        '2026-03-08T03:15:00.000Z',
        '2026-03-08T03:20:00.000Z',
      ]);
      const latestBeforeInsert = published
        .filter((item) => item.externalId !== '3')
        .map((item) => item.updatedAt)
        .sort()
        .at(-1);
      expect(latestBeforeInsert).toBe('2026-03-08T03:15:00.000Z');
      expect(latestBeforeInsert).not.toBe('2026-03-08T03:30:00.000Z');
      const cutoffMs = Date.parse(latestBeforeInsert ?? '');
      expect(
        rows
          .filter((row) => row.updatedAt instanceof Date && row.updatedAt.getTime() >= cutoffMs)
          .map((row) => row.id),
      ).toEqual(['2', '3']);
    });
  });

  it('registers the UTC-midnight parser for PostgreSQL DATE (#42995)', () => {
    expect(pg.types.getTypeParser(pg.types.builtins.DATE, 'text')).toBe(parseDateAsUtcMidnight);
  });

  it.each(['Europe/Berlin', 'Asia/Riyadh', 'America/New_York', 'UTC'] as const)(
    'publishes a DATE updatedAt at UTC midnight and honours cutoffs around it under TZ=%s (#42995)',
    (timeZone) => {
      withProcessTimeZone(timeZone, () => {
        expect(parseDateAsUtcMidnight('2026-12-10')).toEqual(new Date('2026-12-10T00:00:00.000Z'));
        expect(parseDateAsUtcMidnight('infinity')).toBe(Number.POSITIVE_INFINITY);
        expect(parseDateAsUtcMidnight('-infinity')).toBe(Number.NEGATIVE_INFINITY);

        const row = {
          id: '1',
          title: 'Dated',
          price: 10,
          updatedAt: parseDateAsUtcMidnight('2026-12-10'),
        };
        const resource = {
          table: 'Car',
          idColumn: 'id',
          updatedAtColumn: 'updatedAt',
          fields: { title: 'title', price: 'price' },
        } satisfies InventoryResourceConfig;
        // List and detail share the mapper, so both publish the same instant.
        const listed = mapRowToInventoryItem(row, resource, new Map());
        const detail = mapRowToInventoryItem({ ...row }, resource, new Map());
        expect(listed.updatedAt).toBe('2026-12-10T00:00:00.000Z');
        expect(detail.updatedAt).toBe(listed.updatedAt);

        // The SQL cutoff compares the DATE at UTC midnight (`>=`), so the row
        // is returned only when the checkpoint is at or before that instant,
        // and never with a published timestamp earlier than the checkpoint.
        const cases = [
          ['2026-12-09T23:59:59.999Z', true],
          ['2026-12-10T00:00:00.000Z', true],
          ['2026-12-10T00:00:00.001Z', false],
        ] as const;
        for (const [cutoff, returned] of cases) {
          const cutoffMs = Date.parse(cutoff);
          const published = Date.parse(listed.updatedAt ?? '');
          expect(published >= cutoffMs).toBe(returned);
          const { conditions } = buildQuery({ updatedSince: cutoff }, resource);
          expect(conditions.some((c) => c.value === cutoff)).toBe(true);
        }
      });
    },
  );

  it("keeps an exact-midnight updatedSince bound so that day's DATE listing is included (#38180)", async () => {
    const { conditions } = buildQuery(
      { updatedSince: '2026-10-03T00:00:00Z' },
      {
        table: 'Car',
        idColumn: 'id',
        updatedAtColumn: 'updatedAt',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    expect(dataQuery.sql).toContain(dateAwareUpdatedSince('updatedAt'));
    expect(dataQuery.bindings.slice(0, 4)).toEqual(Array(4).fill('2026-10-03T00:00:00.000Z'));
    expect(countQuery.bindings.slice(0, 4)).toEqual(dataQuery.bindings.slice(0, 4));
  });

  it('leaves integer-epoch updatedSince on the numeric comparison (#38180)', async () => {
    const { conditions } = buildQuery(
      { updatedSince: '2024-03-09T16:00:00.000Z' },
      {
        table: 'Car',
        idColumn: 'id',
        updatedAtColumn: 'updatedAt',
        updatedAtEpoch: 's',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    expect(dataQuery.sql).toContain(isTextColumnExpression('updatedAt'));
    expect(dataQuery.sql).toContain(`${safeNumericRangeExpression('updatedAt')} >= ?::numeric`);
    expect(dataQuery.sql).toContain('ELSE updatedAt >= ? END');
    expect(countQuery.sql).toContain(isTextColumnExpression('updatedAt'));
    expect(dataQuery.bindings.slice(0, 2)).toEqual([1710000000, 1710000000]);
    expect(countQuery.bindings.slice(0, 2)).toEqual([1710000000, 1710000000]);
  });

  it('keeps a fractional Unix-second checkpoint inclusive without DATE promotion', async () => {
    const { conditions } = buildQuery(
      { updatedSince: '2024-03-09T16:00:00.500Z' },
      {
        table: 'Car',
        idColumn: 'id',
        updatedAtColumn: 'updatedAt',
        updatedAtEpoch: 's',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    expect(dataQuery.sql).toContain(isTextColumnExpression('updatedAt'));
    expect(dataQuery.sql).toContain(`${safeNumericRangeExpression('updatedAt')} >= ?::numeric`);
    expect(dataQuery.sql).toContain('ELSE updatedAt >= ?::numeric END');
    expect(countQuery.sql).toContain(`${safeNumericRangeExpression('updatedAt')} >= ?::numeric`);
    expect(dataQuery.bindings.slice(0, 2)).toEqual([1710000000.5, 1710000000.5]);
    expect(countQuery.bindings.slice(0, 2)).toEqual([1710000000.5, 1710000000.5]);
  });

  it('compares epoch-valued text updatedSince numerically so a March checkpoint keeps the later product', async () => {
    const checkpoint = '2026-03-01T00:00:00.000Z';
    const february = Date.parse('2026-02-02T00:00:00.000Z');
    const march31 = Date.parse('2026-03-31T23:33:20.000Z');
    const { conditions } = buildQuery(
      { updatedSince: checkpoint },
      {
        table: 'products',
        idColumn: 'sku',
        updatedAtColumn: '"updated_at"',
        updatedAtEpoch: 'ms',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      conditions,
      dataRows: [{ sku: 'later', price: 10, updated_at: String(march31) }],
    });

    expect(dataQuery.sql).toContain(isTextColumnExpression('"updated_at"'));
    expect(dataQuery.sql).toContain(`${safeNumericRangeExpression('"updated_at"')} >= ?::numeric`);
    expect(dataQuery.sql).toContain('ELSE "updated_at" >= ? END');
    expect(dataQuery.sql).not.toContain(isoTextInstantExpression('"updated_at"'));
    expect(countQuery.sql).toContain(`${safeNumericRangeExpression('"updated_at"')} >= ?::numeric`);
    expect(dataQuery.bindings.slice(0, 2)).toEqual([
      Date.parse(checkpoint),
      Date.parse(checkpoint),
    ]);
    expect(countQuery.bindings.slice(0, 2)).toEqual(dataQuery.bindings.slice(0, 2));
    expect(february).toBeLessThan(Date.parse(checkpoint));
    expect(march31).toBeGreaterThan(Date.parse(checkpoint));
  });

  it('keeps ISO text dates on the instant comparison when epoch units are omitted', async () => {
    const { conditions } = buildQuery(
      { updatedSince: '2026-03-01T00:00:00Z' },
      {
        table: 'products',
        idColumn: 'sku',
        updatedAtColumn: '"updated_at"',
        fields: { title: 'title', price: 'price' },
      },
    );

    const { dataQuery } = await runListQuery({ count: 1, conditions });

    expect(dataQuery.sql).toContain(dateAwareUpdatedSince('"updated_at"'));
    expect(dataQuery.sql).toContain(isoTextInstantExpression('"updated_at"'));
    expect(dataQuery.bindings.slice(0, 4)).toEqual(Array(4).fill('2026-03-01T00:00:00.000Z'));
  });

  it.each([
    ['timestamp with time zone', undefined, '>= ?'],
    ['date', undefined, `>= (?::timestamptz AT TIME ZONE 'UTC')`],
    ['timestamp without time zone', undefined, `>= (?::timestamptz AT TIME ZONE 'UTC')`],
    ['bigint', 's', '>= ?::bigint'],
    ['numeric', 's', '>= ?::numeric'],
  ] as const)(
    'serves a %s last-updated column in the order of the printed index (#45123)',
    async (columnType, updatedAtEpoch, comparison) => {
      const { conditions, sort } = buildQuery(
        { updatedSince: '2026-03-01T00:00:00.500Z' },
        {
          table: 'Car',
          idColumn: '"id"',
          updatedAtColumn: '"updated_at"',
          ...(updatedAtEpoch ? { updatedAtEpoch } : {}),
          fields: {},
        },
      );

      const { dataQuery, countQuery, allQueries } = await runListQuery({
        count: 1,
        conditions,
        sort,
        columnType,
      });

      expect(dataQuery.sql).toContain(`order by "updated_at" DESC NULLS LAST, "id" DESC`);
      expect(dataQuery.sql).toContain(`"updated_at" ${comparison}`);
      expect(countQuery.sql).toContain(`"updated_at" ${comparison}`);
      expect(dataQuery.sql).not.toContain('pg_typeof');
      // Read once for both the sort and the cutoff.
      expect(allQueries.filter((query) => query.sql.includes('pg_typeof'))).toHaveLength(1);
      if (columnType === 'bigint') {
        expect(dataQuery.bindings[0]).toBe(Date.parse('2026-03-01T00:00:01Z') / 1000);
      }
    },
  );

  it.each(['text', 'character varying', 'character'])(
    'keeps the instant order and cutoff for a %s last-updated column (#45123)',
    async (columnType) => {
      const { conditions, sort } = buildQuery(
        { updatedSince: '2026-03-01T00:00:00Z' },
        { table: 'Car', idColumn: 'id', updatedAtColumn: '"updated_at"', fields: {} },
      );

      const { dataQuery } = await runListQuery({ count: 1, conditions, sort, columnType });

      expect(dataQuery.sql).toContain(dateAwareUpdatedSince('"updated_at"'));
      expect(dataQuery.sql).toContain(`order by ${isoTextInstantExpression('"updated_at"')} DESC`);
    },
  );

  it('escapes `?` in a DATE-aware updatedSince comparison (#38180)', async () => {
    const { dataQuery } = await runListQuery({
      count: 1,
      conditions: [{ column: '"Updated?"', operator: '>=', value: '2026-10-03T12:00:00.000Z' }],
    });

    expect(dataQuery.sql).toContain(dateAwareUpdatedSince('"Updated\\?"'));
    expect(dataQuery.bindings.slice(0, 4)).toEqual(Array(4).fill('2026-10-03T12:00:00.000Z'));
  });

  it('applies IN filters with their bindings to both data and bounded count queries', async () => {
    const conditions: QueryCondition[] = [
      { column: 'availability', operator: 'IN', value: ['sold', 'closed'] },
      { column: 'year', operator: '=', value: 2024 },
      { column: 'title', operator: 'ILIKE', value: 'sonata', _group: 'sonata' },
      { column: '"makeEn"', operator: 'ILIKE', value: 'sonata', _group: 'sonata' },
    ];

    const { countQuery, dataQuery } = await runListQuery({ count: 3, conditions });

    expect(countQuery.sql).toContain(foldedStatusPredicate('availability', 'IN', '?, ?'));
    expect(dataQuery.sql).toContain(foldedStatusPredicate('availability', 'IN', '?, ?'));
    expect(countQuery.bindings.slice(0, 2)).toEqual(['sold', 'closed']);
    expect(dataQuery.bindings.slice(0, 2)).toEqual(['sold', 'closed']);
  });

  it('matches filter.status=ACTIVE against a stored Active value via case-insensitive IN (residual of #25604)', async () => {
    // Default statusValues for ACTIVE is ['ACTIVE', 'active'] (config.schema.ts).
    // resolveInventoryStatus reads a stored 'Active' back as ACTIVE by lowering
    // both sides, but the IN filter used to compare exact case, so this row was
    // invisible to search even though it read as live. See #26343.
    const conditions: QueryCondition[] = [
      { column: 'status', operator: 'IN', value: ['ACTIVE', 'active'] },
    ];

    const { countQuery, dataQuery, result } = await runListQuery({
      count: 1,
      conditions,
      dataRows: [{ id: '1', price: 10, status: 'Active' }],
    });

    expect(dataQuery.sql).toContain(foldedStatusPredicate('status', 'IN', '?, ?'));
    expect(countQuery.sql).toContain(foldedStatusPredicate('status', 'IN', '?, ?'));
    expect(dataQuery.bindings.slice(0, 2)).toEqual(['active', 'active']);
    expect(countQuery.bindings.slice(0, 2)).toEqual(['active', 'active']);
    expect(result.rows).toEqual([{ id: '1', price: 10, status: 'Active' }]);
  });

  it('matches an exact non-ASCII Active alias under ACTIVE and keeps it out of DRAFT (#40409)', async () => {
    // JS `toLowerCase()` of U+0130 emits i + combining dot; PostgreSQL
    // `lower()` emits i alone. Bindings used to be the JS form against a
    // `lower(column)` predicate, so `İLANDA` missed ACTIVE and leaked into
    // the DRAFT `NOT IN`. ASCII `Active` is the existing case control.
    const dottedI = 'İLANDA';
    expect(dottedI.toLowerCase()).toBe('i\u0307landa');
    expect(dottedI.toLowerCase()).not.toBe('ilanda');

    const config = {
      table: 'cars',
      idColumn: 'id',
      fields: { title: 'title', price: 'price', status: 'availability' },
      filterableColumns: {
        status: { column: 'availability', type: 'string' },
      },
      statusValues: { ACTIVE: [dottedI, 'ACTIVE'] },
      unknownStatusPolicy: 'DRAFT',
    } satisfies InventoryResourceConfig;

    const active = buildQuery({ 'filter.status': 'ACTIVE' }, config).conditions;
    const {
      countQuery,
      dataQuery,
      result: activeResult,
    } = await runListQuery({
      count: 2,
      conditions: active,
      dataRows: [
        { id: 'dotted', price: 10, availability: dottedI },
        { id: 'ascii', price: 10, availability: 'Active' },
      ],
    });

    const activePredicate = foldedStatusPredicate('availability', 'IN', '?, ?');
    expect(dataQuery.sql).toContain(activePredicate);
    expect(countQuery.sql).toContain(activePredicate);
    expect(dataQuery.sql).not.toContain(`OR availability IS NULL`);
    expect(dataQuery.bindings.slice(0, 2)).toEqual(['ilanda', 'active']);
    expect(countQuery.bindings.slice(0, 2)).toEqual(['ilanda', 'active']);
    expect(activeResult.rows.map((row) => row['id'])).toEqual(['dotted', 'ascii']);

    const draft = buildQuery({ 'filter.status': 'DRAFT' }, config).conditions;
    const { dataQuery: draftQuery, result: draftResult } = await runListQuery({
      count: 0,
      conditions: draft,
      dataRows: [],
    });
    const draftPredicate = `(${foldedStatusPredicate('availability', 'NOT IN', '?, ?')} OR availability IS NULL)`;
    expect(draftQuery.sql).toContain(draftPredicate);
    expect(draftQuery.bindings.slice(0, 2)).toEqual(['ilanda', 'active']);
    expect(draftResult.rows).toEqual([]);
  });

  it('matches filter.status=ACTIVE against a stored value with stray whitespace via btrim (#28392)', async () => {
    // resolveInventoryStatus reads a stored ' active ' / 'active\r' back as
    // ACTIVE by trimming both sides. One-arg `btrim` only strips space, so
    // a CRLF leftover used to read as live yet stay invisible to every
    // filtered search (#28392 leftover #35432).
    const conditions: QueryCondition[] = [
      { column: 'status', operator: 'IN', value: ['ACTIVE', 'active'] },
    ];

    const { countQuery, dataQuery, result } = await runListQuery({
      count: 2,
      conditions,
      dataRows: [
        { id: '1', price: 10, status: ' active ' },
        { id: '2', price: 10, status: 'active\r' },
      ],
    });

    const statusInPredicate = foldedStatusPredicate('status', 'IN', '?, ?');
    expect(dataQuery.sql).toContain(statusInPredicate);
    expect(countQuery.sql).toContain(statusInPredicate);
    expect(dataQuery.bindings.slice(0, 2)).toEqual(['active', 'active']);
    expect(countQuery.bindings.slice(0, 2)).toEqual(['active', 'active']);
    expect(result.rows).toEqual([
      { id: '1', price: 10, status: ' active ' },
      { id: '2', price: 10, status: 'active\r' },
    ]);
  });

  it('keeps the status btrim charset valid on PostgreSQL: no \\v escape, chr() guarded by encoding (#36278)', () => {
    expect(STATUS_VALUE_BTRIM_CHARS_SQL).toBe(STATUS_BTRIM_CHARS_SQL);
    // `E'\\v'` is the letter `v` in PostgreSQL, so btrim stripped it from `aktiv`/`visible`.
    expect(STATUS_VALUE_BTRIM_CHARS_SQL).not.toContain('\\v');
    expect(STATUS_VALUE_BTRIM_CHARS_SQL).toContain('\\x0B');
    // A bare chr(160)/chr(65279) raises SQLSTATE 54000 on a non-UTF8 database.
    expect(STATUS_VALUE_BTRIM_CHARS_SQL).not.toMatch(/chr\(\d/);
    expect(STATUS_VALUE_BTRIM_CHARS_SQL).toContain(
      "chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 65279 ELSE 32 END)",
    );
    // Same trap for the dotted-I fold: CASE stays inside chr(), not around it.
    expect(STATUS_VALUE_DOTTED_CAPITAL_I_SQL).toBe(
      "chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 304 ELSE 73 END)",
    );
    expect(STATUS_VALUE_COMBINING_DOT_SQL).toBe(
      "chr(CASE WHEN getdatabaseencoding() = 'UTF8' THEN 775 ELSE 73 END)",
    );
    expect(STATUS_VALUE_COMBINING_DOT_REPLACEMENT_SQL).toBe(
      "CASE WHEN getdatabaseencoding() = 'UTF8' THEN '' ELSE 'I' END",
    );
    expect(STATUS_VALUE_DOTTED_CAPITAL_I_SQL).not.toMatch(/chr\(\d/);
    expect(STATUS_VALUE_COMBINING_DOT_SQL).not.toMatch(/chr\(\d/);
  });

  it('trims the same whitespace as the JS price read path before the guarded numeric cast (#39568)', () => {
    // A tab-padded `9` publishes as 9 SAR via `Number()`; one-arg btrim left the tab
    // behind, failed the regex and made the row vanish from range filters and sorts.
    const expression = safeNumericRangeExpression('price');
    const trimmed = `btrim(price::text COLLATE "default", ${STATUS_BTRIM_CHARS_SQL})`;
    expect(expression).toBe(
      `CASE WHEN ${trimmed} ~ '^[+-]{0,1}([0-9]+(\\.[0-9]*){0,1}|\\.[0-9]+)([eE][+-]{0,1}[0-9]+){0,1}$' THEN ${trimmed}::numeric END`,
    );
  });

  it('matches a blank status token with IS NULL as well as an empty string', async () => {
    const conditions: QueryCondition[] = [
      { column: 'status', operator: 'IN', value: ['', 'for_sale'] },
    ];

    const { countQuery, dataQuery } = await runListQuery({
      count: 2,
      conditions,
      dataRows: [
        { id: '1', price: 10, status: null },
        { id: '2', price: 10, status: '\t' },
      ],
    });

    const blankPredicate = `(${foldedStatusPredicate('status', 'IN', '?, ?')} OR status IS NULL)`;
    expect(dataQuery.sql).toContain(blankPredicate);
    expect(countQuery.sql).toContain(blankPredicate);
    expect(dataQuery.bindings.slice(0, 2)).toEqual(['', 'for_sale']);
    expect(countQuery.bindings.slice(0, 2)).toEqual(['', 'for_sale']);
  });

  it('compiles the Reserved fallback filter as NOT IN the other mapped statuses (#38179)', async () => {
    const config = {
      table: 'cars',
      idColumn: 'id',
      fields: { title: 'title', price: 'price', status: 'availability' },
      filterableColumns: {
        status: { column: 'availability', type: 'string' },
      },
      statusValues: { ACTIVE: ['available'], RESERVED: ['held'] },
      unknownStatusPolicy: 'RESERVED',
    } satisfies InventoryResourceConfig;

    const reserved = buildQuery({ 'filter.status': 'RESERVED' }, config).conditions;
    const {
      countQuery,
      dataQuery,
      result: reservedResult,
    } = await runListQuery({
      count: 3,
      conditions: reserved,
      dataRows: [
        { id: '4', price: 10, availability: 'held' },
        { id: '2', price: 10, availability: 'held' },
        { id: '3', price: 10, availability: 'pending_review' },
      ],
    });

    const fallbackPredicate = `(${foldedStatusPredicate('availability', 'NOT IN', '?')} OR availability IS NULL)`;
    expect(dataQuery.sql).toContain(fallbackPredicate);
    expect(countQuery.sql).toContain(fallbackPredicate);
    expect(dataQuery.bindings[0]).toBe('available');
    expect(countQuery.bindings[0]).toBe('available');
    expect(reservedResult.rows.map((row) => row['id'])).toEqual(['4', '2', '3']);

    const active = buildQuery({ 'filter.status': 'ACTIVE' }, config).conditions;
    const { dataQuery: activeQuery, result: activeResult } = await runListQuery({
      count: 1,
      conditions: active,
      dataRows: [{ id: '1', price: 10, availability: 'available' }],
    });
    expect(activeQuery.sql).toContain(foldedStatusPredicate('availability', 'IN', '?'));
    expect(activeResult.rows.map((row) => row['id'])).toEqual(['1']);
  });

  it('excludes unmapped NULL from a fallback filter when blank is mapped to another status', async () => {
    const conditions: QueryCondition[] = [
      { column: 'availability', operator: 'NOT IN', value: ['available', ''] },
    ];

    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      conditions,
      dataRows: [{ id: '2', price: 10, availability: 'held' }],
    });

    const excludedBlank = foldedStatusPredicate('availability', 'NOT IN', '?, ?');
    expect(dataQuery.sql).toContain(excludedBlank);
    expect(dataQuery.sql).not.toContain(`${excludedBlank} OR availability IS NULL`);
    expect(countQuery.sql).toContain(excludedBlank);
    expect(dataQuery.bindings.slice(0, 2)).toEqual(['available', '']);
  });

  it('escapes LIKE metacharacters in search values for data and count queries', async () => {
    const conditions: QueryCondition[] = [
      { column: 'title', operator: 'ILIKE', value: String.raw`50%_off\sale`, _group: 'term' },
    ];

    const { countQuery, dataQuery } = await runListQuery({ count: 1, conditions });

    const match = textMatch('(title)::text COLLATE "default"', String.raw`50%_off\sale`);
    expect(countQuery.sql).toContain(match);
    expect(dataQuery.sql).toContain(match);
    expect(countQuery.bindings[0]).toBe(String.raw`%50\%\_off\\sale%`);
    expect(dataQuery.bindings[0]).toBe(String.raw`%50\%\_off\\sale%`);
  });

  it('reports an exact, uncapped total when the result set is below the cap', async () => {
    const { result } = await runListQuery({
      count: 7,
      dataRows: [{ id: '1', price: 10 }],
    });

    expect(result.total).toBe(7);
    expect(result.totalIsCapped).toBe(false);
    expect(result.rows).toEqual([{ id: '1', price: 10 }]);
  });

  it('flags the total as a lower bound once the count reaches the cap', async () => {
    const { result } = await runListQuery({ count: DEFAULT_COUNT_LIMIT });

    expect(result.total).toBe(DEFAULT_COUNT_LIMIT);
    expect(result.totalIsCapped).toBe(true);
  });

  it('lifts the cap for a deep page so the page being served is never hidden by it', async () => {
    const { countQuery, result } = await runListQuery({
      count: 4021,
      page: 201,
      pageSize: 20,
    });

    expect(countQuery.bindings).toContain(4021);
    // total 4021 over pageSize 20 => 202 pages, i.e. page 201 is not reported
    // as the last page while more rows exist.
    expect(Math.ceil(result.total / 20)).toBeGreaterThan(201);
  });

  it('orders the page by the tiebreaker as well, so OFFSET slices a total order (#24914)', async () => {
    const { dataQuery } = await runListQuery({
      count: 40,
      page: 2,
      sort: { column: 'updatedAt', direction: 'desc', tiebreaker: 'id' },
    });

    expect(dataQuery.sql).toContain('order by updatedAt DESC NULLS LAST, id DESC');
    expect(dataQuery.sql).toContain('limit ?');
    expect(dataQuery.sql).toContain('offset ?');
  });
});

describe('PostgresAdapter skipCount (#27787)', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('runs no count query at all when skipCount is set', async () => {
    const { allQueries } = await runListQuery({ count: 20, skipCount: true });

    expect(allQueries).toHaveLength(1);
    expect(allQueries.some((query) => query.sql.includes('count(*)'))).toBe(false);
  });

  it('returns the skip defaults for total/totalIsCapped instead of running the bounded count', async () => {
    const { result } = await runListQuery({
      count: 20,
      dataRows: [{ id: '1', price: 10 }],
      skipCount: true,
    });

    expect(result.total).toBe(0);
    expect(result.totalIsCapped).toBe(false);
    expect(result.rows).toEqual([{ id: '1', price: 10 }]);
  });

  it('still returns the requested rows, unaffected by skipping the count', async () => {
    const { dataQuery, result } = await runListQuery({
      count: 20,
      dataRows: [{ id: '1', price: 10 }],
      page: 2,
      pageSize: 5,
      skipCount: true,
    });

    expect(dataQuery.sql).toContain('limit ?');
    expect(dataQuery.sql).toContain('offset ?');
    expect(result.rows).toEqual([{ id: '1', price: 10 }]);
  });

  it('runs the count as normal when skipCount is not set', async () => {
    const { allQueries } = await runListQuery({ count: 20 });

    expect(allQueries.some((query) => query.sql.includes('count(*)'))).toBe(true);
  });
});

describe('PostgresAdapter base filters', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  it('groups an OR base filter with list and count predicates', async () => {
    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      conditions: [{ column: 'year', operator: '=', value: 2024 }],
      baseFilter: "status = 'ACTIVE' OR status = 'RESERVED'",
    });

    expect(dataQuery.sql).toContain(
      "where (status = 'ACTIVE' OR status = 'RESERVED') and year = ?",
    );
    expect(countQuery.sql).toContain(
      "where (status = 'ACTIVE' OR status = 'RESERVED') and year = ?",
    );
  });

  it('groups an OR base filter with the requested ID', async () => {
    const query = await runQueryById({
      baseFilter: "status = 'ACTIVE' OR status = 'RESERVED'",
    });

    expect(query.sql).toBe(
      'select * from "public"."Car" where id = ? and (status = \'ACTIVE\' OR status = \'RESERVED\') limit ?',
    );
    expect(query.bindings).toEqual(['123', 1]);
  });

  // #28097: knex treats a literal `?` in a raw SQL fragment as a positional
  // binding placeholder, so a jsonb key-exists operator (`?`, `?|`, `?&`) in a
  // merchant-authored baseFilter desyncs the binding count against the real
  // placeholders (e.g. the `LIMIT ?`/`id = ?` that follow it), and knex throws
  // "Expected N bindings, saw M" once the query is compiled for the pg client.
  // The fix escapes every `?` in the filter as knex's literal-`?` escape `\?`
  // before it reaches whereRaw, so it must show up escaped in the compiled SQL.
  it('escapes a jsonb key-exists `?` operator in the base filter for list and count queries', async () => {
    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      conditions: [{ column: 'color', operator: '=', value: 'white' }],
      baseFilter: "metadata ? 'published'",
    });

    expect(dataQuery.sql).toContain("where (metadata \\? 'published') and");
    expect(dataQuery.sql).not.toContain("(metadata ? 'published')");
    expect(dataQuery.bindings).toEqual(['white', 20]);
    expect(countQuery.sql).toContain("where (metadata \\? 'published') and");
    expect(countQuery.bindings).toEqual(['white', DEFAULT_COUNT_LIMIT, 1]);
  });

  it('escapes a jsonb key-exists `?` operator in the base filter for queryById', async () => {
    const query = await runQueryById({
      baseFilter: "metadata ?| array['published', 'featured']",
    });

    expect(query.sql).toBe(
      'select * from "public"."Car" where id = ? and (metadata \\?| array[\'published\', \'featured\']) limit ?',
    );
    expect(query.bindings).toEqual(['123', 1]);
  });
});

// #36834: knex rewrites every unescaped `?` in a raw fragment as a binding, so a
// `?` inside a merchant-mapped column name (`"In Stock?"`) must be escaped
// everywhere a config-derived column or alias enters raw SQL, not just in
// `baseFilter` / relation `filter` (#28097).
describe('PostgresAdapter `?` in a mapped column name (#36834)', () => {
  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  /** What the pg client sends: the escaped SQL after knex's positional rewrite. */
  function wireSql(sql: string, bindings?: readonly unknown[]): { sql: string; count: number } {
    const db = realKnex({ client: 'pg' });
    const compiled = db.raw(sql, bindings as never).toSQL();
    return {
      sql: (db.client as unknown as { positionBindings: (s: string) => string }).positionBindings(
        compiled.sql,
      ),
      count: compiled.bindings.length,
    };
  }

  it('escapes the column in the select list, conditions, search, and sort of a list query', async () => {
    const { countQuery, dataQuery } = await runListQuery({
      count: 1,
      selectColumns: ['id', '"In Stock?"'],
      conditions: [
        { column: '"In Stock?"', operator: '=', value: 'yes' },
        { column: '"Main?"', operator: 'IN', value: ['a'] as never },
        { column: '"Has Power?"', operator: '>=', value: 3 },
        { column: '"Title?"', operator: 'ILIKE', value: 'x' },
      ],
      sort: { column: '"In Stock?"', direction: 'asc', tiebreaker: '"Id?"' },
    });

    expect(dataQuery.sql).toContain('select id, "In Stock\\?" from');
    const inStock = textMatch(trimmed('"In Stock\\?"::text COLLATE "default"'), 'yes');
    expect(dataQuery.sql).toContain(inStock);
    expect(dataQuery.sql).toContain(foldedStatusPredicate('"Main\\?"', 'IN', '?'));
    expect(dataQuery.sql).toContain('"Has Power\\?" >= ?');
    expect(dataQuery.sql).toContain('("Title\\?")::text COLLATE "default" ILIKE ?');
    expect(dataQuery.sql).not.toContain('pg_typeof("Has Power\\?")');
    expect(dataQuery.sql).toContain('order by "In Stock\\?" ASC NULLS LAST, "Id\\?" DESC');
    expect(dataQuery.bindings).toEqual(['yes', 'a', 3, '%x%', 20]);
    expect(countQuery.sql).toContain(inStock);
    // Every remaining unescaped `?` is a real binding.
    const unescaped = (sql: string) => (sql.match(/(?<!\\)\?/g) ?? []).length;
    expect(unescaped(dataQuery.sql)).toBe(dataQuery.bindings.length);
  });

  it('escapes the id column and select list of queryById', async () => {
    const { db, captured } = createRecordingKnex({ dataRows: [], count: 0 });
    knexMock.mockReturnValueOnce(db as unknown as ReturnType<typeof knexMock>);
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    captured.length = 0;

    await adapter.queryById('Car', '"Id?"', '7', undefined, ['"In Stock?"']);

    expect(captured[0]?.sql).toBe(
      'select "In Stock\\?" from "public"."Car" where "Id\\?" = ? limit ?',
    );
    expect(captured[0]?.bindings).toEqual(['7', 1]);
  });

  it('escapes relation fields, aliases, and keys so the binding count matches', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [] });

    await adapter.queryRelation({
      table: 'photos',
      foreignKey: '"Car?"',
      parentIds: [1, 2],
      fields: { 'Main?': '"Main?"' },
    });

    const [sql, bindings] = rawMock.mock.calls[0] as [string, number[]];
    expect(sql).toContain('"Main\\?" as "Main\\?"');
    expect(sql).toContain('"Car\\?" as "__fk"');
    expect(sql).toContain('("Main\\?")::text ASC NULLS LAST');
    const wire = wireSql(sql, bindings);
    expect(wire.count).toBe(2);
    expect(wire.sql).toContain('"Main?" as "Main?"');
    expect(wire.sql).toContain('WHERE "Car?" IN ($1, $2)');
  });

  it('escapes relation columns on the zero-parent probe branch', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.queryRelation({
      table: 'photos',
      foreignKey: 'car_id',
      parentIds: [],
      fields: { 'Main?': '"Main?"' },
    });

    const [sql] = rawMock.mock.calls[0] as [string];
    expect(wireSql(sql).sql).toContain('"Main?" as "Main?"');
    expect(wireSql(sql).count).toBe(0);
  });

  it('escapes searchable, string-filter, and range columns in the startup probe', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({
      table: 'cars',
      columns: ['"Notes?"'],
      filterColumns: ['"In Stock?"'],
      rangeColumns: ['"Power?"'],
      probeTerm: 'probe',
    });

    const [sql, bindings] = rawMock.mock.calls[0] as [string, string[]];
    const wire = wireSql(sql, bindings);
    expect(wire.count).toBe(2);
    expect(wire.sql).toContain('("Notes?")::text COLLATE "default", ');
    expect(wire.sql).toContain('"In Stock?"::text COLLATE "default", ');
    expect(wire.sql).toContain('$1::text');
    expect(wire.sql).toContain('$2::text');
    expect(wire.sql).toContain('btrim("Power?"::text COLLATE "default", ');
  });

  it('escapes the column in the distinct-value scan', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValueOnce({ rows: [] });

    await adapter.distinctValues({
      table: 'cars',
      column: '"Status?"',
      limit: 50,
      scanLimit: 5000,
      orderBy: { column: '"Updated?"', direction: 'desc' },
    });

    const [sql, bindings] = rawMock.mock.calls[0] as [string, number[]];
    const wire = wireSql(sql, bindings);
    expect(wire.count).toBe(2);
    expect(wire.sql).toContain('SELECT "Status?" AS "value"');
    expect(wire.sql).toContain('ORDER BY "Updated?" DESC');
  });

  it('keeps a flattened-relation search expression and its filter escaped exactly once', async () => {
    const config: InventoryResourceConfig = {
      table: 'cars',
      idColumn: 'id',
      fields: { title: 'title' },
      searchableColumns: ['title'],
      relations: {
        features: {
          table: 'features',
          foreignKey: '"Car?"',
          referenceKey: 'id',
          fields: { 'Name?': '"Name?"' },
          flatten: 'Name?',
          filter: "metadata ? 'published'",
        },
      },
    } as never;
    const { dataQuery } = await runListQuery({
      count: 0,
      conditions: buildQuery({ search: 'abs' }, config).conditions,
    });

    expect(dataQuery.sql).toContain('"Name\\?"::text AS value');
    expect(dataQuery.sql).toContain("metadata \\? 'published'");
    expect(dataQuery.sql).not.toContain('\\\\?');
  });

  // #42543: a role with column-level SELECT grants cannot read `SELECT *`.
  it('searches a filtered relation through a projection of only the columns it needs', async () => {
    const config: InventoryResourceConfig = {
      table: 'cars',
      idColumn: 'id',
      fields: { title: 'title' },
      searchableColumns: ['title'],
      relations: {
        features: {
          table: 'features',
          foreignKey: 'product_id',
          referenceKey: 'id',
          fields: { label: 'label' },
          flatten: 'label',
          filter: 'features.enabled = TRUE',
        },
      },
    } as never;
    const { dataQuery } = await runListQuery({
      count: 0,
      conditions: buildQuery({ search: 'battery' }, config).conditions,
    });

    expect(dataQuery.sql).toContain(
      '(SELECT product_id, label FROM "public"."features" WHERE (features.enabled = TRUE))',
    );
    expect(dataQuery.sql).not.toMatch(/select \*/i);
  });
});

// #40410: Knex's table builder reads ` as ` as an alias and a dot as a
// qualifier, so the configured table `retail as products` was served from
// `retail`. Every adapter path must name exactly the configured schema and table.
describe.each([
  ['public', 'retail as products'],
  ['public', 'Retail AS Products'],
  ['public', 'retail.products'],
  ['public', ' retail '],
  ['public', 'price?list'],
  ['public', 'a"b'],
  ['shop.eu', 'cars'],
  ['shop as archive', 'cars'],
  ['why?', 'cars as c'],
])('PostgresAdapter reads schema %j, table %j as exact identifiers', (schema, table) => {
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const reference = `${quoted(schema)}.${quoted(table)}`;

  beforeEach(() => {
    knexMock.mockClear();
    rawMock.mockClear();
  });

  /** What the pg client sends: the escaped SQL after knex's positional rewrite. */
  function wireSql(sql: string): string {
    const client = realKnex({ client: 'pg' }).client as unknown as {
      positionBindings: (s: string) => string;
    };
    return client.positionBindings(sql);
  }

  it('in the list, count, and detail queries', async () => {
    const { countQuery, dataQuery } = await runListQuery({ count: 1, schema, table });
    const detail = await runQueryById({ schema, table });

    for (const query of [dataQuery, countQuery, detail]) {
      expect(wireSql(query.sql)).toContain(`from ${reference} where`);
      expect(wireSql(query.sql).match(/\$\d+/g)).toHaveLength(query.bindings.length);
    }
  });

  it('on both sides of a flattened relation search', async () => {
    const { conditions } = buildQuery(
      { search: 'sunroof' },
      {
        schema,
        table,
        idColumn: 'id',
        fields: {},
        relations: {
          features: {
            table: `${table} features`,
            foreignKey: 'listing_id',
            referenceKey: 'id',
            fields: { name: 'name' },
            flatten: 'name',
          },
        },
      },
    );
    const { dataQuery } = await runListQuery({ count: 1, schema, table, conditions });
    const sql = wireSql(dataQuery.sql);

    expect(sql).toContain(`from ${reference} where`);
    expect(sql).toContain(`FROM ${quoted(schema)}.${quoted(`${table} features`)} AS`);
    expect(sql).toContain(`= ${reference}.id`);
  });

  it('in the relation, search probe, and status diagnostic queries', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();
    rawMock.mockResolvedValue({ rows: [] });
    const relation = { schema, table, foreignKey: 'listing_id', fields: { url: 'url' } };

    await adapter.queryRelation({ ...relation, parentIds: [] });
    await adapter.queryRelation({ ...relation, parentIds: [1] });
    await adapter.probeSearchableColumns({ schema, table, columns: ['title'], probeTerm: 'x' });
    await adapter.distinctValues({ schema, table, column: 'status', limit: 5, scanLimit: 50 });

    const calls = rawMock.mock.calls as Array<[string, unknown[]?]>;
    expect(calls).toHaveLength(4);
    for (const [sql, bindings] of calls) {
      const wire = wireSql(sql);
      expect(wire).toContain(`FROM ${reference}`);
      expect(wire.match(/\$\d+/g) ?? []).toHaveLength(bindings?.length ?? 0);
    }
  });
});

describe('PostgresAdapter join tables (#44472)', () => {
  beforeEach(() => {
    rawMock.mockClear();
  });

  const through = { table: 'media', column: '"media_id"', key: '"id"' };

  it('reads photos through the join table in position order, then by URL', async () => {
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.queryRelation({
      schema: 'shop',
      table: 'product_media',
      foreignKey: '"product_id"',
      parentIds: [],
      fields: { url: '"url?"' },
      through,
      filter: 'hidden IS NOT TRUE',
      orderBy: { column: '"position"', direction: 'asc' },
    });

    expect(rawMock).toHaveBeenCalledWith(
      'SELECT "url\\?" as "url", "product_id" as "__fk" FROM ' +
        '(SELECT "__kasbly_join"."product_id" AS "product_id", "__kasbly_join"."position" AS "position", ' +
        '"__kasbly_far"."url\\?" AS "url\\?" FROM (SELECT "product_id", "position", "media_id" FROM ' +
        '"shop"."product_media" WHERE (hidden IS NOT TRUE)) AS "__kasbly_join" JOIN "shop"."media" AS ' +
        '"__kasbly_far" ON "__kasbly_far"."id" = "__kasbly_join"."media_id") AS "__kasbly_through" ' +
        'WHERE FALSE ORDER BY "position" ASC NULLS LAST, ("url\\?")::text ASC NULLS LAST',
    );
  });

  it('matches a list filter against any of its values, escaping LIKE wildcards', async () => {
    const whereRaw = vi.fn();
    const builder: Record<string, unknown> = {
      select: vi.fn(() => builder),
      whereRaw: vi.fn((sql: string, bindings?: unknown[]) => {
        whereRaw(sql, bindings);
        return builder;
      }),
      orderByRaw: vi.fn(() => builder),
      limit: vi.fn(() => builder),
      offset: vi.fn(() => builder),
      transacting: vi.fn().mockResolvedValue([]),
    };
    knexMock.mockReturnValueOnce({
      raw: rawMock,
      on: onMock,
      from: vi.fn(() => builder),
      transaction: transactionMock,
    } as never);
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();

    await adapter.query(
      'products',
      [{ column: 'SELECT name AS value FROM tags', operator: 'ANY ILIKE', value: '50%' }],
      { page: 1, pageSize: 10, skipCount: true },
      { column: 'id', direction: 'desc' },
    );

    expect(whereRaw).toHaveBeenCalledWith(
      `EXISTS (SELECT 1 FROM (SELECT name AS value FROM tags) AS "__kasbly_any" WHERE ${textMatch(trimmed('"__kasbly_any".value::text COLLATE "default"'), '50%')})`,
      ['50\\%'],
    );
  });
});

describe('PostgresAdapter Arabic spelling folding (#44693)', () => {
  const search = (term: string) =>
    runListQuery({
      count: 1,
      conditions: [{ column: 'title', operator: 'ILIKE', value: term, _group: term }],
      baseFilter: 'published = true',
    });

  const MARKS =
    "'[\u0640\u064B\u064C\u064D\u064E\u064F\u0650\u0651\u0652\u0653\u0654\u0655\u0670]'";

  it('folds alef forms, taa marbuta and vowel marks on the column and the term alike', async () => {
    const { dataQuery, countQuery } = await search('\u0633\u0627\u0639\u0647'); // ساعه

    const fold = (input: string) =>
      `replace(replace(replace(replace(replace(regexp_replace(${input}, ${MARKS}, '', 'g'), ` +
      `'أ', 'ا'), 'إ', 'ا'), 'آ', 'ا'), '\u0671', 'ا'), 'ة', 'ه')`;
    const expected = `${fold('(title)::text COLLATE "default"')} ILIKE (SELECT ${fold('?::text')}) ESCAPE '\\'`;
    expect(readableFold(dataQuery.sql)).toContain(expected);
    expect(readableFold(countQuery.sql)).toContain(expected);
    expect(dataQuery.bindings[0]).toBe('%ساعه%');
  });

  it('folds alef maqsura, and Arabic and Persian forms of only the digits searched', async () => {
    const { dataQuery } = await search('\u064A15'); // ي15

    const fold = (input: string) =>
      `replace(replace(replace(replace(replace(regexp_replace(${input}, ${MARKS}, '', 'g'), ` +
      `'ى', 'ي'), '\u0661', '1'), '\u06F1', '1'), '\u0665', '5'), '\u06F5', '5')`;
    // The Latin-digit term holds one Arabic letter, so marks are folded too.
    expect(readableFold(dataQuery.sql)).toContain(
      `${fold('(title)::text COLLATE "default"')} ILIKE (SELECT ${fold('?::text')})`,
    );
  });

  it.each(['sonata', '\u0640'])('compares %j as typed, with plain ILIKE', async (term) => {
    const { dataQuery } = await search(term);

    expect(dataQuery.sql).toContain(`(title)::text COLLATE "default" ILIKE ? ESCAPE '\\'`);
    expect(dataQuery.sql).not.toContain('replace(');
  });

  // A literal Arabic constant, or `chr()` of its code point, raises on a
  // database whose encoding cannot hold it.
  it('writes no Arabic text into the SQL and guards every constant by encoding', async () => {
    const { dataQuery } = await search('\u0623\u0628\u064A\u0629\u0661\u0665');

    expect(dataQuery.sql).not.toMatch(/[\u0600-\u06FF]|chr\(/);
    expect(readableFold(dataQuery.sql)).not.toContain('convert_from');
    expect(dataQuery.sql).toContain(`getdatabaseencoding() IN ('UTF8', 'WIN1256', 'ISO_8859_6')`);
  });

  it('folds a string filter like a search term', async () => {
    const value = '\u0627\u062D\u0645\u0631'; // احمر
    const { dataQuery } = await runListQuery({
      count: 1,
      conditions: [{ column: 'color', operator: '=', value }],
    });

    expect(dataQuery.sql).toContain(textMatch(trimmed('color::text COLLATE "default"'), value));
    expect(dataQuery.sql).toContain('replace(');
    expect(dataQuery.bindings[0]).toBe(value);
  });

  it('probes the same expression a search using every fold runs', async () => {
    const { dataQuery } = await search('\u0627\u0647\u064A0123456789');
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();
    rawMock.mockClear();

    await adapter.probeSearchableColumns({ table: 'cars', columns: ['title'], probeTerm: 'x' });

    const probeSql = String(rawMock.mock.calls[0]?.[0]);
    const probed = probeSql.slice(probeSql.indexOf('AND (') + 'AND ('.length, -1);
    expect(dataQuery.sql).toContain(probed);
  });
});

describe('PostgresAdapter collations and Turkish casing (#45334, #45335)', () => {
  const conditions: QueryCondition[] = [
    { column: 'title', operator: 'ILIKE', value: 'kia', _group: 'kia' },
    { column: 'make', operator: '=', value: 'Kia' },
    { column: 'SELECT name AS value FROM tags', operator: 'ANY ILIKE', value: 'gps' },
  ];
  const texts = [
    '(title)::text COLLATE "default"',
    trimmed('make::text COLLATE "default"'),
    trimmed('"__kasbly_any".value::text COLLATE "default"'),
  ];
  const dotlessFold = (input: string) =>
    `replace(replace(${input}, 'I', 'i'), chr(CASE getdatabaseencoding() WHEN 'UTF8' THEN 305 ` +
    `WHEN 'LATIN5' THEN 253 WHEN 'WIN1254' THEN 253 ELSE 73 END), 'i')`;

  it('folds I and dotless i in search and filters on a Turkish database', async () => {
    const { dataQuery, countQuery } = await runListQuery({ count: 1, conditions, turkic: true });

    for (const text of texts) {
      const expected = `${dotlessFold(text)} ILIKE (SELECT ${dotlessFold('?::text')})`;
      expect(dataQuery.sql).toContain(expected);
      expect(countQuery.sql).toContain(expected);
    }
  });

  // A folded column cannot use the merchant's index, so only Turkish ones pay.
  it('compares the bare text elsewhere, under the database collation', async () => {
    const { dataQuery } = await runListQuery({ count: 1, conditions });

    for (const text of texts) expect(dataQuery.sql).toContain(`${text} ILIKE ?`);
    expect(dataQuery.sql).not.toContain('replace(');
  });

  it('asks for the database casing only when a query matches text', async () => {
    const numeric = await runListQuery({
      count: 1,
      conditions: [{ column: 'year', operator: '=', value: 2024 }],
    });
    const text = await runListQuery({ count: 1, conditions });

    expect(numeric.allQueries.map((query) => query.sql)).not.toContain(CASING_PROBE_SQL);
    expect(text.allQueries.filter((query) => query.sql === CASING_PROBE_SQL)).toHaveLength(1);
  });

  it('reads text under the database collation before a regular expression', () => {
    for (const sql of [safeNumericRangeExpression('price'), isoTextInstantExpression('price')]) {
      expect(sql).toContain('btrim(price::text COLLATE "default"');
      expect(sql).not.toMatch(/price::text(?! COLLATE)/);
    }
  });
});

describe('PostgresAdapter array columns (#45124)', () => {
  const parse = (oid: number, value: string): unknown =>
    pg.types.getTypeParser(oid as Parameters<typeof pg.types.getTypeParser>[0], 'text')(value);

  it.each(['Asia/Riyadh', 'America/New_York', 'UTC'])(
    'reads date[] and timestamp[] entries as UTC under TZ=%s',
    (timeZone) => {
      const previous = process.env.TZ;
      process.env.TZ = timeZone;
      try {
        expect(JSON.stringify(parse(1182, '{2027-01-05,NULL,2027-01-12}'))).toBe(
          '["2027-01-05",null,"2027-01-12"]',
        );
        expect(JSON.stringify(parse(1115, '{{"2027-01-05 18:00:00"}}'))).toBe(
          '[["2027-01-05T18:00:00.000Z"]]',
        );
      } finally {
        if (previous === undefined) delete process.env.TZ;
        else process.env.TZ = previous;
      }
    },
  );

  it('reads enum and citext arrays as lists, including types created after start', async () => {
    rawMock.mockReset().mockResolvedValue({ rows: [{ oid: 90_001 }] });
    const adapter = new PostgresAdapter(createDatabaseConfig());
    await adapter.connect();

    expect(parse(90_001, '{GPS,"SUN ROOF","{A}",NULL}')).toEqual(['GPS', 'SUN ROOF', '{A}', null]);
    expect(String(rawMock.mock.calls[0]?.[0])).toContain("typcategory IN ('E', 'S')");

    rawMock.mockResolvedValue({ rows: [{ oid: 90_002 }] });
    await expect(adapter.healthCheck()).resolves.toBe(true);

    expect(parse(90_002, '{}')).toEqual([]);
    rawMock.mockReset();
  });
});
