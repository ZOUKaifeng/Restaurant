import { randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import { websiteDeploymentMode } from './config.js';
import { audit, id } from './db.js';
import { ApiError } from './errors.js';
import { requireSession, requireWrite, lockAuthenticated } from './security.js';
import { ownedWebsiteRestaurant } from './website-access.js';
import { normalizeDomain } from './domain-config.js';
import { cloudflareProvider, domainDns, dnsMatches, providerDnsRecords, type DomainProvider, type DomainDns, type DnsRecord } from './cloudflare-domains.js';

export interface WebsiteDomain {
  id: string; restaurant_id: string; hostname: string; verification_token: string; provider_id: string | null;
  status: 'pending' | 'active' | 'error' | 'deleting'; hostname_status: string; ssl_status: string;
  ownership_verified: boolean; dns_verified: boolean; dns_records: DnsRecord[]; last_error: string | null; checked_at: Date | null;
}
export async function readDomain(db: Pool | PoolClient, rid: string): Promise<WebsiteDomain | null> {
  return (await db.query<WebsiteDomain>('SELECT * FROM website_domains WHERE restaurant_id=$1', [rid])).rows[0] ?? null;
}
export function domainView(row: WebsiteDomain | null, config: Config) {
  const fresh = row?.checked_at && row.checked_at.getTime() > Date.now() - 86400000;
  const connected = row?.status === 'active' && fresh;
  return { available: Boolean(config.domains?.apiToken && websiteDeploymentMode(config) === 'hosted'), domain: row ? {
    id: row.id, hostname: row.hostname, status: row.status === 'active' && !fresh ? 'pending' : row.status,
    hostname_status: row.hostname_status, ssl_status: row.ssl_status, ownership_verified: row.ownership_verified,
    dns_verified: row.dns_verified, checked_at: row.checked_at?.toISOString() ?? null, last_error: row.last_error,
    url: connected ? `https://${row.hostname}/` : null,
    records: [
      { type: 'TXT', name: `_tablefolk.${row.hostname}`, value: row.verification_token },
      ...(config.domains ? [{ type: 'CNAME', name: row.hostname, value: config.domains.cnameTarget }] : []),
      ...row.dns_records,
    ],
  } : null };
}
// A dedicated session lock serializes provider operations across API requests and workers.
// No database transaction remains open during network calls. A crash releases the lock;
// retry discovers an already-created provider hostname before creating a new one.
async function withDomainLock<T>(pool: Pool, rid: string, run: (db: PoolClient) => Promise<T>): Promise<T> {
  const db = await pool.connect();
  let locked = false, destroyed = false;
  try {
    locked = (await db.query('SELECT pg_try_advisory_lock(771044,hashtext($1)) AS locked', [rid])).rows[0].locked;
    if (!locked) throw new ApiError(409, 'DOMAIN_BUSY');
    return await run(db);
  } finally {
    if (locked) {
      try { await db.query('SELECT pg_advisory_unlock(771044,hashtext($1))', [rid]); }
      catch { db.release(true); destroyed = true; }
    }
    if (!destroyed) db.release();
  }
}
export async function reconcileDomain(db: PoolClient, config: Config, row: WebsiteDomain,
  provider: DomainProvider, dns: DomainDns): Promise<void> {
  const settings = config.domains!;
  try {
    if (row.status === 'deleting') {
      // Only delete IDs created/adopted after this binding's unique TXT proof.
      const providerId = row.provider_id ?? (row.ownership_verified ? (await provider.find(row.hostname))?.id : undefined);
      if (providerId) await provider.remove(providerId);
      await db.query('DELETE FROM website_domains WHERE id=$1 AND status=\'deleting\'', [row.id]);
      return;
    }
    const ownership = (await dns.txt(`_tablefolk.${row.hostname}`).catch((): string[] => [])).includes(row.verification_token);
    const routed = await dnsMatches(dns, row.hostname, settings.cnameTarget);
    if (!ownership) {
      await db.query(`UPDATE website_domains SET status='pending',ownership_verified=false,dns_verified=$2,
        last_error='DOMAIN_OWNERSHIP_PENDING',checked_at=now(),updated_at=now() WHERE id=$1`, [row.id, routed]);
      return;
    }
    // Fail closed before refreshing external state, including timeouts.
    await db.query(`UPDATE website_domains SET status='pending',ownership_verified=true,dns_verified=$2,updated_at=now() WHERE id=$1`, [row.id, routed]);
    let remote = row.provider_id ? await provider.get(row.provider_id) : await provider.find(row.hostname);
    if (!remote) remote = await provider.create(row.hostname);
    if (remote.hostname !== row.hostname) throw new ApiError(503, 'DOMAIN_PROVIDER_INVALID');
    // Persist ID before follow-up checks, so disconnect can always retry deletion.
    await db.query('UPDATE website_domains SET provider_id=$2 WHERE id=$1', [row.id, remote.id]);
    const active = routed && remote.status === 'active' && remote.ssl?.status === 'active';
    await db.query(`UPDATE website_domains SET status=$2,hostname_status=$3,ssl_status=$4,dns_records=$5,
      last_error=NULL,checked_at=now(),updated_at=now() WHERE id=$1`,
    [row.id, active ? 'active' : 'pending', remote.status, remote.ssl?.status ?? 'pending', JSON.stringify(providerDnsRecords(remote))]);
  } catch (error) {
    await db.query(`UPDATE website_domains SET status=CASE WHEN status='deleting' THEN status ELSE 'error' END,
      last_error='DOMAIN_CHECK_FAILED',checked_at=now(),updated_at=now() WHERE id=$1`, [row.id]);
    throw error instanceof ApiError ? error : new ApiError(503, 'DOMAIN_CHECK_FAILED');
  }
}
export function registerWebsiteDomains(app: FastifyInstance, pool: Pool, config: Config,
  dependencies: { provider?: DomainProvider; dns?: DomainDns } = {}) {
  const path = '/api/v1/restaurants/:restaurantId/website-domain';
  for (const action of ['read','bind','check','disconnect'] as const) app.route({
    method: action === 'read' ? 'GET' : 'POST', url: path + (action === 'read' ? '' : `/${action}`),
    config: { rateLimit: { max: action === 'read' ? 60 : 10, timeWindow: '1 minute' } },
    handler: async (request) => {
      const session = action === 'read' ? await requireSession(pool, config, request) : (await requireWrite(pool, config, request))!;
      const rid = (request.params as { restaurantId: string }).restaurantId;
      if (!/^rst_[A-Za-z0-9_-]{24}$/.test(rid) || Object.keys(request.query as object).length) throw new ApiError(400);
      await ownedWebsiteRestaurant(pool, session.user.id, rid);
      if (!config.domains?.apiToken || websiteDeploymentMode(config) !== 'hosted') {
        if (action === 'read') return { available: false, domain: null };
        throw new ApiError(503, 'DOMAINS_UNCONFIGURED');
      }
      if (action === 'read') return domainView(await readDomain(pool, rid), config);
      const body = request.body as Record<string, unknown>;
      const key = action === 'bind' ? 'hostname' : 'id';
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1 || typeof body[key] !== 'string') throw new ApiError(422);
      const hostname = action === 'bind' ? normalizeDomain(body.hostname) : '';
      if (hostname && (hostname === config.domains.platformDomain || hostname.endsWith(`.${config.domains.platformDomain}`)
        || [new URL(config.appOrigin).hostname, new URL(config.website!.publicOrigin).hostname, config.adminOrigin && new URL(config.adminOrigin).hostname].includes(hostname))) throw new ApiError(422, 'DOMAIN_RESERVED');
      return withDomainLock(pool, rid, async db => {
        await db.query('BEGIN');
        try {
          const tx = db;
          await lockAuthenticated(tx, config, session);
          const restaurant = await ownedWebsiteRestaurant(tx, session.user.id, rid, true);
          if (action !== 'disconnect' && !['draft','active'].includes(restaurant.status)) throw new ApiError(409, 'RESTAURANT_UNAVAILABLE');
          const existing = await readDomain(tx, rid);
          if (action === 'bind') {
            if (existing && (existing.hostname !== hostname || existing.status === 'deleting')) throw new ApiError(409, 'DOMAIN_ALREADY_BOUND');
            if (!existing) {
              const inserted = await tx.query(`INSERT INTO website_domains(id,restaurant_id,hostname,verification_token)
                VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id`, [id('dom'), rid, hostname, `tablefolk-${randomBytes(24).toString('hex')}`]);
              if (!inserted.rowCount) throw new ApiError(409, 'DOMAIN_ALREADY_BOUND');
              await audit(tx, session.user.id, 'update_restaurant', rid, request.id, ['website_domain'], rid);
            }
          } else {
            if (!existing || existing.id !== body.id) throw new ApiError(409, 'DOMAIN_CHANGED');
            if (action === 'disconnect') {
              await tx.query("UPDATE website_domains SET status='deleting',updated_at=now() WHERE id=$1", [existing.id]);
              await audit(tx, session.user.id, 'update_restaurant', rid, request.id, ['website_domain'], rid);
            }
          }
          await db.query('COMMIT');
        } catch (error) {
          await db.query('ROLLBACK');
          throw error;
        }
        const row = await readDomain(db, rid);
        // Bind stores the intent first. No provider request occurs before TXT proof.
        if (row && action !== 'bind') await reconcileDomain(db, config, row,
          dependencies.provider ?? cloudflareProvider(config.domains!), dependencies.dns ?? domainDns());
        return domainView(await readDomain(db, rid), config);
      });
    },
  });
}
export async function runDomainChecks(pool: Pool, config: Config): Promise<void> {
  if (!config.domains?.apiToken) return;
  const rows = (await pool.query<WebsiteDomain>(`SELECT * FROM website_domains
    WHERE checked_at IS NULL OR checked_at < now()-interval '5 minutes'
    ORDER BY checked_at NULLS FIRST LIMIT 5`)).rows;
  for (const row of rows) {
    try {
      await withDomainLock(pool, row.restaurant_id, async db => {
        const current = await readDomain(db, row.restaurant_id);
        if (current && current.id === row.id) await reconcileDomain(db, config, current, cloudflareProvider(config.domains!), domainDns());
      });
    } catch { /* Persisted state is visible to the merchant; next batch retries. */ }
  }
}
