import { existsSync, mkdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { AuditEntry } from './audit/audit.service.js';
import { connectorConfigSchema } from './config/config.schema.js';
import type { DatabaseAdapter } from './db/adapter.interface.js';
import { buildApp } from './server.js';

// CI runners often execute as root, where chmod'd directories stay writable.
// Wrap mkdirSync so startup can observe an EACCES from a missing audit dir
// without depending on the test user's UID.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});

describe('buildApp database timeout handling', () => {
  it('limits audit-log requests without limiting inventory requests', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const config = connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: true, filePath: auditFile, maxFileSizeMB: 50, retentionDays: 90 },
    });
    const dbAdapter: DatabaseAdapter = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockResolvedValue({ rows: [], total: 0, totalIsCapped: false }),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
    const app = await buildApp({ config, dbAdapter });
    try {
      const auditLogRequests = [];
      for (let request = 0; request < 11; request++) {
        auditLogRequests.push(
          await app.inject({
            method: 'GET',
            url: '/audit-log',
            headers: { 'x-api-key': 'test-key' },
          }),
        );
      }

      expect(auditLogRequests.slice(0, 10).map((response) => response.statusCode)).toEqual(
        Array.from({ length: 10 }, () => 200),
      );
      expect(auditLogRequests[10]?.statusCode).toBe(429);

      const inventoryResponse = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(inventoryResponse.statusCode).toBe(200);
    } finally {
      await app.close();
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  it('returns 503 when PostgreSQL cancels a query at the configured bound', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const config = connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
        statementTimeoutMs: 100,
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: true, filePath: auditFile, maxFileSizeMB: 50, retentionDays: 90 },
    });
    const timeoutError = Object.assign(new Error('canceling statement due to statement timeout'), {
      code: '57014',
    });
    const dbAdapter: DatabaseAdapter = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockRejectedValue(timeoutError),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
    const app = await buildApp({
      config,
      dbAdapter,
      getResourceHealth: vi.fn().mockResolvedValue({ ok: true }),
    });
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'Internal server error' });
    } finally {
      await app.close();
    }

    try {
      const [entry] = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditEntry);
      expect(entry).toMatchObject({ method: 'GET', path: '/inventory', status: 503, items: 0 });
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['ECONNRESET', Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' })],
    ['08006', Object.assign(new Error('connection failure'), { code: '08006' })],
    [
      'KnexTimeoutError',
      Object.assign(new Error('Knex: Timeout acquiring a connection'), {
        name: 'KnexTimeoutError',
      }),
    ],
    [
      'a wrapped ECONNRESET cause',
      new Error('query failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      }),
    ],
  ])('returns 503 when the database connection drops mid-request (%s)', async (_label, dbError) => {
    const config = connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: false },
    });
    const dbAdapter: DatabaseAdapter = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockRejectedValue(dbError),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
    const app = await buildApp({
      config,
      dbAdapter,
      getResourceHealth: vi.fn().mockResolvedValue({ ok: true }),
    });
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ error: 'Internal server error' });
    } finally {
      await app.close();
    }
  });

  it('keeps an unrelated database error as a generic 500', async () => {
    const config = connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: false },
    });
    const dbAdapter: DatabaseAdapter = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockRejectedValue(Object.assign(new Error('boom'), { code: '42703' })),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
    const app = await buildApp({
      config,
      dbAdapter,
      getResourceHealth: vi.fn().mockResolvedValue({ ok: true }),
    });
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });

      expect(response.statusCode).toBe(500);
    } finally {
      await app.close();
    }
  });

  it('audits requests rejected by the API key guard', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const config = connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: true, filePath: auditFile, maxFileSizeMB: 50, retentionDays: 90 },
    });
    const dbAdapter: DatabaseAdapter = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn(),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
    const app = await buildApp({ config, dbAdapter });
    try {
      const response = await app.inject({ method: 'GET', url: '/inventory' });
      expect(response.statusCode).toBe(401);
    } finally {
      await app.close();
    }

    try {
      const [entry] = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditEntry);
      expect(entry).toMatchObject({
        method: 'GET',
        path: '/inventory',
        apiKey: 'unknown',
        status: 401,
        items: 0,
      });
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });
});

