import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, mock, test } from 'node:test';
import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { S3Client } from '@aws-sdk/client-s3';
import { parse } from 'parse5';
import { createApp } from '../src/app.js';
import { loadConfig, websiteDeploymentMode, type Config } from '../src/config.js';
import { assertAppDatabase, id } from '../src/db.js';
import { createAssetStore } from '../src/asset-storage.js';
import { createSiteApp } from '../src/sites.js';
import { FLOW_COOKIE, SESSION_COOKIE } from '../src/security.js';
import { readPublicWebsite, type WebsiteVersion } from '../src/website-access.js';
import { PLATFORM_RESERVATION_PRIVACY_VERSION, reservationPrivacyNotice } from '../src/reservation-privacy.js';
import { websiteContentHash } from '../src/website-source.js';
import { WEBSITE_CSP, WEBSITE_SANDBOX } from '../src/website-html.js';
import { runMailBatch } from '../src/mail-worker.js';
import { migrate } from '../scripts/migrate.js';
import { createTestDatabasePools, readTestDatabaseScope, type TestDatabaseScope } from './database-scope.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';

interface Actor { uid: string; email: string; cookie: string; csrf: string; sessionHeader: string }
interface Fixture { actor: Actor; rid: string; slug: string; version: WebsiteVersion }
interface Runtime { config: Config; api: FastifyInstance; site: FastifyInstance }
type Headers = Record<string, string | undefined>;
type Options = Omit<InjectOptions, 'headers'> & { headers?: Headers };

const tables = 'website_domains,photo_candidates,conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,reservations,reservation_events,reservation_access_tokens,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_upload_intents,asset_references,assets,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';
const siteOrigin = 'https://site.example.test', appOrigin = 'https://app.example.test';
const browserUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/605.1.15 Version/17.0 Safari/605.1.15';
const password = '托管测试-Valid-Password-2026!';
const originalFetch = globalThis.fetch;
const instances: FastifyInstance[] = [];
const completions = new Map<string, () => void>();
let pool: Pool, owner: Pool, scope: TestDatabaseScope, root: string, ready = false;
let hosted: Runtime, local: Runtime, production: Runtime, sequence = 0, networkAttempts = 0, s3Attempts = 0;

