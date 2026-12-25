import { domainToASCII } from 'node:url';
import { isIP } from 'node:net';
import { ApiError } from './errors.js';

export interface DomainConfig {
  zoneId: string; apiToken?: string; cnameTarget: string; platformDomain: string; proxySecret: string;
}
export function normalizeDomain(value: unknown): string {
  if (typeof value !== 'string' || value !== value.trim() || /[\s/:@?#\\*%]/.test(value)) throw new ApiError(422, 'DOMAIN_INVALID');
  const host = domainToASCII(value.toLowerCase());
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || labels.some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s))
    || !/^[a-z]{2,63}$/.test(labels.at(-1)!) || isIP(host)
    || /(?:^|\.)(?:localhost|local|internal|test|example|invalid|lan|home)$/.test(host)) throw new ApiError(422, 'DOMAIN_INVALID');
  return host;
}
export function loadDomainConfig(env: NodeJS.ProcessEnv, sitesOnly: boolean): DomainConfig | undefined {
  if (!env.CUSTOM_DOMAINS_ENABLED || env.CUSTOM_DOMAINS_ENABLED === 'false') return undefined;
  if (env.CUSTOM_DOMAINS_ENABLED !== 'true') throw new Error('无效 CUSTOM_DOMAINS_ENABLED');
  const zoneId = env.CLOUDFLARE_ZONE_ID ?? '', proxySecret = env.SITE_PROXY_SECRET ?? '';
  if (!/^[a-f0-9]{32}$/.test(zoneId) || !/^[a-f0-9]{64}$/.test(proxySecret) || (!sitesOnly && !env.CLOUDFLARE_API_TOKEN))
    throw new Error('自定义域名需要 CLOUDFLARE_ZONE_ID、SITE_PROXY_SECRET，Backend 还需要 CLOUDFLARE_API_TOKEN');
  const platformDomain = normalizeDomain(env.CUSTOM_DOMAIN_PLATFORM_DOMAIN);
  const cnameTarget = normalizeDomain(env.CUSTOM_DOMAIN_CNAME_TARGET);
  if (!cnameTarget.endsWith(`.${platformDomain}`)) throw new Error('域名接入地址必须属于平台域名');
  return { zoneId, proxySecret, platformDomain, cnameTarget, apiToken: sitesOnly ? undefined : env.CLOUDFLARE_API_TOKEN };
}
