import { beforeEach, describe, expect, it, vi } from 'vitest';

const { knexMock, localSettingMock, transactionConfigMock } = vi.hoisted(() => ({
  knexMock: vi.fn(),
  localSettingMock: vi.fn(),
  transactionConfigMock: vi.fn(),
}));

// Each pool gets a transaction whose reads go to that pool's `raw` mock;
// `SET LOCAL` statements are recorded apart.
vi.mock('knex', () => ({
  default: (options: unknown) => {
    const db = knexMock(options) as { raw: (...args: unknown[]) => unknown };
    return {
      ...db,
      transaction: async (run: (trx: unknown) => unknown, config: unknown) => {
        transactionConfigMock(config);
        return run({
          raw: (...args: unknown[]) =>
            String(args[0]).startsWith('SET LOCAL') ? localSettingMock(...args) : db.raw(...args),
        });
      },
    };
  },
}));

import {
  compareSetupTablesByRowCount,
  createDatabaseConnectionOptions,
  formatSetupTableChoice,
  introspectDatabase,
  isTlsRequiredError,
  resolveIntrospectedRowCount,
  SETUP_STATEMENT_TIMEOUT_MS,
  type DbConnectOptions,
  type IntrospectedTable,
} from '../introspect.js';

const connection: DbConnectOptions = {
  type: 'postgres',
  host: 'database.example.com',
  port: 5432,
  database: 'inventory',
  user: 'connector',
  password: 'secret',
  ssl: false,
};

describe('createDatabaseConnectionOptions', () => {
  it('matches the connector TLS configuration including a private CA', () => {
    expect(
      createDatabaseConnectionOptions({
        ...connection,
        ssl: true,
        sslCa: 'private-ca',
        sslRejectUnauthorized: false,
      }),
    ).toMatchObject({
      host: connection.host,
      ssl: { ca: 'private-ca', rejectUnauthorized: false },
    });
  });
});

describe('isTlsRequiredError', () => {
  it.each([
    'no pg_hba.conf entry for host "10.0.0.1", user "connector", database "inventory", no encryption',
    'connection is insecure (try using sslmode=require)',
  ])('recognizes a PostgreSQL TLS requirement: %s', (message) => {
    expect(isTlsRequiredError(new Error(message))).toBe(true);
  });
});

describe('resolveIntrospectedRowCount', () => {
  it('keeps an analyzed empty table at 0 and treats -1 as unknown', () => {
    expect(resolveIntrospectedRowCount('table', { estimate: '0' })).toBe(0);
    expect(resolveIntrospectedRowCount('table', { estimate: '-1' })).toBeNull();
    expect(resolveIntrospectedRowCount('table', undefined)).toBeNull();
    expect(resolveIntrospectedRowCount('materialized view', { estimate: '12000' })).toBe(12000);
    expect(resolveIntrospectedRowCount('materialized view', { estimate: '-1' })).toBeNull();
  });

  it('ignores reltuples on a view', () => {
    expect(resolveIntrospectedRowCount('view', { estimate: '0' })).toBeNull();
    expect(resolveIntrospectedRowCount('view', { estimate: '12' })).toBeNull();
    expect(resolveIntrospectedRowCount('view', { estimate: '-1' })).toBeNull();
  });

  it('sums known partition leaves and does not turn an unknown leaf into 0', () => {
    expect(
      resolveIntrospectedRowCount('table', {
        estimate: '0',
        partitioned: true,
        child_count: 2,
        child_unknown: false,
        child_estimate: '15000',
      }),
    ).toBe(15000);
    expect(
      resolveIntrospectedRowCount('table', {
        estimate: '0',
        partitioned: true,
        child_count: 2,
        child_unknown: false,
        child_estimate: '0',
      }),
    ).toBe(0);
    expect(
      resolveIntrospectedRowCount('table', {
        estimate: '0',
        partitioned: true,
        child_count: 2,
        child_unknown: true,
        child_estimate: '10',
      }),
    ).toBeNull();
    expect(
      resolveIntrospectedRowCount('table', {
        estimate: '-1',
        partitioned: true,
        child_count: 0,
        child_unknown: false,
        child_estimate: '0',
      }),
    ).toBeNull();
    expect(
      resolveIntrospectedRowCount('table', {
        estimate: '8000',
        partitioned: true,
        child_count: 1,
        child_unknown: true,
        child_estimate: '0',
      }),
    ).toBe(8000);
  });
});

