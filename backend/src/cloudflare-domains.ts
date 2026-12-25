import { Resolver } from 'node:dns/promises';
import type { DomainConfig } from './domain-config.js';
import { ApiError } from './errors.js';

export interface DnsRecord { type: 'TXT' | 'CNAME'; name: string; value: string }
export interface CloudflareHostname {
  id: string; hostname: string; status: string;
  ownership_verification?: { type: string; name: string; value: string };
  ssl?: { status?: string; validation_records?: Array<{ txt_name?: string; txt_value?: string; cname_name?: string; cname_target?: string }> };
}
export interface DomainProvider {
  find(hostname: string): Promise<CloudflareHostname | null>;
  create(hostname: string): Promise<CloudflareHostname>;
  get(id: string): Promise<CloudflareHostname | null>;
  remove(id: string): Promise<void>;
}
export function cloudflareProvider(config: DomainConfig): DomainProvider {
  async function call(path: string, method = 'GET', body?: unknown): Promise<any> {
    if (!config.apiToken) throw new ApiError(503, 'DOMAINS_UNCONFIGURED');
    let response: Response;
    try {
      response = await fetch(`https://api.cloudflare.com/client/v4/zones/${config.zoneId}/custom_hostnames${path}`, {
        method, headers: { Authorization: `Bearer ${config.apiToken}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(7000), redirect: 'error',
      });
    } catch { throw new ApiError(503, 'DOMAIN_PROVIDER_UNAVAILABLE'); }
    if (response.status === 404 && method !== 'POST') return null;
    const result = await response.json().catch(() => null) as any;
    if (!response.ok || result?.success !== true) throw new ApiError(503, 'DOMAIN_PROVIDER_UNAVAILABLE');
    return result.result;
  }
  function checked(value: any): CloudflareHostname {
    if (!value || typeof value.id !== 'string' || !/^[a-f0-9-]{32,36}$/.test(value.id) || typeof value.hostname !== 'string'
      || typeof value.status !== 'string' || !value.ssl || typeof value.ssl.status !== 'string') throw new ApiError(503, 'DOMAIN_PROVIDER_INVALID');
    return value;
  }
  return {
    async find(hostname) {
      const rows = await call(`?hostname=${encodeURIComponent(hostname)}`);
      if (!Array.isArray(rows)) throw new ApiError(503, 'DOMAIN_PROVIDER_INVALID');
      const exact = rows.filter(row => row.hostname === hostname);
      if (exact.length > 1) throw new ApiError(503, 'DOMAIN_PROVIDER_INVALID');
      return exact[0] ? checked(exact[0]) : null;
    },
    async create(hostname) { return checked(await call('', 'POST', { hostname, ssl: { method: 'txt', type: 'dv', settings: { min_tls_version: '1.2' } } })); },
    async get(id) { const row = await call(`/${encodeURIComponent(id)}`); return row ? checked(row) : null; },
    async remove(id) { await call(`/${encodeURIComponent(id)}`, 'DELETE'); },
  };
}
export function providerDnsRecords(host: CloudflareHostname): DnsRecord[] {
  const rows: DnsRecord[] = [];
  const own = host.ownership_verification;
  if (own?.type === 'txt' && own.name && own.value) rows.push({ type: 'TXT', name: own.name, value: own.value });
  for (const row of host.ssl?.validation_records ?? []) {
    if (row.txt_name && row.txt_value) rows.push({ type: 'TXT', name: row.txt_name, value: row.txt_value });
    if (row.cname_name && row.cname_target) rows.push({ type: 'CNAME', name: row.cname_name, value: row.cname_target });
  }
  return rows.filter((r, i) => rows.findIndex(other => JSON.stringify(other) === JSON.stringify(r)) === i);
}
export interface DomainDns { txt(name: string): Promise<string[]>; cname(name: string): Promise<string[]> }
export function domainDns(): DomainDns {
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  return {
    async txt(name) { return (await resolver.resolveTxt(name)).map(parts => parts.join('')); },
    async cname(name) { return (await resolver.resolveCname(name)).map(host => host.toLowerCase().replace(/\.$/, '')); },
  };
}
export async function dnsMatches(dns: DomainDns, hostname: string, target: string): Promise<boolean> {
  let current = hostname;
  for (let i = 0; i < 8; i++) {
    const records = await dns.cname(current).catch((): string[] => []);
    if (records.includes(target)) return true;
    if (records.length !== 1 || records[0] === current) return false;
    current = records[0]!;
  }
  return false;
}
