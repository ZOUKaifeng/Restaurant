import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createDecipheriv, randomUUID } from 'node:crypto';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import type { Pool } from 'pg';
import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { assertAppDatabase, id } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';
import { ApiError } from '../src/errors.js';
import { FLOW_COOKIE, SESSION_COOKIE } from '../src/security.js';
import { readSettings, resolveLocalStart } from '../src/reservation-access.js';
import { PLATFORM_RESERVATION_PRIVACY_VERSION } from '../src/reservation-privacy.js';

let app: FastifyInstance, pool: Pool, owner: Pool, config: Config;
let sequence = 0;
const password = '订位测试-Valid-Password-2026!';
const tables = 'website_domains,photo_candidates,conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,reservations,reservation_events,reservation_access_tokens,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_upload_intents,asset_references,assets,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';
interface Actor { email: string; cookie: string; csrf: string }
interface Shop { rid: string; slug: string; revision: number }

import { createTestDatabasePools, readTestDatabaseScope } from './database-scope.js';
before(async () => {
  const scope = readTestDatabaseScope();
  const { databaseUrl, migrationDatabaseUrl } = scope;
  config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: databaseUrl, MIGRATION_DATABASE_URL: migrationDatabaseUrl,
    APP_ORIGIN: 'https://localhost:5173', EMAIL_MODE: 'disabled', STORAGE_MODE: 'local',
    STORAGE_LOCAL_ROOT: '/tmp/restaurant-reservation-test-assets', SITE_PUBLIC_ORIGIN: 'http://127.0.0.1:4010',
    SITE_PORT: '4010', TOKEN_PEPPER: 'reservation-fixture-pepper-'.repeat(3),
    CURSOR_SECRET: 'reservation-fixture-cursor-'.repeat(3), OUTBOX_ENCRYPTION_KEY: 'b2'.repeat(32) });
  ({ owner, pool } = await createTestDatabasePools(scope));
  await migrate(owner, 'restaurant_test_app');
  await assertAppDatabase(pool);
  await owner.query(`TRUNCATE ${tables}`);
  app = createApp({ pool, config });
  await app.ready();
});
after(async () => {
  if (app) await app.close();
  if (pool) await pool.end();
  if (owner) { try { await owner.query(`TRUNCATE ${tables}`); } finally { await owner.end(); } }
});
function cookie(response: { headers: Record<string, unknown> }, name: string): string {
  const values = response.headers['set-cookie'];
  const found = (Array.isArray(values) ? values : [values]).find(value => typeof value === 'string' && value.startsWith(`${name}=`));
  assert.equal(typeof found, 'string');
  return (found as string).split(';')[0]!;
}
async function request(method: HTTPMethods, path: string, actor?: Actor, payload?: Record<string, unknown>,
  extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { ...extra };
  if (actor) { headers.cookie = actor.cookie; headers['x-csrf-token'] = actor.csrf; }
  if (method !== 'GET') headers.origin ??= config.appOrigin;
  if (payload !== undefined) headers['content-type'] ??= 'application/json';
  return app.inject({ method, url: `/api/v1${path}`, headers, ...(payload === undefined ? {} : { payload }),
    remoteAddress: `127.5.${Math.floor(++sequence / 250)}.${sequence % 250 + 1}` });
}
async function actor(email: string): Promise<Actor> {
  const flow = await request('GET', '/auth/csrf', undefined, undefined, { origin: config.appOrigin });
  assert.equal(flow.statusCode, 200, flow.body);
  const anonymous = { email, cookie: cookie(flow, FLOW_COOKIE), csrf: flow.json().csrf_token };
  assert.equal((await request('POST', '/auth/register', anonymous,
    { email, password, locale: 'en', terms_version: 'terms-v1', accepted_terms: true })).statusCode, 202);
  const row = (await owner.query(`SELECT id,sensitive_payload_ciphertext FROM email_outbox
    WHERE recipient_email_normalized=$1 AND template_key='verify_email' AND sensitive_payload_ciphertext IS NOT NULL`, [email])).rows[0];
  const [version, iv, tag, ciphertext] = row.sensitive_payload_ciphertext.split('.');
  assert.equal(version, 'v1');
  const decoder = createDecipheriv('aes-256-gcm', Buffer.from(config.outboxEncryptionKey, 'hex'), Buffer.from(iv, 'base64url'));
  decoder.setAAD(Buffer.from(row.id)); decoder.setAuthTag(Buffer.from(tag, 'base64url'));
  const token = JSON.parse(Buffer.concat([decoder.update(Buffer.from(ciphertext, 'base64url')), decoder.final()]).toString('utf8')).token;
  assert.equal((await request('POST', '/auth/verify-email', undefined, { token })).statusCode, 204);
  const login = await request('POST', '/auth/login', anonymous, { email, password });
  assert.equal(login.statusCode, 200, login.body);
  return { email, cookie: cookie(login, SESSION_COOKIE), csrf: login.json().csrf_token };
}
async function createRestaurant(actorValue: Actor, name: string): Promise<string> {
  const response = await request('POST', '/restaurants', actorValue, { name, primary_locale: 'en' },
    { 'idempotency-key': id('create') });
  assert.equal(response.statusCode, 201, response.body);
  return response.json().id as string;
}
function localDate(days = 3): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(Date.now() + days * 86400000));
}
async function publishFixture(rid: string, slug: string): Promise<void> {
  const vid = (await insertGeneratedWebsiteFixture(owner, rid, 1)).id;
  await owner.query(`INSERT INTO website_publications(restaurant_id,revision,published_version_id,slug,deployment_mode)
    VALUES($1,1,$2,$3,'local')`, [rid, vid, slug]);
}
async function addHours(rid: string, opens = '10:00', closes = '22:00', accepts = true, sortOrder = 0): Promise<void> {
  for (let weekday = 1; weekday <= 7; weekday += 1) {
    await owner.query(`INSERT INTO opening_hours(id,restaurant_id,weekday,opens_at_local,closes_at_local,
      closes_day_offset,accepts_requests,sort_order) VALUES($1,$2,$3,$4,$5,0,$6,$7)`,
    [id('hours'), rid, weekday, opens, closes, accepts, sortOrder]);
  }
}
async function shop(actorValue: Actor, name: string): Promise<Shop> {
  const rid = await createRestaurant(actorValue, name);
  const slug = `shop-${Date.now().toString(36)}-${++sequence}`;
  await owner.query(`UPDATE restaurants SET timezone='America/New_York' WHERE id=$1`, [rid]);
  await owner.query(`UPDATE restaurants SET privacy_notice_version='privacy-v1' WHERE id=$1`, [rid]);
  await addHours(rid);
  await publishFixture(rid, slug);
  const enabled = await request('PATCH', `/restaurants/${rid}/reservations/settings`, actorValue,
    { enabled: true, privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION, expected_revision: 1 });
  assert.equal(enabled.statusCode, 200, enabled.body);
  return { rid, slug, revision: enabled.json().restaurant_revision as number };
}
function booking(_slug: string, overrides: Record<string, unknown> = {}) {
  return { guest_name: 'Alex Chen', guest_email: 'alex@example.com', guest_phone: '+1 212 555 0100',
    party_size: 2, local_date: localDate(), local_time: '18:00', privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION,
    privacy_consent: true, ...overrides };
}
async function submit(slug: string, payload: Record<string, unknown>, key = id('idem')) {
  const response = await app.inject({ method: 'POST', url: `/api/v1/public/restaurants/${slug}/reservations`,
    headers: { 'content-type': 'application/json', origin: config.website!.publicOrigin, 'idempotency-key': key },
    payload, remoteAddress: `127.6.${Math.floor(++sequence / 250)}.${sequence % 250 + 1}` });
  assert.equal(response.headers['cache-control'], 'no-store');
  return { response, key };
}

