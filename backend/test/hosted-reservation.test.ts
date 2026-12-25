import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig, websiteDeploymentMode, type Config } from '../src/config.js';
import { assertAppDatabase, id } from '../src/db.js';
import { ApiError } from '../src/errors.js';
import { createSiteApp } from '../src/sites.js';
import { createReservation, readPublicSite, reservationFingerprint, type CreateReservationInput } from '../src/reservation-access.js';
import { PLATFORM_RESERVATION_PRIVACY_VERSION, reservationPrivacyNotice } from '../src/reservation-privacy.js';
import { migrate } from '../scripts/migrate.js';
import { createTestDatabasePools, readTestDatabaseScope } from './database-scope.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';

type Mode = 'local' | 'hosted';
type FormInput = Omit<CreateReservationInput, 'privacy_consent'> & { privacy_consent: boolean };
interface Fixture { rid: string; uid: string; mid: string; slug: string; vid: string }
interface Runtime { config: Config; api: FastifyInstance; site: FastifyInstance }
let pool: Pool, owner: Pool, databaseReady = false, sequence = 0, networkAttempts = 0;
const runtimes = new Map<Mode, Runtime>();
const originalFetch = globalThis.fetch;
const tables = 'website_domains,photo_candidates,conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,reservations,reservation_events,reservation_access_tokens,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_upload_intents,asset_references,assets,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';

before(async () => {
  globalThis.fetch = async () => { networkAttempts++; throw new Error('预约测试禁止访问外部网络'); };
  const scope = readTestDatabaseScope();
  ({ owner, pool } = await createTestDatabasePools(scope));
  await migrate(owner, 'restaurant_test_app');
  await assertAppDatabase(pool);
  await owner.query(`TRUNCATE ${tables}`);
  databaseReady = true;
  for (const mode of ['local', 'hosted'] as const) {
    // hosted 使用真实 HTTPS 配置和本地空素材夹具；不调用部署、AI、存储上传或邮件发送。
    const config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: scope.databaseUrl,
      MIGRATION_DATABASE_URL: scope.migrationDatabaseUrl, APP_ORIGIN: 'https://app.example.test',
      EMAIL_MODE: 'disabled', STORAGE_MODE: 'local', STORAGE_LOCAL_ROOT: '/tmp/hosted-reservation-fixtures',
      SITE_HOSTED_ENABLED: String(mode === 'hosted'),
      SITE_PUBLIC_ORIGIN: mode === 'hosted' ? 'https://sites.example.test' : 'http://127.0.0.1:4010', SITE_PORT: '4010',
      TOKEN_PEPPER: 'hosted-reservation-fixture-pepper-'.repeat(3),
      CURSOR_SECRET: 'hosted-reservation-fixture-cursor-'.repeat(3), OUTBOX_ENCRYPTION_KEY: 'd4'.repeat(32) });
    assert.equal(websiteDeploymentMode(config), mode);
    const api = createApp({ pool, config }), site = createSiteApp({ pool, config });
    runtimes.set(mode, { config, api, site });
    await api.ready(); await site.ready();
  }
});
after(async () => {
  try {
    for (const runtime of runtimes.values()) { await runtime.api.close(); await runtime.site.close(); }
    if (pool) await pool.end();
    if (owner) { try { if (databaseReady) await owner.query(`TRUNCATE ${tables}`); } finally { await owner.end(); } }
    assert.equal(networkAttempts, 0, '测试不得访问 AI 或其他外部服务');
  } finally { globalThis.fetch = originalFetch; }
});

