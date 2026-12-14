import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';
import {
  appendFile,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, basename } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import type { AuditConfig } from '../config/config.types.js';

const AUDIT_READ_CHUNK_SIZE = 64 * 1024;
export const AUDIT_QUERY_COUNT_LIMIT = 1_000;

const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/**
 * How soon a *failed* prune is retried, deliberately far shorter than
 * `PRUNE_INTERVAL_MS`. `pruneExpiredLogs` used to consume the full hour up
 * front regardless of outcome, so a transient failure (ENOSPC, a briefly
 * read-only mount, a root-owned rotated file) pinned `getHealth().ok` at
 * false — and therefore `/health`/`/diagnostics` at 503 — for up to an hour
 * after the cause was gone, mirroring the resource-probe stickiness fixed by
 * `RESOURCE_PROBE_FAILURE_TTL_MS` in routes/health.route.ts (#28391, #28746).
 */
const PRUNE_RETRY_INTERVAL_MS = 60 * 1000;

function resolveAuditQueryOffset(options: AuditQueryOptions): number {
  // A continuation is a keyset from the previous page, so page offsets would
  // double-skip and are ignored (#38178).
  if (options.continuation) return 0;
  return (options.page - 1) * options.pageSize;
}

function resolveAuditQueryCountLimit(options: AuditQueryOptions): number {
  const offset = resolveAuditQueryOffset(options);
  // Do not let the count cap hide the requested page, and retain one more entry
  // so a capped total still advertises that there may be a following page.
  return Math.max(AUDIT_QUERY_COUNT_LIMIT, offset + options.pageSize + 1);
}

const CONTINUATION_FINGERPRINT_LENGTH = 22;
const MAX_CONTINUATION_TOKEN_LENGTH = 512;

export interface AuditContinuation {
  ts: string;
  fp: string;
  n: number;
}

function fingerprintAuditEntry(entry: AuditEntry): string {
  return createHash('sha256')
    .update(JSON.stringify(entry))
    .digest('base64url')
    .slice(0, CONTINUATION_FINGERPRINT_LENGTH);
}

function continuationKey(entry: AuditEntry): string {
  return `${entry.ts}:${fingerprintAuditEntry(entry)}`;
}

export function encodeAuditContinuation(entry: AuditEntry, n = 1): string {
  return Buffer.from(
    JSON.stringify({ ts: entry.ts, fp: fingerprintAuditEntry(entry), n }),
    'utf8',
  ).toString('base64url');
}

export function parseAuditContinuation(token: string): AuditContinuation | undefined {
  if (token.length === 0 || token.length > MAX_CONTINUATION_TOKEN_LENGTH) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8')) as {
      ts?: unknown;
      fp?: unknown;
      n?: unknown;
    };
    if (typeof parsed.ts !== 'string' || parsed.ts.length === 0) return undefined;
    if (typeof parsed.fp !== 'string' || parsed.fp.length === 0) return undefined;
    if (typeof parsed.n !== 'number' || !Number.isSafeInteger(parsed.n) || parsed.n < 1) {
      return undefined;
    }
    return { ts: parsed.ts, fp: parsed.fp, n: parsed.n };
  } catch {
    return undefined;
  }
}

export interface AuditEntry {
  ts: string;
  method: string;
  path: string;
  query: Record<string, unknown>;
  apiKey: string;
  status: number;
  items: number;
  ms: number;
  ip: string;
}

export interface AuditQueryOptions {
  page: number;
  pageSize: number;
  since?: string;
  continuation?: AuditContinuation;
}

export interface AuditQueryResult {
  entries: AuditEntry[];
  total: number;
  totalIsCapped: boolean;
  continuation: string | null;
}

export interface AuditHealth {
  enabled: boolean;
  ok: boolean;
  lastSuccessfulAppendAt?: string;
  error?: string;
}

export class AuditService {
  private readonly config: AuditConfig;
  private readonly logger?: Pick<FastifyBaseLogger, 'warn'>;
  private writeQueue: Promise<void> = Promise.resolve();
  private lastPruneMs = 0;
  private hasWarnedAboutRotationTruncation = false;
  private lastSuccessfulAppendAt: string | undefined;
  private writeError: string | undefined;
  private rotationError: string | undefined;
  private pruneError: string | undefined;