test('新店默认开启不自动发布，只按已保存的营业时段接收待确认请求', async () => {
  const operator = await actor(`enabled-default-${randomUUID()}@example.com`);
  const rid = await createRestaurant(operator, 'Enabled Defaults Shop');
  const restaurant = await request('GET', `/restaurants/${rid}`, operator);
  assert.equal(restaurant.statusCode, 200, restaurant.body);
  assert.equal(restaurant.json().reservation_enabled, true);
  assert.equal(restaurant.json().status, 'draft');
  assert.equal(restaurant.json().revision, 1);
  assert.equal(restaurant.json().readiness.ready_for_publication, false);
  const settings = await readSettings(pool, rid);
  assert.equal(settings.enabled, true);
  assert.equal(settings.privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  assert.deepEqual(settings.intervals, []);
  assert.equal((await owner.query('SELECT privacy_notice_version FROM restaurants WHERE id=$1', [rid])).rows[0].privacy_notice_version, null);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_publications WHERE restaurant_id=$1', [rid])).rows[0].n, 0);
  const notice = 'Please call for large parties.';
  const noticeSaved = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, expected_revision: 1, notice });
  assert.equal(noticeSaved.statusCode, 200, noticeSaved.body);
  assert.equal(noticeSaved.json().notice, notice);
  assert.equal(noticeSaved.json().enabled, true);
  const slug = `enabled-default-${randomUUID().replaceAll('-', '').slice(0, 20)}`;
  await owner.query("UPDATE restaurants SET timezone='America/New_York' WHERE id=$1", [rid]);
  const unpublished = await submit(slug, booking(slug));
  assert.equal(unpublished.response.statusCode, 404, unpublished.response.body);
  await publishFixture(rid, slug);
  const values = booking(slug);
  const noHours = await submit(slug, values);
  assert.equal(noHours.response.statusCode, 422, noHours.response.body);
  assert.equal(noHours.response.json().code, 'RESERVATION_CLOSED');
  await addHours(rid, '10:00', '12:00', false);
  await addHours(rid, '17:00', '22:00', false, 1);
  for (const local_time of ['12:00', '15:00', '22:00']) {
    const closed = await submit(slug, { ...values, local_time });
    assert.equal(closed.response.statusCode, 422, closed.response.body);
    assert.equal(closed.response.json().code, 'RESERVATION_CLOSED');
  }
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM reservations WHERE restaurant_id=$1', [rid])).rows[0].n, 0);
  for (const local_time of ['10:00', '17:00']) {
    const created = await submit(slug, { ...values, local_time });
    assert.equal(created.response.statusCode, 201, created.response.body);
    assert.equal(created.response.json().reservation.status, 'pending');
  }
});