async function seedUser(): Promise<string> {
  const uid = id('usr'), email = `reservation-${randomUUID()}@example.test`;
  await owner.query(`INSERT INTO users(id,email,email_normalized,display_name,locale,status,email_verified_at,
    terms_version,terms_accepted_at) VALUES($1,$2,$2,'Reservation Owner','en','active',now(),'terms-v1',now())`, [uid, email]);
  return uid;
}
async function seed(mode: Mode): Promise<Fixture> {
  const uid = await seedUser(), rid = id('rst'), mid = id('mem'), slug = `reserve-${randomUUID()}`;
  await owner.query(`INSERT INTO restaurants(id,created_by_user_id,create_idempotency_key,create_request_fingerprint,
    slug,name,description,timezone,currency_code,primary_locale,reservation_enabled,reservation_notice,privacy_notice_version,status)
    VALUES($1,$2,$3,$4,$5,'Reservation Shop','A test restaurant','America/New_York','USD','en',true,
      'Requests require restaurant confirmation.','privacy-v1','draft')`, [rid, uid, id('create'), 'a'.repeat(64), slug]);
  await owner.query(`INSERT INTO restaurant_members(id,restaurant_id,user_id,role,status)
    VALUES($1,$2,$3,'owner','active')`, [mid, rid, uid]);
  for (let weekday = 1; weekday <= 7; weekday++) await owner.query(`INSERT INTO opening_hours(id,restaurant_id,weekday,
    opens_at_local,closes_at_local,closes_day_offset,accepts_requests,sort_order)
    VALUES($1,$2,$3,'10:00','22:00',0,true,0)`, [id('hours'), rid, weekday]);
  const version = await insertGeneratedWebsiteFixture(owner, rid, 1);
  assert.deepEqual(version.asset_ids, []);
  assert.deepEqual(version.snapshot.assets, []);
  await owner.query(`INSERT INTO website_publications(restaurant_id,revision,published_version_id,slug,deployment_mode)
    VALUES($1,1,$2,$3,$4)`, [rid, version.id, slug, mode]);
  return { rid, uid, mid, slug, vid: version.id };
}
function input(overrides: Partial<CreateReservationInput> = {}): CreateReservationInput {
  return { guest_name: 'Reservation Guest', guest_email: 'guest@example.test', guest_phone: null, party_size: 2,
    local_date: new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(Date.now() + 3 * 86400000)),
    local_time: '18:00', note: 'Window seat', privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION, privacy_consent: true,
    utc_offset_minutes: null, ...overrides };
}
function remoteAddress(): string { return `127.9.${Math.floor(++sequence / 250)}.${sequence % 250 + 1}`; }
function submitJson(runtime: Runtime, fixture: Fixture, values = input(), key = id('idem'), origin: string | null = runtime.config.website!.publicOrigin) {
  return runtime.api.inject({ method: 'POST', url: `/api/v1/public/restaurants/${fixture.slug}/reservations`,
    headers: { 'content-type': 'application/json', 'idempotency-key': key, ...(origin === null ? {} : { origin }) },
    payload: values, remoteAddress: remoteAddress() });
}
function assertReferrerPolicy(response: LightMyRequestResponse, policy: 'origin' | 'no-referrer'): void {
  assert.equal(response.headers['referrer-policy'], policy);
  assert.deepEqual([...response.body.matchAll(/<meta\b[^>]*\bname="referrer"[^>]*\bcontent="([^"]*)"[^>]*>/g)]
    .map(match => match[1]), [policy], 'HTML 必须且只能声明一个匹配响应头的 referrer 策略');
}
function submitForm(runtime: Runtime, fixture: Fixture, values: FormInput = input(), key = id('form'), origin: string | null = runtime.config.website!.publicOrigin) {
  return runtime.site.inject({ method: 'POST', url: `/s/${fixture.slug}/reserve`,
    headers: { host: new URL(runtime.config.website!.publicOrigin).host, ...(origin === null ? {} : { origin }),
      'content-type': 'application/x-www-form-urlencoded', accept: 'text/html',
      referer: `${runtime.config.website!.publicOrigin}/`, 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
      'sec-fetch-site': 'same-origin', 'sec-fetch-user': '?1' },
    payload: new URLSearchParams({ guest_name: values.guest_name, guest_email: values.guest_email ?? '',
      guest_phone: values.guest_phone ?? '', party_size: String(values.party_size), local_date: values.local_date,
      local_time: values.local_time, note: values.note ?? '', privacy_notice_version: values.privacy_notice_version,
      privacy_consent: String(values.privacy_consent), idempotency_key: key }).toString(), remoteAddress: remoteAddress() });
}
function siteGet(runtime: Runtime, url: string) {
  return runtime.site.inject({ method: 'GET', url,
    headers: { host: new URL(runtime.config.website!.publicOrigin).host }, remoteAddress: remoteAddress() });
}
async function counts(rid: string) {
  return (await owner.query(`SELECT
    (SELECT count(*)::int FROM reservations WHERE restaurant_id=$1) AS reservations,
    (SELECT count(*)::int FROM reservation_events WHERE restaurant_id=$1) AS events,
    (SELECT count(*)::int FROM reservation_access_tokens WHERE restaurant_id=$1) AS tokens,
    (SELECT count(*)::int FROM email_outbox WHERE restaurant_id=$1) AS mails`, [rid])).rows[0];
}
async function waitBlocked(blocker: PoolClient, minimum = 1): Promise<void> {
  const pid = (await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = await owner.query(`WITH RECURSIVE waiting(pid) AS (
      SELECT $1::int UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid=ANY(pg_blocking_pids(a.pid))
    ) SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE usename='restaurant_test_app' AND pid IN (SELECT pid FROM waiting)`, [pid]);
    if (result.rows[0].n >= minimum) return;
  }
  assert.fail('预约请求必须确实等待测试持有的 PostgreSQL 行锁');
}
function wrappedPool(intercept: (client: PoolClient, sql: string, values: unknown[] | undefined) => Promise<void>): Pool {
  return { query: pool.query.bind(pool), connect: async () => {
    const client = await pool.connect();
    return { query: async (sql: string, values?: unknown[]) => {
      await intercept(client, sql, values); return client.query(sql, values);
    }, release: client.release.bind(client) };
  } } as unknown as Pool;
}