  constructor(config: AuditConfig, logger?: Pick<FastifyBaseLogger, 'warn'>) {
    this.config = config;
    this.logger = logger;
    if (config.enabled) {
      try {
        this.ensureLogDirectory();
      } catch (error) {
        // Directory creation must not abort process startup: /diagnostics is
        // registered after this constructor, and the HTTP listener opens only
        // after buildApp resolves. Record the failure so operators can see it
        // on a running connector, then retry on the next append.
        this.writeError = errorMessage(error);
        this.logger?.warn(
          { err: error, filePath: config.filePath },
          'Failed to create audit log directory',
        );
      }
    }
  }

  log(entry: AuditEntry): void {
    if (!this.config.enabled) return;

    this.writeQueue = this.writeQueue
      .then(async () => {
        this.ensureLogDirectory();
        await this.rotateIfNeeded();
        // Restored or interrupted logs can omit the trailing newline. The
        // reader parses one JSON value per line, so joining the next record
        // onto that last line drops both entries from /audit-log while
        // diagnostics still report a successful append.
        const prefix = activeFileNeedsRecordSeparator(this.config.filePath) ? '\n' : '';
        const line = prefix + JSON.stringify(entry) + '\n';
        await appendFile(this.config.filePath, line, 'utf-8');
        this.lastSuccessfulAppendAt = new Date().toISOString();
        this.writeError = undefined;
      })
      .catch((error: unknown) => {
        this.writeError = errorMessage(error);
        this.logger?.warn(
          { err: error, filePath: this.config.filePath },
          'Failed to append audit log',
        );
      });
  }

  async flush(): Promise<void> {
    await this.writeQueue;
  }

  getHealth(): AuditHealth {
    if (!this.config.enabled) return { enabled: false, ok: true };

    const error = this.writeError ?? this.rotationError ?? this.pruneError;
    return {
      enabled: true,
      ok: error === undefined,
      ...(this.lastSuccessfulAppendAt
        ? { lastSuccessfulAppendAt: this.lastSuccessfulAppendAt }
        : {}),
      ...(error ? { error } : {}),
    };
  }

  async query(options: AuditQueryOptions): Promise<AuditQueryResult> {
    if (!this.config.enabled) {
      return { entries: [], total: 0, totalIsCapped: false, continuation: null };
    }

    // Reserve the write queue for the complete snapshot, not merely for the
    // writes that happened before this request. A rotation renames every
    // generation, so letting one run between opening the active file and a
    // rotated file can make the same inode appear twice and hide another one.
    const query = this.writeQueue.then(() => this.readEntries(options));
    // A failed read must reach the caller, while later audit writes still need
    // a usable queue.
    this.writeQueue = query.then(
      () => undefined,
      () => undefined,
    );
    return query;
  }

