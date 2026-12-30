import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { gunzip } from 'node:zlib';
import { promisify } from 'node:util';
import { Reader, type CountryResponse } from 'mmdb-lib';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { ApiError } from './errors.js';
import { cookieOptions, digest, requireWrite, secret } from './security.js';

const cookie = '__Host-tablefolk_visit';
const pages = new Set(['home','examples','pricing','register','login','app','billing','usage','sessions','legal','auth']);
const channels = new Set(['direct','search','social','referral','internal']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function openCountries() {
  const source = new URL('../geo/country.mmdb.gz', import.meta.url);
  const file = existsSync(source) ? source : new URL('../../geo/country.mmdb.gz', import.meta.url);
  return new Reader<CountryResponse>(await promisify(gunzip)(readFileSync(file)));
}
let countries: Promise<Reader<CountryResponse> | null> | undefined;
async function country(request: FastifyRequest) {
  // Only the Railway edge address is useful for this estimate. Never persist it.
  const ip = request.headers['x-real-ip'];
  if (typeof ip !== 'string' || !isIP(ip)) return 'ZZ';
  countries ??= openCountries().catch(() => {
    request.log.warn('地区数据未加载，使用未知地区');
    return null;
  });
  const code = (await countries)?.get(ip)?.country?.iso_code;
  return code && /^[A-Z]{2}$/.test(code) ? code : 'ZZ';
}
function eligible(request: FastifyRequest) {
  const h = request.headers;
  return h.dnt !== '1' && h['sec-gpc'] !== '1' && h['x-analytics-test'] !== '1' &&
    !!h['user-agent'] && !/bot|spider|crawler|headless|curl|wget|python|monitor|preview/i.test(h['user-agent']) &&
    !/prefetch|prerender/i.test(String(h.purpose ?? h['sec-purpose'] ?? ''));
}
function visitorCookie(request: FastifyRequest) {
  const key = request.cookies[cookie];
  return key && /^[A-Za-z0-9_-]{43}$/.test(key) ? key : undefined;
}
async function record(pool: Pool, config: Config, request: FastifyRequest, event: {
  id: string; visitor: string; user?: string; page: string; channel: string;
}) {
  const ua = request.headers['user-agent'] ?? '';
  const device = /ipad|tablet|android(?!.*mobile)/i.test(ua) ? 'tablet' :
    /mobi|iphone|ipod/i.test(ua) ? 'mobile' : 'desktop';
  await pool.query(`INSERT INTO platform_traffic(event_id,visitor,account,page,channel,device,country)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(event_id) DO NOTHING`,
    [event.id,digest(config,event.visitor,'traffic-browser'),event.user ? digest(config,event.user,'traffic-user') : null,
      event.page,event.channel,device,await country(request)]);
}

// Only a successful, newly committed registration can generate this event.
// It never changes registration responses or participates in account creation.
export function recordSignup(pool: Pool, config: Config, request: FastifyRequest) {
  const visitor = visitorCookie(request);
  if (!visitor || !eligible(request)) return;
  void record(pool,config,request,{id:randomUUID(),visitor,page:'signup',channel:'internal'})
    .catch(() => request.log.warn('注册流量统计未写入'));
}

export function registerPlatformTraffic(app: FastifyInstance, pool: Pool, config: Config) {
  app.post('/api/v1/traffic/view', { bodyLimit: 384, config: { rateLimit: { max: 60, timeWindow: '1 minute',
    keyGenerator: req => {
      const ip = req.headers['x-real-ip'];
      return typeof ip === 'string' && isIP(ip) ? ip : req.ip;
    } } } }, async (request, reply) => {
    if (!eligible(request)) return reply.code(204).send();
    const body = request.body as Record<string,unknown> | null;
    if (!body || Object.keys(body).length !== 3 || typeof body.page !== 'string' || !pages.has(body.page) ||
        typeof body.channel !== 'string' || !channels.has(body.channel) ||
        typeof body.id !== 'string' || !uuid.test(body.id)) throw new ApiError(400);
    const session = await requireWrite(pool,config,request,false);
    const existing = visitorCookie(request);
    const visitor = existing ?? secret();
    await record(pool,config,request,{id:body.id,visitor,user:session?.user.id,page:body.page,channel:body.channel});
    if (!existing) reply.setCookie(cookie,visitor,{...cookieOptions,maxAge:30*86400});
    return reply.code(204).send();
  });
}