// #27937: the Docker Compose healthcheck hits `/health` with no API key every 30s
// (2,880 times/day). The audit hook used to log every response including those
// probes, so `GET /audit-log`'s bounded newest-first scan filled up with
// `path: "/health"` rows and buried real API traffic within hours of uptime.
// `/health` is exempt from the audit log the same way it's exempt from the API-key
// guard (`isApiKeyExempt` in `auth/api-key.guard.ts`) — liveness is already surfaced
// via `GET /diagnostics` (`audit: ok | degraded`).
describe('onResponse audit hook', () => {
  function buildConfig(auditFile: string) {
    return connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: true, filePath: auditFile, maxFileSizeMB: 50, retentionDays: 90 },
    });
  }

  function buildHealthyAdapter(): DatabaseAdapter {
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockResolvedValue({ rows: [], total: 0, totalIsCapped: false }),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
  }

  it('does not append an audit line for /health, but still audits /inventory', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const app = await buildApp({
      config: buildConfig(auditFile),
      dbAdapter: buildHealthyAdapter(),
    });
    try {
      const healthResponse = await app.inject({ method: 'GET', url: '/health' });
      expect(healthResponse.statusCode).toBe(200);

      const inventoryResponse = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(inventoryResponse.statusCode).toBe(200);
    } finally {
      await app.close();
    }

    try {
      const entries = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditEntry);
      expect(entries.some((entry) => entry.path === '/health')).toBe(false);
      expect(entries).toContainEqual(
        expect.objectContaining({ method: 'GET', path: '/inventory', status: 200 }),
      );
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  it('does not create an audit file at all when every request is a /health probe', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const app = await buildApp({
      config: buildConfig(auditFile),
      dbAdapter: buildHealthyAdapter(),
    });
    try {
      for (let probe = 0; probe < 5; probe++) {
        const response = await app.inject({ method: 'GET', url: '/health' });
        expect(response.statusCode).toBe(200);
      }
    } finally {
      // onClose flushes the audit write queue — closing first confirms /health
      // never enqueued a write in the first place.
      await app.close();
    }

    expect(existsSync(auditFile)).toBe(false);
    await rm(auditDir, { recursive: true, force: true });
  });

  it('pages original requests once via continuation even as each audit read appends a newer row (#38178)', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const app = await buildApp({
      config: buildConfig(auditFile),
      dbAdapter: buildHealthyAdapter(),
    });
    try {
      for (let request = 0; request < 6; request++) {
        const response = await app.inject({
          method: 'GET',
          url: `/inventory?q=${request}`,
          headers: { 'x-api-key': 'test-key' },
        });
        expect(response.statusCode).toBe(200);
      }

      const originalQueries: unknown[] = [];
      let continuation: string | undefined;
      for (let page = 0; page < 12; page++) {
        const query = new URLSearchParams({ pageSize: '1' });
        if (continuation) query.set('continuation', continuation);
        const response = await app.inject({
          method: 'GET',
          url: `/audit-log?${query.toString()}`,
          headers: { 'x-api-key': 'test-key' },
        });
        expect(response.statusCode).toBe(200);
        const body = response.json() as {
          entries: AuditEntry[];
          continuation: string | null;
        };
        if (body.entries.length === 0) {
          expect(body.continuation).toBeNull();
          break;
        }
        expect(body.entries).toHaveLength(1);
        originalQueries.push(body.entries[0]?.query);
        continuation = body.continuation ?? undefined;
        if (!continuation) break;
      }

      expect(originalQueries).toEqual(
        Array.from({ length: 6 }, (_, request) => ({ q: String(5 - request) })),
      );
      expect(continuation).toBeUndefined();
    } finally {
      await app.close();
    }

    try {
      const entries = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditEntry);
      expect(entries.filter((entry) => entry.path === '/inventory')).toHaveLength(6);
      expect(entries.some((entry) => entry.path === '/audit-log')).toBe(true);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });

  it('records the forwarded caller IP and the item count for list and detail reads (#45975)', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const config = buildConfig(auditFile);
    const row = { id: '1', title: 'Sedan', price: 1000 };
    const app = await buildApp({
      config: { ...config, server: { ...config.server, trustedProxies: '127.0.0.1' } },
      dbAdapter: {
        ...buildHealthyAdapter(),
        query: vi.fn().mockResolvedValue({ rows: [row], total: 1, totalIsCapped: false }),
        queryById: vi.fn().mockResolvedValue(row),
      },
    });
    try {
      for (const url of ['/inventory', '/inventory/1']) {
        const response = await app.inject({
          method: 'GET',
          url,
          headers: { 'x-api-key': 'test-key', 'x-forwarded-for': '203.0.113.9' },
        });
        expect(response.statusCode).toBe(200);
      }
    } finally {
      await app.close();
    }

    try {
      const entries = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditEntry);
      expect(entries).toEqual([
        expect.objectContaining({ path: '/inventory', ip: '203.0.113.9', items: 1 }),
        expect.objectContaining({ path: '/inventory/1', ip: '203.0.113.9', items: 1 }),
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });
});