for (const mode of ['hosted', 'local'] as const) describe(`${mode} 预约真实 PostgreSQL 回归`, { concurrency: false }, () => {
  test('原生表单式 POST 精确 Origin 创建一条 pending，重放不重复；外站和字面 null 拒绝且不写库或邮件', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode);
    const opened = await siteGet(runtime, `/s/${fixture.slug}/reserve`);
    assert.equal(opened.statusCode, 200);
    assertReferrerPolicy(opened, 'origin');
    assert.match(opened.body, new RegExp(`<form method="post" action="/s/${fixture.slug}/reserve"`));
    const key = /name="idempotency_key" value="([A-Za-z0-9_.:-]+)"/.exec(opened.body)?.[1];
    assert.ok(key);
    const values = input();
    for (const origin of ['https://foreign.example.test', 'null']) {
      const rejected = await submitForm(runtime, fixture, values, key, origin);
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.body, 'Request not accepted');
      assert.match(String(rejected.headers['content-type']), /^text\/plain/);
      assert.equal(rejected.headers['referrer-policy'], 'no-referrer');
      assert.deepEqual(await counts(fixture.rid), { reservations: 0, events: 0, tokens: 0, mails: 0 });
    }
    const created = await submitForm(runtime, fixture, values, key);
    assert.equal(created.statusCode, 201, created.body);
    assertReferrerPolicy(created, 'no-referrer');
    assert.match(created.body, /Awaiting restaurant confirmation/);
    assert.deepEqual((await owner.query('SELECT status,revision FROM reservations WHERE restaurant_id=$1', [fixture.rid])).rows,
      [{ status: 'pending', revision: 1 }]);
    const saved = await counts(fixture.rid);
    assert.deepEqual(saved, { reservations: 1, events: 1, tokens: 1, mails: 2 });
    const replay = await submitForm(runtime, fixture, values, key);
    assert.equal(replay.statusCode, 200, replay.body);
    assertReferrerPolicy(replay, 'no-referrer');
    assert.match(replay.body, /You already submitted this request/);
    assert.doesNotMatch(replay.body, /\/r\/[A-Za-z0-9_-]{43}/);
    for (const origin of ['https://foreign.example.test', 'null']) {
      const rejected = await submitForm(runtime, fixture, values, key, origin);
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.body, 'Request not accepted');
      assert.equal(rejected.headers['referrer-policy'], 'no-referrer');
    }
    assert.deepEqual(await counts(fixture.rid), saved);
  });

  test('表单错误重绘只声明 origin，输入、同意、营业时间与幂等保护保留，重新同意后可重试', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), key = id('form'), values = input();
    const invalid: Partial<FormInput>[] = [{ guest_name: '' }, { guest_email: 'invalid' },
      { party_size: 0 }, { party_size: 21 }, { privacy_consent: false }, { privacy_notice_version: 'old' },
      { local_time: '03:00' }];
    for (const overrides of invalid) {
      const response = await submitForm(runtime, fixture, { ...values, ...overrides }, key);
      assert.equal(response.statusCode, 422, response.body);
      assertReferrerPolicy(response, 'origin');
      assert.match(response.body, /<form method="post"/);
      assert.ok(response.body.includes(`name="idempotency_key" value="${key}"`));
      assert.doesNotMatch(/<input\b(?=[^>]*\bname="privacy_consent")[^>]*>/.exec(response.body)?.[0] ?? '', /\bchecked\b/);
      assert.deepEqual(await counts(fixture.rid), { reservations: 0, events: 0, tokens: 0, mails: 0 });
    }
    const created = await submitForm(runtime, fixture, values, key);
    assert.equal(created.statusCode, 201, created.body);
    assertReferrerPolicy(created, 'no-referrer');
    const conflict = await submitForm(runtime, fixture, input({ party_size: 3 }), key);
    assert.equal(conflict.statusCode, 409, conflict.body);
    assertReferrerPolicy(conflict, 'origin');
    assert.match(conflict.body, /This form changed after it was opened/);
    const replay = await submitForm(runtime, fixture, values, key);
    assert.equal(replay.statusCode, 200);
    assertReferrerPolicy(replay, 'no-referrer');
    assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 1, tokens: 1, mails: 2 });
  });

  test('管理页与取消冲突 HTML 使用 origin；拒绝、无效令牌和取消重定向仍为 no-referrer', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), created = await submitForm(runtime, fixture);
    assert.equal(created.statusCode, 201);
    const token = /\/r\/([A-Za-z0-9_-]{43})/.exec(created.body)?.[1];
    assert.ok(token);
    const manage = await siteGet(runtime, `/r/${token}`);
    assert.equal(manage.statusCode, 200);
    assertReferrerPolicy(manage, 'origin');
    assert.match(manage.body, /<form method="post"/);
    const saved = await counts(fixture.rid);
    const cancel = (origin: string, revision: string) => runtime.site.inject({ method: 'POST', url: `/r/${token}/cancel`,
      headers: { host: new URL(runtime.config.website!.publicOrigin).host, origin,
        referer: `${runtime.config.website!.publicOrigin}/`, 'content-type': 'application/x-www-form-urlencoded',
        'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
      payload: new URLSearchParams({ expected_revision: revision }).toString(), remoteAddress: remoteAddress() });
    for (const origin of ['https://foreign.example.test', 'null']) {
      const rejected = await cancel(origin, '1');
      assert.equal(rejected.statusCode, 403);
      assert.equal(rejected.body, 'Request not accepted');
      assert.equal(rejected.headers['referrer-policy'], 'no-referrer');
      assert.deepEqual(await counts(fixture.rid), saved);
    }
    const invalid = await cancel(runtime.config.website!.publicOrigin, 'invalid');
    assert.equal(invalid.statusCode, 422);
    assert.equal(invalid.body, 'Invalid revision');
    assert.equal(invalid.headers['referrer-policy'], 'no-referrer');
    const conflict = await cancel(runtime.config.website!.publicOrigin, '2');
    assert.equal(conflict.statusCode, 409);
    assertReferrerPolicy(conflict, 'origin');
    assert.match(conflict.body, /The reservation changed/);
    assert.deepEqual(await counts(fixture.rid), saved);
    const redirected = await cancel(runtime.config.website!.publicOrigin, '1');
    assert.equal(redirected.statusCode, 303);
    assert.equal(redirected.headers.location, `/r/${token}`);
    assert.equal(redirected.headers['referrer-policy'], 'no-referrer');
    const cancelled = await siteGet(runtime, `/r/${token}`);
    assert.equal(cancelled.statusCode, 200);
    assertReferrerPolicy(cancelled, 'origin');
    assert.match(cancelled.body, /Cancelled/);
    const repeated = await cancel(runtime.config.website!.publicOrigin, '2');
    assert.equal(repeated.statusCode, 303);
    assert.equal(repeated.headers['referrer-policy'], 'no-referrer');
    assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 2, tokens: 1, mails: 3 });
    const missing = await siteGet(runtime, `/r/${'x'.repeat(43)}`);
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.body, 'Reservation not found or link expired');
    assert.equal(missing.headers['referrer-policy'], 'no-referrer');
    const expired = await runtime.site.inject({ method: 'POST', url: `/r/${'x'.repeat(43)}/cancel`,
      headers: { host: new URL(runtime.config.website!.publicOrigin).host, origin: runtime.config.website!.publicOrigin,
        'content-type': 'application/x-www-form-urlencoded' }, payload: 'expected_revision=1', remoteAddress: remoteAddress() });
    assert.equal(expired.statusCode, 404);
    assert.equal(expired.body, 'Reservation not found');
    assert.equal(expired.headers['referrer-policy'], 'no-referrer');
  });

  test('营业段的历史标记全为 false 时，表单与 JSON 仍创建 pending 并记录当前发布版本', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode);
    const changed = await owner.query('UPDATE opening_hours SET accepts_requests=false WHERE restaurant_id=$1', [fixture.rid]);
    assert.equal(changed.rowCount, 7);
    const publication = await siteGet(runtime, `/s/${fixture.slug}`);
    assert.equal(publication.statusCode, 200, publication.body);
    assertReferrerPolicy(publication, 'no-referrer');
    assert.match(publication.body, new RegExp(`/s/${fixture.slug}/go/reserve`));
    const form = await siteGet(runtime, `/s/${fixture.slug}/reserve`);
    assert.equal(form.statusCode, 200, form.body);
    assertReferrerPolicy(form, 'origin');
    assert.match(form.body, new RegExp(`type="hidden" name="privacy_notice_version" value="${PLATFORM_RESERVATION_PRIVACY_VERSION}"`));
    const privacy = /<details id="reservation-privacy">([\s\S]*?)<\/details>/.exec(form.body)?.[1];
    assert.ok(privacy, 'local 和 hosted 均必须显示完整平台隐私告知');
    assert.match(privacy, /<summary>Reservation privacy notice<\/summary>/);
    assert.equal(privacy.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
      [reservationPrivacyNotice.title, ...reservationPrivacyNotice.sections.flatMap(section => [section.title, section.text])].join(' '));
    const checkbox = /<input\b(?=[^>]*\bname="privacy_consent")[^>]*>/.exec(form.body)?.[0];
    assert.ok(checkbox);
    assert.match(checkbox, /type="checkbox"/);
    assert.match(checkbox, /\brequired\b/);
    assert.doesNotMatch(checkbox, /\bchecked\b/);
    assert.match(String(form.headers['content-security-policy']), /form-action 'self'/);
    const created = await submitForm(runtime, fixture);
    assert.equal(created.statusCode, 201, created.body);
    assertReferrerPolicy(created, 'no-referrer');
    assert.match(created.body, /Awaiting restaurant confirmation/);
    assert.match(created.body, /\/r\/[A-Za-z0-9_-]{43}/);
    const json = await submitJson(runtime, fixture, input({ local_time: '19:00' }));
    assert.equal(json.statusCode, 201, json.body);
    assert.equal(json.json().reservation.status, 'pending');
    const rows = (await owner.query(`SELECT source,website_version_id,status,revision,timezone_snapshot,
      privacy_notice_version FROM reservations WHERE restaurant_id=$1`, [fixture.rid])).rows;
    assert.equal(rows.length, 2);
    for (const row of rows) assert.deepEqual(row, { source: 'website', website_version_id: fixture.vid, status: 'pending',
      revision: 1, timezone_snapshot: 'America/New_York', privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION });
    assert.deepEqual(await counts(fixture.rid), { reservations: 2, events: 2, tokens: 2, mails: 4 });
    assert.deepEqual((await owner.query('SELECT DISTINCT status FROM email_outbox WHERE restaurant_id=$1', [fixture.rid])).rows,
      [{ status: 'queued' }]);
    assert.equal(json.headers['cache-control'], 'no-store');
    const other = runtimes.get(mode === 'hosted' ? 'local' : 'hosted')!;
    assert.equal((await submitJson(other, fixture)).statusCode, 404);
    assert.equal((await submitForm(other, fixture)).statusCode, 404);
    assert.equal((await siteGet(other, `/s/${fixture.slug}/reserve`)).statusCode, 404);
  });

  test('Origin 仅允许本站，开发 APP_ORIGIN 兼容仅限 local', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode);
    for (const origin of ['https://other.example.test', `${runtime.config.website!.publicOrigin}/path`,
      runtime.config.website!.publicOrigin.replace(/^https:/, 'http:') + ':443', 'null']) {
      assert.equal((await submitJson(runtime, fixture, input(), id('idem'), origin)).statusCode, 403);
    }
    const appOrigin = await submitJson(runtime, fixture, input(), id('idem'), runtime.config.appOrigin);
    assert.equal(appOrigin.statusCode, mode === 'local' ? 201 : 403, appOrigin.body);
    assert.equal((await submitJson(runtime, fixture, input(), id('idem'), null)).statusCode, 201);
  });

  test('商家旧隐私列变更不使平台提交过期，幂等重放及已存事实不变，错误传入版本仍拒绝', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), values = input(), key = id('idem');
    const created = await submitJson(runtime, fixture, values, key);
    assert.equal(created.statusCode, 201, created.body);
    const original = (await owner.query('SELECT to_jsonb(r) AS row FROM reservations r WHERE restaurant_id=$1', [fixture.rid])).rows[0];
    await owner.query("UPDATE restaurants SET privacy_notice_version='privacy-v2' WHERE id=$1", [fixture.rid]);
    assert.equal((await readPublicSite(pool, fixture.slug, mode))?.privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
    const current = await submitJson(runtime, fixture, values);
    assert.equal(current.statusCode, 201, current.body);
    const stale = await submitJson(runtime, fixture, input({ privacy_notice_version: 'privacy-v2' }));
    assert.equal(stale.statusCode, 422, stale.body);
    assert.equal(stale.json().code, 'PRIVACY_NOTICE_STALE');
    const replay = await submitJson(runtime, fixture, values, key);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.json().reservation.reference, created.json().reservation.reference);
    assert.equal(replay.json().manage_token, undefined);
    await owner.query('UPDATE restaurants SET reservation_enabled=false WHERE id=$1', [fixture.rid]);
    assert.equal((await submitJson(runtime, fixture, values, key)).statusCode, 200);
    assert.equal((await submitJson(runtime, fixture, values)).statusCode, 422);
    const saved = (await owner.query('SELECT to_jsonb(r) AS row FROM reservations r WHERE id=$1', [original.row.id])).rows[0];
    assert.deepEqual(saved, original);
    assert.equal(saved.row.privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
    await assert.rejects(owner.query('UPDATE reservations SET privacy_notice_version=$2 WHERE id=$1',
      [original.row.id, 'privacy-v2']), (error: unknown) => (error as { code?: string }).code === '23514');
    assert.deepEqual(await counts(fixture.rid), { reservations: 2, events: 2, tokens: 2, mails: 4 });
  });

  test('空商家隐私列仍提供平台表单并接受正确版本，显式拒绝同意不能创建 JSON 预约', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode);
    await owner.query('UPDATE restaurants SET privacy_notice_version=NULL WHERE id=$1', [fixture.rid]);
    assert.equal((await readPublicSite(pool, fixture.slug, mode))?.privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
    const form = await siteGet(runtime, `/s/${fixture.slug}/reserve`);
    assert.equal(form.statusCode, 200, form.body);
    assertReferrerPolicy(form, 'origin');
    assert.match(form.body, new RegExp(`name="privacy_notice_version" value="${PLATFORM_RESERVATION_PRIVACY_VERSION}"`));
    const rejected = await runtime.api.inject({ method: 'POST', url: `/api/v1/public/restaurants/${fixture.slug}/reservations`,
      headers: { 'content-type': 'application/json', origin: runtime.config.website!.publicOrigin, 'idempotency-key': id('idem') },
      payload: { ...input(), privacy_consent: false }, remoteAddress: remoteAddress() });
    assert.equal(rejected.statusCode, 422, rejected.body);
    assert.deepEqual(rejected.json().details, [{ field: 'privacy_consent', code: 'CONSENT_REQUIRED' }]);
    assert.deepEqual(await counts(fixture.rid), { reservations: 0, events: 0, tokens: 0, mails: 0 });
    assert.equal((await submitJson(runtime, fixture)).statusCode, 201);
    assert.equal((await submitForm(runtime, fixture)).statusCode, 201);
    assert.equal((await owner.query('SELECT privacy_notice_version FROM restaurants WHERE id=$1', [fixture.rid])).rows[0].privacy_notice_version, null);
    assert.deepEqual(await counts(fixture.rid), { reservations: 2, events: 2, tokens: 2, mails: 4 });
  });

  test('历史 DB 预约保留旧隐私快照，精确旧请求可幂等重放但不能创建新预约', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), key = id('idem');
    const historicalInput = input({ privacy_notice_version: 'privacy-v1', note: null }), reservationId = id('rsv');
    await owner.query(`INSERT INTO reservations(id,restaurant_id,public_reference,source,website_version_id,guest_name,
      guest_email,guest_email_normalized,party_size,requested_local_date,requested_local_time,timezone_snapshot,
      requested_start_at,privacy_notice_version,privacy_notice_shown_at,idempotency_key,initial_request_fingerprint)
      VALUES($1,$2,'HISTORY01','website',$3,$4,$5,$5,2,$6,'18:00','America/New_York',
      ($6::date+time '18:00') AT TIME ZONE 'America/New_York','privacy-v1',now(),$7,$8)`,
    [reservationId, fixture.rid, fixture.vid, historicalInput.guest_name, historicalInput.guest_email,
      historicalInput.local_date, key, reservationFingerprint(fixture.rid, historicalInput)]);
    const original = (await owner.query('SELECT to_jsonb(r) AS row FROM reservations r WHERE id=$1', [reservationId])).rows[0];
    await owner.query('UPDATE restaurants SET privacy_notice_version=NULL WHERE id=$1', [fixture.rid]);
    const replay = await submitJson(runtime, fixture, historicalInput, key);
    assert.equal(replay.statusCode, 200, replay.body);
    assert.equal(replay.headers['idempotency-replayed'], 'true');
    assert.equal(replay.json().reservation.reference, 'HISTORY01');
    assert.equal(replay.json().manage_token, undefined);
    const stale = await submitJson(runtime, fixture, historicalInput);
    assert.equal(stale.statusCode, 422, stale.body);
    assert.equal(stale.json().code, 'PRIVACY_NOTICE_STALE');
    const changed = await submitJson(runtime, fixture, input(), key);
    assert.equal(changed.statusCode, 409, changed.body);
    assert.equal(changed.json().code, 'IDEMPOTENCY_CONFLICT');
    await assert.rejects(owner.query('UPDATE reservations SET privacy_notice_version=$2 WHERE id=$1',
      [reservationId, PLATFORM_RESERVATION_PRIVACY_VERSION]), (error: unknown) => (error as { code?: string }).code === '23514');
    assert.deepEqual((await owner.query('SELECT to_jsonb(r) AS row FROM reservations r WHERE id=$1', [reservationId])).rows[0], original);
    assert.equal(original.row.privacy_notice_version, 'privacy-v1');
    assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 0, tokens: 0, mails: 0 });
  });

  test('相同幂等键真实并发等待用户锁，仅一条预约、事件、令牌和排队邮件', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), key = id('idem'), values = input();
    const blocker = await owner.connect();
    const pending: Array<ReturnType<typeof submitJson>> = [];
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [fixture.uid]);
      pending.push(submitJson(runtime, fixture, values, key), submitJson(runtime, fixture, values, key));
      await waitBlocked(blocker, 2);
      await blocker.query('COMMIT');
      const responses = await Promise.all(pending);
      assert.deepEqual(responses.map(response => response.statusCode).sort(), [200, 201]);
      const created = responses.find(response => response.statusCode === 201)!, replay = responses.find(response => response.statusCode === 200)!;
      assert.equal(created.json().reservation.status, 'pending');
      assert.equal(replay.json().reservation.reference, created.json().reservation.reference);
      assert.equal(replay.json().manage_token, undefined);
      assert.equal(replay.headers['idempotency-replayed'], 'true');
      const conflict = await submitJson(runtime, fixture, input({ party_size: 3 }), key);
      assert.equal(conflict.statusCode, 409);
      assert.equal(conflict.json().code, 'IDEMPOTENCY_CONFLICT');
      assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 1, tokens: 1, mails: 2 });
      assert.deepEqual((await owner.query('SELECT status,revision FROM reservations WHERE restaurant_id=$1', [fixture.rid])).rows,
        [{ status: 'pending', revision: 1 }]);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await Promise.allSettled(pending); }
  });

  const races: Array<{ name: string; lock: 'user' | 'restaurant' | 'member' | 'publication'; status: number; code?: string;
    change: (db: PoolClient, fixture: Fixture) => Promise<unknown> }> = [
    { name: 'owner suspended', lock: 'user', status: 404,
      change: (db, f) => db.query("UPDATE users SET status='suspended' WHERE id=$1", [f.uid]) },
    { name: 'owner unverified', lock: 'user', status: 404,
      change: (db, f) => db.query("UPDATE users SET status='pending_verification',email_verified_at=NULL WHERE id=$1", [f.uid]) },
    { name: 'member revoked', lock: 'member', status: 404,
      change: (db, f) => db.query("UPDATE restaurant_members SET status='revoked' WHERE id=$1", [f.mid]) },
    { name: 'restaurant suspended', lock: 'restaurant', status: 404,
      change: (db, f) => db.query("UPDATE restaurants SET status='suspended' WHERE id=$1", [f.rid]) },
    { name: 'publication wrong mode', lock: 'publication', status: 404,
      change: (db, f) => db.query('UPDATE website_publications SET deployment_mode=$2,revision=revision+1 WHERE restaurant_id=$1',
        [f.rid, mode === 'hosted' ? 'local' : 'hosted']) },
    { name: 'publication hidden', lock: 'publication', status: 404,
      change: (db, f) => db.query("UPDATE website_publications SET deployment_mode='unconfigured',revision=revision+1 WHERE restaurant_id=$1", [f.rid]) },
    { name: 'reservations disabled', lock: 'restaurant', status: 422, code: 'RESERVATION_NOT_CONFIGURED',
      change: (db, f) => db.query('UPDATE restaurants SET reservation_enabled=false WHERE id=$1', [f.rid]) },
    { name: 'merchant legacy privacy changed', lock: 'restaurant', status: 201,
      change: (db, f) => db.query("UPDATE restaurants SET privacy_notice_version='privacy-v2' WHERE id=$1", [f.rid]) },
    { name: 'timezone removed', lock: 'restaurant', status: 422, code: 'RESERVATION_NOT_CONFIGURED',
      change: (db, f) => db.query('UPDATE restaurants SET timezone=NULL WHERE id=$1', [f.rid]) },
    { name: 'opening intervals shortened', lock: 'restaurant', status: 422, code: 'RESERVATION_CLOSED',
      change: (db, f) => db.query("UPDATE opening_hours SET closes_at_local='17:00' WHERE restaurant_id=$1", [f.rid]) },
  ];
  for (const race of races) test(`读后竞态：等待 ${race.lock} 锁期间 ${race.name}，表单和 JSON ${race.status === 201 ? '均使用平台隐私版本成功' : '均不得写入'}`, async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), blocker = await owner.connect();
    const pending: Array<ReturnType<typeof submitJson>> = [];
    try {
      await blocker.query('BEGIN');
      if (race.lock === 'user') await blocker.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [fixture.uid]);
      if (race.lock === 'restaurant') await blocker.query('SELECT id FROM restaurants WHERE id=$1 FOR UPDATE', [fixture.rid]);
      if (race.lock === 'member') await blocker.query('SELECT id FROM restaurant_members WHERE id=$1 FOR UPDATE', [fixture.mid]);
      if (race.lock === 'publication') await blocker.query('SELECT restaurant_id FROM website_publications WHERE restaurant_id=$1 FOR UPDATE', [fixture.rid]);
      pending.push(submitJson(runtime, fixture), submitForm(runtime, fixture));
      await waitBlocked(blocker, 2);
      await race.change(blocker, fixture);
      await blocker.query('COMMIT');
      const [json, form] = await Promise.all(pending);
      assert.equal(json.statusCode, race.status, json.body);
      assert.equal(form.statusCode, race.status, form.body);
      assertReferrerPolicy(form, race.status === 201 ? 'no-referrer' : 'origin');
      if (race.code) assert.equal(json.json().code, race.code);
      const expected = race.status === 201 ? 2 : 0;
      assert.deepEqual(await counts(fixture.rid), { reservations: expected, events: expected, tokens: expected, mails: expected * 2 });
      if (race.status === 201) {
        assert.deepEqual((await owner.query('SELECT DISTINCT privacy_notice_version FROM reservations WHERE restaurant_id=$1', [fixture.rid])).rows,
          [{ privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION }]);
        assert.equal((await owner.query('SELECT privacy_notice_version FROM restaurants WHERE id=$1', [fixture.rid])).rows[0].privacy_notice_version, 'privacy-v2');
      }
      assert.equal((await submitJson(runtime, fixture)).statusCode, race.status);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); await Promise.allSettled(pending); }
  });

  test('等待用户锁后 owner 被替换，不得把旧身份复用为新商家资格', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), nextOwner = await seedUser(), blocker = await owner.connect();
    let pending: ReturnType<typeof submitJson> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM users WHERE id=$1 FOR NO KEY UPDATE', [fixture.uid]);
      pending = submitJson(runtime, fixture);
      await waitBlocked(blocker);
      await blocker.query("UPDATE restaurant_members SET status='revoked' WHERE id=$1", [fixture.mid]);
      await blocker.query("INSERT INTO restaurant_members(id,restaurant_id,user_id,role,status) VALUES($1,$2,$3,'owner','active')",
        [id('mem'), fixture.rid, nextOwner]);
      await blocker.query('COMMIT');
      assert.equal((await pending).statusCode, 404);
      assert.deepEqual(await counts(fixture.rid), { reservations: 0, events: 0, tokens: 0, mails: 0 });
    } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await Promise.allSettled([pending]); }
  });

  test('等待发布锁后记录新版本；等待餐厅锁后使用新时区而非锁前快照', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode);
    const version = await insertGeneratedWebsiteFixture(owner, fixture.rid, 2);
    const blocker = await owner.connect();
    let pending: ReturnType<typeof submitJson> | undefined;
    try {
      await blocker.query('BEGIN');
      await blocker.query('SELECT restaurant_id FROM website_publications WHERE restaurant_id=$1 FOR UPDATE', [fixture.rid]);
      pending = submitJson(runtime, fixture);
      await waitBlocked(blocker);
      await blocker.query('UPDATE website_publications SET published_version_id=$2,revision=revision+1 WHERE restaurant_id=$1',
        [fixture.rid, version.id]);
      await blocker.query('COMMIT');
      assert.equal((await pending).statusCode, 201);
      assert.equal((await owner.query('SELECT website_version_id FROM reservations WHERE restaurant_id=$1', [fixture.rid])).rows[0].website_version_id, version.id);
      await assert.rejects(owner.query('UPDATE reservations SET website_version_id=$2 WHERE restaurant_id=$1', [fixture.rid, fixture.vid]),
        (error: unknown) => (error as { code?: string }).code === '23514');
      const values = input({ local_time: '19:00' });
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM restaurants WHERE id=$1 FOR UPDATE', [fixture.rid]);
      pending = submitJson(runtime, fixture, values);
      await waitBlocked(blocker);
      await blocker.query("UPDATE restaurants SET timezone='UTC' WHERE id=$1", [fixture.rid]);
      await blocker.query('COMMIT');
      const created = await pending;
      assert.equal(created.statusCode, 201);
      assert.equal(created.json().reservation.timezone, 'UTC');
      const row = (await owner.query(`SELECT timezone_snapshot,requested_start_at,website_version_id FROM reservations
        WHERE restaurant_id=$1 ORDER BY created_at DESC LIMIT 1`, [fixture.rid])).rows[0];
      assert.equal(row.timezone_snapshot, 'UTC');
      assert.equal(row.requested_start_at.toISOString(), `${values.local_date}T19:00:00.000Z`);
      assert.equal(row.website_version_id, version.id);
    } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await Promise.allSettled([pending]); }
  });

  test('关闭发布及预约后，已有令牌仍能查看和取消；重放不轮换令牌或新增邮件', async () => {
    const runtime = runtimes.get(mode)!, fixture = await seed(mode), values = input(), key = id('idem');
    const site = await readPublicSite(pool, fixture.slug, mode);
    assert.ok(site);
    const created = await submitJson(runtime, fixture, values, key);
    assert.equal(created.statusCode, 201, created.body);
    const token = created.json().manage_token as string;
    await owner.query("UPDATE website_publications SET deployment_mode='unconfigured',revision=revision+1 WHERE restaurant_id=$1", [fixture.rid]);
    await owner.query('UPDATE restaurants SET reservation_enabled=false WHERE id=$1', [fixture.rid]);
    assert.equal((await submitJson(runtime, fixture)).statusCode, 404);
    assert.equal((await submitForm(runtime, fixture)).statusCode, 404);
    assert.equal((await siteGet(runtime, `/s/${fixture.slug}/reserve`)).statusCode, 404);
    const replay = await createReservation(pool, runtime.config, site, values, key, id('request'));
    assert.equal(replay.replay, true); assert.equal(replay.token, null);
    assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 1, tokens: 1, mails: 2 });
    const read = await runtime.api.inject({ method: 'GET', url: `/api/v1/public/reservations/${token}`,
      headers: { origin: runtime.config.website!.publicOrigin } });
    assert.equal(read.statusCode, 200);
    assert.equal(read.json().reservation.guest_email, undefined);
    assert.equal((await siteGet(runtime, `/r/${token}`)).statusCode, 200);
    const cancel = await runtime.site.inject({ method: 'POST', url: `/r/${token}/cancel`,
      headers: { host: new URL(runtime.config.website!.publicOrigin).host, origin: runtime.config.website!.publicOrigin,
        'content-type': 'application/x-www-form-urlencoded' }, payload: 'expected_revision=1', remoteAddress: remoteAddress() });
    assert.equal(cancel.statusCode, 303, cancel.body);
    assert.match((await siteGet(runtime, `/r/${token}`)).body, /Cancelled/);
    const cancelledReplay = await createReservation(pool, runtime.config, site, values, key, id('request'));
    assert.equal(cancelledReplay.replay, true);
    assert.equal(cancelledReplay.reservation.status, 'cancelled');
    assert.equal(cancelledReplay.token, null);
    assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 2, tokens: 1, mails: 3 });
  });

  test('管理取消等待预约或令牌锁后重新检查令牌撤销与实际到期时间', async () => {
    const runtime = runtimes.get(mode)!;
    for (const expired of [false, true]) {
      const fixture = await seed(mode), created = await submitJson(runtime, fixture);
      assert.equal(created.statusCode, 201, created.body);
      const token = created.json().manage_token as string;
      const reservation = (await owner.query('SELECT id FROM reservations WHERE restaurant_id=$1', [fixture.rid])).rows[0];
      const blocker = await owner.connect();
      let pending: ReturnType<typeof submitJson> | undefined;
      try {
        await blocker.query('BEGIN');
        if (expired) await blocker.query('SELECT id FROM reservations WHERE id=$1 FOR UPDATE', [reservation.id]);
        else await blocker.query('SELECT id FROM reservation_access_tokens WHERE reservation_id=$1 FOR UPDATE', [reservation.id]);
        pending = runtime.api.inject({ method: 'POST', url: `/api/v1/public/reservations/${token}/cancel`,
          headers: { origin: runtime.config.website!.publicOrigin, 'content-type': 'application/json' },
          payload: { expected_revision: 1 }, remoteAddress: remoteAddress() });
        await waitBlocked(blocker);
        if (expired) await blocker.query("UPDATE reservation_access_tokens SET expires_at=clock_timestamp()-interval '1 second' WHERE reservation_id=$1", [reservation.id]);
        else await blocker.query('UPDATE reservation_access_tokens SET revoked_at=clock_timestamp() WHERE reservation_id=$1', [reservation.id]);
        await blocker.query('COMMIT');
        assert.equal((await pending).statusCode, 404);
        assert.equal((await owner.query('SELECT status FROM reservations WHERE id=$1', [reservation.id])).rows[0].status, 'pending');
        assert.deepEqual(await counts(fixture.rid), { reservations: 1, events: 1, tokens: 1, mails: 2 });
      } finally { await blocker.query('ROLLBACK'); blocker.release(); if (pending) await Promise.allSettled([pending]); }
    }
  });
});

