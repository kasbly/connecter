import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import type { ConnectorConfig } from './config/config.types.js';
import type { DatabaseAdapter } from './db/adapter.interface.js';
import { createApiKeyGuard, findMatchingKey, isApiKeyExempt } from './auth/api-key.guard.js';
import { AuditService } from './audit/audit.service.js';
import { getClientIp } from './middleware/client-ip.js';
import { buildRateLimitOptions } from './middleware/rate-limiter.js';
import { UNMAPPED_STATUS_FALLBACK } from './mapping/field-mapper.js';
import {
  createResourceHealthCheck,
  isTransientProbeError,
  registerHealthRoute,
  type ResourceHealthCheck,
} from './routes/health.route.js';
import { registerInventoryRoutes } from './routes/inventory.route.js';
import { registerAuditLogRoute } from './routes/audit-log.route.js';

export interface AppDeps {
  config: ConnectorConfig;
  dbAdapter: DatabaseAdapter;
  getResourceHealth?: ResourceHealthCheck;
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config, dbAdapter } = deps;
  const getResourceHealth =
    deps.getResourceHealth ?? createResourceHealthCheck(dbAdapter, config.resources.inventory);

  // SECURITY: trustProxy stays false — the connector is merchant-self-hosted
  // with no guaranteed reverse proxy in front of it, so `request.ip` must
  // reflect the real socket peer, not an attacker-controlled
  // X-Forwarded-For header. Forwarded headers are honored only through
  // getClientIp(), which checks the socket peer against
  // `config.server.trustedProxies` before trusting them (see
  // middleware/client-ip.ts).
  const app = Fastify({
    logger: {
      level: 'info',
    },
    trustProxy: false,
  });

  if (!config.resources.inventory.fields['status']) {
    app.log.warn(
      `Inventory status is not mapped; every listing will be reported as ${UNMAPPED_STATUS_FALLBACK}. ` +
        'Map resources.inventory.fields.status if some listings are not available.',
    );
  }

  // Rate limiting — keyed on the trust-aware client IP, not the spoofable
  // Fastify-derived request.ip (see middleware/rate-limiter.ts).
  await app.register(
    rateLimit,
    buildRateLimitOptions(config.rateLimit, config.server.trustedProxies),
  );

  // The plugin attaches its check to each registered route only, so unknown
  // paths need it here or they would take unlimited key guesses (401 vs 404).
  const limitUnknownRoute = app.rateLimit();
  app.addHook('onRequest', async function (request, reply) {
    if (request.is404) await limitUnknownRoute.call(this, request, reply);
  });

  // API key auth (skip /health). Must stay on a later hook than `onRequest`:
  // the limiter's check is a route-level `onRequest` hook, which runs after
  // every app-level one whatever the registration order, so a guard there would
  // answer 401 before the request was ever counted.
  const apiKeyGuard = createApiKeyGuard(config.auth);
  app.addHook('preParsing', (request, reply, _payload, done) => {
    apiKeyGuard(request, reply, done);
  });

  // Global error handler — never expose SQL or stack traces
  app.setErrorHandler((error: Error & { code?: string; statusCode?: number }, _request, reply) => {
    // A statement timeout (SQLSTATE 57014), exhausted pool, or dropped
    // connection is a bounded, temporary database interruption. Report it as
    // 503 — the same transient class `/health` uses — so callers can retry
    // instead of receiving an opaque generic 500. `isTransientProbeError`
    // also walks `cause`, so wrapped driver errors are recognised.
    const statusCode =
      (error.statusCode ?? 500) >= 500 && isTransientProbeError(error)
        ? 503
        : (error.statusCode ?? 500);
    app.log.error({ err: error }, 'Request error');

    void reply.code(statusCode).send({
      error: statusCode >= 500 ? 'Internal server error' : error.message,
    });
  });

  // Audit service
  const auditService = new AuditService(config.audit, app.log);
  app.addHook('onResponse', async (request, reply) => {
    const path = request.url.split('?')[0] ?? request.url;
    // `/health` (and any other route the API-key guard deliberately lets through
    // unauthenticated) is an infra liveness probe, not merchant/Kasbly traffic. The
    // Docker healthcheck alone hits it every 30s — logging it drowns real API calls
    // out of the bounded audit-log scan window. Liveness already has its own signal
    // via GET /diagnostics (`audit: ok | degraded`).
    if (isApiKeyExempt(path)) return;

    const auditRequest = request as FastifyRequest & {
      apiKeyLabel?: string;
      auditItems?: number;
    };

    // A 429 is sent before the key guard runs, so match the key here to keep the
    // caller's label on throttled requests.
    const presentedKey = request.headers['x-api-key'];
    const presentedKeyLabel =
      typeof presentedKey === 'string'
        ? findMatchingKey(presentedKey, config.auth.apiKeys)?.label
        : undefined;

    auditService.log({
      ts: new Date().toISOString(),
      method: request.method,
      path,
      query: request.query as Record<string, unknown>,
      apiKey: auditRequest.apiKeyLabel ?? presentedKeyLabel ?? 'unknown',
      status: reply.statusCode,
      items: auditRequest.auditItems ?? 0,
      ms: reply.elapsedTime,
      ip: getClientIp(request, config.server.trustedProxies),
    });
  });
  app.addHook('onClose', async () => {
    await auditService.flush();
  });

  // Routes
  registerHealthRoute(app, dbAdapter, getResourceHealth, () => auditService.getHealth());
  registerInventoryRoutes(app, {
    dbAdapter,
    resourceConfig: config.resources.inventory,
    getResourceHealth,
  });
  registerAuditLogRoute(app, auditService);

  return app;
}
