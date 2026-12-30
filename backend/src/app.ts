import { SandboxClient } from './paypal-client.js';
import { registerPayPal } from './paypal.js';
import { registerWebsiteDomains } from './website-domains.js';
import { registerWebsiteLanguages } from './website-languages.js';
import { registerPhotos } from './photos.js';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { randomUUID } from 'node:crypto';
import { ApiError, errorBody } from './errors.js';
import { registerPlatformTraffic } from './platform-traffic.js';
import { registerAdmin } from './admin.js';
import { registerAuth } from './auth.js';
import { registerRestaurants } from './restaurant.js';
import { registerAssets } from './assets.js';
import { registerWebsites } from './website.js';
import { registerMenus } from './menu.js';
import { registerReservations } from './reservation.js';
import { registerAnalytics } from './analytics.js';
import { registerAiUsage } from './ai-usage.js';
import { registerBilling } from './billing.js';
import { registerWebsiteContent } from './website-content.js';
import { registerConversation } from './conversation.js';

export function createApp({ pool, config, paypalFetch }: { pool: Pool; config: Config; paypalFetch?: typeof fetch }) {
  const app = Fastify({
    bodyLimit: 32768, requestTimeout: 30000, connectionTimeout: 60000,
    trustProxy: false, requestIdHeader: false, genReqId: () => randomUUID(),
    logger: config.nodeEnv === 'test' ? false : {
      level: 'info',
      redact: { paths: ['req.headers.cookie', 'req.headers.authorization', 'req.headers["x-csrf-token"]', 'res.headers["set-cookie"]', 'password', 'token', 'DATABASE_URL', 'MIGRATION_DATABASE_URL', 'TOKEN_PEPPER', 'CURSOR_SECRET', 'OUTBOX_ENCRYPTION_KEY', 'SMTP_PASS', 'POSTMARK_SERVER_TOKEN', 'DEEPSEEK_API_KEY'], censor: '[已脱敏]' },
      serializers: { req: req => ({ method: req.method, id: req.id }), res: res => ({ statusCode: res.statusCode }) },
    },
  });
  app.register(cookie);
  app.register(helmet, { global: true, contentSecurityPolicy: { directives: { imgSrc: ["'self'", 'data:', 'blob:'] } } });
  app.register(rateLimit, { max: 100, timeWindow: '1 minute' });
  app.addHook('onRoute', options => {
    // Separate frequent read-only progress checks from writes and auth limits.
    if (options.method === 'GET' && /^\/api\/v1\/restaurants\/:restaurantId\/(?:conversation|website|menu|photo-candidates\/:\w+)$/.test(options.url)) {
      options.config = { ...options.config, rateLimit: { max: 180, timeWindow: '1 minute' } };
    }
    if (options.url.startsWith('/api/v1/auth/') && options.method === 'POST') options.config = { ...options.config, rateLimit: { max: 20, timeWindow: '1 minute' } };
  });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('Cache-Control', 'no-store').header('X-Request-Id', request.id);
    const path = request.url.split('?')[0] ?? '';
    const rawUpload = request.method === 'POST' && /^\/api\/v1\/restaurants\/[A-Za-z0-9_-]{16,64}\/assets$/.test(path);
    const hasBody = ['POST', 'PATCH', 'PUT'].includes(request.method) && !path.endsWith('/auth/logout') && !rawUpload;
    if (hasBody && !/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new ApiError(415);
  });
  app.addHook('preHandler', async () => { await pool.query('SELECT 1'); });
  app.addHook('onSend', async (_request, reply, payload) => {
    const etag = reply.getHeader('ETag');
    // HTTP intermediaries may weaken ETag when applying gzip. Preserve the origin's
    // logical revision separately; the client sends this exact strong token in If-Match.
    // Never copy request headers or construct a revision from a client's payload.
    if (reply.statusCode >= 200 && reply.statusCode < 300 && typeof etag === 'string' &&
        /^"(?:restaurant|asset)-[A-Za-z0-9_-]{16,64}-v[1-9][0-9]*"$/.test(etag)) {
      reply.header('X-Resource-ETag', etag);
    }
    return payload;
  });
  app.setErrorHandler<FastifyError>((error, request, reply) => {
    let status = 503;
    if (error instanceof ApiError) status = error.status;
    else if (error.statusCode === 429) status = 429;
    else if (error.statusCode === 415) status = 415;
    else if (error.statusCode === 413) status = 413;
    else if (error.statusCode === 400) status = 400;
    if (status === 401) reply.header('WWW-Authenticate', 'Session realm="restaurant-platform"');
    if (status === 429 && !reply.hasHeader('Retry-After')) reply.header('Retry-After', '60');
    if (status === 503) request.log.error({ request_id: request.id }, '后端服务请求失败');
    const body = error instanceof ApiError ? { code: error.code, message: error.message, request_id: request.id, details: error.details } : errorBody(status, request.id);
    reply.code(status).send(body);
  });
  app.setNotFoundHandler((request, reply) => reply.code(404).send(errorBody(404, request.id)));
  app.get('/api/v1/health/ready', async () => ({
    status: 'ready', database: 'postgresql', email_mode: config.emailMode,
    scope: 'merchant-core-assets-websites-reservations-analytics', storage_mode: config.storageMode,
    analytics_enabled: true, analytics_namespace: config.nodeEnv === 'production' ? 'production' : 'local_test',
    ai_metering_mode: 'observation', ai_quota_enforced: false, payment_enabled: config.payments?.enabled ?? false,
    payment_status: config.payments?.status ?? 'disabled',
    billing_catalog_enabled: true, billing_model: 'subscription_with_credit_addons',
    website_content_refresh_enabled: true, website_workbench_enabled: true,
    website_model: config.website?.model ?? 'deepseek-flash', website_model_configured: Boolean(config.website?.apiKey), menu_recognition_enabled: true,
    production_acceptance_complete: false,
  }));
  app.register(async routes => {
    registerAuth(routes, pool, config);
    registerAdmin(routes, pool, config);
    registerPlatformTraffic(routes, pool, config);
    registerRestaurants(routes, pool, config);
    registerWebsiteLanguages(routes, pool, config);
    registerAssets(routes, pool, config);
    registerWebsites(routes, pool, config);
    registerWebsiteDomains(routes, pool, config);
    registerWebsiteContent(routes, pool, config);
    registerMenus(routes, pool, config);
    registerConversation(routes, pool, config);
    registerPhotos(routes, pool, config);
    registerReservations(routes, pool, config);
    registerAnalytics(routes, pool, config);
    registerAiUsage(routes, pool, config);
    registerBilling(routes, pool, config);
    if (config.payments?.sandbox) registerPayPal(routes,pool,config,new SandboxClient(config.payments.sandbox,paypalFetch));
  });
  return app;
}