function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }
function address(): string { return `192.0.${Math.floor(++sequence / 250) % 250}.${sequence % 250 + 1}`; }
function env(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { NODE_ENV: 'test', DATABASE_URL: scope.databaseUrl, MIGRATION_DATABASE_URL: scope.migrationDatabaseUrl,
    APP_ORIGIN: appOrigin, EMAIL_MODE: 'disabled', STORAGE_MODE: 'local', STORAGE_LOCAL_ROOT: root,
    SITE_HOSTED_ENABLED: 'true', SITE_PUBLIC_ORIGIN: siteOrigin, SITE_PORT: '4010',
    TOKEN_PEPPER: 'hosted-sites-fixture-pepper-'.repeat(3), CURSOR_SECRET: 'hosted-sites-fixture-cursor-'.repeat(3),
    OUTBOX_ENCRYPTION_KEY: 'b6'.repeat(32), ...overrides };
}
function productionConfig(overrides: NodeJS.ProcessEnv = {}): Config {
  return loadConfig(env({ NODE_ENV: 'production', STORAGE_MODE: 's3', S3_REGION: 'us-east-1',
    S3_BUCKET: 'hosted-sites-fixture-only', EMAIL_MODE: 'postmark', POSTMARK_SERVER_TOKEN: 'fixture-only-postmark-token',
    SMTP_FROM: 'sender@example.test', ...overrides }));
}
function createApi(config: Config): FastifyInstance {
  const app = createApp({ pool, config }); instances.push(app); return app;
}
function createSite(config: Config): FastifyInstance {
  const app = createSiteApp({ pool, config }); instances.push(app);
  // 必须排在真实统计 onResponse 之后；inject 返回不等于异步 PostgreSQL 统计已提交。
  app.after(() => app.addHook('onResponse', async request => {
    const marker = request.headers['x-test-completion-id'];
    if (typeof marker === 'string') completions.get(marker)?.();
  }));
  return app;
}
async function runtime(config: Config): Promise<Runtime> {
  const api = createApi(config), site = createSite(config);
  await api.ready(); await site.ready(); return { config, api, site };
}
async function bounded<T>(promise: PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([Promise.resolve(promise), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('测试未在期限内完成请求或屏障')), 5000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
function api(target: Runtime | { api: FastifyInstance; config: Config }, options: Options, actor?: Actor) {
  const headers: Headers = { host: new URL(target.config.appOrigin).host,
    ...(actor ? { cookie: actor.cookie, 'x-csrf-token': actor.csrf } : {}),
    ...(options.method === 'GET' ? {} : { origin: target.config.appOrigin }),
    ...(options.payload === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers };
  if (headers.origin === undefined) delete headers.origin;
  return target.api.inject({ ...options, headers, remoteAddress: options.remoteAddress ?? address() });
}
async function site(target: Runtime, options: Options): Promise<LightMyRequestResponse> {
  const marker = randomUUID(), finished = new Promise<void>(resolve => completions.set(marker, resolve));
  const headers: Headers = { host: new URL(target.config.website!.publicOrigin).host, 'user-agent': 'curl/hosted-fixture',
    ...options.headers, 'x-test-completion-id': marker };
  if (headers.origin === undefined) delete headers.origin;
  try {
    const response = await bounded(target.site.inject({ ...options, headers, remoteAddress: options.remoteAddress ?? address() }));
    await bounded(finished); return response;
  } finally { completions.delete(marker); }
}
function get(target: Runtime, fixture: Fixture, suffix = '', headers: Headers = {}) {
  return site(target, { method: 'GET', url: `/s/${fixture.slug}${suffix}`, headers });
}
function websitePath(fixture: Fixture, suffix = ''): string { return `/api/v1/restaurants/${fixture.rid}/website${suffix}`; }
function publish(target: Runtime | { api: FastifyInstance; config: Config }, fixture: Fixture,
  version = fixture.version, expectedRevision = 0, key = id('publish'), extra: Record<string, unknown> = {}, headers: Headers = {}) {
  return api(target, { method: 'POST', url: websitePath(fixture, '/publication'),
    payload: { version_id: version.id, expected_revision: expectedRevision, slug: fixture.slug, ...extra },
    headers: { 'idempotency-key': key, ...headers } }, fixture.actor);
}
function reviewed(version: WebsiteVersion, contentMode: 'current' | 'historical') {
  return { content_mode: contentMode, expected_checksum: version.checksum,
    expected_public_content_hash: websiteContentHash(version.snapshot), review_confirmed: true };
}
function cookieHeader(response: LightMyRequestResponse, name: string): string {
  const values = response.headers['set-cookie'];
  const found = (Array.isArray(values) ? values : [values]).find(value => typeof value === 'string' && value.startsWith(`${name}=`));
  assert.ok(typeof found === 'string', '必须由真实鉴权接口签发 cookie'); return found;
}
function decryptToken(row: { id: string; sensitive_payload_ciphertext: string }, config: Config): string {
  const [version, iv, tag, ciphertext] = row.sensitive_payload_ciphertext.split('.');
  assert.equal(version, 'v1'); assert.ok(iv && tag && ciphertext);
  const decoder = createDecipheriv('aes-256-gcm', Buffer.from(config.outboxEncryptionKey, 'hex'), Buffer.from(iv, 'base64url'));
  decoder.setAAD(Buffer.from(row.id)); decoder.setAuthTag(Buffer.from(tag, 'base64url'));
  const token: unknown = JSON.parse(Buffer.concat([decoder.update(Buffer.from(ciphertext, 'base64url')), decoder.final()]).toString('utf8')).token;
  assert.ok(typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token), '仅允许合成夹具令牌'); return token;
}
async function actor(): Promise<Actor> {
  const email = `hosted-${randomUUID()}@example.test`;
  const flow = await api(hosted, { method: 'GET', url: '/api/v1/auth/csrf', headers: { origin: appOrigin } });
  assert.equal(flow.statusCode, 200);
  const anonymous = { uid: '', email, cookie: cookieHeader(flow, FLOW_COOKIE).split(';')[0]!,
    csrf: flow.json().csrf_token as string, sessionHeader: '' };
  const registration = await api(hosted, { method: 'POST', url: '/api/v1/auth/register',
    payload: { email, password, locale: 'en', terms_version: 'terms-v1', accepted_terms: true } }, anonymous);
  assert.equal(registration.statusCode, 202);
  const row = (await owner.query(`SELECT id,sensitive_payload_ciphertext FROM email_outbox
    WHERE recipient_email_normalized=$1 AND template_key='verify_email'`, [email])).rows[0];
  assert.ok(row);
  const verified = await api(hosted, { method: 'POST', url: '/api/v1/auth/verify-email',
    payload: { token: decryptToken(row, hosted.config) } });
  assert.equal(verified.statusCode, 204);
  const login = await api(hosted, { method: 'POST', url: '/api/v1/auth/login', payload: { email, password } }, anonymous);
  assert.equal(login.statusCode, 200);
  const sessionHeader = cookieHeader(login, SESSION_COOKIE);
  return { uid: login.json().user.id, email, cookie: sessionHeader.split(';')[0]!,
    csrf: login.json().csrf_token, sessionHeader };
}
async function seed(withMenu = false): Promise<Fixture> {
  const who = await actor();
  const created = await api(hosted, { method: 'POST', url: '/api/v1/restaurants',
    headers: { 'idempotency-key': id('create') }, payload: { name: '托管历史餐厅', primary_locale: 'en' } }, who);
  assert.equal(created.statusCode, 201);
  const rid = created.json().id as string, slug = `hosted-${randomUUID()}`;
  await owner.query(`UPDATE restaurants SET description='历史介绍',timezone='UTC',currency_code='USD',
    reservation_enabled=true,reservation_notice='Requests require restaurant confirmation.',privacy_notice_version='privacy-v1'
    WHERE id=$1`, [rid]);
  for (let weekday = 1; weekday <= 7; weekday++) await owner.query(`INSERT INTO opening_hours(id,restaurant_id,weekday,
    opens_at_local,closes_at_local,closes_day_offset,accepts_requests,sort_order)
    VALUES($1,$2,$3,'10:00','22:00',0,true,0)`, [id('hours'), rid, weekday]);
  if (withMenu) {
    await owner.query('INSERT INTO menu_drafts(id,restaurant_id) VALUES($1,$2)', [id('mnd'), rid]);
    await owner.query(`UPDATE menu_drafts SET data=$2,status='confirmed',revision=revision+1,
      confirmed_at=clock_timestamp() WHERE restaurant_id=$1`, [rid, JSON.stringify({ categories: [{ name: '历史菜单',
      items: [{ name: '历史菜品', description: '历史配方', price_text: '$18', review_note: null }] }], warnings: [] })]);
  }
  const version = await insertGeneratedWebsiteFixture(owner, rid, 1);
  assert.deepEqual(version.asset_ids, []);
  return { actor: who, rid, slug, version };
}
async function asset(fixture: Fixture) {
  const aid = id('ast'), bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jN1sAAAAASUVORK5CYII=', 'base64');
  const checksum = hash(bytes), key = `${fixture.rid}/${aid}.png`, store = createAssetStore(hosted.config);
  try { await store.put(key, bytes, 'image/png'); } finally { store.close(); }
  await owner.query(`INSERT INTO assets(id,restaurant_id,kind,original_filename,mime_type,size_bytes,checksum,source_checksum,
    width_px,height_px,rights_confirmed_at,storage_backend,storage_key,upload_idempotency_key,initial_request_fingerprint)
    VALUES($1,$2,'restaurant_photo','fixture.png','image/png',$3,$4,$4,1,1,now(),'local',$5,$6,$4)`,
  [aid, fixture.rid, bytes.length, checksum, key, id('upload')]);
  return { aid, bytes };
}
function assertReferrerPolicy(response: LightMyRequestResponse, policy: 'origin' | 'no-referrer'): void {
  assert.equal(response.headers['referrer-policy'], policy);
  assert.deepEqual([...response.body.matchAll(/<meta\b[^>]*\bname="referrer"[^>]*\bcontent="([^"]*)"[^>]*>/g)]
    .map(match => match[1]), [policy], 'HTML 必须且只能声明一个匹配响应头的 referrer 策略');
}
function formValues(key = id('form')): Record<string, string> {
  return { guest_name: '合成订位客人', guest_email: 'guest@example.test', guest_phone: '', party_size: '2',
    local_date: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10), local_time: '18:00', note: '',
    privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION, privacy_consent: 'true', idempotency_key: key };
}
function form(target: Runtime, fixture: Fixture, values = formValues(), headers: Headers = {}) {
  return site(target, { method: 'POST', url: `/s/${fixture.slug}/reserve`,
    headers: { origin: target.config.website!.publicOrigin, 'content-type': 'application/x-www-form-urlencoded', ...headers },
    payload: new URLSearchParams(values).toString() });
}
async function counts(fixture: Fixture) {
  return (await owner.query(`SELECT
    (SELECT count(*)::int FROM website_publish_actions WHERE restaurant_id=$1) AS actions,
    (SELECT count(*)::int FROM audit_logs WHERE restaurant_id=$1 AND action='website_publish') AS audits,
    (SELECT count(*)::int FROM website_versions WHERE restaurant_id=$1) AS versions`, [fixture.rid])).rows[0];
}
async function immutableState(fixture: Fixture) {
  return (await owner.query(`SELECT to_jsonb(v) AS version,to_jsonb(s) AS source FROM website_versions v
    JOIN website_version_sources s ON s.restaurant_id=v.restaurant_id AND s.version_id=v.id
    WHERE v.restaurant_id=$1 ORDER BY v.version_number`, [fixture.rid])).rows;
}
async function businessState(fixture: Fixture) {
  return { restaurant: (await owner.query('SELECT to_jsonb(r) AS row FROM restaurants r WHERE id=$1', [fixture.rid])).rows,
    hours: (await owner.query('SELECT to_jsonb(h) AS row FROM opening_hours h WHERE restaurant_id=$1 ORDER BY weekday,id', [fixture.rid])).rows,
    menu: (await owner.query('SELECT to_jsonb(m) AS row FROM menu_drafts m WHERE restaurant_id=$1', [fixture.rid])).rows };
}
async function metrics(fixture: Fixture, namespace: 'local_test' | 'production') {
  const events = (await owner.query(`SELECT count(*) FILTER (WHERE event_type='page_view')::int AS page_views,
    count(*) FILTER (WHERE event_type='reservation_click')::int AS reservation_clicks FROM analytics_events
    WHERE restaurant_id=$1 AND namespace=$2`, [fixture.rid, namespace])).rows[0];
  const daily = (await owner.query(`SELECT COALESCE(sum(page_views),0)::int AS page_views,
    COALESCE(sum(reservation_clicks),0)::int AS reservation_clicks FROM analytics_daily
    WHERE restaurant_id=$1 AND namespace=$2`, [fixture.rid, namespace])).rows[0];
  assert.deepEqual(events, daily); return events;
}
function analyticsContext(response: LightMyRequestResponse): string {
  const context = response.headers['x-site-analytics-context'];
  assert.ok(typeof context === 'string' && /^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(context), '必须使用真实页面签发的统计上下文');
  return context;
}
function event(target: Runtime, fixture: Fixture, context: string, eventId = randomUUID(), headers: Headers = {}) {
  return site(target, { method: 'POST', url: `/s/${fixture.slug}/events`, headers: { origin: siteOrigin,
    'user-agent': browserUA, 'content-type': 'application/json', ...headers },
    payload: { context, event: 'reservation_click', event_id: eventId } });
}
async function waitBlocked(blocker: PoolClient, minimum: number): Promise<void> {
  const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const row = (await owner.query(`WITH RECURSIVE waiting(pid) AS (
      SELECT $1::int UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid)))
      SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename='restaurant_test_app'
      AND pid IN (SELECT pid FROM waiting)`, [pid])).rows[0];
    if (row.n >= minimum) return;
  }
  assert.fail('发布请求未在期限内同时等待真实 PostgreSQL 行锁');
}