test('生产 hosted JSON 与表单只接受精确 HTTPS 站点 Origin；unconfigured 不新建但保留 bearer 管理', async () => {
  const base = runtimes.get('hosted')!, fixture = await seed('hosted');
  const config: Config = { ...base.config, nodeEnv: 'production', storageMode: 's3',
    s3: { region: 'us-east-1', bucket: 'hosted-reservation-fixture-only', forcePathStyle: false },
    emailMode: 'postmark', postmark: { serverToken: 'fixture-only-server-token', from: 'sender@example.test' } };
  const runtime: Runtime = { config, api: createApp({ pool, config }), site: createSiteApp({ pool, config }) };
  try {
    await runtime.api.ready(); await runtime.site.ready();
    assert.equal(websiteDeploymentMode(config), 'hosted');
    assert.equal((await submitJson(runtime, fixture)).statusCode, 201);
    assert.equal((await submitForm(runtime, fixture)).statusCode, 201);
    for (const origin of [config.appOrigin, 'null', 'http://sites.example.test', 'https://sites.example.test:444', 'https://sites.example.test/']) {
      assert.equal((await submitJson(runtime, fixture, input(), id('idem'), origin)).statusCode, 403);
      assert.equal((await submitForm(runtime, fixture, input(), id('form'), origin)).statusCode, 403);
    }
    const site = await readPublicSite(pool, fixture.slug, 'hosted');
    assert.ok(site);
    const unconfigured = { ...config, website: { ...config.website!, hosted: false } };
    assert.equal(websiteDeploymentMode(unconfigured), 'unconfigured');
    await assert.rejects(createReservation(pool, unconfigured, site, input(), id('idem'), id('request')),
      (error: unknown) => error instanceof ApiError && error.status === 404);
    const target = createApp({ pool, config: unconfigured });
    try {
      await target.ready();
      const rejected = await submitJson({ ...runtime, api: target }, fixture, input(), id('idem'), null);
      assert.equal(rejected.statusCode, 404);
      const created = await submitJson(runtime, fixture, input({ local_time: '20:00' }));
      assert.equal(created.statusCode, 201);
      const token = created.json().manage_token as string;
      assert.equal((await target.inject({ method: 'GET', url: `/api/v1/public/reservations/${token}` })).statusCode, 200);
      const cancel = await target.inject({ method: 'POST', url: `/api/v1/public/reservations/${token}/cancel`,
        headers: { 'content-type': 'application/json' }, payload: { expected_revision: 1 } });
      assert.equal(cancel.statusCode, 200);
      assert.equal(cancel.json().reservation.status, 'cancelled');
    } finally { await target.close(); }
  } finally { await runtime.api.close(); await runtime.site.close(); }
});