// #26697: `/health` is the one route the API-key guard deliberately skips
// (`auth/api-key.guard.ts`), so it must never carry the driver error text,
// schema/table name, or mapped column list a failed probe would otherwise
// produce. `/diagnostics` carries that detail, gated by the same guard that
// protects `/inventory` and `/audit-log`.
describe('health and diagnostics auth boundary', () => {
  function buildConfig() {
    return connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
    });
  }

  function buildMisconfiguredAdapter(): DatabaseAdapter {
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockRejectedValue(new Error('column "price" does not exist')),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
  }

  it('serves a liveness-only body from /health with no API key, even when the resource probe fails', async () => {
    const app = await buildApp({ config: buildConfig(), dbAdapter: buildMisconfiguredAdapter() });
    try {
      const response = await app.inject({ method: 'GET', url: '/health' });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        status: 'degraded',
        database: 'connected',
        resources: 'misconfigured',
      });
      expect(response.json()).not.toHaveProperty('resourceError');
    } finally {
      await app.close();
    }
  });

  it('rejects an unauthenticated /diagnostics request the same way as any other protected route', async () => {
    const app = await buildApp({ config: buildConfig(), dbAdapter: buildMisconfiguredAdapter() });
    try {
      const response = await app.inject({ method: 'GET', url: '/diagnostics' });

      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ error: 'Missing or invalid X-API-Key header' });
    } finally {
      await app.close();
    }
  });

  it('serves the full diagnostic detail from /diagnostics with a valid API key', async () => {
    const app = await buildApp({ config: buildConfig(), dbAdapter: buildMisconfiguredAdapter() });
    try {
      const response = await app.inject({
        method: 'GET',
        url: '/diagnostics',
        headers: { 'x-api-key': 'test-key' },
      });

      expect(response.statusCode).toBe(503);
      expect(response.json()).toMatchObject({
        status: 'degraded',
        database: 'connected',
        resources: 'misconfigured',
        resourceError: expect.stringContaining('column "price" does not exist'),
      });
    } finally {
      await app.close();
    }
  });
});