test('订位总开关：须有营业时段，关闭不接受新请求且保留既有请求、精确重放和权限', async () => {
  const operator = await actor(`settings-${randomUUID()}@example.com`);
  const rid = await createRestaurant(operator, 'Settings Shop');
  await owner.query(`UPDATE restaurants SET reservation_enabled=false,timezone='America/New_York' WHERE id=$1`, [rid]);
  await owner.query(`UPDATE restaurants SET privacy_notice_version='privacy-v1' WHERE id=$1`, [rid]);
  const slug = `settings-${Date.now().toString(36)}`;
  await publishFixture(rid, slug);
  const noHours = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION, expected_revision: 1 });
  assert.equal(noHours.statusCode, 422);
  assert.equal(noHours.json().code, 'NO_ACCEPTING_HOURS');
  await addHours(rid, '10:00', '22:00', false);
  const values = booking(slug);
  const off = await submit(slug, values);
  assert.equal(off.response.statusCode, 422, off.response.body);
  assert.equal(off.response.json().code, 'RESERVATION_NOT_CONFIGURED');
  const enabled = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION, expected_revision: 1 });
  assert.equal(enabled.statusCode, 200, enabled.body);
  assert.equal(enabled.json().enabled, true);
  assert.equal(enabled.json().restaurant_revision, 2);
  assert.deepEqual(enabled.json().intervals.map((interval: { accepts_requests: boolean }) => interval.accepts_requests), Array(7).fill(false));
  const created = await submit(slug, values);
  assert.equal(created.response.statusCode, 201, created.response.body);
  assert.equal(created.response.json().reservation.status, 'pending');
  const stale = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: false, expected_revision: 1 });
  assert.equal(stale.statusCode, 412);
  const disabled = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: false, expected_revision: 2 });
  assert.equal(disabled.statusCode, 200, disabled.body);
  assert.equal(disabled.json().enabled, false);
  const rejected = await submit(slug, values);
  assert.equal(rejected.response.statusCode, 422, rejected.response.body);
  assert.equal(rejected.response.json().code, 'RESERVATION_NOT_CONFIGURED');
  const replay = await submit(slug, values, created.key);
  assert.equal(replay.response.statusCode, 200, replay.response.body);
  assert.equal(replay.response.headers['idempotency-replayed'], 'true');
  assert.deepEqual(replay.response.json(), { reservation: created.response.json().reservation });
  assert.deepEqual((await owner.query('SELECT status,revision FROM reservations WHERE restaurant_id=$1', [rid])).rows,
    [{ status: 'pending', revision: 1 }]);
  const unauthenticated = await app.inject({ method: 'GET', url: `/api/v1/restaurants/${rid}/reservations/settings` });
  assert.equal(unauthenticated.statusCode, 401);
  const other = await actor(`settings-other-${randomUUID()}@example.com`);
  const crossShop = await request('GET', `/restaurants/${rid}/reservations/settings`, other);
  assert.equal(crossShop.statusCode, 404);
});

test('平台隐私默认值：空旧列可开启，旧客户端字段仍校验但不写入或审计隐私列', async () => {
  assert.equal(PLATFORM_RESERVATION_PRIVACY_VERSION, 'reservation-privacy-v1');
  const operator = await actor(`privacy-default-${randomUUID()}@example.com`);
  const rid = await createRestaurant(operator, 'Privacy Defaults Shop');
  const raw = async () => (await owner.query('SELECT privacy_notice_version,revision FROM restaurants WHERE id=$1', [rid])).rows[0];
  assert.deepEqual(await raw(), { privacy_notice_version: null, revision: 1 });
  const defaults = await readSettings(pool, rid);
  assert.equal(defaults.privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.timezone, null);
  assert.deepEqual(defaults.intervals, []);
  const read = await request('GET', `/restaurants/${rid}/reservations/settings`, operator);
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  await addHours(rid);
  await owner.query('UPDATE restaurants SET reservation_enabled=false WHERE id=$1', [rid]);
  const noTimezone = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, expected_revision: 1 });
  assert.equal(noTimezone.statusCode, 422);
  assert.equal(noTimezone.json().code, 'TIMEZONE_REQUIRED');
  await owner.query("UPDATE restaurants SET timezone='America/New_York' WHERE id=$1", [rid]);
  const enabled = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, expected_revision: 1 });
  assert.equal(enabled.statusCode, 200, enabled.body);
  assert.equal(enabled.json().enabled, true);
  assert.equal(enabled.json().privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  assert.deepEqual(await raw(), { privacy_notice_version: null, revision: 2 });
  const legacy = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, privacy_notice_version: 'merchant-custom-v9', expected_revision: 2 });
  assert.equal(legacy.statusCode, 200, legacy.body);
  assert.equal(legacy.json().privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  assert.deepEqual(await raw(), { privacy_notice_version: null, revision: 3 });
  await owner.query("UPDATE restaurants SET privacy_notice_version='privacy-v1' WHERE id=$1", [rid]);
  assert.equal((await readSettings(pool, rid)).privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  const ignored = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
    { enabled: true, privacy_notice_version: PLATFORM_RESERVATION_PRIVACY_VERSION, expected_revision: 3 });
  assert.equal(ignored.statusCode, 200, ignored.body);
  assert.equal(ignored.json().privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  for (const privacy_notice_version of [null, '', 42, 'x'.repeat(65)]) {
    const invalid = await request('PATCH', `/restaurants/${rid}/reservations/settings`, operator,
      { enabled: true, privacy_notice_version, expected_revision: 4 });
    assert.equal(invalid.statusCode, 422, invalid.body);
    assert.deepEqual(invalid.json().details, [{ field: 'privacy_notice_version', code: privacy_notice_version === 'x'.repeat(65) ? 'TOO_LONG' : 'INVALID' }]);
  }
  assert.deepEqual(await raw(), { privacy_notice_version: 'privacy-v1', revision: 4 });
  const audits = (await owner.query(`SELECT changed_fields FROM audit_logs WHERE restaurant_id=$1
    AND action='reservation_settings_updated' ORDER BY created_at,id`, [rid])).rows;
  assert.equal(audits.length, 3);
  for (const audit of audits) assert.deepEqual(audit.changed_fields, ['reservation_enabled', 'reservation_notice']);
});

