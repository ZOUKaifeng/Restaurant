import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import { authenticatePassword, lockLoginUser } from './auth.js';
import { id, transaction } from './db.js';
import { ApiError } from './errors.js';
import { cookieOptions, csrf, digest, requireOrigin, secret, validCsrf } from './security.js';
import { adminReport } from './admin-reports.js';

export const ADMIN_COOKIE = '__Host-tablefolk_admin';
const LOGIN_COOKIE = '__Host-tablefolk_admin_login';
const cookie = { ...cookieOptions, sameSite: 'strict' as const };
const lifetime = 8 * 3600;
const idle = 30 * 60;

type Admin = { id: string; email: string; expires: Date; deadline: Date };
function sessionKey(request: FastifyRequest, config: Config) {
  const value = request.cookies[ADMIN_COOKIE];
  // Merchant sessions use a separate HMAC purpose and a plain hex digest.
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? 'admin:' + digest(config, value, 'admin-session') : null;
}
function sessionView(admin: Admin, key: string, config: Config) {
  return { email: admin.email, deadline: admin.deadline, csrf_token: csrf(config, key, admin.expires) };
}
async function auditSession(db: PoolClient, uid: string, action: 'login' | 'logout', requestId: string) {
  await db.query(`INSERT INTO audit_logs(id,actor_type,actor_user_id,action,entity_type,entity_id,request_id,outcome)
    VALUES($1,'platform_admin',$2,$3,'user',$2,$4,'success')`, [id('aud'), uid, action, requestId]);
}
async function requireAdmin(db: PoolClient, key: string) {
  // Renew only on interactive requests, never on a client-side timer. Recheck the
  // live role, account status, absolute lifetime and idle timeout at the same time.
  const result = await db.query<Admin>(`UPDATE auth_sessions s SET last_seen_at=clock_timestamp(),updated_at=clock_timestamp()
    FROM users u WHERE u.id=s.user_id AND u.platform_role='admin' AND u.status='active' AND u.email_verified_at IS NOT NULL
    AND s.session_scope='admin' AND s.session_secret_hash=$1 AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp()
    AND s.last_seen_at>clock_timestamp()-$2*interval '1 second'
    RETURNING u.id,u.email,s.expires_at AS expires,least(s.expires_at,s.last_seen_at+$2*interval '1 second') AS deadline`, [key,idle]);
  if (!result.rows[0]) throw new ApiError(401);
  return result.rows[0];
}

export function registerAdmin(app: FastifyInstance, pool: Pool, config: Config) {
  const origin = config.adminOrigin;
  if (!origin) return;
  const host = new URL(origin).host;
  const adminConfig = { ...config, appOrigin: origin };
  app.register(async routes => {
    routes.addHook('onRequest', async request => {
      if (request.headers.host?.toLowerCase() !== host) throw new ApiError(404);
      requireOrigin(request, adminConfig, request.method === 'GET');
      if (Object.keys(request.query as object).length) throw new ApiError(400);
    });

    routes.get('/session', async (request, reply) => {
      const key = sessionKey(request, config);
      if (key) {
        try {
          const admin = await transaction(pool, db => requireAdmin(db, key));
          return sessionView(admin, key, config);
        } catch (error) {
          if (!(error instanceof ApiError && error.status === 401)) throw error;
          reply.clearCookie(ADMIN_COOKIE, cookie);
        }
      }
      const saved = request.cookies[LOGIN_COOKIE];
      const nonce = saved && /^[A-Za-z0-9_-]{43}$/.test(saved) ? saved : secret();
      reply.setCookie(LOGIN_COOKIE, nonce, { ...cookie, maxAge: 1800 });
      return { email: null, csrf_token: csrf(config, 'admin-login:' + nonce, new Date(Date.now() + 1800000)) };
    });

    routes.post('/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (request, reply) => {
      const nonce = request.cookies[LOGIN_COOKIE];
      if (!nonce || !validCsrf(config, 'admin-login:' + nonce, request.headers['x-csrf-token'])) throw new ApiError(403);
      const credentials = await authenticatePassword(pool, request.body);
      const token = secret(), key = 'admin:' + digest(config, token, 'admin-session');
      const admin = await transaction(pool, async db => {
        const user = await lockLoginUser(db, credentials);
        if (user.platform_role !== 'admin' || user.status !== 'active' || !user.email_verified_at) throw new ApiError(401);
        const previous = sessionKey(request, config);
        if (previous) await db.query(`UPDATE auth_sessions SET revoked_at=now(),updated_at=now()
          WHERE session_scope='admin' AND session_secret_hash=$1 AND revoked_at IS NULL`, [previous]);
        const times = await db.query(`INSERT INTO auth_sessions(id,user_id,session_scope,session_secret_hash,expires_at,last_seen_at)
          VALUES($1,$2,'admin',$3,clock_timestamp()+$4*interval '1 second',clock_timestamp())
          RETURNING expires_at AS expires,last_seen_at+$5*interval '1 second' AS deadline`, [id('ses'), user.id, key, lifetime, idle]);
        await auditSession(db, user.id, 'login', request.id);
        return { id: user.id, email: user.email, ...times.rows[0] };
      });
      reply.clearCookie(LOGIN_COOKIE, cookie);
      reply.setCookie(ADMIN_COOKIE, token, { ...cookie, maxAge: lifetime });
      return sessionView(admin, key, config);
    });

    // Both endpoints are POST so sensitive searches stay out of URLs and logs.
    routes.post('/reports/:section', async request => {
      const key = sessionKey(request, config);
      if (!key) throw new ApiError(401);
      if (!validCsrf(config, key, request.headers['x-csrf-token'])) throw new ApiError(403);
      return transaction(pool, async db => {
        const admin = await requireAdmin(db, key);
        const { section } = request.params as { section: string };
        const data = await adminReport(db, config, section, request.body);
        return { ...data, deadline: admin.deadline, generated_at: new Date() };
      });
    });
    routes.post('/logout', async (request, reply) => {
      const key = sessionKey(request, config);
      if (!key) throw new ApiError(401);
      if (!validCsrf(config, key, request.headers['x-csrf-token'])) throw new ApiError(403);
      await transaction(pool, async db => {
        const admin = await requireAdmin(db, key);
        await db.query("UPDATE auth_sessions SET revoked_at=now(),updated_at=now() WHERE session_secret_hash=$1 AND session_scope='admin'", [key]);
        await auditSession(db, admin.id, 'logout', request.id);
      });
      reply.clearCookie(ADMIN_COOKIE, cookie);
      return reply.code(204).send();
    });
  }, { prefix: '/api/v1/admin' });
}
