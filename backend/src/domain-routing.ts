import { timingSafeEqual } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { normalizeDomain } from './domain-config.js';
import { ApiError } from './errors.js';

export interface DomainRoute { restaurantId: string; hostname: string; slug: string }
const routes = new WeakMap<object, DomainRoute>();
export function requestDomain(request: object): DomainRoute | undefined { return routes.get(request); }
export function requestSiteOrigin(request: object, config: Config): string | undefined {
  const domain = requestDomain(request);
  return domain ? `https://${domain.hostname}` : config.website?.publicOrigin;
}
export async function resolveRequestDomain(request: FastifyRequest, pool: Pool, config: Config): Promise<void> {
  const hostname = request.headers['x-tablefolk-host'];
  const credential = request.headers['x-tablefolk-proxy-key'];
  if (hostname === undefined && credential === undefined) return;
  const secret = config.domains?.proxySecret;
  if (!secret || typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential) || credential.length !== secret.length
    || !timingSafeEqual(Buffer.from(credential), Buffer.from(secret))) throw new ApiError(403, 'DOMAIN_PROXY_INVALID');
  let normalized: string;
  try { normalized = normalizeDomain(hostname); } catch { throw new ApiError(403, 'DOMAIN_PROXY_INVALID'); }
  if (normalized !== hostname) throw new ApiError(403, 'DOMAIN_PROXY_INVALID');
  const row = (await pool.query<{restaurant_id: string; slug: string}>(`SELECT d.restaurant_id,p.slug FROM website_domains d
    JOIN website_publications p ON p.restaurant_id=d.restaurant_id JOIN restaurants r ON r.id=d.restaurant_id
    WHERE d.hostname=$1 AND d.status='active' AND d.ownership_verified AND d.dns_verified
      AND d.hostname_status='active' AND d.ssl_status='active' AND d.checked_at>now()-interval '24 hours'
      AND p.deployment_mode='hosted' AND p.published_version_id IS NOT NULL AND r.status IN ('draft','active')`, [normalized])).rows[0];
  if (!row) throw new ApiError(404, 'DOMAIN_UNAVAILABLE');
  const path = request.url.split('?')[0]!;
  // Only the bound publication and its reservation token routes can be served.
  // Exact ASCII paths reject encoded slugs/separators and cross-tenant access.
  if (path !== '/' && path !== `/s/${row.slug}` && !new RegExp(`^/s/${row.slug}/(?:reserve|go/reserve|events|media/ast_[A-Za-z0-9_-]{24})$`).test(path)
    && !/^\/r\/[A-Za-z0-9_-]{43}(?:\/cancel)?$/.test(path)) throw new ApiError(404);
  routes.set(request, { restaurantId: row.restaurant_id, slug: row.slug, hostname: normalized });
}
export function assertDomainRestaurant(request: object, restaurantId: string): void {
  const route = requestDomain(request);
  if (route && route.restaurantId !== restaurantId) throw new ApiError(404);
}