describe('unwritable audit directory at startup', () => {
  function buildConfig(auditFile: string) {
    return connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      audit: { enabled: true, filePath: auditFile, maxFileSizeMB: 50, retentionDays: 90 },
    });
  }

  function buildHealthyAdapter(): DatabaseAdapter {
    return {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockResolvedValue({ rows: [], total: 0, totalIsCapped: false }),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
  }

  it('serves degraded diagnostics and inventory, then recovers after the directory becomes writable', async () => {
    const auditDir = join(tmpdir(), `kasbly-connector-audit-unwritable-${Date.now()}`);
    const auditFile = join(auditDir, 'nested', 'audit.log');
    const denyMkdir = (): never => {
      throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
    };
    // Fail constructor, the first /diagnostics append, and the first
    // /inventory append. Later appends use the real mkdirSync so a repaired
    // parent can restore auditing without reconstructing the app.
    vi.mocked(mkdirSync)
      .mockImplementationOnce(denyMkdir)
      .mockImplementationOnce(denyMkdir)
      .mockImplementationOnce(denyMkdir);

    const app = await buildApp({
      config: buildConfig(auditFile),
      dbAdapter: buildHealthyAdapter(),
    });
    try {
      expect(existsSync(auditDir)).toBe(false);

      const healthResponse = await app.inject({ method: 'GET', url: '/health' });
      expect(healthResponse.statusCode).toBe(503);
      expect(healthResponse.json()).toMatchObject({ status: 'degraded', audit: 'degraded' });
      expect(healthResponse.json()).not.toHaveProperty('auditError');

      const diagnosticsResponse = await app.inject({
        method: 'GET',
        url: '/diagnostics',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(diagnosticsResponse.statusCode).toBe(503);
      expect(diagnosticsResponse.json()).toMatchObject({
        status: 'degraded',
        audit: 'degraded',
        auditError: expect.stringContaining('EACCES'),
      });

      const inventoryResponse = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(inventoryResponse.statusCode).toBe(200);
      expect(existsSync(auditDir)).toBe(false);

      const recoveredInventory = await app.inject({
        method: 'GET',
        url: '/inventory',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(recoveredInventory.statusCode).toBe(200);

      // /audit-log waits on the write queue so the successful mkdir retry
      // from the second inventory append has finished.
      const auditLogResponse = await app.inject({
        method: 'GET',
        url: '/audit-log',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(auditLogResponse.statusCode).toBe(200);

      const recoveredDiagnostics = await app.inject({
        method: 'GET',
        url: '/diagnostics',
        headers: { 'x-api-key': 'test-key' },
      });
      expect(recoveredDiagnostics.statusCode).toBe(200);
      expect(recoveredDiagnostics.json()).toMatchObject({ status: 'ok', audit: 'ok' });
      expect(existsSync(auditFile)).toBe(true);
    } finally {
      await app.close();
      await rm(auditDir, { recursive: true, force: true });
    }
  });
});

// #44908: the limiter's check is a route-level `onRequest` hook, so an app-level
// key guard on that hook answered 401 before the request was ever counted. Only
// the assembled app can show the order.
describe('rate limiting of unauthenticated requests', () => {
  async function buildLimitedApp(auditFile?: string) {
    const config = connectorConfigSchema.parse({
      version: 1,
      auth: { apiKeys: [{ key: 'test-key', label: 'test' }] },
      database: {
        type: 'postgres',
        host: 'database.internal',
        database: 'inventory',
        user: 'connector',
        password: 'password',
      },
      resources: {
        inventory: {
          table: 'cars',
          idColumn: 'id',
          fields: { externalId: 'id', title: 'title', price: 'price', currency: "'SAR'" },
        },
      },
      rateLimit: { maxRequests: 3, windowSeconds: 60 },
      audit: auditFile ? { enabled: true, filePath: auditFile } : { enabled: false },
    });
    const dbAdapter: DatabaseAdapter = {
      connect: vi.fn(),
      disconnect: vi.fn(),
      query: vi.fn().mockResolvedValue({ rows: [], total: 0, totalIsCapped: false }),
      queryById: vi.fn(),
      queryRelation: vi.fn(),
      probeSearchableColumns: vi.fn(),
      healthCheck: vi.fn().mockResolvedValue(true),
      introspect: vi.fn(),
    };
    return buildApp({ config, dbAdapter });
  }

  async function statuses(
    app: Awaited<ReturnType<typeof buildApp>>,
    url: string,
    apiKey: string | undefined,
    count: number,
  ): Promise<number[]> {
    const codes: number[] = [];
    for (let request = 0; request < count; request++) {
      const response = await app.inject({
        method: 'GET',
        url,
        headers: apiKey === undefined ? {} : { 'x-api-key': apiKey },
      });
      codes.push(response.statusCode);
    }
    return codes;
  }

  it.each([
    ['a wrong key', 'wrong-key', '/inventory'],
    ['no key', undefined, '/inventory'],
    ['a wrong key on an unknown path', 'wrong-key', '/unknown'],
    ['no key on an unknown path', undefined, '/unknown'],
  ])('answers 429 once requests with %s pass the limit', async (_label, apiKey, url) => {
    const app = await buildLimitedApp();
    try {
      expect(await statuses(app, url, apiKey, 5)).toEqual([401, 401, 401, 429, 429]);
    } finally {
      await app.close();
    }
  });

  it('counts rejected requests on known and unknown paths against one limit', async () => {
    const app = await buildLimitedApp();
    try {
      expect(await statuses(app, '/inventory', 'wrong-key', 2)).toEqual([401, 401]);
      expect(await statuses(app, '/unknown', 'wrong-key', 2)).toEqual([401, 429]);
      expect(await statuses(app, '/inventory', 'test-key', 1)).toEqual([429]);
    } finally {
      await app.close();
    }
  });

  it('limits a valid key to the full budget, on known and unknown paths', async () => {
    const app = await buildLimitedApp();
    try {
      expect(await statuses(app, '/inventory', 'test-key', 2)).toEqual([200, 200]);
      expect(await statuses(app, '/unknown', 'test-key', 2)).toEqual([404, 429]);
    } finally {
      await app.close();
    }
  });

  it('holds wrong-key /audit-log requests to the /audit-log cap', async () => {
    const app = await buildLimitedApp();
    try {
      const codes = await statuses(app, '/audit-log', 'wrong-key', 11);
      expect(codes).toEqual([...Array.from({ length: 10 }, () => 401), 429]);
    } finally {
      await app.close();
    }
  });

  it('keeps the key label on an audited 429 and marks a rejected key unknown', async () => {
    const auditDir = await mkdtemp(join(tmpdir(), 'kasbly-connector-audit-'));
    const auditFile = join(auditDir, 'audit.log');
    const app = await buildLimitedApp(auditFile);
    try {
      await statuses(app, '/inventory', 'test-key', 4);
      await statuses(app, '/inventory', 'wrong-key', 1);
    } finally {
      await app.close();
    }

    try {
      const entries = (await readFile(auditFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as AuditEntry);
      expect(entries.map((entry) => [entry.status, entry.apiKey])).toEqual([
        [200, 'test'],
        [200, 'test'],
        [200, 'test'],
        [429, 'test'],
        [429, 'unknown'],
      ]);
    } finally {
      await rm(auditDir, { recursive: true, force: true });
    }
  });
});
