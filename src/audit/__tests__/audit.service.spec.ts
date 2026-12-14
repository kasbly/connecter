import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  rmSync,
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  utimesSync,
  readdirSync,
} from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  AUDIT_QUERY_COUNT_LIMIT,
  AuditService,
  parseAuditContinuation,
  type AuditEntry,
} from '../audit.service.js';

// Only `open` and `rename` are wrapped. The latter lets one test force a
// one-off failure of the write+rename pair in `pruneActiveFile`
// deterministically, without depending on OS file permissions (CI runners
// execute as root, where a chmod'd read-only directory is not actually
// enforced). The former coordinates a rotation in the middle of a scan.
// Every other `node:fs/promises` export keeps its real implementation.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});

// Same permission-mock reason as `rename`: CI often runs as root, so a
// chmod'd parent is still writable. Wrap `mkdirSync` so a missing audit
// directory under an unwritable parent can be simulated without uid tricks.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, mkdirSync: vi.fn(actual.mkdirSync) };
});

const TEST_DIR = join(process.cwd(), '.test-audit-logs');
const TEST_FILE = join(TEST_DIR, 'test-audit.log');

function makeEntry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    ts: new Date().toISOString(),
    method: 'GET',
    path: '/inventory',
    query: {},
    apiKey: 'test',
    status: 200,
    items: 10,
    ms: 45,
    ip: '127.0.0.1',
    ...overrides,
  };
}