describe('共享 HTTPS hosted 站点发布隔离', { concurrency: false, timeout: 120000 }, () => {
  before(async () => {
    scope = readTestDatabaseScope();
    globalThis.fetch = async () => { networkAttempts++; throw new Error('托管测试禁止真实出站请求'); };
    mock.method(S3Client.prototype, 'send', async () => { s3Attempts++; throw new Error('空素材生产夹具不得调用 S3'); });
    root = await mkdtemp('/tmp/restaurant-hosted-sites-');
    ({ owner, pool } = await createTestDatabasePools(scope));
    await migrate(owner, 'restaurant_test_app');
    await assertAppDatabase(pool);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM schema_migrations WHERE version='015_hosted_sites'")).rows[0].n, 1);
    await owner.query(`TRUNCATE ${tables}`); ready = true;
    hosted = await runtime(loadConfig(env()));
    local = await runtime(loadConfig(env({ SITE_HOSTED_ENABLED: 'false', SITE_PUBLIC_ORIGIN: 'http://127.0.0.1:4010' })));
    production = await runtime(productionConfig());
  });
  beforeEach(async () => {
    assert.equal(completions.size, 0);
    await owner.query(`TRUNCATE ${tables}`);
  });
  afterEach(async () => {
    assert.equal(completions.size, 0);
    assert.equal(networkAttempts, 0); assert.equal(s3Attempts, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM ai_model_calls')).rows[0].n, 0);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_model_calls')).rows[0].n, 0);
  });
  after(async () => {
    try {
      for (const app of instances.reverse()) await app.close();
      if (ready) await owner.query(`TRUNCATE ${tables}`);
    } finally {
      try { await Promise.all([pool?.end(), owner?.end()]); if (root) await rm(root, { recursive: true, force: true }); }
      finally { globalThis.fetch = originalFetch; mock.restoreAll(); }
    }
    assert.equal(networkAttempts, 0); assert.equal(s3Attempts, 0);
  });

  test('生产未显式开启 hosted 时拒绝站点启动及合法鉴权发布 503，存储门禁不放宽', async () => {
    const fixture = await seed(), config = productionConfig({ SITE_HOSTED_ENABLED: 'false' });
    assert.equal(websiteDeploymentMode(config), 'unconfigured');
    assert.throws(() => createSiteApp({ pool, config }), /站点服务未配置/);
    assert.throws(() => loadConfig(env({ NODE_ENV: 'production', STORAGE_MODE: 'local', EMAIL_MODE: 'postmark',
      POSTMARK_SERVER_TOKEN: 'fixture-only-postmark-token', SMTP_FROM: 'sender@example.test' })), /生产素材必须配置 S3/);
    assert.throws(() => createSiteApp({ pool, config: { ...production.config, storageMode: 'local' } }), /生产素材存储必须使用 S3/);
    const target = { api: createApi(config), config }; await target.api.ready();
    const response = await publish(target, fixture);
    assert.equal(response.statusCode, 503); assert.equal(response.json().code, 'PUBLIC_DEPLOYMENT_UNCONFIGURED');
    assert.deepEqual(await counts(fixture), { actions: 0, audits: 0, versions: 1 });
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_publications WHERE restaurant_id=$1', [fixture.rid])).rows[0].n, 0);
  });

  test('合法 HTTP 发布返回 hosted 模式与 HTTPS /s/slug，匿名读取不可变版本', async () => {
    const fixture = await seed(), before = await immutableState(fixture);
    const response = await publish(hosted, fixture);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.json(), { revision: 1, published_version_id: fixture.version.id,
      slug: fixture.slug, url: `${siteOrigin}/s/${fixture.slug}`, deployment_mode: 'hosted' });
    const publicPage = await get(hosted, fixture);
    assert.equal(publicPage.statusCode, 200); assert.match(publicPage.body, /托管历史餐厅/);
    assert.equal(publicPage.headers['x-robots-tag'], 'index, follow');
    assert.match(publicPage.body, /rel="canonical"/);
    assert.match(publicPage.body, /property="og:title"/);
    assert.match(publicPage.body, /itemtype="https:\/\/schema.org\/Restaurant"/);
    assert.doesNotMatch(publicPage.body, /<script/i);
    assert.ok(publicPage.headers['set-cookie'] === undefined, '公共页不得签发会话，不输出 cookie');
    assert.deepEqual(await immutableState(fixture), before);
    assert.deepEqual(await counts(fixture), { actions: 1, audits: 1, versions: 1 });
    assert.equal((await readPublicWebsite(pool, fixture.slug, 'hosted'))?.version_id, fixture.version.id);
  });

  test('公共读取忽略空值及旧商家隐私列，托管表单显示平台告知且不改写历史网站快照', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const original = await immutableState(fixture);
    for (const raw of [null, 'privacy-v1', 'merchant-private-v7']) {
      await owner.query('UPDATE restaurants SET privacy_notice_version=$2 WHERE id=$1', [fixture.rid, raw]);
      const website = await readPublicWebsite(pool, fixture.slug, 'hosted');
      assert.ok(website);
      assert.equal(website.privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
      const page = await get(hosted, fixture, '/reserve');
      assert.equal(page.statusCode, 200, page.body);
      assertReferrerPolicy(page, 'origin');
      assert.match(page.body, new RegExp(`type="hidden" name="privacy_notice_version" value="${PLATFORM_RESERVATION_PRIVACY_VERSION}"`));
      const privacy = /<details id="reservation-privacy">([\s\S]*?)<\/details>/.exec(page.body)?.[1];
      assert.ok(privacy);
      assert.match(privacy, /<summary>Reservation privacy notice<\/summary>/);
      assert.equal(privacy.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
        [reservationPrivacyNotice.title, ...reservationPrivacyNotice.sections.flatMap(section => [section.title, section.text])].join(' '));
      const checkbox = /<input\b(?=[^>]*\bname="privacy_consent")[^>]*>/.exec(page.body)?.[0];
      assert.ok(checkbox);
      assert.match(checkbox, /type="checkbox"/);
      assert.doesNotMatch(checkbox, /\bchecked\b/);
      assert.equal((await owner.query('SELECT privacy_notice_version FROM restaurants WHERE id=$1', [fixture.rid])).rows[0].privacy_notice_version, raw);
      assert.deepEqual(await immutableState(fixture), original);
    }
  });

  test('Railway专用健康Host仅允许ready检查，不开放餐厅页面且健康检查不占访客限流', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    for (const host of ['healthcheck.railway.app', `healthcheck.railway.app:${hosted.config.website!.port}`]) {
      assert.equal((await site(hosted, { method: 'GET', url: '/health/ready', headers: { host } })).statusCode, 200);
      assert.equal((await site(hosted, { method: 'GET', url: `/s/${fixture.slug}`, headers: { host } })).statusCode, 403);
    }
    assert.equal((await site(hosted, { method: 'GET', url: '/health/ready', headers: { host: 'untrusted.example.test' } })).statusCode, 403);
    // All requests share one proxy socket address, as behind Railway's edge. 203.0.113.0/24
    // is never produced by address(), so this test cannot exhaust another test's bucket.
    const proxy = '203.0.113.7';
    const page = (realIp?: string) => site(hosted, { method: 'GET', url: `/s/${fixture.slug}`, remoteAddress: proxy,
      headers: realIp === undefined ? {} : { 'x-real-ip': realIp } });
    let limited = false;
    const statuses = new Map<number, number>();
    for (let index = 0; index < 95; index += 1) {
      const response = await page('198.51.100.10');
      statuses.set(response.statusCode, (statuses.get(response.statusCode) ?? 0) + 1);
      if (response.statusCode === 429) { limited = true; break; }
    }
    assert.ok(limited, JSON.stringify([...statuses]));
    // A different visitor behind the same proxy keeps its own allowance.
    assert.equal((await page('198.51.100.11')).statusCode, 200);
    // A malformed client header cannot borrow or reset a bucket; it falls back to the socket.
    assert.equal((await page('not-an-ip, 198.51.100.11')).statusCode, 200);
    assert.equal((await site(hosted, { method: 'GET', url: '/health/ready', remoteAddress: proxy,
      headers: { host: 'healthcheck.railway.app', 'x-real-ip': '198.51.100.10' } })).statusCode, 200);
  });

  test('客户端格式错误返回4xx而非服务故障503，且不泄露错误细节', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const oversized = await site(hosted, { method: 'POST', url: `/s/${fixture.slug}/reserve`,
      headers: { origin: siteOrigin, 'content-type': 'application/x-www-form-urlencoded' }, payload: `guest_name=${'a'.repeat(20000)}` });
    assert.equal(oversized.statusCode, 413);
    assert.equal(oversized.body, 'Request not accepted');
    assert.equal(oversized.headers['referrer-policy'], 'no-referrer');
    const unsupported = await site(hosted, { method: 'POST', url: `/s/${fixture.slug}/reserve`,
      headers: { origin: siteOrigin, 'content-type': 'text/xml' }, payload: '<a/>' });
    assert.equal(unsupported.statusCode, 415);
    assert.equal(unsupported.body, 'Request not accepted');
    assert.equal(unsupported.headers['referrer-policy'], 'no-referrer');
  });

  test('发布必须有真实会话、CSRF、后台 Origin 与版本归属，匿名及其他餐厅版本不能发布', async () => {
    const fixture = await seed(), other = await seed();
    const anonymous = await api(hosted, { method: 'POST', url: websitePath(fixture, '/publication'),
      headers: { 'idempotency-key': id('publish') }, payload: { version_id: fixture.version.id, expected_revision: 0, slug: fixture.slug } });
    assert.equal(anonymous.statusCode, 401);
    assert.equal((await publish(hosted, fixture, fixture.version, 0, id('publish'), {}, { 'x-csrf-token': 'invalid' })).statusCode, 403);
    assert.equal((await publish(hosted, fixture, fixture.version, 0, id('publish'), {}, { origin: siteOrigin })).statusCode, 403);
    assert.equal((await publish(hosted, fixture, other.version)).statusCode, 404);
    assert.deepEqual(await counts(fixture), { actions: 0, audits: 0, versions: 1 });
  });

  test('local 与 hosted 发布指针双向隔离，显式重新发布才切换模式且 revision 递增', async () => {
    const fixture = await seed();
    assert.equal((await publish(local, fixture)).statusCode, 200);
    assert.equal((await get(local, fixture)).statusCode, 200);
    assert.equal((await get(hosted, fixture)).statusCode, 404);
    assert.equal(await readPublicWebsite(pool, fixture.slug, 'hosted'), null);
    const before = await immutableState(fixture), moved = await publish(hosted, fixture, fixture.version, 1);
    assert.equal(moved.statusCode, 200); assert.equal(moved.json().revision, 2);
    assert.equal(moved.json().deployment_mode, 'hosted');
    assert.equal((await get(hosted, fixture)).statusCode, 200);
    assert.equal((await get(local, fixture)).statusCode, 404);
    assert.equal(await readPublicWebsite(pool, fixture.slug, 'local'), null);
    assert.deepEqual(await immutableState(fixture), before);
  });

  test('客户端状态链接只来自当前 hosted 配置，模式不匹配或未配置不得暴露链接', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const changed = await runtime(loadConfig(env({ SITE_PUBLIC_ORIGIN: 'https://next-site.example.test' })));
    const current = await api(changed, { method: 'GET', url: websitePath(fixture) }, fixture.actor);
    assert.equal(current.statusCode, 200); assert.equal(current.json().publication.url, `https://next-site.example.test/s/${fixture.slug}`);
    const mismatched = await api(local, { method: 'GET', url: websitePath(fixture) }, fixture.actor);
    assert.equal(mismatched.statusCode, 200); assert.equal(mismatched.json().publication.url, null);
    const config = productionConfig({ SITE_HOSTED_ENABLED: 'false' }), target = { api: createApi(config), config };
    await target.api.ready();
    const disabled = await api(target, { method: 'GET', url: websitePath(fixture) }, fixture.actor);
    assert.equal(disabled.statusCode, 200); assert.equal(disabled.json().publication.url, null);
    assert.equal(disabled.json().publication.deployment_mode, 'unconfigured');
  });

  test('历史回滚精确移动发布 revision，保持同一不可变版本与源码且不写回餐厅营业时间菜单', async () => {
    const fixture = await seed(true); assert.equal((await publish(hosted, fixture, fixture.version, 0, id('publish'), reviewed(fixture.version, 'current'))).statusCode, 200);
    assert.equal(fixture.version.snapshot.menu?.data.categories[0]?.items[0]?.price_text, '$18');
    await owner.query("UPDATE restaurants SET name='当前新餐厅',description='当前介绍' WHERE id=$1", [fixture.rid]);
    await owner.query("UPDATE opening_hours SET opens_at_local='11:00' WHERE restaurant_id=$1", [fixture.rid]);
    await owner.query(`UPDATE menu_drafts SET data=$2,revision=revision+1,confirmed_at=clock_timestamp()
      WHERE restaurant_id=$1`, [fixture.rid, JSON.stringify({ categories: [{ name: '当前菜单',
      items: [{ name: '当前菜品', description: '当前配方', price_text: '$26', review_note: null }] }], warnings: [] })]);
    const next = await insertGeneratedWebsiteFixture(owner, fixture.rid, 2), immutable = await immutableState(fixture);
    assert.equal((await publish(hosted, fixture, next, 1, id('publish'), reviewed(next, 'current'))).statusCode, 200);
    const business = await businessState(fixture);
    const staleCurrent = await publish(hosted, fixture, fixture.version, 2, id('publish'), reviewed(fixture.version, 'current'));
    assert.equal(staleCurrent.statusCode, 409); assert.equal(staleCurrent.json().code, 'WEBSITE_PUBLIC_CONTENT_CONFLICT');
    const rollback = await publish(hosted, fixture, fixture.version, 2, id('publish'), reviewed(fixture.version, 'historical'));
    assert.equal(rollback.statusCode, 200); assert.equal(rollback.json().revision, 3);
    assert.equal(rollback.json().published_version_id, fixture.version.id);
    const page = await get(hosted, fixture); assert.equal(page.statusCode, 200);
    assert.match(page.body, /托管历史餐厅/); assert.match(page.body, /历史菜品/);
    assert.doesNotMatch(page.body, /当前新餐厅|当前介绍|当前菜品/);
    assert.deepEqual(await immutableState(fixture), immutable); assert.deepEqual(await businessState(fixture), business);
    assert.deepEqual(await counts(fixture), { actions: 3, audits: 3, versions: 2 });
  });

  test('历史发布的 revision、checksum、内容哈希和人工复核必须精确匹配', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const cases = [
      { revision: 0, extra: reviewed(fixture.version, 'historical'), code: 'PUBLICATION_REVISION_CONFLICT' },
      { revision: 1, extra: { content_mode: 'historical' }, code: 'WEBSITE_CONTENT_REVIEW_REQUIRED' },
      { revision: 1, extra: { ...reviewed(fixture.version, 'historical'), expected_checksum: '0'.repeat(64) }, code: 'WEBSITE_CHECKSUM_CONFLICT' },
      { revision: 1, extra: { ...reviewed(fixture.version, 'historical'), expected_public_content_hash: '0'.repeat(64) }, code: 'WEBSITE_PUBLIC_CONTENT_CONFLICT' },
    ];
    for (const scenario of cases) {
      const response = await publish(hosted, fixture, fixture.version, scenario.revision, id('publish'), scenario.extra);
      assert.equal(response.statusCode, 409); assert.equal(response.json().code, scenario.code);
    }
    assert.deepEqual(await counts(fixture), { actions: 1, audits: 1, versions: 1 });
    assert.equal((await owner.query('SELECT revision FROM website_publications WHERE restaurant_id=$1', [fixture.rid])).rows[0].revision, 1);
  });

  test('全局 slug 唯一且首次注册后不可改名，冲突不留下发布动作', async () => {
    const first = await seed(), second = await seed(); second.slug = first.slug;
    assert.equal((await publish(hosted, first)).statusCode, 200);
    const collision = await publish(hosted, second);
    assert.equal(collision.statusCode, 409); assert.equal(collision.json().code, 'WEBSITE_SLUG_CONFLICT');
    const rename = await publish(hosted, first, first.version, 1, id('publish'), { slug: `renamed-${randomUUID()}` });
    assert.equal(rename.statusCode, 409); assert.equal(rename.json().code, 'WEBSITE_SLUG_IMMUTABLE');
    assert.deepEqual(await counts(second), { actions: 0, audits: 0, versions: 1 });
    assert.equal((await readPublicWebsite(pool, first.slug, 'hosted'))?.restaurant_id, first.rid);
  });

  test('两个餐厅并发抢同一 slug，真实 PostgreSQL 锁释放后只能一方发布成功', async () => {
    const first = await seed(), second = await seed(); second.slug = first.slug;
    const blocker = await owner.connect(), pending: Promise<LightMyRequestResponse>[] = [];
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM users WHERE id=ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE', [[first.actor.uid, second.actor.uid]]);
      // 仅两个竞争请求，不占满 max=10 的应用池；owner 独立连接负责观测阻塞链。
      pending.push(Promise.resolve(publish(hosted, first)), Promise.resolve(publish(hosted, second)));
      await waitBlocked(blocker, 2); await blocker.query('COMMIT');
      const responses = await bounded(Promise.all(pending));
      assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 409]);
      assert.equal(responses.find(response => response.statusCode === 409)!.json().code, 'WEBSITE_SLUG_CONFLICT');
      const rows = (await owner.query('SELECT restaurant_id,revision,deployment_mode FROM website_publications WHERE slug=$1', [first.slug])).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].revision, 1); assert.equal(rows[0].deployment_mode, 'hosted');
      assert.equal((await counts(first)).actions + (await counts(second)).actions, 1);
      assert.equal((await counts(first)).audits + (await counts(second)).audits, 1);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await bounded(Promise.allSettled(pending)); }
  });

  test('首次发布相同幂等键并发仅一条指针动作和审计，重放不再递增 revision', async () => {
    const fixture = await seed(), key = id('publish'), blocker = await owner.connect();
    const pending: Promise<LightMyRequestResponse>[] = [];
    try {
      await blocker.query('BEGIN'); await blocker.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [fixture.actor.uid]);
      pending.push(Promise.resolve(publish(hosted, fixture, fixture.version, 0, key)), Promise.resolve(publish(hosted, fixture, fixture.version, 0, key)));
      await waitBlocked(blocker, 2); await blocker.query('COMMIT');
      const [first, second] = await bounded(Promise.all(pending));
      assert.equal(first!.statusCode, 200); assert.equal(second!.statusCode, 200); assert.deepEqual(first!.json(), second!.json());
      const replay = await publish(hosted, fixture, fixture.version, 0, key);
      assert.equal(replay.statusCode, 200); assert.deepEqual(replay.json(), first!.json());
      const conflict = await publish(hosted, fixture, fixture.version, 1, key);
      assert.equal(conflict.statusCode, 409); assert.equal(conflict.json().code, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual(await counts(fixture), { actions: 1, audits: 1, versions: 1 });
      assert.equal((await owner.query('SELECT revision FROM website_publications WHERE restaurant_id=$1', [fixture.rid])).rows[0].revision, 1);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await bounded(Promise.allSettled(pending)); }
  });

  test('媒体只暴露当前发布清单和精确 version 查询，真实本地字节不需要 S3', async () => {
    const fixture = await seed(), other = await seed(), image = await asset(fixture), foreign = await asset(other);
    const unpublished = await asset(fixture);
    const version = await insertGeneratedWebsiteFixture(owner, fixture.rid, 2,
      { html_body: `<main><restaurant-name></restaurant-name><restaurant-image data-asset-id="${image.aid}"></restaurant-image></main>`, css: '', summary: '媒体夹具' },
      { assetIds: [image.aid] });
    assert.equal((await publish(hosted, fixture, version)).statusCode, 200);
    const page = await get(hosted, fixture); assert.equal(page.statusCode, 200);
    assert.ok(page.body.includes(`/s/${fixture.slug}/media/${image.aid}?version=${version.id}`));
    const response = await get(hosted, fixture, `/media/${image.aid}?version=${version.id}`);
    assert.equal(response.statusCode, 200); assert.deepEqual(response.rawPayload, image.bytes);
    assert.equal(response.headers['referrer-policy'], 'no-referrer');
    assert.equal(response.headers['content-type'], 'image/png'); assert.equal(response.headers['x-content-type-options'], 'nosniff');
    const paths = [`/media/${image.aid}`, `/media/${image.aid}?version=${fixture.version.id}`,
      `/media/${image.aid}?version=${version.id}&unknown=1`, `/media/${image.aid}?version=${version.id}&version=${version.id}`,
      `/media/${foreign.aid}?version=${version.id}`, `/media/${unpublished.aid}?version=${version.id}`, `/media/${id('ast')}?version=${version.id}`];
    for (const path of paths) assert.equal((await get(hosted, fixture, path)).statusCode, 404);
  });

  test('版本切换立即撤销旧媒体 URL，历史回滚只恢复其原清单而非未发布图片', async () => {
    const fixture = await seed(), oldImage = await asset(fixture), nextImage = await asset(fixture);
    const oldVersion = await insertGeneratedWebsiteFixture(owner, fixture.rid, 2,
      { html_body: `<main><restaurant-name></restaurant-name><restaurant-image data-asset-id="${oldImage.aid}"></restaurant-image></main>`, css: '', summary: '旧图片夹具' },
      { assetIds: [oldImage.aid] });
    const nextVersion = await insertGeneratedWebsiteFixture(owner, fixture.rid, 3,
      { html_body: `<main><restaurant-name></restaurant-name><restaurant-image data-asset-id="${nextImage.aid}"></restaurant-image></main>`, css: '', summary: '新图片夹具' },
      { assetIds: [nextImage.aid] });
    assert.equal((await publish(hosted, fixture, oldVersion)).statusCode, 200);
    assert.equal((await publish(hosted, fixture, nextVersion, 1)).statusCode, 200);
    assert.equal((await get(hosted, fixture, `/media/${oldImage.aid}?version=${oldVersion.id}`)).statusCode, 404);
    assert.equal((await get(hosted, fixture, `/media/${oldImage.aid}?version=${nextVersion.id}`)).statusCode, 404);
    const rollback = await publish(hosted, fixture, oldVersion, 2, id('publish'), reviewed(oldVersion, 'historical'));
    assert.equal(rollback.statusCode, 200); assert.equal(rollback.json().revision, 3);
    const restored = await get(hosted, fixture, `/media/${oldImage.aid}?version=${oldVersion.id}`);
    assert.equal(restored.statusCode, 200); assert.deepEqual(restored.rawPayload, oldImage.bytes);
    assert.equal((await get(hosted, fixture, `/media/${nextImage.aid}?version=${nextVersion.id}`)).statusCode, 404);
  });

  test('hosted 精确 Host 防护忽略 X-Forwarded-Host，前后缀路径及非默认端口全部拒绝', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    for (const host of ['app.example.test', 'evil.example.test', 'prefix.site.example.test', 'site.example.test.evil.test',
      'site.example.test/path', 'site.example.test:444', 'site.example.test:443/path', 'site.example.test.',
      'site.example.test@evil.example.test', 'site.example.test:443.evil.test', 'site.example.test:0443']) {
      const response = await get(hosted, fixture, '', { host, 'x-forwarded-host': 'site.example.test', 'x-forwarded-proto': 'https' });
      assert.equal(response.statusCode, 403); assert.ok(response.headers['x-site-analytics-context'] === undefined, '拒绝的 Host 不得签发统计上下文');
    }
    assert.equal((await get(hosted, fixture, '', { 'x-forwarded-host': 'evil.example.test' })).statusCode, 200);
    const config: Config = { ...hosted.config, website: { ...hosted.config.website!, publicOrigin: appOrigin } };
    assert.equal(websiteDeploymentMode(config), 'unconfigured');
    assert.throws(() => createSiteApp({ pool, config }), /站点服务未配置/);
  });

  test('规范 Host :443 可访问，issuer 与客户端链接始终使用配置的规范 HTTPS origin', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const config = loadConfig(env({ SITE_PUBLIC_ORIGIN: `${siteOrigin}:443` }));
    assert.equal(config.website!.publicOrigin, siteOrigin);
    const target = await runtime(config);
    const response = await get(target, fixture, '', { host: 'site.example.test:443', 'user-agent': browserUA });
    assert.equal(response.statusCode, 200);
    const context = analyticsContext(response);
    const decoded = JSON.parse(Buffer.from(context.split('.')[0]!, 'base64url').toString('utf8'));
    assert.equal(decoded.slug, fixture.slug); assert.equal(decoded.namespace, 'local_test');
    const click = await event(target, fixture, context, randomUUID(), { host: 'site.example.test:443' });
    assert.equal(click.statusCode, 202); assert.equal(click.json().recorded, true);
    const state = await api(target, { method: 'GET', url: websitePath(fixture) }, fixture.actor);
    assert.equal(state.statusCode, 200); assert.equal(state.json().publication.url, `${siteOrigin}/s/${fixture.slug}`);
  });

  test('生产原生表单重绘及管理取消错误仅发送 origin，成功页与跳转保持 no-referrer', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const opened = await get(production, fixture, '/reserve');
    assert.equal(opened.statusCode, 200);
    assertReferrerPolicy(opened, 'origin');
    const key = /name="idempotency_key" value="([A-Za-z0-9_.:-]+)"/.exec(opened.body)?.[1];
    assert.ok(key);
    const values = formValues(key), headers = { accept: 'text/html', referer: `${siteOrigin}/`,
      'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', 'sec-fetch-site': 'same-origin', 'sec-fetch-user': '?1' };
    const reservationCounts = async () => (await owner.query(`SELECT
      (SELECT count(*)::int FROM reservations WHERE restaurant_id=$1) AS reservations,
      (SELECT count(*)::int FROM reservation_events WHERE restaurant_id=$1) AS events,
      (SELECT count(*)::int FROM reservation_access_tokens WHERE restaurant_id=$1) AS tokens,
      (SELECT count(*)::int FROM email_outbox WHERE restaurant_id=$1) AS mails`, [fixture.rid])).rows[0];
    for (const origin of ['https://foreign.example.test', 'null']) {
      const rejected = await form(production, fixture, values, { ...headers, origin });
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.body, 'Request not accepted');
      assert.equal(rejected.headers['referrer-policy'], 'no-referrer');
      assert.deepEqual(await reservationCounts(), { reservations: 0, events: 0, tokens: 0, mails: 0 });
    }
    const invalid = await form(production, fixture, { ...values, guest_name: '' }, headers);
    assert.equal(invalid.statusCode, 422);
    assertReferrerPolicy(invalid, 'origin');
    assert.ok(invalid.body.includes(`name="idempotency_key" value="${key}"`));
    assert.doesNotMatch(/<input\b(?=[^>]*\bname="privacy_consent")[^>]*>/.exec(invalid.body)?.[0] ?? '', /\bchecked\b/);
    assert.deepEqual(await reservationCounts(), { reservations: 0, events: 0, tokens: 0, mails: 0 });
    const created = await form(production, fixture, values, headers);
    assert.equal(created.statusCode, 201);
    assertReferrerPolicy(created, 'no-referrer');
    assert.deepEqual((await owner.query('SELECT status,revision FROM reservations WHERE restaurant_id=$1', [fixture.rid])).rows,
      [{ status: 'pending', revision: 1 }]);
    const saved = await reservationCounts();
    assert.deepEqual(saved, { reservations: 1, events: 1, tokens: 1, mails: 2 });
    const replay = await form(production, fixture, values, headers);
    assert.equal(replay.statusCode, 200);
    assertReferrerPolicy(replay, 'no-referrer');
    assert.doesNotMatch(replay.body, /\/r\/[A-Za-z0-9_-]{43}/);
    assert.deepEqual(await reservationCounts(), saved);
    const token = /\/r\/([A-Za-z0-9_-]{43})/.exec(created.body)?.[1]; assert.ok(token);
    const manage = await site(production, { method: 'GET', url: `/r/${token}` });
    assert.equal(manage.statusCode, 200);
    assertReferrerPolicy(manage, 'origin');
    const cancel = (revision: string) => site(production, { method: 'POST', url: `/r/${token}/cancel`,
      headers: { ...headers, origin: siteOrigin, 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams({ expected_revision: revision }).toString() });
    const conflict = await cancel('2');
    assert.equal(conflict.statusCode, 409);
    assertReferrerPolicy(conflict, 'origin');
    assert.match(conflict.body, /The reservation changed/);
    assert.deepEqual(await reservationCounts(), saved);
    const redirected = await cancel('1');
    assert.equal(redirected.statusCode, 303);
    assert.equal(redirected.headers['referrer-policy'], 'no-referrer');
    assert.ok(redirected.headers.location === `/r/${token}`, '重定向仅保留合成管理路径');
    const jump = await get(production, fixture, '/go/reserve');
    assert.equal(jump.statusCode, 303);
    assert.equal(jump.headers['referrer-policy'], 'no-referrer');
    const missing = await get(production, fixture, '/reserve?unknown=1');
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.headers['referrer-policy'], 'no-referrer');
    assert.deepEqual(await reservationCounts(), { reservations: 1, events: 2, tokens: 1, mails: 3 });
  });

  test('同 Host 错误 HTTP 协议、后台 Origin 与恶意 Origin 写请求均为 403；缺 Origin 仅保留旧表单行为', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    for (const origin of ['http://site.example.test', 'https://evil.example.test', 'null', appOrigin, `${siteOrigin}/path`, 'https://site.example.test:444']) {
      const rejected = await form(hosted, fixture, formValues(), { origin }); assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.body, 'Request not accepted');
      assert.equal(rejected.headers['referrer-policy'], 'no-referrer');
      assert.match(String(rejected.headers['content-type']), /^text\/plain/);
    }
    for (const table of ['reservations', 'reservation_events', 'reservation_access_tokens', 'email_outbox']) {
      assert.equal((await owner.query(`SELECT count(*)::int AS n FROM ${table} WHERE restaurant_id=$1`, [fixture.rid])).rows[0].n, 0);
    }
    const legacy = await form(hosted, fixture, formValues(), { origin: undefined });
    assert.equal(legacy.statusCode, 201);
    assertReferrerPolicy(legacy, 'no-referrer');
    const context = analyticsContext(await get(hosted, fixture, '', { 'user-agent': browserUA }));
    assert.equal((await event(hosted, fixture, context, randomUUID(), { origin: undefined })).statusCode, 403);
    assert.equal((await event(hosted, fixture, context, randomUUID(), { origin: 'http://site.example.test' })).statusCode, 403);
  });

  test('__Host 会话由后台签发且无 Domain；手动转发也不能在公共站点获得后台接口或写权限', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    assert.ok(fixture.actor.sessionHeader.startsWith(`${SESSION_COOKIE}=`));
    assert.ok(/;\s*Secure/i.test(fixture.actor.sessionHeader), '会话必须使用 Secure，不输出 cookie');
    assert.ok(/;\s*HttpOnly/i.test(fixture.actor.sessionHeader), '会话必须使用 HttpOnly，不输出 cookie');
    assert.ok(/;\s*Path=\//i.test(fixture.actor.sessionHeader), '会话必须绑定根路径，不输出 cookie');
    assert.ok(!/;\s*Domain=/i.test(fixture.actor.sessionHeader), '__Host 会话不得设置 Domain，不输出 cookie');
    assert.notEqual(new URL(appOrigin).hostname, new URL(siteOrigin).hostname);
    const forwarded = { cookie: fixture.actor.cookie, 'x-csrf-token': fixture.actor.csrf };
    const page = await get(hosted, fixture, '', { ...forwarded, 'user-agent': browserUA });
    assert.equal(page.statusCode, 200); assert.ok(page.headers['set-cookie'] === undefined, '公共页不得签发会话，不输出 cookie');
    assert.ok(page.headers['x-site-analytics-context'] === undefined, '商家会话不得参与匿名统计');
    assert.equal((await site(hosted, { method: 'GET', url: '/api/v1/auth/me', headers: forwarded })).statusCode, 404);
    assert.equal((await site(hosted, { method: 'POST', url: websitePath(fixture, '/publication'),
      headers: { ...forwarded, origin: appOrigin, 'content-type': 'application/json' }, payload: {} })).statusCode, 405);
    assert.equal((await form(hosted, fixture, formValues(), { ...forwarded, origin: appOrigin })).statusCode, 403);
    assert.deepEqual(await counts(fixture), { actions: 1, audits: 1, versions: 1 });
  });

  test('嵌套合法 HTML 保持 script/frame/connect 禁止与 sandbox，订位页仅开放本站表单', async () => {
    const fixture = await seed();
    const version = await insertGeneratedWebsiteFixture(owner, fixture.rid, 2, { html_body:
      '<main><section><div><restaurant-name/><restaurant-description/><div><restaurant-hours/><restaurant-reservation/></div></div></section></main>',
      css: 'main{padding:20px}section{display:block}', summary: '合法嵌套静态夹具' });
    assert.equal((await publish(hosted, fixture, version)).statusCode, 200);
    const response = await get(hosted, fixture); assert.equal(response.statusCode, 200);
    assert.equal(response.headers['content-security-policy'], `${WEBSITE_CSP}; ${WEBSITE_SANDBOX}`);
    for (const directive of ["script-src 'none'", "frame-src 'none'", "connect-src 'none'", "object-src 'none'", "form-action 'none'", "base-uri 'none'"]) {
      assert.ok(String(response.headers['content-security-policy']).includes(directive));
    }
    assert.doesNotMatch(String(response.headers['content-security-policy']), /allow-scripts|allow-same-origin|allow-forms/);
    assert.doesNotMatch(response.body, /<script\b|<iframe\b|onload=|onclick=|sendBeacon|\/events\b/i);
    const document = parse(response.body);
    assert.equal(document.childNodes.filter(node => node.nodeName === 'html').length, 1);
    assertReferrerPolicy(response, 'no-referrer'); assert.equal(response.headers['cache-control'], 'no-store');
    const reservation = await get(hosted, fixture, '/reserve'); assert.equal(reservation.statusCode, 200);
    assertReferrerPolicy(reservation, 'origin');
    const csp = String(reservation.headers['content-security-policy']);
    assert.ok(csp.includes("script-src 'none'") && csp.includes("frame-ancestors 'none'") && csp.includes("form-action 'self'"));
  });

  test('真实生产配置的匿名浏览器 UA 首页仅记录 production PV=1，local_test=0 且客户端事件幂等', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    assert.equal(production.config.storageMode, 's3'); assert.deepEqual(fixture.version.asset_ids, []);
    const response = await get(production, fixture, '', { 'user-agent': browserUA });
    assert.equal(response.statusCode, 200);
    const context = analyticsContext(response), eventId = randomUUID();
    assert.deepEqual(await metrics(fixture, 'production'), { page_views: 1, reservation_clicks: 0 });
    assert.deepEqual(await metrics(fixture, 'local_test'), { page_views: 0, reservation_clicks: 0 });
    const first = await event(production, fixture, context, eventId), replay = await event(production, fixture, context, eventId);
    assert.equal(first.statusCode, 202); assert.equal(first.json().recorded, true);
    assert.equal(replay.statusCode, 202); assert.equal(replay.json().recorded, false);
    assert.deepEqual(await metrics(fixture, 'production'), { page_views: 1, reservation_clicks: 1 });
    assert.deepEqual(await metrics(fixture, 'local_test'), { page_views: 0, reservation_clicks: 0 });
    assert.equal(s3Attempts, 0);
  });

  test('真实订位排队后完整 Postmark POST 使用本站 /r/token，异步 accepted 不是送达；下线后令牌仍可查看取消', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const opened = await get(hosted, fixture, '/reserve'); assert.equal(opened.statusCode, 200);
    assertReferrerPolicy(opened, 'origin');
    const key = /name="idempotency_key" value="([A-Za-z0-9_.:-]+)"/.exec(opened.body)?.[1]; assert.ok(key);
    const created = await form(hosted, fixture, formValues(key)); assert.equal(created.statusCode, 201);
    assertReferrerPolicy(created, 'no-referrer');
    const row = (await owner.query(`SELECT * FROM email_outbox WHERE restaurant_id=$1 AND template_key='reservation_received'`, [fixture.rid])).rows[0];
    assert.ok(row); assert.equal(row.status, 'queued'); assert.equal(row.attempt_count, 0); assert.equal(row.accepted_at, null);
    const token = decryptToken(row, hosted.config);
    assert.ok(!JSON.stringify(row.payload).includes(token), '公开邮件 payload 不得包含管理令牌');
    assert.equal((await owner.query('SELECT status FROM reservations WHERE id=$1', [row.reservation_id])).rows[0].status, 'pending');
    await owner.query("UPDATE email_outbox SET available_at=now()-interval '1 second' WHERE id=$1", [row.id]);
    const entered = gate(), finish = gate(), providerId = '12345678-1234-4234-8234-123456789abc';
    const calls: Array<{ input: Parameters<typeof fetch>[0]; init: RequestInit | undefined }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      calls.push({ input, init }); entered.release(); await bounded(finish.promise);
      return new Response(JSON.stringify({ ErrorCode: 0, MessageID: providerId, Message: 'OK' }), { status: 200 });
    };
    const config = loadConfig(env({ EMAIL_MODE: 'postmark', POSTMARK_SERVER_TOKEN: 'fixture-only-postmark-token', SMTP_FROM: 'sender@example.test' }));
    const batch = runMailBatch(pool, config, fetcher);
    try {
      await bounded(Promise.race([entered.promise, batch.then(() => { throw new Error('邮件批次未进入注入的发送屏障'); })]));
      const sending = (await owner.query('SELECT status,attempt_count,accepted_at FROM email_outbox WHERE id=$1', [row.id])).rows[0];
      assert.deepEqual(sending, { status: 'sending', attempt_count: 1, accepted_at: null });
      assert.equal(calls.length, 1); const call = calls[0]!;
      assert.equal(call.input, 'https://api.postmarkapp.com/email'); assert.equal(call.init?.method, 'POST');
      assert.equal(call.init?.redirect, 'error'); assert.ok(call.init?.signal instanceof AbortSignal);
      assert.equal(new Headers(call.init?.headers).get('x-postmark-server-token'), config.postmark!.serverToken);
      const message = JSON.parse(String(call.init?.body));
      const expectedLink = `${siteOrigin}/r/${token}`;
      assert.ok(message.TextBody === `We received your reservation request. It is a request only and is not confirmed until the restaurant responds.\nReference: ${row.payload.reference}\nDate/time: ${row.payload.local_date} ${row.payload.local_time}\nParty size: ${row.payload.party_size}\nView status or cancel: ${expectedLink}\nIf you did not make this request, please ignore this email.`, '完整正文只能包含配置的本站管理链接');
      assert.ok(!message.TextBody.includes(appOrigin), '正文不得使用后台域名');
      assert.deepEqual({ ...message, TextBody: '[已校验的合成正文]' }, { From: 'sender@example.test', To: 'guest@example.test',
        Subject: `We received your reservation request (${row.payload.reference})`, TextBody: '[已校验的合成正文]',
        Headers: [{ Name: 'Message-ID', Value: `<${row.id}@app.example.test>` }], MessageStream: 'outbound', TrackOpens: false, TrackLinks: 'None' });
      finish.release(); assert.equal(await bounded(batch), 'accepted');
      const accepted = (await owner.query(`SELECT status,accepted_at,provider_message_id,sensitive_payload_ciphertext,
        lease_token,lease_expires_at FROM email_outbox WHERE id=$1`, [row.id])).rows[0];
      assert.equal(accepted.status, 'accepted'); assert.ok(accepted.accepted_at instanceof Date);
      assert.equal(accepted.provider_message_id, providerId); assert.equal(accepted.sensitive_payload_ciphertext, null);
      assert.equal(accepted.lease_token, null); assert.equal(accepted.lease_expires_at, null);
      assert.notEqual(accepted.status, 'delivered');
      assert.equal(await runMailBatch(pool, config, fetcher), 'accepted');
      assert.equal(JSON.parse(String(calls[1]!.init?.body)).TextBody.includes('/app/reservations?restaurant='), true);
      assert.equal(await runMailBatch(pool, config, fetcher), 'idle'); assert.equal(calls.length, 2);
      // 只撤销公共指针，不修改 immutable 版本或已有预约权限。
      await owner.query("UPDATE website_publications SET deployment_mode='unconfigured',revision=revision+1 WHERE restaurant_id=$1", [fixture.rid]);
      assert.equal((await get(hosted, fixture)).statusCode, 404);
      const manage = await site(hosted, { method: 'GET', url: `/r/${token}` });
      assert.equal(manage.statusCode, 200); assert.ok(manage.body.includes('Awaiting restaurant confirmation'), '管理页应显示待确认，不输出含令牌的 HTML');
      assertReferrerPolicy(manage, 'origin');
      const cancel = await site(hosted, { method: 'POST', url: `/r/${token}/cancel`,
        headers: { origin: siteOrigin, 'content-type': 'application/x-www-form-urlencoded' }, payload: 'expected_revision=1' });
      assert.equal(cancel.statusCode, 303); assert.ok(cancel.headers.location === `/r/${token}`, '重定向保持已有管理权限且不输出令牌');
      assert.equal(cancel.headers['referrer-policy'], 'no-referrer');
      const cancelled = await site(hosted, { method: 'GET', url: `/r/${token}` });
      assert.equal(cancelled.statusCode, 200); assert.ok(cancelled.body.includes('Cancelled'), '管理页应显示已取消，不输出含令牌的 HTML');
      assertReferrerPolicy(cancelled, 'origin');
      assert.equal((await owner.query('SELECT status FROM reservations WHERE id=$1', [row.reservation_id])).rows[0].status, 'cancelled');
    } finally { finish.release(); await bounded(Promise.allSettled([batch])); }
  });

  test('生产历史回滚按新 revision 与当前时区记录统计，旧上下文拒绝且重复点击不改写历史时间事实', async () => {
    const fixture = await seed(); assert.equal((await publish(hosted, fixture)).statusCode, 200);
    const firstPage = await get(production, fixture, '', { 'user-agent': browserUA }); assert.equal(firstPage.statusCode, 200);
    const oldContext = analyticsContext(firstPage), firstId = randomUUID();
    assert.equal((await event(production, fixture, oldContext, firstId)).json().recorded, true);
    const historical = (await owner.query('SELECT to_jsonb(e) AS row FROM analytics_events e WHERE restaurant_id=$1 ORDER BY id', [fixture.rid])).rows;
    await owner.query("UPDATE restaurants SET timezone='America/New_York',name='当前统计餐厅' WHERE id=$1", [fixture.rid]);
    const next = await insertGeneratedWebsiteFixture(owner, fixture.rid, 2);
    assert.equal((await publish(hosted, fixture, next, 1)).statusCode, 200);
    const nextPage = await get(production, fixture, '', { 'user-agent': browserUA }); assert.equal(nextPage.statusCode, 200);
    const nextContext = analyticsContext(nextPage);
    assert.equal((await publish(hosted, fixture, fixture.version, 2, id('publish'), reviewed(fixture.version, 'historical'))).statusCode, 200);
    for (const context of [oldContext, nextContext]) {
      const stale = await event(production, fixture, context, firstId);
      assert.equal(stale.statusCode, 409); assert.equal(stale.json().code, 'ANALYTICS_CONTEXT_STALE');
    }
    const rolledBack = await get(production, fixture, '', { 'user-agent': browserUA }); assert.equal(rolledBack.statusCode, 200);
    const currentContext = analyticsContext(rolledBack);
    const context = JSON.parse(Buffer.from(currentContext.split('.')[0]!, 'base64url').toString('utf8'));
    assert.equal(context.version_id, fixture.version.id); assert.equal(context.publication_revision, 3);
    assert.equal(context.timezone, 'America/New_York'); assert.equal(context.namespace, 'production');
    const eventId = randomUUID();
    assert.equal((await event(production, fixture, currentContext, eventId)).json().recorded, true);
    assert.equal((await event(production, fixture, currentContext, eventId)).json().recorded, false);
    const rows = (await owner.query('SELECT to_jsonb(e) AS row FROM analytics_events e WHERE restaurant_id=$1 ORDER BY id', [fixture.rid])).rows;
    for (const original of historical) assert.deepEqual(rows.find(item => item.row.id === original.row.id), original);
    const facts = (await owner.query(`SELECT version_id,publication_revision,timezone_snapshot,
      local_date=(occurred_at AT TIME ZONE timezone_snapshot)::date AS correct_date FROM analytics_events WHERE restaurant_id=$1`, [fixture.rid])).rows;
    assert.ok(facts.every(row => row.correct_date));
    assert.equal(facts.filter(row => row.publication_revision === 1 && row.timezone_snapshot === 'UTC').length, 2);
    assert.equal(facts.filter(row => row.publication_revision === 3 && row.version_id === fixture.version.id && row.timezone_snapshot === 'America/New_York').length, 2);
    assert.deepEqual(await metrics(fixture, 'production'), { page_views: 3, reservation_clicks: 2 });
    assert.deepEqual(await metrics(fixture, 'local_test'), { page_views: 0, reservation_clicks: 0 });
  });
});