describe('setup table choice order', () => {
  function table(
    name: string,
    kind: IntrospectedTable['kind'],
    rowCount: number | null,
  ): IntrospectedTable {
    return { name, kind, rowCount, columns: [] };
  }

  it('labels unknown counts and sorts them above a known small table', () => {
    const lookup = table('lookup', 'table', 3);
    const products = table('products', 'table', null);
    const empty = table('empty_bins', 'table', 0);
    const photos = table('product_photos', 'view', null);
    const catalog = table('catalog', 'table', 50);

    expect(formatSetupTableChoice(products)).toBe('products (table, row count unavailable)');
    expect(formatSetupTableChoice(photos)).toBe('product_photos (view, row count unavailable)');
    expect(formatSetupTableChoice(empty)).toBe('empty_bins (table, 0 rows)');
    expect(formatSetupTableChoice(lookup)).toBe('lookup (table, 3 rows)');
    expect(
      [lookup, empty, photos, catalog, products]
        .sort(compareSetupTablesByRowCount)
        .map((entry) => entry.name),
    ).toEqual(['product_photos', 'products', 'catalog', 'lookup', 'empty_bins']);
  });
});

describe('introspectDatabase', () => {
  beforeEach(() => {
    knexMock.mockReset();
    localSettingMock.mockReset();
  });

  it.each(['table', 'view', 'materialized view'] as const)(
    'identifies scalar enums separately from extension types in a %s',
    async (kind) => {
      const db = {
        raw: vi
          .fn()
          .mockResolvedValueOnce(undefined)
          .mockResolvedValueOnce({ rows: [{ name: 'products', kind }] })
          .mockResolvedValueOnce({
            rows: [
              {
                column_name: 'currency',
                data_type: 'USER-DEFINED',
                udt_name: 'Currency',
                is_enum: true,
                is_nullable: 'NO',
              },
              {
                column_name: 'category',
                data_type: 'USER-DEFINED',
                udt_name: 'ProductCategory',
                is_enum: true,
                is_nullable: 'YES',
              },
              {
                column_name: 'location',
                data_type: 'USER-DEFINED',
                udt_name: 'geometry',
                is_enum: false,
                is_nullable: 'YES',
              },
            ],
          })
          .mockResolvedValueOnce({ rows: [] })
          .mockResolvedValueOnce({ rows: [{ estimate: 2 }] })
          .mockResolvedValueOnce({ rows: [] }),
      };
      knexMock.mockReturnValueOnce(db);
      const { result } = await introspectDatabase({ ...connection, schema: 'catalog' });
      expect(result.tables[0]?.columns).toEqual([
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
          nullable: true,
          isPrimaryKey: false,
        },
        {
          name: 'location',
          type: 'USER-DEFINED',
          udtName: 'geometry',
          nullable: true,
          isPrimaryKey: false,
        },
      ]);
      const columnSql = db.raw.mock.calls[2]![0] as string;
      expect(columnSql).toContain("t.typtype = 'e'");
      if (kind !== 'materialized view') {
        // Type names can collide across schemas; resolve the column's actual UDT.
        expect(columnSql).toContain('t.typname = columns.udt_name');
        expect(columnSql).toContain('n.nspname = columns.udt_schema');
      }
    },
  );

  it('retries a rejected plaintext probe with verified TLS', async () => {
    const plaintextDb = {
      raw: vi
        .fn()
        .mockRejectedValue(new Error('connection is insecure (try using sslmode=require)')),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    const tlsDb = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    knexMock.mockReturnValueOnce(plaintextDb).mockReturnValueOnce(tlsDb);

    const result = await introspectDatabase(connection);

    expect(plaintextDb.destroy).toHaveBeenCalledOnce();
    expect(knexMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        connection: expect.objectContaining({ ssl: { rejectUnauthorized: true } }),
      }),
    );
    expect(result.retriedWithTls).toBe(true);
  });

  it('reads inside read-only transactions and sends no session-level SET (#44689)', async () => {
    const rawMock = vi.fn().mockResolvedValue({ rows: [] });
    knexMock.mockReturnValueOnce({ raw: rawMock });
    transactionConfigMock.mockClear();

    await introspectDatabase({ ...connection, schema: 'shop "west"' });

    const knexOptions = knexMock.mock.calls[0]![0] as Record<string, unknown>;
    expect(knexOptions).not.toHaveProperty('pool');
    expect(knexOptions).not.toHaveProperty('searchPath');
    expect(rawMock).toHaveBeenCalledTimes(3);
    expect(transactionConfigMock.mock.calls).toEqual(Array(3).fill([{ readOnly: true }]));
    expect(localSettingMock.mock.calls).toEqual(
      Array(3)
        .fill([
          [`SET LOCAL statement_timeout = ${SETUP_STATEMENT_TIMEOUT_MS}`],
          ['SET LOCAL search_path TO "shop ""west"""'],
        ])
        .flat(),
    );
  });

  it('introspects tables, keys, and relations in the selected schema', async () => {
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [{ name: 'products', kind: 'table' }] })
        .mockResolvedValueOnce({
          rows: [
            { column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { column_name: 'title', data_type: 'text', udt_name: 'text', is_nullable: 'NO' },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ column_name: 'id' }] })
        .mockResolvedValueOnce({ rows: [{ estimate: '12' }] })
        .mockResolvedValueOnce({
          rows: [
            {
              constraint_name: 'images_product_id_fkey',
              from_table: 'images',
              from_column: 'product_id',
              to_table: 'products',
              to_column: 'id',
            },
          ],
        }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    knexMock.mockReturnValueOnce(db);

    const result = await introspectDatabase({ ...connection, schema: 'catalog' });

    expect(localSettingMock).toHaveBeenCalledWith('SET LOCAL search_path TO "catalog"');
    expect(db.raw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('FROM information_schema.tables'),
      ['catalog', 'catalog'],
    );
    expect(db.raw).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('WHERE table_name = ? AND table_schema = ?'),
      ['products', 'catalog'],
    );
    const pkSql = db.raw.mock.calls[3]![0] as string;
    expect(pkSql).toContain('FROM pg_constraint c');
    expect(pkSql).toContain("c.contype = 'p'");
    expect(pkSql).toContain('unnest(c.conkey) WITH ORDINALITY');
    expect(pkSql).toContain('a.attrelid = c.conrelid AND a.attnum = key.attnum');
    expect(pkSql).toContain('cl.relname = ?');
    expect(pkSql).toContain('n.nspname = ?');
    expect(pkSql).not.toContain('information_schema.table_constraints');
    expect(db.raw).toHaveBeenNthCalledWith(4, pkSql, ['products', 'catalog']);
    const estimateSql = db.raw.mock.calls[4]![0] as string;
    expect(estimateSql).toContain('c.reltuples::bigint AS estimate');
    expect(estimateSql).toContain('pg_inherits');
    expect(estimateSql).toContain('partition_tree');
    expect(estimateSql).toContain("relkind <> 'p'");
    expect(estimateSql).not.toMatch(/count\s*\(\s*\*\s*\)\s+from/i);
    expect(db.raw).toHaveBeenNthCalledWith(6, expect.stringContaining('FROM pg_constraint c'), [
      'catalog',
    ]);
    expect(db.raw.mock.calls[5]![0]).toContain('AND fcl.relnamespace = cl.relnamespace');
    expect(result.result).toEqual({
      tables: [
        {
          name: 'products',
          kind: 'table',
          rowCount: 12,
          columns: [
            { name: 'id', type: 'uuid', udtName: 'uuid', nullable: false, isPrimaryKey: true },
            { name: 'title', type: 'text', udtName: 'text', nullable: false, isPrimaryKey: false },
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
      ],
    });
  });

  it('binds a hyphenated schema name as a single identifier', async () => {
    const schema = 'shop-west';
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [{ name: 'products', kind: 'table' }] })
        .mockResolvedValueOnce({
          rows: [
            { column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { column_name: 'title', data_type: 'text', udt_name: 'text', is_nullable: 'NO' },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ column_name: 'id' }] })
        .mockResolvedValueOnce({ rows: [{ estimate: '3' }] })
        .mockResolvedValueOnce({ rows: [] }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    knexMock.mockReturnValueOnce(db);

    const { result } = await introspectDatabase({ ...connection, schema });

    expect(localSettingMock).toHaveBeenCalledWith(`SET LOCAL search_path TO "${schema}"`);
    expect(db.raw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('FROM information_schema.tables'),
      [schema, schema],
    );
    expect(db.raw).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('WHERE table_name = ? AND table_schema = ?'),
      ['products', schema],
    );
    expect(result.tables.map((table) => table.name)).toEqual(['products']);
  });

  it('returns a view when it is the schema’s only inventory object', async () => {
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [{ name: 'published_products', kind: 'view' }] })
        .mockResolvedValueOnce({
          rows: [
            { column_name: 'id', data_type: 'uuid', is_nullable: 'NO' },
            { column_name: 'title', data_type: 'text', is_nullable: 'NO' },
          ],
        })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ estimate: '12' }] })
        .mockResolvedValueOnce({ rows: [] }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    knexMock.mockReturnValueOnce(db);

    const result = await introspectDatabase({ ...connection, schema: 'catalog' });

    expect(db.raw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("table_type IN ('BASE TABLE', 'VIEW', 'FOREIGN')"),
      ['catalog', 'catalog'],
    );
    expect(db.raw).toHaveBeenNthCalledWith(2, expect.stringContaining("c.relkind = 'm'"), [
      'catalog',
      'catalog',
    ]);
    expect(result.result).toEqual({
      tables: [
        {
          name: 'published_products',
          kind: 'view',
          rowCount: null,
          columns: [
            { name: 'id', type: 'uuid', nullable: false, isPrimaryKey: false },
            { name: 'title', type: 'text', nullable: false, isPrimaryKey: false },
          ],
        },
      ],
      foreignKeys: [],
    });
  });

  it('returns a foreign table when it is the schema’s only inventory object', async () => {
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [{ name: 'products', kind: 'table' }] })
        .mockResolvedValueOnce({
          rows: [
            { column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { column_name: 'title', data_type: 'text', udt_name: 'text', is_nullable: 'NO' },
            { column_name: 'price', data_type: 'numeric', udt_name: 'numeric', is_nullable: 'NO' },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ column_name: 'id' }] })
        .mockResolvedValueOnce({ rows: [{ estimate: '2' }] })
        .mockResolvedValueOnce({ rows: [] }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    knexMock.mockReturnValueOnce(db);

    const result = await introspectDatabase({ ...connection, schema: 'bridge' });

    expect(db.raw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("table_type IN ('BASE TABLE', 'VIEW', 'FOREIGN')"),
      ['bridge', 'bridge'],
    );
    expect(db.raw).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("WHEN 'FOREIGN' THEN 'table'"),
      ['bridge', 'bridge'],
    );
    expect(db.raw).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('WHERE table_name = ? AND table_schema = ?'),
      ['products', 'bridge'],
    );
    expect(result.result).toEqual({
      tables: [
        {
          name: 'products',
          kind: 'table',
          rowCount: 2,
          columns: [
            { name: 'id', type: 'uuid', udtName: 'uuid', nullable: false, isPrimaryKey: true },
            { name: 'title', type: 'text', udtName: 'text', nullable: false, isPrimaryKey: false },
            {
              name: 'price',
              type: 'numeric',
              udtName: 'numeric',
              nullable: false,
              isPrimaryKey: false,
            },
          ],
        },
      ],
      foreignKeys: [],
    });
  });

  it('reads materialized-view columns and a unique index from PostgreSQL catalogs', async () => {
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [{ name: 'inventory', kind: 'materialized view' }] })
        .mockResolvedValueOnce({
          rows: [
            { column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' },
            { column_name: 'title', data_type: 'text', udt_name: 'text', is_nullable: 'NO' },
            {
              column_name: 'price',
              data_type: 'numeric',
              udt_name: 'numeric',
              is_nullable: 'NO',
            },
            {
              column_name: 'currency',
              data_type: 'character varying',
              udt_name: 'varchar',
              is_nullable: 'YES',
            },
          ],
        })
        .mockResolvedValueOnce({ rows: [{ column_name: 'id' }] })
        .mockResolvedValueOnce({ rows: [{ estimate: '12000' }] })
        .mockResolvedValueOnce({ rows: [] }),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    knexMock.mockReturnValueOnce(db);

    const result = await introspectDatabase({ ...connection, schema: 'catalog' });

    expect(db.raw).toHaveBeenNthCalledWith(3, expect.stringContaining('FROM pg_attribute a'), [
      'inventory',
      'catalog',
    ]);
    // The matview branch must read types with a NULL typmod, matching the
    // bare vocabulary `information_schema.columns.data_type` uses for tables
    // and ordinary views (e.g. `character varying`, not `character varying(255)`).
    // Passing the real `a.atttypmod` here is the regression from #28745: every
    // downstream exact-match type predicate (isTextColumn, NUMERIC_TYPES,
    // isAttributeEligibleColumn, isCompatibleFieldColumn) misses a modified type.
    expect(db.raw).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('pg_catalog.format_type(a.atttypid, NULL)'),
      ['inventory', 'catalog'],
    );
    expect(db.raw).not.toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('pg_catalog.format_type(a.atttypid, a.atttypmod)'),
      ['inventory', 'catalog'],
    );
    // `format_type` names arrays `text[]`, but the array checks in suggest.ts
    // expect `ARRAY`, as `information_schema` reports it for tables (#44053).
    expect(db.raw.mock.calls[2]![0]).toContain(
      "WHEN t.typtype = 'b' AND t.typelem <> 0 AND t.typlen = -1 THEN 'ARRAY'",
    );
    expect(db.raw).toHaveBeenNthCalledWith(4, expect.stringContaining('FROM pg_index i'), [
      'inventory',
      'catalog',
    ]);

    // Regression guard for #28744: the outer SELECT/JOIN reads `i.indkey` (and
    // the other `i.*` columns) from the `unique_index` CTE, so every one of
    // those columns must actually be projected by the CTE's own SELECT list.
    // PostgreSQL rejects the statement at parse time otherwise ("column
    // i.indkey does not exist") — a mocked `db.raw` can never catch that, so
    // this test inspects the real SQL string instead of just its return shape.
    const pkSql = db.raw.mock.calls[3]![0] as string;
    const cteSelectMatch = pkSql.match(/unique_index AS \(\s*SELECT ([\s\S]*?)\s*FROM pg_index i/);
    expect(cteSelectMatch).not.toBeNull();
    const projectedColumns = cteSelectMatch![1]!
      .split(',')
      .map((column) => column.trim())
      .filter(Boolean);

    const outerQuery = pkSql.slice(pkSql.indexOf('SELECT a.attname'));
    const referencedColumns = [
      ...new Set([...outerQuery.matchAll(/\bi\.(\w+)/g)].map((m) => `i.${m[1]}`)),
    ];
    expect(referencedColumns).toEqual(
      expect.arrayContaining(['i.indkey', 'i.indrelid', 'i.indnkeyatts']),
    );
    for (const column of referencedColumns) {
      expect(projectedColumns).toContain(column);
    }

    expect(result.result).toEqual({
      tables: [
        {
          name: 'inventory',
          kind: 'materialized view',
          rowCount: 12000,
          columns: [
            { name: 'id', type: 'uuid', udtName: 'uuid', nullable: false, isPrimaryKey: true },
            {
              name: 'title',
              type: 'text',
              udtName: 'text',
              nullable: false,
              isPrimaryKey: false,
            },
            {
              name: 'price',
              type: 'numeric',
              udtName: 'numeric',
              nullable: false,
              isPrimaryKey: false,
            },
            {
              name: 'currency',
              type: 'character varying',
              udtName: 'varchar',
              nullable: true,
              isPrimaryKey: false,
            },
          ],
        },
      ],
      foreignKeys: [],
    });
    // Bare type names, as `information_schema` reports them and as
    // `pg_catalog.format_type(a.atttypid, NULL)` now produces — no `(255)`,
    // `(10,2)`, or other type-modifier suffix leaking through.
    for (const column of result.result.tables[0]!.columns) {
      expect(column.type).not.toMatch(/\(/);
    }
  });

  it('offers a materialized view only when the role can SELECT from it', async () => {
    const materializedViews = [
      { name: 'aaa_private_summary', readable: false },
      { name: 'published_inventory', readable: true },
    ];
    // Stands in for the catalog: the unreadable view is dropped only when the
    // materialized-view branch asks about SELECT on each relation's OID.
    const db = {
      raw: vi.fn(async (sql: string, _bindings?: string[]) => {
        if (sql.includes('FROM information_schema.tables')) {
          const checksSelect =
            /WHERE c\.relkind = 'm' AND n\.nspname = \?\s+AND has_any_column_privilege\(c\.oid, 'SELECT'\)/.test(
              sql,
            );
          return {
            rows: materializedViews
              .filter((view) => view.readable || !checksSelect)
              .map((view) => ({ name: view.name, kind: 'materialized view' })),
          };
        }
        if (sql.includes('FROM pg_attribute a') && sql.includes('format_type')) {
          return {
            rows: [{ column_name: 'id', data_type: 'uuid', udt_name: 'uuid', is_nullable: 'NO' }],
          };
        }
        if (sql.includes('c.reltuples::bigint AS estimate')) return { rows: [{ estimate: '-1' }] };
        return { rows: [] };
      }),
    };
    knexMock.mockReturnValueOnce(db);

    const { result } = await introspectDatabase({ ...connection, schema: 'catalog' });

    // A readable view stays selectable even though its row estimate is unknown.
    expect(result.tables).toEqual([
      {
        name: 'published_inventory',
        kind: 'materialized view',
        rowCount: null,
        columns: [
          { name: 'id', type: 'uuid', udtName: 'uuid', nullable: false, isPrimaryKey: false },
        ],
      },
    ]);
    expect(db.raw.mock.calls.flatMap(([, bindings]) => bindings ?? [])).not.toContain(
      'aaa_private_summary',
    );
  });

  it('offers only the granted columns of a partially readable materialized view', async () => {
    const columns = [
      { column_name: 'id', granted: true },
      { column_name: 'title', granted: true },
      { column_name: 'description', granted: false },
    ];
    // Stands in for the catalog: the ungranted column is dropped only when the
    // materialized-view column query asks about SELECT on that attribute.
    const db = {
      raw: vi.fn(async (sql: string, _bindings?: string[]) => {
        if (sql.includes('FROM information_schema.tables')) {
          return { rows: [{ name: 'published_inventory', kind: 'materialized view' }] };
        }
        if (sql.includes('FROM pg_attribute a') && sql.includes('format_type')) {
          const checksSelect = /AND has_column_privilege\(c\.oid, a\.attnum, 'SELECT'\)/.test(sql);
          return {
            rows: columns
              .filter((column) => column.granted || !checksSelect)
              .map(({ column_name }) => ({
                column_name,
                data_type: 'text',
                udt_name: 'text',
                is_nullable: 'NO',
              })),
          };
        }
        if (sql.includes('c.reltuples::bigint AS estimate')) return { rows: [{ estimate: '5' }] };
        return { rows: [] };
      }),
    };
    knexMock.mockReturnValueOnce(db);

    const { result } = await introspectDatabase({ ...connection, schema: 'catalog' });

    expect(result.tables).toHaveLength(1);
    expect(result.tables[0]!.columns.map((column) => column.name)).toEqual(['id', 'title']);
  });

  it.each([true, false])('carries the partitioned flag of a table: %s', async (partitioned) => {
    const db = {
      raw: vi.fn(async (sql: string) => {
        if (sql.includes('FROM information_schema.tables')) {
          return { rows: [{ name: 'listings', kind: 'table' }] };
        }
        if (sql.includes('c.reltuples::bigint AS estimate')) return { rows: [{ partitioned }] };
        return { rows: [] };
      }),
    };
    knexMock.mockReturnValueOnce(db);

    const { result } = await introspectDatabase({ ...connection, schema: 'catalog' });

    expect(result.tables[0]!.partitioned).toBe(partitioned || undefined);
  });

  it('excludes child partitions and cloned foreign keys from relation discovery', async () => {
    const db = {
      raw: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] }),
    };
    knexMock.mockReturnValueOnce(db);

    await introspectDatabase({ ...connection, schema: 'catalog' });

    const tableSql = db.raw.mock.calls[1]![0] as string;
    expect(tableSql).toMatch(/AND NOT EXISTS \([\s\S]*AND c\.relispartition/);
    expect(tableSql).toContain('c.relname = tables.table_name');
    expect(tableSql).toContain('n.nspname = tables.table_schema');
    expect(db.raw).toHaveBeenNthCalledWith(3, expect.stringContaining('AND c.conparentid = 0'), [
      'catalog',
    ]);
  });
});