describe('AuditService', () => {
  beforeEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
  });

  afterEach(() => {
    if (existsSync(TEST_DIR)) {
      rmSync(TEST_DIR, { recursive: true });
    }
  });

  it('creates log directory if it does not exist', () => {
    new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    expect(existsSync(TEST_DIR)).toBe(true);
  });

  it('records a constructor mkdir failure in audit health and retries on the next append', async () => {
    const logger = { warn: vi.fn() };
    vi.mocked(mkdirSync).mockImplementationOnce(() => {
      throw Object.assign(new Error('EACCES: permission denied, mkdir'), { code: 'EACCES' });
    });

    const svc = new AuditService(
      {
        enabled: true,
        filePath: TEST_FILE,
        maxFileSizeMB: 50,
        maxFiles: 10,
        retentionDays: 90,
      },
      logger,
    );

    expect(existsSync(TEST_DIR)).toBe(false);
    expect(svc.getHealth()).toMatchObject({
      enabled: true,
      ok: false,
      error: expect.stringContaining('EACCES'),
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), filePath: TEST_FILE }),
      'Failed to create audit log directory',
    );

    svc.log(makeEntry());
    await svc.flush();

    expect(existsSync(TEST_FILE)).toBe(true);
    expect(svc.getHealth()).toMatchObject({ enabled: true, ok: true });
    expect(svc.getHealth().lastSuccessfulAppendAt).toEqual(expect.any(String));
  });

  it('writes queued NDJSON entries to file in order', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    svc.log(makeEntry({ path: '/inventory' }));
    svc.log(makeEntry({ path: '/inventory/123' }));
    expect(existsSync(TEST_FILE)).toBe(false);

    await svc.flush();

    const content = readFileSync(TEST_FILE, 'utf-8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toHaveProperty('path', '/inventory');
  });

  it('keeps a restored complete last record readable when it lacks a trailing newline', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    const restored = makeEntry({ path: '/inventory/restored' });
    writeFileSync(TEST_FILE, JSON.stringify(restored), 'utf8');

    svc.log(makeEntry({ path: '/inventory/first' }));
    svc.log(makeEntry({ path: '/inventory/second' }));
    await svc.flush();

    const result = await svc.query({ page: 1, pageSize: 10 });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      '/inventory/second',
      '/inventory/first',
      '/inventory/restored',
    ]);
    expect(svc.getHealth()).toMatchObject({ enabled: true, ok: true });
  });

  it('preserves the first append after a partial last record', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    writeFileSync(
      TEST_FILE,
      '{"ts":"2026-01-01T00:00:00.000Z","path":"/inventory/partial"',
      'utf8',
    );

    svc.log(makeEntry({ path: '/inventory/first' }));
    svc.log(makeEntry({ path: '/inventory/second' }));
    await svc.flush();

    const result = await svc.query({ page: 1, pageSize: 10 });
    expect(result.entries.map((entry) => entry.path)).toEqual([
      '/inventory/second',
      '/inventory/first',
    ]);
    expect(svc.getHealth()).toMatchObject({ enabled: true, ok: true });
  });

  it('does not write when disabled', () => {
    const svc = new AuditService({
      enabled: false,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    svc.log(makeEntry());
    expect(existsSync(TEST_FILE)).toBe(false);
  });

  it('does not throw when the audit file cannot be appended', async () => {
    mkdirSync(TEST_DIR, { recursive: true });
    const logger = { warn: vi.fn() };
    const svc = new AuditService(
      {
        enabled: true,
        // A directory is never a valid append target, which reliably models
        // disk/permission failures without depending on the test user's UID.
        filePath: TEST_DIR,
        maxFileSizeMB: 50,
        maxFiles: 10,
        retentionDays: 90,
      },
      logger,
    );

    expect(() => svc.log(makeEntry())).not.toThrow();
    await svc.flush();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.any(Error), filePath: TEST_DIR }),
      'Failed to append audit log',
    );
    expect(svc.getHealth()).toMatchObject({
      enabled: true,
      ok: false,
      error: expect.stringContaining('EISDIR'),
    });

    rmSync(TEST_DIR, { recursive: true });
    svc.log(makeEntry());
    await svc.flush();

    expect(svc.getHealth()).toMatchObject({ enabled: true, ok: true });
    expect(svc.getHealth().lastSuccessfulAppendAt).toEqual(expect.any(String));
  });

  it('reports disabled audit logging as healthy but disabled', () => {
    const svc = new AuditService({
      enabled: false,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    expect(svc.getHealth()).toEqual({ enabled: false, ok: true });
  });

  it('preserves rotation while processing queued writes', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 0.000_001,
      maxFiles: 10,
      retentionDays: 90,
    });

    svc.log(makeEntry({ path: '/inventory/first' }));
    svc.log(makeEntry({ path: '/inventory/second' }));
    await svc.flush();

    expect(readFileSync(`${TEST_FILE}.1`, 'utf-8')).toContain('/inventory/first');
    expect(readFileSync(TEST_FILE, 'utf-8')).toContain('/inventory/second');
  });

  it('uses maxFiles for rotation and warns once when it overwrites recent history', async () => {
    const logger = { warn: vi.fn() };
    mkdirSync(TEST_DIR, { recursive: true });
    writeFileSync(TEST_FILE, `${JSON.stringify(makeEntry({ path: '/inventory/live' }))}\n`, 'utf8');
    writeFileSync(
      `${TEST_FILE}.1`,
      `${JSON.stringify(makeEntry({ path: '/inventory/previous' }))}\n`,
      'utf8',
    );
    writeFileSync(
      `${TEST_FILE}.2`,
      `${JSON.stringify(makeEntry({ path: '/inventory/oldest' }))}\n`,
      'utf8',
    );
    const svc = new AuditService(
      {
        enabled: true,
        filePath: TEST_FILE,
        maxFileSizeMB: 0.000_001,
        maxFiles: 2,
        retentionDays: 90,
      },
      logger,
    );

    svc.log(makeEntry({ path: '/inventory/first' }));
    svc.log(makeEntry({ path: '/inventory/second' }));
    await svc.flush();

    expect(readFileSync(`${TEST_FILE}.2`, 'utf-8')).toContain('/inventory/live');
    expect(readFileSync(`${TEST_FILE}.2`, 'utf-8')).not.toContain('/inventory/oldest');
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: TEST_FILE, maxFiles: 2, retentionDays: 90 }),
      expect.stringContaining('discarding a file before its retention period'),
    );
  });

  it('prunes expired rotated logs without requiring a size-triggered rotation', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    const expiredFile = `${TEST_FILE}.1`;
    writeFileSync(TEST_FILE, '', 'utf8');
    writeFileSync(expiredFile, 'expired audit entry\n', 'utf8');
    const expiredAt = new Date(Date.now() - 91 * 24 * 60 * 60 * 1000);
    utimesSync(expiredFile, expiredAt, expiredAt);

    svc.log(makeEntry());
    await svc.flush();

    expect(existsSync(expiredFile)).toBe(false);
  });

  it('prunes expired numbered generations and orphaned retention temps but not operator backups', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 2,
    });
    const numberedGeneration = `${TEST_FILE}.1`;
    const orphanedRetentionTemp = join(TEST_DIR, '.test-audit.log.retention-1-1');
    const operatorBackup = `${TEST_FILE}.backup`;
    writeFileSync(TEST_FILE, '', 'utf8');
    writeFileSync(numberedGeneration, 'expired numbered generation\n', 'utf8');
    writeFileSync(orphanedRetentionTemp, 'expired orphaned retention temp\n', 'utf8');
    writeFileSync(operatorBackup, 'operator independent backup\n', 'utf8');
    const expiredAt = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    utimesSync(numberedGeneration, expiredAt, expiredAt);
    utimesSync(orphanedRetentionTemp, expiredAt, expiredAt);
    utimesSync(operatorBackup, expiredAt, expiredAt);

    svc.log(makeEntry());
    await svc.flush();

    expect(existsSync(numberedGeneration)).toBe(false);
    expect(existsSync(orphanedRetentionTemp)).toBe(false);
    expect(existsSync(operatorBackup)).toBe(true);
    expect(readFileSync(operatorBackup, 'utf8')).toBe('operator independent backup\n');
    expect(svc.getHealth()).toMatchObject({ enabled: true, ok: true });
  });

  it('prunes expired entries from the active log without requiring a size-triggered rotation', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 1,
    });
    const expiredEntry = makeEntry({
      path: '/inventory/expired',
      ts: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const retainedEntry = makeEntry({ path: '/inventory/retained' });
    writeFileSync(
      TEST_FILE,
      `${JSON.stringify(expiredEntry)}\n${JSON.stringify(retainedEntry)}\n`,
      'utf8',
    );

    svc.log(makeEntry({ path: '/inventory/appended' }));
    await svc.flush();

    const entries = readFileSync(TEST_FILE, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as AuditEntry);
    expect(entries.map((entry) => entry.path)).toEqual([
      '/inventory/retained',
      '/inventory/appended',
    ]);
  });

  it('recovers audit health after one failed prune without waiting out the hour, and leaves no orphaned retention temp file (#28746)', async () => {
    vi.useFakeTimers();
    const renameMock = vi.mocked(rename);
    try {
      const logger = { warn: vi.fn() };
      const svc = new AuditService(
        {
          enabled: true,
          filePath: TEST_FILE,
          maxFileSizeMB: 50,
          maxFiles: 10,
          retentionDays: 1,
        },
        logger,
      );

      const expiredEntry = makeEntry({
        path: '/inventory/expired',
        ts: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
      });
      writeFileSync(TEST_FILE, `${JSON.stringify(expiredEntry)}\n`, 'utf8');

      // Fail only the rename half of pruneActiveFile's write+rename pair,
      // once. The temp file is genuinely written to disk first (simulating a
      // crash between the write and the rename — the same failure window as
      // ENOSPC/EACCES/a briefly read-only mount), so this proves the catch
      // path actually unlinks a real leftover file rather than a file that
      // was never created.
      renameMock.mockImplementationOnce(() => {
        throw new Error('EACCES: permission denied, rename temp path');
      });

      svc.log(makeEntry({ path: '/inventory/first' }));
      await svc.flush();

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.any(Error), filePath: TEST_FILE }),
        'Failed to prune audit logs',
      );
      expect(svc.getHealth()).toMatchObject({
        enabled: true,
        ok: false,
        error: expect.any(String),
      });
      expect(svc.getHealth().lastSuccessfulAppendAt).toEqual(expect.any(String));

      // The failed write+rename pair must not leave its partial temp file
      // behind — it starts with a dot, so the sweep's old filter could never
      // remove it and it would orphan forever.
      const filesAfterFailure = readdirSync(TEST_DIR);
      expect(filesAfterFailure.some((file) => file.includes('.retention-'))).toBe(false);

      // Advance time by just over the short retry backoff (well under the
      // full hour) before the next append cycle's prune attempt, which now
      // runs with `rename` back to its real implementation.
      vi.setSystemTime(Date.now() + 61_000);

      svc.log(makeEntry({ path: '/inventory/second' }));
      await svc.flush();

      expect(svc.getHealth()).toMatchObject({ enabled: true, ok: true });

      const filesAfterRecovery = readdirSync(TEST_DIR);
      expect(filesAfterRecovery.some((file) => file.includes('.retention-'))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('queries entries with pagination', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    for (let i = 0; i < 5; i++) {
      svc.log(makeEntry({ items: i }));
    }

    const result = await svc.query({ page: 1, pageSize: 2 });
    expect(result.total).toBe(5);
    expect(result.entries).toHaveLength(2);
    expect(result.entries.map((entry) => entry.items)).toEqual([4, 3]);
  });

  it('returns empty result when file does not exist', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: join(TEST_DIR, 'nonexistent.log'),
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    const result = await svc.query({ page: 1, pageSize: 10 });
    expect(result).toEqual({ entries: [], total: 0, totalIsCapped: false, continuation: null });
  });

  it('filters by since parameter', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    svc.log(makeEntry({ ts: '2026-01-01T00:00:00Z' }));
    svc.log(makeEntry({ ts: '2026-02-01T00:00:00Z' }));
    svc.log(makeEntry({ ts: '2026-03-01T00:00:00Z' }));

    const result = await svc.query({
      page: 1,
      pageSize: 10,
      since: '2026-02-01T00:00:00Z',
    });
    expect(result.total).toBe(2);
  });

  it('queries rotated logs in newest-first order', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    writeFileSync(TEST_FILE, `${JSON.stringify(makeEntry({ items: 3 }))}\n`, 'utf8');
    writeFileSync(
      `${TEST_FILE}.1`,
      `${JSON.stringify(makeEntry({ items: 1 }))}\n${JSON.stringify(makeEntry({ items: 2 }))}\n`,
      'utf8',
    );

    const result = await svc.query({ page: 2, pageSize: 2 });

    expect(result).toMatchObject({ total: 3, totalIsCapped: false });
    expect(result.entries.map((entry) => entry.items)).toEqual([1]);
  });

  it('keeps a query snapshot stable while a queued append rotates the log', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 0.000_001,
      maxFiles: 10,
      retentionDays: 90,
    });
    const activeEntry = makeEntry({ path: '/inventory/active' });
    const previousEntry = makeEntry({ path: '/inventory/previous' });
    writeFileSync(TEST_FILE, `${JSON.stringify(activeEntry)}\n`, 'utf8');
    writeFileSync(`${TEST_FILE}.1`, `${JSON.stringify(previousEntry)}\n`, 'utf8');

    const openMock = vi.mocked(open);
    const renameMock = vi.mocked(rename);
    const originalOpen = openMock.getMockImplementation();
    const originalRename = renameMock.getMockImplementation();
    let resolveRotation: (() => void) | undefined;
    const rotationStarted = new Promise<void>((resolve) => {
      resolveRotation = resolve;
    });

    try {
      renameMock.mockImplementation(async (from, to) => {
        await originalRename!(from, to);
        if (from === TEST_FILE && to === `${TEST_FILE}.1`) resolveRotation?.();
      });
      openMock.mockImplementation(async (path, flags) => {
        const file = await originalOpen!(path, flags);
        if (path === TEST_FILE) {
          // This append would rotate immediately if the read had only flushed
          // the old queue. Waiting for the observed rotation makes that old
          // interleaving deterministic, while the fixed queue times out and
          // releases this file handle before the append can run.
          svc.log(makeEntry({ path: '/inventory/queued-during-read' }));
          await Promise.race([rotationStarted, new Promise((resolve) => setTimeout(resolve, 100))]);
        }
        return file;
      });

      const result = await svc.query({ page: 1, pageSize: 10 });
      expect(result.entries.map((entry) => entry.path).sort()).toEqual([
        '/inventory/active',
        '/inventory/previous',
      ]);
      await svc.flush();
    } finally {
      openMock.mockRestore();
      renameMock.mockRestore();
    }
  });

  it('bounds the scan past entries below the since cutoff', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    const entries = Array.from({ length: 2_000 }, (_, items) =>
      JSON.stringify(makeEntry({ items, ts: '2026-01-01T00:00:00Z' })),
    );
    writeFileSync(TEST_FILE, `${entries.join('\n')}\n`, 'utf8');

    const result = await svc.query({
      page: 1,
      pageSize: 10,
      since: '9999-01-01T00:00:00Z',
    });

    expect(result).toEqual({ entries: [], total: 0, totalIsCapped: true, continuation: null });
  });

  it('keeps entries at or after since when a backward clock leaves an older ts after a newer one', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    // Append order: newer ts first, then an older one after the clock moved
    // back, then a third newer entry.
    svc.log(makeEntry({ ts: '2026-01-01T00:00:02.000Z', items: 1 }));
    svc.log(makeEntry({ ts: '2026-01-01T00:00:01.000Z', items: 2 }));

    const afterCorrection = await svc.query({
      page: 1,
      pageSize: 10,
      since: '2026-01-01T00:00:01.500Z',
    });
    expect(afterCorrection.entries.map((entry) => entry.items)).toEqual([1]);
    expect(afterCorrection.total).toBe(1);

    svc.log(makeEntry({ ts: '2026-01-01T00:00:03.000Z', items: 3 }));
    const inclusive = await svc.query({
      page: 1,
      pageSize: 10,
      since: '2026-01-01T00:00:02.000Z',
    });
    expect(inclusive.entries.map((entry) => entry.items)).toEqual([3, 1]);
    expect(inclusive.total).toBe(2);
    expect(inclusive.totalIsCapped).toBe(false);
  });

  it('follows a continuation through original entries while newer reads append (#38178)', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });

    for (let items = 0; items < 6; items++) {
      svc.log(
        makeEntry({
          items,
          path: '/inventory',
          query: { q: String(items) },
          ts: `2026-01-01T00:00:0${items}.000Z`,
        }),
      );
    }

    const seen: number[] = [];
    let continuation: string | null = null;
    for (let page = 0; page < 10; page++) {
      const result = await svc.query({
        page: 1,
        pageSize: 1,
        continuation: continuation ? parseAuditContinuation(continuation) : undefined,
      });
      svc.log(
        makeEntry({
          path: '/audit-log',
          ts: `2026-01-01T01:00:0${page}.000Z`,
          query: { pageSize: '1' },
        }),
      );

      if (result.entries.length === 0) {
        expect(result.continuation).toBeNull();
        break;
      }
      expect(result.entries).toHaveLength(1);
      expect(result.entries[0]?.path).toBe('/inventory');
      seen.push(result.entries[0]!.items);
      continuation = result.continuation;
      if (!continuation) break;
    }

    expect(seen).toEqual([5, 4, 3, 2, 1, 0]);
    expect(continuation).toBeNull();
    await svc.flush();
  });

  it('returns each same-timestamp original entry once when following a continuation', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    const ts = '2026-01-01T00:00:00.000Z';
    for (let items = 0; items < 3; items++) {
      svc.log(makeEntry({ items, ts, path: `/inventory/${items}` }));
    }

    const seen: string[] = [];
    let continuation: string | null = null;
    for (let page = 0; page < 6; page++) {
      const result = await svc.query({
        page: 1,
        pageSize: 1,
        continuation: continuation ? parseAuditContinuation(continuation) : undefined,
      });
      svc.log(makeEntry({ path: '/audit-log', ts: `2026-01-01T01:00:0${page}.000Z` }));
      if (result.entries.length === 0) break;
      seen.push(result.entries[0]!.path);
      continuation = result.continuation;
      if (!continuation) break;
    }

    expect(seen).toEqual(['/inventory/2', '/inventory/1', '/inventory/0']);
    expect(continuation).toBeNull();
    await svc.flush();
  });

  it('does not overlap larger continuation pages when newer rows append', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    for (let items = 0; items < 6; items++) {
      svc.log(makeEntry({ items, ts: `2026-01-01T00:00:0${items}.000Z` }));
    }

    const seen: number[] = [];
    let continuation: string | null = null;
    for (let page = 0; page < 6; page++) {
      const result = await svc.query({
        page: 1,
        pageSize: 2,
        continuation: continuation ? parseAuditContinuation(continuation) : undefined,
      });
      svc.log(makeEntry({ path: '/audit-log', ts: `2026-01-01T01:00:0${page}.000Z` }));
      seen.push(...result.entries.map((entry) => entry.items));
      continuation = result.continuation;
      if (!continuation) break;
    }

    expect(seen).toEqual([5, 4, 3, 2, 1, 0]);
    expect(continuation).toBeNull();
    await svc.flush();
  });

  it('rejects an unparseable continuation token', () => {
    expect(parseAuditContinuation('not-a-cursor')).toBeUndefined();
    expect(parseAuditContinuation('')).toBeUndefined();
  });

  it('caps scans across chunks and rotated logs without hiding the requested page', async () => {
    const svc = new AuditService({
      enabled: true,
      filePath: TEST_FILE,
      maxFileSizeMB: 50,
      maxFiles: 10,
      retentionDays: 90,
    });
    const entries = Array.from({ length: 2_000 }, (_, items) =>
      JSON.stringify(makeEntry({ items, path: `/inventory/${items}/مرحبا` })),
    );
    writeFileSync(TEST_FILE, `${entries.slice(1_500).join('\n')}\n`, 'utf8');
    writeFileSync(`${TEST_FILE}.1`, `${entries.slice(0, 1_500).join('\n')}\n`, 'utf8');

    const result = await svc.query({ page: 10, pageSize: 25 });

    expect(result.total).toBe(AUDIT_QUERY_COUNT_LIMIT);
    expect(result.totalIsCapped).toBe(true);
    expect(result.entries.map((entry) => entry.items)).toEqual(
      Array.from({ length: 25 }, (_, index) => 1_774 - index),
    );
    expect(result.entries[0]?.path).toBe('/inventory/1774/مرحبا');
  });
});