test('公开提交：营业时间、隐私版本、幂等与来源限制', async () => {
  const operator = await actor(`submit-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Submit Shop');
  const first = await submit(slug, booking(slug), 'booking-key-0000000000001');
  assert.equal(first.response.statusCode, 201, first.response.body);
  const created = first.response.json();
  assert.equal(created.reservation.status, 'pending');
  assert.match(created.reservation.reference, /^R[A-Z0-9]{8}$/);
  assert.match(created.manage_token, /^[A-Za-z0-9_-]{43}$/);
  const replay = await submit(slug, booking(slug), 'booking-key-0000000000001');
  assert.equal(replay.response.statusCode, 200);
  assert.equal(replay.response.json().manage_token, undefined);
  const conflict = await submit(slug, booking(slug, { party_size: 3 }), 'booking-key-0000000000001');
  assert.equal(conflict.response.statusCode, 409);
  assert.equal(conflict.response.json().code, 'IDEMPOTENCY_CONFLICT');
  const rows = await owner.query(`SELECT status,revision,public_reference,website_version_id,privacy_notice_version,
    privacy_notice_shown_at FROM reservations WHERE restaurant_id=$1`, [rid]);
  assert.equal(rows.rowCount, 1);
  assert.equal(rows.rows[0].status, 'pending');
  assert.equal(rows.rows[0].privacy_notice_version, PLATFORM_RESERVATION_PRIVACY_VERSION);
  assert.ok(rows.rows[0].privacy_notice_shown_at instanceof Date);
  assert.equal(rows.rows[0].website_version_id,
    (await owner.query('SELECT published_version_id FROM website_publications WHERE restaurant_id=$1', [rid])).rows[0].published_version_id);
  assert.equal((await owner.query(`SELECT count(*)::int AS n FROM reservation_events WHERE restaurant_id=$1`, [rid])).rows[0].n, 1);
  assert.equal((await owner.query(`SELECT count(*)::int AS n FROM reservation_access_tokens WHERE restaurant_id=$1`, [rid])).rows[0].n, 1);
  const outbox = (await owner.query(`SELECT template_key,payload,sensitive_payload_ciphertext,status FROM email_outbox
    WHERE restaurant_id=$1 AND template_key='reservation_received'`, [rid])).rows;
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].template_key, 'reservation_received');
  assert.equal(outbox[0].status, 'queued');
  assert.deepEqual(Object.keys(outbox[0].payload).sort(), ['local_date', 'local_time', 'party_size', 'reference', 'restaurant_name', 'version']);
  assert.ok(outbox[0].sensitive_payload_ciphertext);
  const closed = await submit(slug, booking(slug, { local_time: '03:00' }));
  assert.equal(closed.response.statusCode, 422);
  assert.equal(closed.response.json().code, 'RESERVATION_CLOSED');
  const bigParty = await submit(slug, booking(slug, { party_size: 21 }));
  assert.equal(bigParty.response.statusCode, 422);
  const noContact = await submit(slug, booking(slug, { guest_email: null, guest_phone: null }));
  assert.equal(noContact.response.statusCode, 422);
  const staleNotice = await submit(slug, booking(slug, { privacy_notice_version: 'privacy-v0' }));
  assert.equal(staleNotice.response.statusCode, 422);
  assert.equal(staleNotice.response.json().code, 'PRIVACY_NOTICE_STALE');
  const noConsent = await submit(slug, booking(slug, { privacy_consent: false }));
  assert.equal(noConsent.response.statusCode, 422, noConsent.response.body);
  assert.deepEqual(noConsent.response.json().details, [{ field: 'privacy_consent', code: 'CONSENT_REQUIRED' }]);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM reservations WHERE restaurant_id=$1', [rid])).rows[0].n, 1);
  const badOrigin = await app.inject({ method: 'POST', url: `/api/v1/public/restaurants/${slug}/reservations`,
    headers: { 'content-type': 'application/json', origin: 'https://evil.example', 'idempotency-key': id('idem') },
    payload: booking(slug) });
  assert.equal(badOrigin.statusCode, 403);
  const missingSite = await submit('not-a-real-shop', booking('not-a-real-shop'));
  assert.equal(missingSite.response.statusCode, 404);
});

test('顾客令牌查询、取消与终态保护', async () => {
  const operator = await actor(`guest-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Guest Shop');
  const created = await submit(slug, booking(slug));
  assert.equal(created.response.statusCode, 201, created.response.body);
  const token = created.response.json().manage_token as string;
  const read = await app.inject({ method: 'GET', url: `/api/v1/public/reservations/${token}`,
    headers: { origin: config.website!.publicOrigin } });
  assert.equal(read.statusCode, 200, read.body);
  assert.equal(read.json().reservation.status, 'pending');
  assert.equal(read.json().reservation.guest_email, undefined);
  assert.ok(!read.body.includes('alex@example.com'));
  const invalidToken = await app.inject({ method: 'GET', url: `/api/v1/public/reservations/${'x'.repeat(43)}` });
  assert.equal(invalidToken.statusCode, 404);
  const cancel = await app.inject({ method: 'POST', url: `/api/v1/public/reservations/${token}/cancel`,
    headers: { 'content-type': 'application/json', origin: config.website!.publicOrigin },
    payload: { expected_revision: 1 } });
  assert.equal(cancel.statusCode, 200, cancel.body);
  assert.equal(cancel.json().reservation.status, 'cancelled');
  const again = await app.inject({ method: 'POST', url: `/api/v1/public/reservations/${token}/cancel`,
    headers: { 'content-type': 'application/json', origin: config.website!.publicOrigin },
    payload: { expected_revision: 1 } });
  assert.equal(again.statusCode, 200);
  const afterCancel = await app.inject({ method: 'GET', url: `/api/v1/public/reservations/${token}` });
  assert.equal(afterCancel.statusCode, 200);
  assert.equal(afterCancel.json().reservation.status, 'cancelled');
  const second = await submit(slug, booking(slug, { local_time: '19:00' }));
  const secondToken = second.response.json().manage_token as string;
  const secondId = (await owner.query(`SELECT id FROM reservations WHERE restaurant_id=$1
    AND public_reference=$2`, [rid, second.response.json().reservation.reference])).rows[0].id;
  const decision = await request('POST', `/restaurants/${rid}/reservations/${secondId}/decision`, operator,
    { decision: 'decline', expected_revision: 1, reason: 'Fully booked' }, { 'idempotency-key': id('decide') });
  assert.equal(decision.statusCode, 200, decision.body);
  assert.equal(decision.json().status, 'declined');
  const finalCancel = await app.inject({ method: 'POST', url: `/api/v1/public/reservations/${secondToken}/cancel`,
    headers: { 'content-type': 'application/json', origin: config.website!.publicOrigin },
    payload: { expected_revision: 2 } });
  assert.equal(finalCancel.statusCode, 409);
  assert.equal(finalCancel.json().code, 'RESERVATION_FINAL');
});

test('顾客取消与商家处理同一订位按 restaurant → reservation 同序加锁，不死锁', async () => {
  const operator = await actor(`lock-order-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Lock Order Shop');
  const created = await submit(slug, booking(slug));
  assert.equal(created.response.statusCode, 201, created.response.body);
  const token = created.response.json().manage_token as string;
  const reservationId = (await owner.query('SELECT id FROM reservations WHERE restaurant_id=$1', [rid])).rows[0].id;
  // 模拟商家路径：已持有餐厅 FOR UPDATE，随后才去锁订位行。
  const merchant = await pool.connect();
  try {
    await merchant.query('BEGIN');
    const merchantPid = (await merchant.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    await merchant.query('SELECT id FROM restaurants WHERE id=$1 FOR UPDATE', [rid]);
    const cancel = app.inject({ method: 'POST', url: `/api/v1/public/reservations/${token}/cancel`,
      headers: { 'content-type': 'application/json', origin: config.website!.publicOrigin },
      payload: { expected_revision: 1 } });
    // 顾客取消必须在餐厅锁上等待，而不是先拿到订位行锁。
    const deadline = Date.now() + 5000;
    let waiting = false;
    do {
      waiting = Boolean((await owner.query(`SELECT 1 FROM pg_stat_activity WHERE usename='restaurant_test_app'
        AND $1::int=ANY(pg_blocking_pids(pid))`, [merchantPid])).rowCount);
    } while (!waiting && Date.now() < deadline);
    assert.ok(waiting, '顾客取消应在餐厅锁处等待');
    const held = (await owner.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
      WHERE c.relname='reservations' AND l.locktype='tuple' AND l.granted`)).rows[0].n;
    assert.equal(held, 0, '等待餐厅锁时顾客不能已持有订位行元组锁');
    // 旧实现在此处死锁（PG 检测后中止其中一方）；新锁序下商家可直接锁到订位并完成。
    const row = await merchant.query('SELECT status FROM reservations WHERE restaurant_id=$1 AND id=$2 FOR UPDATE', [rid, reservationId]);
    assert.equal(row.rows[0].status, 'pending');
    await merchant.query('COMMIT');
    const response = await cancel;
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().reservation.status, 'cancelled');
  } catch (error) {
    await merchant.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    merchant.release();
  }
});