  private async readEntries(options: AuditQueryOptions): Promise<AuditQueryResult> {
    const offset = resolveAuditQueryOffset(options);
    const countLimit = resolveAuditQueryCountLimit(options);
    const entries: AuditEntry[] = [];
    let total = 0;
    let scanned = 0;
    let totalIsCapped = false;
    let remainingCursorSkips = options.continuation?.n ?? 0;
    const seenByKey = new Map<string, number>();
    const bump = (entry: AuditEntry): void => {
      const key = continuationKey(entry);
      seenByKey.set(key, (seenByKey.get(key) ?? 0) + 1);
    };

    const collect = (line: Buffer): boolean => {
      if (line.length === 0) return false;
      try {
        const entry = JSON.parse(line.toString('utf8')) as AuditEntry;
        // Keep scanning past an older entry: a backward clock adjustment can put
        // an older timestamp ahead of newer ones in append order. The shared
        // scan budget below still bounds the walk.
        if (options.since && entry.ts < options.since) {
          scanned++;
          if (scanned >= countLimit) totalIsCapped = true;
          return totalIsCapped;
        }

        const cursor = options.continuation;
        if (cursor && remainingCursorSkips > 0) {
          if (entry.ts > cursor.ts) return false;
          if (entry.ts === cursor.ts && fingerprintAuditEntry(entry) === cursor.fp) {
            remainingCursorSkips--;
            bump(entry);
            return false;
          }
          if (entry.ts >= cursor.ts) return false;
          remainingCursorSkips = 0;
        }

        if (total >= offset && entries.length < options.pageSize) {
          entries.push(entry);
        }
        total++;
        bump(entry);
      } catch {
        // Skip malformed lines
      }
      scanned++;
      if (scanned >= countLimit) totalIsCapped = true;
      return totalIsCapped;
    };

    const dir = dirname(this.config.filePath);
    const base = basename(this.config.filePath);
    const rotatedFiles = (await readdir(dir))
      .map((file) => ({ file, index: Number(file.slice(base.length + 1)) }))
      .filter(
        ({ file, index }) =>
          file.startsWith(`${base}.`) && Number.isSafeInteger(index) && index > 0,
      )
      .sort((left, right) => left.index - right.index)
      .map(({ file }) => join(dir, file));
    const files = [this.config.filePath, ...rotatedFiles];
    let shouldStop = false;

    for (const filePath of files) {
      let file;
      try {
        file = await open(filePath, 'r');
      } catch (error) {
        if (isMissingFileError(error)) continue;
        throw error;
      }

      try {
        const { size } = await file.stat();
        let position = size;
        let remainder = Buffer.alloc(0);

        while (position > 0 && !shouldStop) {
          const bytesToRead = Math.min(AUDIT_READ_CHUNK_SIZE, position);
          position -= bytesToRead;

          const chunk = Buffer.allocUnsafe(bytesToRead);
          let bytesRead = 0;
          while (bytesRead < bytesToRead) {
            const result = await file.read(
              chunk,
              bytesRead,
              bytesToRead - bytesRead,
              position + bytesRead,
            );
            if (result.bytesRead === 0) break;
            bytesRead += result.bytesRead;
          }
          const data =
            remainder.length === 0
              ? chunk.subarray(0, bytesRead)
              : Buffer.concat([chunk.subarray(0, bytesRead), remainder]);

          let lineEnd = data.length;
          for (let index = data.length - 1; index >= 0; index--) {
            if (data[index] !== 0x0a) continue;
            shouldStop = collect(data.subarray(index + 1, lineEnd));
            lineEnd = index;
            if (shouldStop) break;
          }
          remainder = Buffer.from(data.subarray(0, lineEnd));
        }

        if (!shouldStop) shouldStop = collect(remainder);
      } finally {
        await file.close();
      }

      if (shouldStop) break;
    }

    const last = entries[entries.length - 1];
    const continuation =
      last && total > offset + entries.length
        ? encodeAuditContinuation(last, seenByKey.get(continuationKey(last)) ?? 1)
        : null;

    return { entries, total, totalIsCapped, continuation };
  }