test('真实唯一约束冲突后仍能重试或安全失败；无关 CHECK 失败须整体回滚', async () => {
  const runtime = runtimes.get('hosted')!, fixture = await seed('hosted');
  const site = await readPublicSite(pool, fixture.slug, 'hosted');
  assert.ok(site);
  const first = await createReservation(pool, runtime.config, site, input(), id('idem'), id('request'));
  let attempts = 0;
  const collisionPool = wrappedPool(async (_client, sql, values) => {
    if (/^INSERT INTO reservations\b/.test(sql.trim()) && ++attempts === 1) values![2] = first.reservation.public_reference;
  });
  const retried = await createReservation(collisionPool, runtime.config, site, input({ local_time: '19:00' }), id('idem'), id('request'));
  assert.equal(attempts, 2);
  assert.equal(retried.reservation.status, 'pending');
  assert.notEqual(retried.reservation.public_reference, first.reservation.public_reference);
  assert.equal(retried.reservation.website_version_id, fixture.vid);
  const before = await counts(fixture.rid);
  attempts = 0;
  const exhaustedPool = wrappedPool(async (_client, sql, values) => {
    if (/^INSERT INTO reservations\b/.test(sql.trim())) { attempts++; values![2] = first.reservation.public_reference; }
  });
  await assert.rejects(createReservation(exhaustedPool, runtime.config, site, input(), id('idem'), id('request')),
    (error: unknown) => error instanceof ApiError && error.code === 'REFERENCE_ALLOCATION_FAILED');
  assert.equal(attempts, 5);
  assert.deepEqual(await counts(fixture.rid), before);
  await assert.rejects(createReservation(pool, runtime.config, site, input({ party_size: 21 }), id('idem'), id('request')),
    (error: unknown) => (error as { code?: string }).code === '23514');
  assert.deepEqual(await counts(fixture.rid), before);
});