test('真实商家拒绝与顾客取消并发：一方成功、另一方得到明确冲突，不出现死锁 503', async () => {
  const operator = await actor(`race-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Race Shop');
  for (let round = 0; round < 6; round += 1) {
    const created = await submit(slug, booking(slug, { local_time: `${12 + round}:00` }));
    assert.equal(created.response.statusCode, 201, created.response.body);
    const token = created.response.json().manage_token as string;
    const reservationId = (await owner.query(`SELECT id FROM reservations WHERE restaurant_id=$1 AND public_reference=$2`,
      [rid, created.response.json().reservation.reference])).rows[0].id;
    const [guest, merchant] = await Promise.all([
      app.inject({ method: 'POST', url: `/api/v1/public/reservations/${token}/cancel`,
        headers: { 'content-type': 'application/json', origin: config.website!.publicOrigin },
        payload: { expected_revision: 1 } }),
      request('POST', `/restaurants/${rid}/reservations/${reservationId}/decision`, operator,
        { decision: 'decline', expected_revision: 1, reason: 'Fully booked' }, { 'idempotency-key': id('race') }),
    ]);
    const statuses = [guest.statusCode, merchant.statusCode].sort();
    assert.deepEqual(statuses, [200, 409], `${guest.body} | ${merchant.body}`);
    const final = (await owner.query('SELECT status,revision FROM reservations WHERE id=$1', [reservationId])).rows[0];
    assert.equal(final.revision, 2);
    assert.ok(['cancelled', 'declined'].includes(final.status));
  }
});

test('商家处理：确认幂等、审计、跨店隔离与邮箱通知', async () => {
  const operator = await actor(`merchant-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Merchant Shop');
  assert.equal((await submit(slug, booking(slug))).response.statusCode, 201);
  const reservationId = (await owner.query('SELECT id FROM reservations WHERE restaurant_id=$1', [rid])).rows[0].id;
  const list = await request('GET', `/restaurants/${rid}/reservations?status=pending&limit=10`, operator);
  assert.equal(list.statusCode, 200, list.body);
  assert.equal(list.json().items.length, 1);
  assert.equal(list.json().items[0].guest_email, 'alex@example.com');
  assert.match(list.body, /Alex Chen/);
  assert.ok(!list.body.includes('manage_token'));
  const other = await actor(`merchant-other-${randomUUID()}@example.com`);
  const crossList = await request('GET', `/restaurants/${rid}/reservations`, other);
  assert.equal(crossList.statusCode, 404);
  const crossDecision = await request('POST', `/restaurants/${rid}/reservations/${reservationId}/decision`, other,
    { decision: 'confirm', expected_revision: 1 }, { 'idempotency-key': id('decide') });
  assert.equal(crossDecision.statusCode, 404);
  const noCsrf = await app.inject({ method: 'POST', url: `/api/v1/restaurants/${rid}/reservations/${reservationId}/decision`,
    headers: { cookie: operator.cookie, origin: config.appOrigin, 'content-type': 'application/json',
      'idempotency-key': id('decide') }, payload: { decision: 'confirm', expected_revision: 1 } });
  assert.equal(noCsrf.statusCode, 403);
  const unauthenticated = await app.inject({ method: 'GET', url: `/api/v1/restaurants/${rid}/reservations` });
  assert.equal(unauthenticated.statusCode, 401);
  const key = id('decide');
  const confirmed = await request('POST', `/restaurants/${rid}/reservations/${reservationId}/decision`, operator,
    { decision: 'confirm', expected_revision: 1 }, { 'idempotency-key': key });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.equal(confirmed.json().status, 'confirmed');
  assert.equal(confirmed.json().revision, 2);
  assert.equal(confirmed.json().decision_reason, null);
  const confirmedEvent = (await owner.query(`SELECT * FROM reservation_events
    WHERE reservation_id=$1 AND event_type='confirmed'`, [reservationId])).rows;
  assert.equal(confirmedEvent.length, 1);
  assert.equal(confirmedEvent[0].request_id, key);
  assert.equal(confirmedEvent[0].reservation_revision, 2);
  assert.deepEqual(confirmedEvent[0].changes, {});
  const confirmedMail = (await owner.query(`SELECT * FROM email_outbox
    WHERE reservation_id=$1 AND template_key='reservation_confirmed'`, [reservationId])).rows;
  assert.equal(confirmedMail.length, 1);
  assert.deepEqual(confirmedMail[0].payload, { version: 1, reference: confirmed.json().reference,
    local_date: confirmed.json().local_date, local_time: '18:00', party_size: 2, restaurant_name: 'Merchant Shop' });
  const originalTokens = (await owner.query('SELECT * FROM reservation_access_tokens WHERE reservation_id=$1', [reservationId])).rows;
  assert.equal(originalTokens.length, 1);
  assert.equal(confirmed.json().decided_by_user_id, (await owner.query('SELECT id FROM users WHERE email=$1', [operator.email])).rows[0].id);
  const replay = await request('POST', `/restaurants/${rid}/reservations/${reservationId}/decision`, operator,
    { decision: 'confirm', expected_revision: 1 }, { 'idempotency-key': key });
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), confirmed.json());
  assert.deepEqual((await owner.query(`SELECT * FROM reservation_events
    WHERE reservation_id=$1 AND event_type='confirmed'`, [reservationId])).rows, confirmedEvent);
  assert.deepEqual((await owner.query(`SELECT * FROM email_outbox
    WHERE reservation_id=$1 AND template_key='reservation_confirmed'`, [reservationId])).rows, confirmedMail);
  assert.deepEqual((await owner.query('SELECT * FROM reservation_access_tokens WHERE reservation_id=$1', [reservationId])).rows, originalTokens);
  const different = await request('POST', `/restaurants/${rid}/reservations/${reservationId}/decision`, operator,
    { decision: 'decline', expected_revision: 1, reason: 'No' }, { 'idempotency-key': key });
  assert.equal(different.statusCode, 409);
  const final = await request('POST', `/restaurants/${rid}/reservations/${reservationId}/decision`, operator,
    { decision: 'confirm', expected_revision: 2 }, { 'idempotency-key': id('decide') });
  assert.equal(final.statusCode, 409);
  assert.equal(final.json().code, 'RESERVATION_FINAL');
  const audits = await owner.query(`SELECT action,entity_type FROM audit_logs WHERE restaurant_id=$1 AND entity_type='reservation'`, [rid]);
  assert.equal(audits.rowCount, 1);
  assert.equal(audits.rows[0].action, 'reservation_decided');
  const mails = (await owner.query(`SELECT template_key,payload,sensitive_payload_ciphertext FROM email_outbox
    WHERE restaurant_id=$1 AND template_key<>'reservation_owner_received' ORDER BY created_at`, [rid])).rows;
  assert.deepEqual(mails.map(row => row.template_key), ['reservation_received', 'reservation_confirmed']);
  // 状态通知复用顾客原管理链接，不再轮换令牌；SMTP未配置时不会让顾客失去查看入口。
  assert.equal(mails[1].sensitive_payload_ciphertext, null);
  assert.ok(!JSON.stringify(mails[1].payload).includes('alex@example.com'));
  assert.ok(!JSON.stringify(mails[1].payload).includes('Alex Chen'));
  await owner.query('UPDATE restaurants SET name=$1 WHERE id=$2', ['Renamed Merchant Shop', rid]);
  const merchantCancel = await request('POST', `/restaurants/${rid}/reservations/${reservationId}/cancel`, operator,
    { expected_revision: 2, reason: 'Kitchen closed' }, { 'idempotency-key': id('cancel') });
  assert.equal(merchantCancel.statusCode, 200, merchantCancel.body);
  assert.equal(merchantCancel.json().status, 'cancelled');
  assert.equal(merchantCancel.json().cancelled_by_type, 'merchant');
  const detail = await request('GET', `/restaurants/${rid}/reservations/${reservationId}`, operator);
  assert.equal(detail.statusCode, 200);
  assert.equal(detail.json().events.length, 3);
  assert.deepEqual((await owner.query(`SELECT * FROM reservation_events
    WHERE reservation_id=$1 AND event_type='confirmed'`, [reservationId])).rows, confirmedEvent);
  assert.deepEqual((await owner.query(`SELECT * FROM email_outbox
    WHERE reservation_id=$1 AND template_key='reservation_confirmed'`, [reservationId])).rows, confirmedMail);
  assert.deepEqual((await owner.query('SELECT * FROM reservation_access_tokens WHERE reservation_id=$1', [reservationId])).rows, originalTokens);
});