  private ensureLogDirectory(): void {
    const dir = dirname(this.config.filePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
  }

  private async rotateIfNeeded(): Promise<void> {
    try {
      const stats = await stat(this.config.filePath);
      const sizeMB = stats.size / (1024 * 1024);

      if (sizeMB >= this.config.maxFileSizeMB) {
        const dir = dirname(this.config.filePath);
        const base = basename(this.config.filePath);

        const oldestFile = join(dir, `${base}.${this.config.maxFiles}`);
        const oldestStats = await stat(oldestFile).catch((error: unknown) => {
          if (isMissingFileError(error)) return undefined;
          throw error;
        });
        const willDiscardOldest =
          this.config.maxFiles === 1 ||
          (await stat(join(dir, `${base}.${this.config.maxFiles - 1}`))
            .then(() => true)
            .catch((error: unknown) => {
              if (isMissingFileError(error)) return false;
              throw error;
            }));
        if (
          oldestStats &&
          willDiscardOldest &&
          !this.hasWarnedAboutRotationTruncation &&
          Date.now() - oldestStats.mtimeMs < this.config.retentionDays * 24 * 60 * 60 * 1000
        ) {
          this.hasWarnedAboutRotationTruncation = true;
          this.logger?.warn(
            {
              filePath: this.config.filePath,
              maxFiles: this.config.maxFiles,
              maxFileSizeMB: this.config.maxFileSizeMB,
              retentionDays: this.config.retentionDays,
            },
            'Audit log rotation is discarding a file before its retention period; increase maxFiles or maxFileSizeMB to retain more history',
          );
        }

        // Shift existing rotated files, replacing the oldest generation when at capacity.
        for (let i = this.config.maxFiles - 1; i >= 1; i--) {
          const from = join(dir, `${base}.${i}`);
          const to = join(dir, `${base}.${i + 1}`);
          try {
            await rename(from, to);
          } catch (error) {
            if (!isMissingFileError(error)) throw error;
          }
        }

        await rename(this.config.filePath, join(dir, `${base}.1`));
      }
      this.rotationError = undefined;
    } catch (error) {
      // Rotation failures must not prevent audit appends, but readiness must surface them.
      if (isMissingFileError(error)) {
        // There is nothing to rotate until the first append creates the file.
        this.rotationError = undefined;
      } else {
        this.rotationError = errorMessage(error);
        this.logger?.warn(
          { err: error, filePath: this.config.filePath },
          'Failed to rotate audit log',
        );
      }
    }

    // Retention is time-based, so it must not depend on a size-triggered rotation.
    const now = Date.now();
    if (now - this.lastPruneMs > PRUNE_INTERVAL_MS) {
      const pruneSucceeded = await this.pruneExpiredLogs();
      // A successful prune waits the full interval before running again. A
      // failed prune backs off only briefly, so `lastPruneMs` is walked
      // forward just enough to schedule a retry `PRUNE_RETRY_INTERVAL_MS`
      // from now, instead of pinning `pruneError` (and therefore /health)
      // for the rest of the hour.
      this.lastPruneMs = pruneSucceeded ? now : now - (PRUNE_INTERVAL_MS - PRUNE_RETRY_INTERVAL_MS);
    }
  }

  private async pruneExpiredLogs(): Promise<boolean> {
    const dir = dirname(this.config.filePath);
    const base = basename(this.config.filePath);
    const maxAgeMs = this.config.retentionDays * 24 * 60 * 60 * 1000;
    const now = Date.now();

    try {
      await this.pruneActiveFile(now, maxAgeMs);
      const files = await readdir(dir);
      for (const file of files) {
        // Match only connector-generated numbered generations (`<base>.<n>`)
        // and orphaned retention temps (`.<base>.retention-<pid>-<ts>`). A
        // broad `<base>.` prefix also matches operator copies such as
        // `<base>.backup` and would unlink them once mtime is past the
        // cutoff (#40821). Numbered matching matches the continuation
        // reader; orphan temps still need their own prefix because the
        // leading dot means they never match `<base>.` (#28746).
        const generation = Number(file.slice(base.length + 1));
        const isRotatedFile =
          file.startsWith(`${base}.`) && Number.isSafeInteger(generation) && generation > 0;
        const isOrphanedRetentionTemp = file.startsWith(`.${base}.retention-`);
        if (isRotatedFile || isOrphanedRetentionTemp) {
          const filePath = join(dir, file);
          const stats = await stat(filePath);
          if (now - stats.mtimeMs > maxAgeMs) {
            await unlink(filePath);
          }
        }
      }
      this.pruneError = undefined;
      return true;
    } catch (error) {
      this.pruneError = errorMessage(error);
      this.logger?.warn(
        { err: error, filePath: this.config.filePath },
        'Failed to prune audit logs',
      );
      return false;
    }
  }

  private async pruneActiveFile(now: number, maxAgeMs: number): Promise<void> {
    const fileStats = await stat(this.config.filePath).catch((error: unknown) => {
      if (isMissingFileError(error)) return undefined;
      throw error;
    });
    if (!fileStats || !fileStats.isFile()) return;

    let content: string;
    content = await readFile(this.config.filePath, 'utf8');
    const lines = content.split('\n');
    const retainedLines = lines.filter((line) => !this.isExpiredAuditEntry(line, now, maxAgeMs));
    if (retainedLines.length === lines.length) return;

    const temporaryPath = join(
      dirname(this.config.filePath),
      `.${basename(this.config.filePath)}.retention-${process.pid}-${Date.now()}`,
    );
    try {
      await writeFile(temporaryPath, retainedLines.join('\n'), { encoding: 'utf8', flag: 'w' });
      await rename(temporaryPath, this.config.filePath);
    } catch (error) {
      // A failure between the write and the rename must not leave the
      // partial temp file behind: it starts with a dot, so it would
      // otherwise never match the sweep's `<base>.` filter and orphan
      // forever inside the logs volume.
      await unlink(temporaryPath).catch(() => {
        // Best-effort cleanup: the write may never have created the file.
      });
      throw error;
    }
  }

  private isExpiredAuditEntry(line: string, now: number, maxAgeMs: number): boolean {
    if (!line) return false;
    try {
      const timestamp = Date.parse((JSON.parse(line) as AuditEntry).ts);
      return !Number.isNaN(timestamp) && now - timestamp > maxAgeMs;
    } catch {
      // Preserve malformed lines: they cannot be safely classified by age.
      return false;
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function activeFileNeedsRecordSeparator(filePath: string): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, 'r');
  } catch (error) {
    if (isMissingFileError(error)) return false;
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size === 0) return false;
    const lastByte = Buffer.alloc(1);
    const bytesRead = readSync(fd, lastByte, 0, 1, stats.size - 1);
    return bytesRead === 1 && lastByte[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