test('仅提供电话的顾客可无理由确认，同 key 重放不重复事件、邮件或管理令牌', async () => {
  const operator = await actor(`phone-only-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Phone Only Shop');
  const created = await submit(slug, booking(slug, { guest_email: null }));
  assert.equal(created.response.statusCode, 201, created.response.body);
  const reservation = (await owner.query('SELECT * FROM reservations WHERE restaurant_id=$1', [rid])).rows[0];
  assert.equal(reservation.guest_email, null);
  assert.equal(reservation.guest_email_normalized, null);
  assert.equal(reservation.guest_phone, '+1 212 555 0100');
  const originalTokens = (await owner.query('SELECT * FROM reservation_access_tokens WHERE reservation_id=$1', [reservation.id])).rows;
  assert.equal(originalTokens.length, 1);
  const key = id('decide');
  const path = `/restaurants/${rid}/reservations/${reservation.id}/decision`;
  const confirmed = await request('POST', path, operator,
    { decision: 'confirm', expected_revision: 1 }, { 'idempotency-key': key });
  assert.equal(confirmed.statusCode, 200, confirmed.body);
  assert.equal(confirmed.json().status, 'confirmed');
  assert.equal(confirmed.json().revision, 2);
  assert.equal(confirmed.json().decision_reason, null);
  const snapshot = (await owner.query('SELECT * FROM reservations WHERE id=$1', [reservation.id])).rows[0];
  const events = (await owner.query(`SELECT * FROM reservation_events
    WHERE reservation_id=$1 ORDER BY reservation_revision`, [reservation.id])).rows;
  assert.deepEqual(events.map(event => event.event_type), ['created', 'confirmed']);
  assert.equal(events[1].request_id, key);
  assert.deepEqual(events[1].changes, {});
  const replay = await request('POST', path, operator,
    { decision: 'confirm', expected_revision: 1 }, { 'idempotency-key': key });
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json(), confirmed.json());
  assert.deepEqual((await owner.query('SELECT * FROM reservations WHERE id=$1', [reservation.id])).rows[0], snapshot);
  assert.deepEqual((await owner.query(`SELECT * FROM reservation_events
    WHERE reservation_id=$1 ORDER BY reservation_revision`, [reservation.id])).rows, events);
  assert.equal((await owner.query(`SELECT count(*)::int AS n FROM email_outbox
    WHERE reservation_id=$1 AND template_key<>'reservation_owner_received'`, [reservation.id])).rows[0].n, 0);
  assert.deepEqual((await owner.query('SELECT * FROM reservation_access_tokens WHERE reservation_id=$1', [reservation.id])).rows, originalTokens);
  const audits = (await owner.query(`SELECT action FROM audit_logs
    WHERE restaurant_id=$1 AND entity_id=$2`, [rid, reservation.id])).rows;
  assert.deepEqual(audits, [{ action: 'reservation_decided' }]);
});

test('夏令时不存在/重复时间与原始事实不可改写', async () => {
  await assert.rejects(resolveLocalStart(pool, '2027-03-14', '02:30', 'America/New_York', null),
    (error: unknown) => error instanceof ApiError && error.code === 'RESERVATION_TIME_INVALID');
  await assert.rejects(resolveLocalStart(pool, '2027-11-07', '01:30', 'America/New_York', null),
    (error: unknown) => error instanceof ApiError && error.code === 'RESERVATION_TIME_AMBIGUOUS');
  const daylight = await resolveLocalStart(pool, '2027-11-07', '01:30', 'America/New_York', -240);
  assert.equal(daylight.toISOString(), '2027-11-07T05:30:00.000Z');
  const standard = await resolveLocalStart(pool, '2027-11-07', '01:30', 'America/New_York', -300);
  assert.equal(standard.toISOString(), '2027-11-07T06:30:00.000Z');
  const operator = await actor(`facts-${randomUUID()}@example.com`);
  const { slug, rid } = await shop(operator, 'Facts Shop');
  await submit(slug, booking(slug));
  const row = (await owner.query('SELECT id FROM reservations WHERE restaurant_id=$1', [rid])).rows[0];
  await assert.rejects(owner.query(`UPDATE reservations SET guest_name='Changed' WHERE id=$1`, [row.id]));
  await assert.rejects(owner.query(`UPDATE reservations SET status='confirmed',decided_at=now(),
    decided_by_user_id=(SELECT id FROM users WHERE email=$2) WHERE id=$1`, [row.id, operator.email]));
  await assert.rejects(owner.query(`UPDATE reservation_events SET request_id='other' WHERE reservation_id=$1`, [row.id]));
  await assert.rejects(owner.query('DELETE FROM reservations WHERE id=$1', [row.id]));
  const version = await owner.query(`SELECT revision FROM reservations WHERE id=$1`, [row.id]);
  assert.equal(version.rows[0].revision, 1);
});

test('内部备注仅商家可写：重放、冲突、跨店隔离且不向顾客泄露', async () => {
  const operator = await actor(`notes-${randomUUID()}@example.com`);
  const outsider = await actor(`notes-other-${randomUUID()}@example.com`);
  const store = await shop(operator, 'Notes Shop');
  const created = await submit(store.slug, booking(store.slug));
  const row = (await owner.query('SELECT id,revision FROM reservations WHERE restaurant_id=$1', [store.rid])).rows[0];
  const path = `/restaurants/${store.rid}/reservations/${row.id}/note`;
  const key = id('note');
  const payload = { expected_revision: row.revision, note: 'Private team note' };
  assert.equal((await request('PATCH', path, outsider, payload, { 'idempotency-key': key })).statusCode, 404);
  const saved = await request('PATCH', path, operator, payload, { 'idempotency-key': key });
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().revision, row.revision + 1);
  assert.equal((await request('PATCH', path, operator, payload, { 'idempotency-key': key })).statusCode, 200);
  assert.equal((await request('PATCH', path, operator, { ...payload, note: 'Different' }, { 'idempotency-key': key })).statusCode, 409);
  assert.equal((await request('PATCH', path, operator, payload, { 'idempotency-key': id('stale') })).statusCode, 409);
  const events = (await owner.query("SELECT changes FROM reservation_events WHERE reservation_id=$1 AND event_type='details_updated'", [row.id])).rows;
  assert.deepEqual(events, [{ changes: { internal_note_updated: true } }]);
  const mails = (await owner.query('SELECT payload FROM email_outbox WHERE reservation_id=$1', [row.id])).rows;
  assert.ok(!JSON.stringify(mails).includes('Private team note'));
  assert.ok(!created.response.body.includes('Private team note'));
  const cleared = await request('PATCH', path, operator, { expected_revision: row.revision + 1, note: '' }, { 'idempotency-key': id('clear') });
  assert.equal(cleared.statusCode, 200, cleared.body);
  assert.equal(cleared.json().note, null);
});

test('电话申请也通知已验证店主，精确重放不重复提醒且无顾客敏感信息', async () => {
  const operator = await actor(`notify-${randomUUID()}@example.com`);
  const store = await shop(operator, 'Owner Notifications');
  const payload = booking(store.slug, { guest_email: null, note: 'Sensitive guest note' });
  const first = await submit(store.slug, payload);
  assert.equal(first.response.statusCode, 201, first.response.body);
  await submit(store.slug, payload, first.key);
  const mails = (await owner.query("SELECT recipient_email_normalized,payload,sensitive_payload_ciphertext FROM email_outbox WHERE restaurant_id=$1 AND template_key='reservation_owner_received'", [store.rid])).rows;
  assert.equal(mails.length, 1);
  assert.equal(mails[0].recipient_email_normalized, operator.email);
  assert.equal(mails[0].sensitive_payload_ciphertext, null);
  assert.deepEqual(Object.keys(mails[0].payload).sort(), ['version','reference','local_date','local_time','party_size','restaurant_name'].sort());
});

test('多区块保存原子提交：菜单版本冲突回滚资料与时段，成功保留菜单未确认状态', async () => {
  const operator = await actor(`content-${randomUUID()}@example.com`);
  const outsider = await actor(`content-other-${randomUUID()}@example.com`);
  const rid = await createRestaurant(operator, 'Atomic original');
  const initial = await request('GET', `/restaurants/${rid}`, operator);
  const path = `/restaurants/${rid}/content`;
  const data = { categories: [{ name: 'Main', items: [{ name: 'Soup', description: null, price_text: '$9', review_note: null }] }], warnings: [] };
  const payload = { restaurant_patch: { name: 'Atomic saved', timezone: 'UTC' }, opening_hours: [{ weekday: 1, opens_at_local: '09:00', closes_at_local: '18:00', closes_day_offset: 0, accepts_requests: true, sort_order: 0 }], menu_data: data, expected_menu_revision: 99 };
  const headers = { 'if-match': String(initial.headers.etag) };
  assert.equal((await request('PATCH', path, outsider, payload, headers)).statusCode, 404);
  const conflict = await request('PATCH', path, operator, payload, headers);
  assert.equal(conflict.statusCode, 409, conflict.body);
  assert.equal((await request('GET', `/restaurants/${rid}`, operator)).json().name, 'Atomic original');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM opening_hours WHERE restaurant_id=$1', [rid])).rows[0].n, 0);
  const saved = await request('PATCH', path, operator, { ...payload, expected_menu_revision: 0 }, headers);
  assert.equal(saved.statusCode, 200, saved.body);
  assert.equal(saved.json().name, 'Atomic saved');
  assert.equal((await owner.query('SELECT status FROM menu_drafts WHERE restaurant_id=$1', [rid])).rows[0].status, 'draft');
  assert.equal((await request('PATCH', path, operator, { restaurant_patch: { name: 'Stale overwrite' } }, headers)).statusCode, 412);
});
