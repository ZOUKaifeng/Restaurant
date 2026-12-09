import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createDecipheriv, createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, HTTPMethods } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import sharp from 'sharp';
import { createApp } from '../src/app.js';
import { loadConfig, type Config } from '../src/config.js';
import { assertAppDatabase, id } from '../src/db.js';
import { ApiError } from '../src/errors.js';
import { FLOW_COOKIE, SESSION_COOKIE, digest } from '../src/security.js';
import { migrate } from '../scripts/migrate.js';
import { createTestDatabasePools, readTestDatabaseScope } from './database-scope.js';
import { closeInterruptedConversationCalls, runConversationBatch, type ConversationClient } from '../src/conversation-worker.js';
import { prepareConversationImages } from '../src/conversation-images.js';
import { readConversationWorkspace, stableConversationValue, validateConversationTool } from '../src/conversation-tools.js';
import type { ConversationActionRecord, ConversationCallRecord, ConversationState, ConversationTurnRecord } from '../src/conversation-types.js';
import type { WebsiteToolCall, WebsiteToolMessage } from '../src/website-agent-types.js';
import type { AiTokenUsage } from '../src/ai-usage-types.js';
import type { MenuData } from '../src/menu-data.js';
import type { MenuState } from '../src/menu-access.js';
import type { WebsiteJob, WebsiteVersion } from '../src/website-access.js';
import { runWebsiteJobs, validateWebsiteGenerationBase, type WebsiteJobClient } from '../src/website-worker.js';
import { readWebsiteSource, websiteSourceChecksum, websiteSourceStatus } from '../src/website-source.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';

let pool: Pool, owner: Pool, app: FastifyInstance, config: Config, root: string;
let sequence = 0, fixtureSequence = 0;
let cleaned = false;
const password = '对话测试-Valid-Password-2026!';
const tables = 'conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_references,asset_upload_intents,assets,reservations,reservation_events,reservation_access_tokens,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';
interface Actor { email: string; cookie: string; csrf: string; userId: string; sessionId: string }
interface Fixture { actor: Actor; rid: string }
type Exchange = Awaited<ReturnType<ConversationClient>>;
const usage: AiTokenUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 };
const menuData: MenuData = { categories: [{ name: '招牌', items: [
  { name: '面条', description: null, price_text: '12', review_note: null },
] }], warnings: [] };
const interval = { weekday: 1, opens_at_local: '09:00', closes_at_local: '18:00', closes_day_offset: 0, accepts_requests: true, sort_order: 0 };

before(async () => {
  const scope = readTestDatabaseScope();
  ({ pool, owner } = await createTestDatabasePools(scope));
  await migrate(owner, 'restaurant_test_app');
  await assertAppDatabase(pool);
  await owner.query(`TRUNCATE ${tables}`);
  cleaned = true;
  root = await mkdtemp('/tmp/restaurant-conversation-test-');
  config = loadConfig({ NODE_ENV: 'test', DATABASE_URL: scope.databaseUrl, MIGRATION_DATABASE_URL: scope.migrationDatabaseUrl,
    APP_ORIGIN: 'https://localhost:5173', EMAIL_MODE: 'disabled', STORAGE_MODE: 'local', STORAGE_LOCAL_ROOT: root,
    TOKEN_PEPPER: 'conversation-fixture-pepper-'.repeat(3), CURSOR_SECRET: 'conversation-fixture-cursor-'.repeat(3),
    OUTBOX_ENCRYPTION_KEY: 'a6'.repeat(32) });
  config.website = { apiKey: 'fixture-only-not-a-provider-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    publicOrigin: 'http://127.0.0.1:4010', port: 4010, host: '127.0.0.1' };
  app = createApp({ pool, config });
  await app.ready();
});
after(async () => {
  try { if (app) await app.close(); }
  finally {
    try { if (pool) await pool.end(); }
    finally {
      if (owner) { try { if (cleaned) await owner.query(`TRUNCATE ${tables}`); } finally { await owner.end(); } }
      if (root) {
        for (const entry of await readdir(root, { withFileTypes: true })) {
          assert.ok(entry.isDirectory());
          assert.match(entry.name, /^rst_[A-Za-z0-9_-]{24}$/);
          const directory = join(root, entry.name);
          for (const file of await readdir(directory)) {
            assert.match(file, /^ast_[A-Za-z0-9_-]{24}\.(jpg|png|pdf)$/);
            await unlink(join(directory, file));
          }
          await rmdir(directory);
        }
        await rmdir(root);
      }
    }
  }
});
function cookie(response: { headers: Record<string, unknown> }, name: string): string {
  const values = response.headers['set-cookie'];
  const found = (Array.isArray(values) ? values : [values]).find(value => typeof value === 'string' && value.startsWith(`${name}=`));
  assert.equal(typeof found, 'string', '真实认证响应必须设置安全 Cookie');
  assert.match(found as string, /HttpOnly/i);
  assert.match(found as string, /Secure/i);
  assert.match(found as string, /SameSite=Lax/i);
  return (found as string).split(';')[0]!;
}
async function request(method: HTTPMethods, path: string, actor?: Pick<Actor, 'cookie' | 'csrf'>,
  payload?: Buffer | Record<string, unknown> | string, extra: Record<string, string> = {}) {
  const headers = { ...extra };
  if (actor) { headers.cookie = actor.cookie; headers['x-csrf-token'] = actor.csrf; }
  if (method !== 'GET') headers.origin ??= config.appOrigin;
  if (payload !== undefined) headers['content-type'] ??= 'application/json';
  const response = await app.inject({ method, url: `/api/v1${path}`, headers,
    ...(payload === undefined ? {} : { payload }), remoteAddress: `127.8.${Math.floor(++sequence / 250)}.${sequence % 250 + 1}` });
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.ok(response.headers['x-request-id']);
  for (const secret of ['storage_key', 'storage_backend', 'lease_token', 'runner_token', 'request_fingerprint',
    'input_snapshot', 'session_secret_hash', 'data:image', password, config.website!.apiKey!, config.website!.baseUrl!]) {
    assert.ok(!response.body.includes(secret), '响应不得泄露存储描述符、凭据或原生图片');
  }
  if (response.statusCode >= 400) {
    assert.equal(response.json().request_id, response.headers['x-request-id']);
    if (response.statusCode === 401) assert.equal(response.headers['www-authenticate'], 'Session realm="restaurant-platform"');
  }
  return response;
}
async function actor(): Promise<Actor> {
  const email = `conversation-${++fixtureSequence}@restaurant.example`;
  const flow = await request('GET', '/auth/csrf', undefined, undefined, { origin: config.appOrigin });
  assert.equal(flow.statusCode, 200);
  const anonymous = { cookie: cookie(flow, FLOW_COOKIE), csrf: flow.json().csrf_token as string };
  const registered = await request('POST', '/auth/register', anonymous,
    { email, password, locale: 'en', terms_version: 'terms-v1', accepted_terms: true });
  assert.equal(registered.statusCode, 202);
  const outbox = (await owner.query(`SELECT id,sensitive_payload_ciphertext FROM email_outbox
    WHERE recipient_email_normalized=$1 AND template_key='verify_email' AND sensitive_payload_ciphertext IS NOT NULL`, [email])).rows[0];
  assert.ok(outbox, '验证 token 仅从测试库真实注册密文取得');
  const [version, iv, tag, ciphertext] = outbox.sensitive_payload_ciphertext.split('.');
  assert.equal(version, 'v1');
  const decoder = createDecipheriv('aes-256-gcm', Buffer.from(config.outboxEncryptionKey, 'hex'), Buffer.from(iv, 'base64url'));
  decoder.setAAD(Buffer.from(outbox.id)); decoder.setAuthTag(Buffer.from(tag, 'base64url'));
  const token = JSON.parse(Buffer.concat([decoder.update(Buffer.from(ciphertext, 'base64url')), decoder.final()]).toString('utf8')).token;
  assert.equal((await request('POST', '/auth/verify-email', undefined, { token })).statusCode, 204);
  const login = await request('POST', '/auth/login', anonymous, { email, password });
  assert.equal(login.statusCode, 200);
  const sessionCookie = cookie(login, SESSION_COOKIE);
  const hash = digest(config, decodeURIComponent(sessionCookie.split('=')[1]!), 'session');
  const session = (await owner.query('SELECT id,user_id FROM auth_sessions WHERE session_secret_hash=$1', [hash])).rows[0];
  assert.ok(session);
  return { email, cookie: sessionCookie, csrf: login.json().csrf_token, userId: session.user_id, sessionId: session.id };
}
async function restaurant(current: Actor): Promise<string> {
  const response = await request('POST', '/restaurants', current, { name: '对话测试餐厅', primary_locale: 'en' }, { 'idempotency-key': id('create') });
  assert.equal(response.statusCode, 201);
  return response.json().id;
}
async function fixture(): Promise<Fixture> { const current = await actor(); return { actor: current, rid: await restaurant(current) }; }
function path(rid: string, suffix = ''): string { return `/restaurants/${rid}/conversation${suffix}`; }
async function state(f: Fixture, after?: string): Promise<ConversationState> {
  const response = await request('GET', path(f.rid, after === undefined ? '' : `?after=${after}`), f.actor);
  assert.equal(response.statusCode, 200);
  return response.json();
}
async function storedTurn(tid: string): Promise<ConversationTurnRecord> {
  const row = (await owner.query<ConversationTurnRecord>('SELECT * FROM conversation_turns WHERE id=$1', [tid])).rows[0];
  assert.ok(row); return row;
}
async function actions(tid: string): Promise<ConversationActionRecord[]> {
  return (await owner.query<ConversationActionRecord>('SELECT * FROM conversation_actions WHERE turn_id=$1 ORDER BY action_index', [tid])).rows;
}
async function calls(tid: string): Promise<ConversationCallRecord[]> {
  return (await owner.query<ConversationCallRecord>('SELECT * FROM conversation_calls WHERE turn_id=$1 ORDER BY call_index', [tid])).rows;
}
async function input(f: Fixture, message = '请读取现有资料', extra: Record<string, unknown> = {}) {
  const restaurant = (await request('GET', `/restaurants/${f.rid}`, f.actor)).json();
  const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
  return { message, asset_ids: [], image_consent: false, public_assets_confirmed: false,
    expected_restaurant_revision: restaurant.revision, expected_menu_revision: menu.draft?.revision ?? 0, ...extra };
}
async function enqueue(f: Fixture, message?: string, extra: Record<string, unknown> = {}, key = id('conversation')) {
  const response = await request('POST', path(f.rid, '/turns'), f.actor, await input(f, message, extra), { 'idempotency-key': key });
  assert.equal(response.statusCode, 202);
  assert.match(response.json().turn_id, /^ctn_[A-Za-z0-9_-]{24}$/);
  assert.equal(response.json().status, 'queued');
  return response.json().turn_id as string;
}
function tool(name: string, args: unknown, index = 1): WebsiteToolCall {
  return { id: `fixture_call_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
function exchange(tools: WebsiteToolCall[], value: AiTokenUsage | null = usage): Exchange {
  return { message: { role: 'assistant', content: null, tool_calls: tools }, usage: value };
}
function finish(value: AiTokenUsage | null = usage): Exchange { return exchange([tool('finish', { reply: 'Done.' })], value); }
function scripted(responses: Exchange[], inspect?: (messages: WebsiteToolMessage[], index: number) => void) {
  let count = 0;
  const client: ConversationClient = async (_config, messages, tools, options) => {
    const index = count++;
    assert.ok(count <= responses.length && count <= 2, '假客户端最多两次调用，禁止无限重试');
    assert.ok(tools.some(entry => entry.function.name === 'finish'));
    assert.equal(options.maxTokens, 16000); assert.equal(options.timeoutMs, 75000);
    inspect?.(messages, index);
    return structuredClone(responses[index]!);
  };
  return { client, count: () => count };
}
async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('受控测试等待超时')), 10000);
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
async function run(responses: Exchange[], inspect?: (messages: WebsiteToolMessage[], index: number) => void, database = pool) {
  const fake = scripted(responses, inspect);
  assert.equal(await bounded(runConversationBatch(database, config, fake.client)), 1);
  assert.equal(fake.count(), responses.length);
  return fake;
}
function held(response: Exchange) {
  let enter!: () => void, release!: () => void, count = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const released = new Promise<void>(resolve => { release = resolve; });
  const client: ConversationClient = async () => {
    assert.equal(++count, 1, '迟到调用只能发送一次');
    enter(); await released; return structuredClone(response);
  };
  return { client, entered, release: () => release(), count: () => count };
}
async function pending(f: Fixture, name = 'update_restaurant_info', args: unknown = { basic: { name: '未授权候选名称' } }) {
  const tid = await enqueue(f, '请先提出建议，不要推断我的资料');
  await run([exchange([tool(name, args)])]);
  assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
  const rows = await actions(tid); assert.equal(rows.length, 1); assert.equal(rows[0]!.status, 'pending');
  return { tid, action: rows[0]! };
}
async function confirm(f: Fixture, tid: string, aid: string, extra: Record<string, unknown> = {}) {
  return request('POST', path(f.rid, `/turns/${tid}/confirm`), f.actor, { action_id: aid, ...extra });
}
async function cancel(f: Fixture, tid: string) {
  const response = await request('POST', path(f.rid, `/turns/${tid}/cancel`), f.actor, {});
  assert.equal(response.statusCode, 204); assert.equal(response.body, '');
}
async function business(f: Fixture) {
  return (await owner.query(`SELECT r.name,r.description,r.revision,r.timezone,
    (SELECT count(*)::int FROM opening_hours WHERE restaurant_id=r.id) AS hours,
    (SELECT count(*)::int FROM menu_jobs WHERE restaurant_id=r.id) AS menu_jobs,
    (SELECT count(*)::int FROM website_jobs WHERE restaurant_id=r.id) AS website_jobs,
    (SELECT count(*)::int FROM audit_logs WHERE restaurant_id=r.id) AS audits
    FROM restaurants r WHERE r.id=$1`, [f.rid])).rows[0];
}
async function upload(f: Fixture, kind = 'menu_source') {
  const bytes = await sharp({ create: { width: 24, height: 16, channels: 3, background: '#789abc' } }).jpeg().toBuffer();
  const response = await request('POST', `/restaurants/${f.rid}/assets?kind=${kind}&original_filename=fixture.jpg&rights_confirmed=true`,
    f.actor, bytes, { 'content-type': 'image/jpeg', 'idempotency-key': id('upload') });
  assert.equal(response.statusCode, 201);
  const asset = (await owner.query<{ id: string; checksum: string; storage_key: string; revision: number }>('SELECT * FROM assets WHERE id=$1', [response.json().id])).rows[0]!;
  const stored = await readFile(join(root, asset.storage_key));
  assert.equal(createHash('sha256').update(stored).digest('hex'), asset.checksum);
  assert.equal((await sharp(stored).metadata()).format, 'jpeg');
  return { ...asset, bytes: stored };
}
async function editMenu(f: Fixture, data = menuData, expected = 0) {
  const response = await request('PATCH', `/restaurants/${f.rid}/menu`, f.actor, { data, expected_revision: expected });
  assert.equal(response.statusCode, 200); return response.json() as NonNullable<MenuState['draft']>;
}
async function confirmedMenu(f: Fixture) {
  const draft = await editMenu(f);
  const response = await request('POST', `/restaurants/${f.rid}/menu/confirm`, f.actor, { expected_revision: draft.revision, confirmed: true });
  assert.equal(response.statusCode, 200); return response.json() as NonNullable<MenuState['draft']>;
}
async function assertFailure(tid: string, name: string, code: string) {
  const action = (await actions(tid)).find(row => row.tool_name === name);
  assert.ok(action); assert.equal(action.status, 'failed'); assert.deepEqual(action.result, { code });
}

// 单一父测试显式顺序执行；每个用例创建真实独立店主，避免共享每日配额及活动任务。
test('真实 PostgreSQL 对话 Agent：授权、回执、确认、图片、任务与用量', { concurrency: false }, async t => {
  await t.test('匿名 GET 返回 401，不暴露餐厅历史', async () => {
    const f = await fixture();
    assert.equal((await request('GET', path(f.rid))).statusCode, 401);
  });
  await t.test('错误 Origin 与错误 CSRF 均返回 403，不能入队', async () => {
    const f = await fixture(), value = await input(f);
    assert.equal((await request('POST', path(f.rid, '/turns'), f.actor, value, { origin: 'https://evil.example', 'idempotency-key': id('turn') })).statusCode, 403);
    assert.equal((await request('POST', path(f.rid, '/turns'), { ...f.actor, csrf: 'invalid' }, value, { 'idempotency-key': id('turn') })).statusCode, 403);
    assert.equal((await state(f)).turns.length, 0);
  });
  await t.test('错误类型、缺失字段及未知字段返回 422；损坏 JSON 返回 400', async () => {
    const f = await fixture(), value = await input(f);
    for (const payload of [{ ...value, message: ' ' }, { ...value, image_consent: 'true' }, { ...value, message: 'a\0b' },
      { ...value, tool_name: 'finish' }, { ...value, input_snapshot: {} }, { message: '缺少必要字段' }]) {
      assert.equal((await request('POST', path(f.rid, '/turns'), f.actor, payload, { 'idempotency-key': id('turn') })).statusCode, 422);
    }
    assert.equal((await request('POST', path(f.rid, '/turns'), f.actor, '{', { 'idempotency-key': id('turn') })).statusCode, 400);
    assert.equal((await state(f)).turns.length, 0);
  });
  await t.test('跨餐厅 GET 与 POST 返回 404，先验证真实归属', async () => {
    const f = await fixture(), foreign = await fixture();
    assert.equal((await request('GET', path(f.rid), foreign.actor)).statusCode, 404);
    assert.equal((await request('POST', path(f.rid, '/turns'), foreign.actor, await input(f), { 'idempotency-key': id('turn') })).statusCode, 404);
  });
  await t.test('拒绝未知查询、重复游标及非十进制或溢出游标', async () => {
    const f = await fixture();
    for (const query of ['?limit=1', '?after=0&after=1', '?after=01', '?after=-1', '?after=1.0', '?after=9223372036854775808']) {
      assert.equal((await request('GET', path(f.rid, query), f.actor)).statusCode, 400);
    }
    assert.equal((await request('POST', path(f.rid, '/turns?after=0'), f.actor, await input(f), { 'idempotency-key': id('turn') })).statusCode, 400);
  });
  await t.test('相同幂等键和正文重放仅创建一轮，worker 前调用数为零', async () => {
    const f = await fixture(), value = await input(f), key = id('turn');
    const responses = await Promise.all([request('POST', path(f.rid, '/turns'), f.actor, value, { 'idempotency-key': key }),
      request('POST', path(f.rid, '/turns'), f.actor, value, { 'idempotency-key': key })]);
    for (const response of responses) assert.equal(response.statusCode, 202);
    assert.deepEqual(responses[0]!.json(), responses[1]!.json());
    const tid = responses[0]!.json().turn_id;
    assert.equal((await state(f)).turns.length, 1); assert.equal((await calls(tid)).length, 0);
    const fake = await run([finish()]);
    const replay = await request('POST', path(f.rid, '/turns'), f.actor, value, { 'idempotency-key': key });
    assert.equal(replay.statusCode, 202); assert.equal(replay.json().turn_id, tid); assert.equal(replay.json().status, 'succeeded');
    assert.equal(await runConversationBatch(pool, config, fake.client), 0); assert.equal(fake.count(), 1);
    assert.equal((await calls(tid)).length, 1);
  });
  await t.test('相同键不同正文返回 409，不追加轮次或调用', async () => {
    const f = await fixture(), value = await input(f), key = id('turn');
    const accepted = await request('POST', path(f.rid, '/turns'), f.actor, value, { 'idempotency-key': key });
    assert.equal(accepted.statusCode, 202);
    const response = await request('POST', path(f.rid, '/turns'), f.actor, { ...value, message: '不同请求' }, { 'idempotency-key': key });
    assert.equal(response.statusCode, 409); assert.equal(response.json().code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await state(f)).turns.length, 1); assert.equal((await calls(accepted.json().turn_id)).length, 0);
    await cancel(f, accepted.json().turn_id);
  });
  await t.test('活动轮次互斥，新键不能覆盖 queued 或 waiting_confirmation', async () => {
    const f = await fixture(), tid = await enqueue(f);
    const response = await request('POST', path(f.rid, '/turns'), f.actor, await input(f), { 'idempotency-key': id('turn') });
    assert.equal(response.statusCode, 409); assert.equal(response.json().code, 'CONVERSATION_BUSY');
    await run([exchange([tool('update_restaurant_info', { basic: { name: '候选名称' } })])]);
    assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
    assert.equal((await request('POST', path(f.rid, '/turns'), f.actor, await input(f), { 'idempotency-key': id('turn') })).statusCode, 409);
    await cancel(f, tid);
  });
  await t.test('入队冻结精确本店快照和 revision；read_workspace 读取真实资料', async () => {
    const f = await fixture();
    const before = await business(f), tid = await enqueue(f);
    const frozen = (await storedTurn(tid)).input_snapshot;
    assert.equal(frozen.restaurant_revision, before.revision); assert.equal(frozen.menu_revision, 0);
    assert.deepEqual(frozen.opening_hours, []); assert.equal((frozen.restaurant as Record<string, unknown>).name, before.name);
    let inspected = false;
    await run([exchange([tool('read_workspace', {}), tool('finish', { reply: 'Read.' }, 2)])], messages => {
      const current = messages.at(-1)!; assert.equal(current.role, 'user'); assert.equal(typeof current.content, 'string');
      const value = JSON.parse(current.content as string);
      assert.deepEqual(value.initial_workspace, frozen); inspected = true;
    });
    assert.ok(inspected);
    const receipt = (await actions(tid))[0]!;
    assert.equal(receipt.status, 'succeeded'); assert.deepEqual(receipt.result, frozen);
    assert.deepEqual((await storedTurn(tid)).input_snapshot, frozen); assert.deepEqual(await business(f), before);
  });
  await t.test('明确原文改名真实提交，动作回执、审计、事件与逐调用用量一致', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '请把名称改为明月面馆');
    await run([exchange([tool('update_restaurant_info', { basic: { name: '明月面馆' } }), tool('finish', { reply: 'Updated.' }, 2)])]);
    const current = await business(f), rows = await actions(tid), history = await state(f);
    assert.equal(current.name, '明月面馆'); assert.equal(current.revision, before.revision + 1);
    assert.equal(rows.length, 2); assert.equal(rows[0]!.status, 'succeeded');
    assert.deepEqual(rows[0]!.result, { restaurant_revision: current.revision, changed_blocks: ['restaurant'], changed_fields: ['name'] });
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await storedTurn(tid)).reply, 'Updated.');
    assert.deepEqual(history.events.map(event => event.type), ['turn_started', 'tool_started', 'tool_succeeded', 'tool_started', 'tool_succeeded', 'turn_succeeded']);
    const audit = (await owner.query("SELECT actor_user_id,request_id,changed_fields FROM audit_logs WHERE restaurant_id=$1 AND action='update_restaurant'", [f.rid])).rows;
    assert.deepEqual(audit, [{ actor_user_id: f.actor.userId, request_id: tid, changed_fields: ['name'] }]);
    const recorded = await calls(tid); assert.equal(recorded.length, 1); assert.equal(recorded[0]!.status, 'completed');
    assert.equal(recorded[0]!.usage_status, 'known'); assert.equal(Number(recorded[0]!.total_tokens), usage.total_tokens);
    assert.deepEqual(history.usage, { calls: 1, known_calls: 1, unknown_calls: 0, total_tokens: 120 });
  });
  await t.test('纯问题仅 finish，不修改资料、时段、菜单或网站侧栏', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, 'What can you help me with?');
    await run([finish()]);
    assert.deepEqual(await business(f), before); assert.equal((await actions(tid)).length, 1);
    assert.equal((await actions(tid))[0]!.tool_name, 'finish');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM menu_drafts WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
  });
  await t.test('模型自由正文不是完成信号，第二次结构化 finish 才完成', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, 'Explain the workflow.');
    await run([{ message: { role: 'assistant', content: '不能当作完成回执', tool_calls: [] }, usage }, finish()], (messages, index) => {
      if (index === 1) assert.ok(messages.some(message => typeof message.content === 'string' && message.content.includes('Plain text is not a completion signal')));
    });
    assert.equal((await calls(tid)).length, 2); assert.equal((await storedTurn(tid)).status, 'succeeded');
    assert.deepEqual(await business(f), before);
  });
  await t.test('非原文资料先 pending，无业务写入，正确 action 明确确认只提交一次', async () => {
    const f = await fixture(), before = await business(f), p = await pending(f);
    assert.deepEqual(await business(f), before);
    const result = p.action.result as Record<string, unknown>;
    assert.equal(result.needs_user_confirmation, true); assert.equal(result.expected_restaurant_revision, before.revision);
    assert.equal(result.expected_menu_revision, 0);
    const first = await confirm(f, p.tid, p.action.id); assert.equal(first.statusCode, 202);
    const current = await business(f); assert.equal(current.name, '未授权候选名称'); assert.equal(current.revision, before.revision + 1);
    const replay = await confirm(f, p.tid, p.action.id); assert.equal(replay.statusCode, 202); assert.deepEqual(replay.json(), first.json());
    assert.deepEqual(await business(f), current); assert.equal((await calls(p.tid)).length, 1);
    assert.equal(((await actions(p.tid))[0]!.result as Record<string, unknown>).user_confirmed, true);
    assert.equal((await state(f)).events.filter(event => event.type === 'turn_succeeded').length, 1);
  });
  await t.test('确认拒绝替换 action_id 及客户端篡改参数或 revision', async () => {
    const f = await fixture(), before = await business(f), p = await pending(f);
    assert.equal((await confirm(f, p.tid, id('cac'))).statusCode, 404);
    for (const extra of [{ arguments: { basic: { name: '篡改' } } }, { confirmed: true }, { expected_restaurant_revision: 999 }]) {
      assert.equal((await confirm(f, p.tid, p.action.id, extra)).statusCode, 422);
    }
    assert.deepEqual(await business(f), before); assert.equal((await storedTurn(p.tid)).status, 'waiting_confirmation');
    await cancel(f, p.tid);
  });
  await t.test('其他餐厅的真实 action 及其他店主不能确认本轮', async () => {
    const f = await fixture(), foreign = await fixture(), p = await pending(f), other = await pending(foreign);
    assert.equal((await confirm(f, p.tid, other.action.id)).statusCode, 404);
    assert.equal((await request('POST', path(f.rid, `/turns/${p.tid}/confirm`), foreign.actor, { action_id: p.action.id })).statusCode, 404);
    assert.equal((await request('POST', path(foreign.rid, `/turns/${p.tid}/confirm`), foreign.actor, { action_id: p.action.id })).statusCode, 404);
    assert.equal((await storedTurn(p.tid)).status, 'waiting_confirmation'); await cancel(f, p.tid); await cancel(foreign, other.tid);
  });
  await t.test('营业时段缺 timezone 时失败，无资料或时段副作用', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '营业时间为09:00到18:00');
    await run([exchange([tool('update_restaurant_info', { opening_hours: [interval] }), tool('finish', { reply: 'Timezone is needed.' }, 2)])]);
    await assertFailure(tid, 'update_restaurant_info', 'VALIDATION_FAILED'); assert.deepEqual(await business(f), before);
  });
  await t.test('无效或重叠营业时段不产生业务动作与写入', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '09:00 18:00');
    await run([exchange([tool('update_restaurant_info', { opening_hours: [interval, interval] }), tool('finish', { reply: 'Invalid hours.' }, 2)])]);
    assert.deepEqual(await business(f), before); assert.deepEqual((await actions(tid)).map(row => row.tool_name), ['finish']);
  });
  await t.test('合法 timezone 和时段原文一次提交共享餐厅 revision', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, 'Europe/London，09:00到18:00营业');
    await run([exchange([tool('update_restaurant_info', { contact: { timezone: 'Europe/London' }, opening_hours: [interval] }),
      tool('finish', { reply: 'Hours updated.' }, 2)])]);
    const current = await business(f); assert.equal(current.timezone, 'Europe/London'); assert.equal(current.hours, 1);
    assert.equal(current.revision, before.revision + 1);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, [interval]);
    assert.equal((await actions(tid))[0]!.status, 'succeeded');
  });
  await t.test('手工更新后旧快照工具不能覆盖新 revision', async () => {
    const f = await fixture(), tid = await enqueue(f, '把名称改为旧请求名称');
    const current = await request('GET', `/restaurants/${f.rid}`, f.actor);
    const manual = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { name: '人工新名称' }, { 'if-match': current.headers.etag as string });
    assert.equal(manual.statusCode, 200); const before = await business(f);
    await run([exchange([tool('update_restaurant_info', { basic: { name: '旧请求名称' } }), tool('finish', { reply: 'Revision changed.' }, 2)])]);
    await assertFailure(tid, 'update_restaurant_info', 'RESTAURANT_REVISION_CONFLICT'); assert.deepEqual(await business(f), before);
  });
  await t.test('pending 后人工 revision 变化使确认 412，候选不落库', async () => {
    const f = await fixture(), p = await pending(f), current = await request('GET', `/restaurants/${f.rid}`, f.actor);
    assert.equal((await request('PATCH', `/restaurants/${f.rid}`, f.actor, { name: '人工编辑' }, { 'if-match': current.headers.etag as string })).statusCode, 200);
    const before = await business(f), response = await confirm(f, p.tid, p.action.id);
    assert.equal(response.statusCode, 412); assert.equal(response.json().code, 'RESTAURANT_REVISION_CONFLICT');
    assert.deepEqual(await business(f), before); assert.equal((await actions(p.tid))[0]!.status, 'pending'); await cancel(f, p.tid);
  });
  await t.test('取消 held provider 后迟到 known usage 补账，但不写动作或餐厅', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '名称改为迟到名称');
    const fake = held(exchange([tool('update_restaurant_info', { basic: { name: '迟到名称' } }), tool('finish', { reply: 'Late.' }, 2)]));
    const work = runConversationBatch(pool, config, fake.client);
    try {
      await bounded(fake.entered); assert.equal((await calls(tid))[0]!.status, 'started');
      await cancel(f, tid); await closeInterruptedConversationCalls(pool);
      assert.equal((await calls(tid))[0]!.usage_status, 'unknown');
    } finally { fake.release(); assert.equal(await bounded(work), 1); }
    assert.equal(fake.count(), 1); assert.equal((await storedTurn(tid)).status, 'cancelled');
    assert.equal((await calls(tid))[0]!.usage_status, 'known'); assert.equal(Number((await calls(tid))[0]!.total_tokens), 120);
    assert.equal((await actions(tid)).length, 0); assert.deepEqual(await business(f), before);
    assert.deepEqual((await state(f)).events.map(event => event.type), ['turn_started', 'turn_cancelled']);
  });
  await t.test('过期租约不重发原调用，迟到结果不能提交业务', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '名称改为过期名称');
    const fake = held(exchange([tool('update_restaurant_info', { basic: { name: '过期名称' } })]));
    const work = runConversationBatch(pool, config, fake.client);
    try {
      await bounded(fake.entered);
      await owner.query("UPDATE conversation_turns SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [tid]);
      await closeInterruptedConversationCalls(pool);
    } finally { fake.release(); assert.equal(await bounded(work), 1); }
    assert.equal((await storedTurn(tid)).error_code, 'JOB_INTERRUPTED');
    assert.equal(await runConversationBatch(pool, config, fake.client), 0); assert.equal(fake.count(), 1);
    assert.equal((await calls(tid)).length, 1); assert.equal((await calls(tid))[0]!.usage_status, 'known');
    assert.equal((await actions(tid)).length, 0); assert.deepEqual(await business(f), before);
  });
  await t.test('崩溃后的 stale claim 消费一次并失败，实际 provider 调用数为零', async () => {
    const f = await fixture(), tid = await enqueue(f);
    await owner.query(`UPDATE conversation_turns SET status='running',lease_token='00000000-0000-4000-8000-000000000001',
      lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`, [tid]);
    const fake = scripted([]);
    assert.equal(await runConversationBatch(pool, config, fake.client), 1);
    assert.equal(await runConversationBatch(pool, config, fake.client), 0); assert.equal(fake.count(), 0);
    assert.equal((await storedTurn(tid)).error_code, 'JOB_INTERRUPTED'); assert.equal((await calls(tid)).length, 0);
  });
  for (const boundary of ['suspended_user', 'revoked_session', 'revoked_member'] as const) {
    await t.test(`provider 回包前 ${boundary}，worker 重查真实身份并拒绝业务写入`, async () => {
      const f = await fixture(), before = await business(f), tid = await enqueue(f, '名称改为不可提交');
      const fake = held(exchange([tool('update_restaurant_info', { basic: { name: '不可提交' } })]));
      const work = runConversationBatch(pool, config, fake.client);
      try {
        await bounded(fake.entered);
        if (boundary === 'suspended_user') await owner.query("UPDATE users SET status='suspended' WHERE id=$1", [f.actor.userId]);
        if (boundary === 'revoked_session') await owner.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1', [f.actor.sessionId]);
        if (boundary === 'revoked_member') await owner.query("UPDATE restaurant_members SET status='revoked' WHERE restaurant_id=$1 AND user_id=$2", [f.rid, f.actor.userId]);
      } finally { fake.release(); assert.equal(await bounded(work), 1); }
      assert.equal(fake.count(), 1); assert.equal((await storedTurn(tid)).error_code, 'CONVERSATION_CONTEXT_REVOKED');
      assert.equal((await actions(tid)).length, 0); assert.deepEqual(await business(f), before);
      assert.equal((await calls(tid))[0]!.usage_status, 'known');
    });
  }
  await t.test('撤销绑定会话后 confirm 401，无候选写入', async () => {
    const f = await fixture(), before = await business(f), p = await pending(f);
    await owner.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1', [f.actor.sessionId]);
    assert.equal((await confirm(f, p.tid, p.action.id)).statusCode, 401); assert.deepEqual(await business(f), before);
    // 只恢复测试夹具的原有会话，以便通过真实接口释放活动轮次。
    await owner.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1', [f.actor.sessionId]); await cancel(f, p.tid);
  });
  await t.test('无 image_consent 时不创建存储客户端、不读取图片字节', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '只读取素材元数据', { asset_ids: [asset.id] });
    const original = await storedTurn(tid); let stores = 0;
    const parts = await prepareConversationImages(pool, config, original, () => { stores++; throw new Error('未经许可不得读取存储'); });
    assert.deepEqual(parts, []); assert.equal(stores, 0);
    await run([finish()], messages => {
      assert.equal(typeof messages.at(-1)!.content, 'string');
      assert.ok(!JSON.stringify(messages).includes('data:image'));
    });
    assert.equal((await storedTurn(tid)).status, 'succeeded');
  });
  await t.test('明确图片许可发送本地真实 JPEG 原生 image_url parts，数据库和事件无 base64', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '读取本轮菜单图片', { asset_ids: [asset.id], image_consent: true });
    let inspected = false;
    await run([finish()], messages => {
      const current = messages.at(-1)!; assert.equal(current.role, 'user'); assert.ok(Array.isArray(current.content));
      const parts = current.content; assert.equal(parts.length, 3); assert.equal(parts[0]!.type, 'text');
      const label = parts[1]!; assert.equal(label.type, 'text');
      assert.deepEqual(JSON.parse(label.text), { asset_id: asset.id, kind: 'menu_source', checksum: asset.checksum,
        mime_type: 'image/jpeg', width_px: 24, height_px: 16, candidate_only: true });
      const image = parts[2]!; assert.equal(image.type, 'image_url'); assert.equal(image.image_url.detail, 'original');
      assert.match(image.image_url.url, /^data:image\/jpeg;base64,/);
      const bytes = Buffer.from(image.image_url.url.split(',')[1]!, 'base64'); assert.ok(bytes.length > 0);
      assert.equal(bytes[0], 0xff); assert.equal(bytes[1], 0xd8); inspected = true;
    });
    assert.ok(inspected);
    const persisted = JSON.stringify({ turn: await storedTurn(tid), actions: await actions(tid), calls: await calls(tid), events: (await state(f)).events });
    assert.ok(!persisted.includes('data:image')); assert.ok(!persisted.includes(asset.bytes.toString('base64')));
    assert.ok(!JSON.stringify((await storedTurn(tid)).input_snapshot).includes('storage_key'));
  });
  await t.test('图片删除且 revision 变化时停止发送，调用数仍为零', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '读取图片', { asset_ids: [asset.id], image_consent: true });
    const detail = await request('GET', `/restaurants/${f.rid}/assets/${asset.id}`, f.actor);
    assert.equal(detail.statusCode, 200);
    assert.equal((await request('DELETE', `/restaurants/${f.rid}/assets/${asset.id}`, f.actor, undefined, { 'if-match': detail.headers.etag as string })).statusCode, 204);
    const fake = scripted([]); assert.equal(await runConversationBatch(pool, config, fake.client), 1);
    assert.equal(fake.count(), 0); assert.equal((await calls(tid)).length, 0);
    assert.equal((await storedTurn(tid)).error_code, 'CONVERSATION_IMAGE_SOURCE_UNAVAILABLE');
  });
  await t.test('其他餐厅素材不能 POST 入队，不产生 turn 或模型调用', async () => {
    const f = await fixture(), foreign = await fixture(), asset = await upload(foreign);
    const response = await request('POST', path(f.rid, '/turns'), f.actor, await input(f, '读取图片', { asset_ids: [asset.id], image_consent: true }), { 'idempotency-key': id('turn') });
    assert.equal(response.statusCode, 422); assert.equal((await state(f)).turns.length, 0);
    assert.deepEqual((await state(f)).usage, { calls: 0, known_calls: 0, unknown_calls: 0, total_tokens: null });
  });
  await t.test('菜单候选先 pending，批准仅保存 draft；编辑和 confirm 是独立人工动作', async () => {
    const f = await fixture(), p = await pending(f, 'save_menu_draft', { data: menuData });
    assert.equal((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, null);
    assert.equal((await confirm(f, p.tid, p.action.id)).statusCode, 202);
    const saved = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
    assert.equal(saved.status, 'draft'); assert.equal(saved.revision, 1); assert.equal(saved.confirmed_at, null); assert.deepEqual(saved.data, menuData);
    const edited = await editMenu(f, { ...menuData, warnings: ['人工核对价格'] }, saved.revision);
    assert.equal(edited.status, 'draft'); assert.equal(edited.revision, 2);
    const tid = await enqueue(f, '我已审核菜单，请提出确认请求'); await run([exchange([tool('confirm_menu', {})])]);
    assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
    assert.equal((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft.status, 'draft');
    const aid = (await actions(tid))[0]!.id; assert.equal((await confirm(f, tid, aid)).statusCode, 202);
    const confirmed = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
    assert.equal(confirmed.status, 'confirmed'); assert.equal(confirmed.revision, 3); assert.ok(confirmed.confirmed_at);
  });
  await t.test('菜单工具不能注入 confirmed 或 status 自动确认标志', async () => {
    const f = await fixture(), tid = await enqueue(f, '请保存菜单');
    await run([exchange([tool('save_menu_draft', { data: menuData, confirmed: true }), tool('finish', { reply: 'Manual review required.' }, 2)])]);
    assert.deepEqual((await actions(tid)).map(row => row.tool_name), ['finish']);
    assert.equal((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, null);
    assert.throws(() => validateConversationTool('confirm_menu', { confirmed: true }), { code: 'TOOL_ARGUMENTS_INVALID' });
    assert.throws(() => validateConversationTool('save_menu_draft', { data: menuData, status: 'confirmed' }), { code: 'TOOL_ARGUMENTS_INVALID' });
  });
  await t.test('待确认菜单经人工编辑后旧 action 409，不能覆盖新菜单', async () => {
    const f = await fixture(), draft = await editMenu(f), p = await pending(f, 'confirm_menu', {});
    const edited = await editMenu(f, { ...menuData, warnings: ['保留人工更改'] }, draft.revision);
    const response = await confirm(f, p.tid, p.action.id); assert.equal(response.statusCode, 409); assert.equal(response.json().code, 'MENU_REVISION_CONFLICT');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, edited); await cancel(f, p.tid);
  });
  await t.test('recognize_menu 返回已有菜单任务的真实 queued 回执及永久素材引用，不继续调用', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '识别这张菜单', { asset_ids: [asset.id], image_consent: true });
    const fake = await run([exchange([tool('recognize_menu', { asset_ids: [asset.id] })])]);
    const receipt = (await actions(tid))[0]!, result = receipt.result as { job_id: string; status: string; pending_job: boolean };
    assert.equal(receipt.status, 'succeeded'); assert.equal(result.status, 'queued'); assert.equal(result.pending_job, true);
    const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
    assert.equal(menu.jobs.length, 1); assert.equal(menu.jobs[0]!.id, result.job_id); assert.equal(menu.jobs[0]!.status, 'queued');
    const job = (await owner.query('SELECT * FROM menu_jobs WHERE id=$1', [result.job_id])).rows[0];
    assert.equal(job.restaurant_id, f.rid); assert.equal(job.requesting_user_id, f.actor.userId); assert.equal(job.expected_revision, 0);
    assert.deepEqual(job.input.asset_ids, [asset.id]); assert.equal(job.sources[0].checksum, asset.checksum);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM asset_references WHERE resource_id=$1 AND asset_id=$2 AND purpose='menu_job'", [result.job_id, asset.id])).rows[0].n, 1);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal(fake.count(), 1); assert.equal((await calls(tid)).length, 1);
    assert.equal(await runConversationBatch(pool, config, fake.client), 0); assert.equal(fake.count(), 1);
  });
  await t.test('recognize_menu 没有本轮图片许可时拒绝，无菜单任务', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '只看元数据', { asset_ids: [asset.id] });
    await run([exchange([tool('recognize_menu', { asset_ids: [asset.id] }), tool('finish', { reply: 'Consent required.' }, 2)])]);
    await assertFailure(tid, 'recognize_menu', 'CONSENT_REQUIRED'); assert.equal((await business(f)).menu_jobs, 0);
  });
  await t.test('recognize_menu 不能选择未在本轮授权的真实素材', async () => {
    const f = await fixture(), selected = await upload(f), other = await upload(f);
    const tid = await enqueue(f, '只识别第一张图', { asset_ids: [selected.id], image_consent: true });
    await run([exchange([tool('recognize_menu', { asset_ids: [other.id] }), tool('finish', { reply: 'Not authorized.' }, 2)])]);
    await assertFailure(tid, 'recognize_menu', 'ASSET_NOT_AUTHORIZED'); assert.equal((await business(f)).menu_jobs, 0);
  });
  await t.test('recognize_menu 绑定初始菜单 revision，人工编辑后不排新任务', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '识别菜单', { asset_ids: [asset.id], image_consent: true });
    const edited = await editMenu(f);
    await run([exchange([tool('recognize_menu', { asset_ids: [asset.id] }), tool('finish', { reply: 'Menu changed.' }, 2)])]);
    await assertFailure(tid, 'recognize_menu', 'MENU_REVISION_CONFLICT'); assert.equal((await business(f)).menu_jobs, 0);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, edited);
  });
  // 在其他用例入队网站任务前执行唯一的真实网站 worker，不能消费其他用例的待处理任务。
  await t.test('真实生成基版冻结原稿，网站 worker 新增 generation 来源并保留原版本', async () => {
    const f = await fixture(); await confirmedMenu(f);
    const base = await insertGeneratedWebsiteFixture(owner, f.rid, 1, {
      html_body: '<main class="original"><restaurant-name/><restaurant-menu/></main>',
      css: '.original{padding:1rem}', summary: '原始合法候选',
    });
    const source = await readWebsiteSource(owner, f.rid, base.id); assert.ok(source);
    assert.equal(source.origin, 'generation'); assert.equal(source.base_version_id, null);
    assert.equal(await websiteSourceStatus(pool, base), 'available');
    const original = (await owner.query('SELECT * FROM website_versions WHERE id=$1', [base.id])).rows[0];
    const originalSource = (await owner.query('SELECT * FROM website_version_sources WHERE version_id=$1', [base.id])).rows[0];
    const tid = await enqueue(f, '保留原候选布局，仅增加留白', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '保留原布局，仅增加留白', asset_ids: [], base_version_id: base.id })])]);
    const receipt = (await actions(tid))[0]!;
    assert.equal(receipt.status, 'succeeded');
    const result = receipt.result as { job_id: string; base_version_id: string; pending_job: boolean };
    assert.equal(result.base_version_id, base.id); assert.equal(result.pending_job, true);
    const job = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [result.job_id])).rows[0]!;
    assert.equal(job.status, 'queued'); assert.equal(job.input.base_version_id, base.id);
    const frozen = { version_id: base.id, checksum: base.checksum, source_checksum: source.source_checksum,
      html_body: source.html_body, css: source.css };
    assert.deepEqual(job.input.base_source, frozen);
    assert.deepEqual(JSON.parse(job.input.brief!).base_design, frozen);
    assert.equal(await validateWebsiteGenerationBase(pool, job), base.id);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM website_jobs WHERE status IN ('queued','running')")).rows[0].n, 1);
    let count = 0;
    const output = { html_body: '<main class="derived"><restaurant-name/><restaurant-menu/></main>',
      css: '.derived{padding:2rem}', summary: '增加留白的候选', model: 'fixture-derived-model', usage };
    const client: WebsiteJobClient = {
      chat: async () => { assert.fail('生成任务不得发送聊天请求'); },
      generate: async (_config, brief, snapshot, beforeSend) => {
        assert.equal(++count, 1, '网站生成最多发送一次');
        assert.deepEqual(JSON.parse(brief).base_design, frozen);
        assert.deepEqual(snapshot, job.snapshot);
        assert.ok(beforeSend); await beforeSend();
        return structuredClone(output);
      },
    };
    assert.equal(await bounded(runWebsiteJobs(pool, config, client)), 1); assert.equal(count, 1);
    const finished = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [job.id])).rows[0]!;
    assert.equal(finished.status, 'succeeded'); assert.ok(finished.result_version_id);
    assert.deepEqual(finished.input, job.input);
    const version = (await owner.query<WebsiteVersion>('SELECT * FROM website_versions WHERE id=$1', [finished.result_version_id])).rows[0]!;
    assert.notEqual(version.id, base.id); assert.equal(version.version_number, 2); assert.deepEqual(version.snapshot, job.snapshot);
    const derived = await readWebsiteSource(owner, f.rid, version.id); assert.ok(derived);
    assert.equal(derived.base_version_id, base.id); assert.equal(derived.origin, 'generation'); assert.equal(derived.source_job_id, job.id);
    assert.equal(derived.html_body, output.html_body); assert.equal(derived.css, output.css);
    assert.equal(derived.source_checksum, websiteSourceChecksum(output)); assert.equal(await websiteSourceStatus(pool, version), 'available');
    assert.deepEqual((await owner.query('SELECT * FROM website_versions WHERE id=$1', [base.id])).rows[0], original);
    assert.deepEqual((await owner.query('SELECT * FROM website_version_sources WHERE version_id=$1', [base.id])).rows[0], originalSource);
    assert.deepEqual((await owner.query('SELECT revision,published_version_id FROM website_publications WHERE restaurant_id=$1', [f.rid])).rows,
      [{ revision: 0, published_version_id: null }]);
    assert.deepEqual((await owner.query('SELECT status,total_tokens::text FROM website_model_calls WHERE job_id=$1', [job.id])).rows,
      [{ status: 'completed', total_tokens: '120' }]);
    assert.equal((await calls(tid)).length, 1); assert.equal((await storedTurn(tid)).status, 'succeeded');
    assert.equal(await bounded(runWebsiteJobs(pool, config, client)), 0); assert.equal(count, 1);
  });
  await t.test('其他餐厅的真实生成基版不可被工具继承，不创建本店网站任务', async () => {
    const f = await fixture(), foreign = await fixture();
    const base = await insertGeneratedWebsiteFixture(owner, foreign.rid, 1);
    const before = await business(f), original = await readWebsiteSource(owner, foreign.rid, base.id);
    const tid = await enqueue(f, '继承现有设计', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '保持原设计', asset_ids: [], base_version_id: base.id }),
      tool('finish', { reply: 'Base version unavailable.' }, 2)])]);
    await assertFailure(tid, 'generate_website', 'NOT_FOUND'); assert.deepEqual(await business(f), before);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
    assert.deepEqual(await readWebsiteSource(owner, foreign.rid, base.id), original);
  });
  await t.test('真实基版校验拒绝冻结 checksum 或原稿被改动，不绕过来源约束', async () => {
    const f = await fixture(), base = await insertGeneratedWebsiteFixture(owner, f.rid, 1);
    const source = await readWebsiteSource(owner, f.rid, base.id); assert.ok(source);
    const frozen = { version_id: base.id, checksum: base.checksum, source_checksum: source.source_checksum,
      html_body: source.html_body, css: source.css };
    const job: Pick<WebsiteJob, 'kind' | 'restaurant_id' | 'input'> = { kind: 'generate', restaurant_id: f.rid,
      input: { base_version_id: base.id, base_source: frozen, brief: JSON.stringify({ base_design: frozen }) } };
    assert.equal(await validateWebsiteGenerationBase(pool, job), base.id);
    const different = (value: string) => `${value[0] === 'a' ? 'b' : 'a'}${value.slice(1)}`;
    const alteredRaw = { ...frozen, css: '.altered{padding:3rem}' };
    for (const altered of [{ ...frozen, checksum: different(frozen.checksum) },
      { ...frozen, source_checksum: different(frozen.source_checksum) },
      { ...alteredRaw, source_checksum: websiteSourceChecksum(alteredRaw) }]) {
      await assert.rejects(validateWebsiteGenerationBase(pool, { ...job,
        input: { ...job.input, base_source: altered, brief: JSON.stringify({ base_design: altered }) } }),
      { code: 'WEBSITE_BASE_SOURCE_CONFLICT' });
    }
    await assert.rejects(validateWebsiteGenerationBase(pool, { ...job,
      input: { ...job.input, brief: JSON.stringify({ base_design: { ...frozen, checksum: different(frozen.checksum) } }) } }),
    { code: 'WEBSITE_BASE_SOURCE_CONFLICT' });
    assert.deepEqual(await readWebsiteSource(owner, f.rid, base.id), source);
    assert.equal((await business(f)).website_jobs, 1, '只有合法基版夹具的已成功生成任务');
    assert.equal((await state(f)).turns.length, 0); assert.equal((await state(f)).usage.calls, 0);
  });
  await t.test('generate_website 保存真实 job、确认菜单快照和素材引用，绝不发布', async () => {
    const f = await fixture(), menu = await confirmedMenu(f), asset = await upload(f, 'restaurant_photo');
    const tid = await enqueue(f, '使用已确认菜单和允许公开的照片生成网站', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '简洁明亮的餐厅网站', asset_ids: [asset.id] })])]);
    const receipt = (await actions(tid))[0]!, result = receipt.result as { job_id: string; pending_job: boolean };
    assert.equal(receipt.status, 'succeeded'); assert.equal(result.pending_job, true);
    const job = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [result.job_id])).rows[0]!;
    assert.equal(job.status, 'queued'); assert.equal(job.kind, 'generate'); assert.equal(job.restaurant_id, f.rid);
    assert.equal(job.requesting_user_id, f.actor.userId); assert.deepEqual(job.input.asset_ids, [asset.id]);
    assert.equal(job.input.public_assets_confirmed, true);
    assert.equal((job.input as WebsiteJob['input'] & { expected_menu_revision: number }).expected_menu_revision, menu.revision);
    assert.equal(job.input.expected_restaurant_revision, (await storedTurn(tid)).input_snapshot.restaurant_revision);
    assert.deepEqual(job.snapshot.menu, { revision: menu.revision, data: menu.data });
    assert.equal(job.snapshot.assets[0]!.checksum, asset.checksum); assert.equal(job.snapshot.restaurant.id, f.rid);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM asset_references WHERE resource_id=$1 AND purpose='website_job' AND asset_id=$2", [job.id, asset.id])).rows[0].n, 1);
    assert.deepEqual((await owner.query('SELECT revision,published_version_id FROM website_publications WHERE restaurant_id=$1', [f.rid])).rows, [{ revision: 0, published_version_id: null }]);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, 1);
  });
  await t.test('图片处理许可不能替代公开许可，generate_website 无公开许可不得入队', async () => {
    const f = await fixture(), asset = await upload(f, 'restaurant_photo');
    const tid = await enqueue(f, '读取照片但不公开', { asset_ids: [asset.id], image_consent: true });
    await run([exchange([tool('generate_website', { brief: '生成候选', asset_ids: [asset.id] }), tool('finish', { reply: 'Public consent required.' }, 2)])]);
    await assertFailure(tid, 'generate_website', 'PUBLIC_ASSETS_CONFIRMATION_REQUIRED'); assert.equal((await business(f)).website_jobs, 0);
  });
  await t.test('generate_website 拒绝未确认菜单，不将草稿内容作为事实', async () => {
    const f = await fixture(), draft = await editMenu(f), tid = await enqueue(f, '生成候选网站', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '生成候选', asset_ids: [] }), tool('finish', { reply: 'Confirm the menu first.' }, 2)])]);
    await assertFailure(tid, 'generate_website', 'MENU_CONFIRMATION_REQUIRED'); assert.equal((await business(f)).website_jobs, 0);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, draft);
  });
  await t.test('generate_website 不接受跨店照片或模型伪造基版源码', async () => {
    const f = await fixture(), foreign = await fixture(), asset = await upload(foreign, 'restaurant_photo');
    const tid = await enqueue(f, '生成候选网站', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '生成候选', asset_ids: [asset.id] }), tool('finish', { reply: 'Not authorized.' }, 2)])]);
    await assertFailure(tid, 'generate_website', 'ASSET_NOT_AUTHORIZED'); assert.equal((await business(f)).website_jobs, 0);
    assert.throws(() => validateConversationTool('generate_website', { brief: '修改设计', asset_ids: [], base_version_id: 'invalid' }), { code: 'TOOL_ARGUMENTS_INVALID' });
    assert.throws(() => validateConversationTool('generate_website', { brief: '修改设计', asset_ids: [], base_source: { html_body: '<p>伪造</p>' } }), { code: 'TOOL_ARGUMENTS_INVALID' });
  });
  await t.test('真实不存在的 base_version_id 不伪装成继承设计，不生成任务', async () => {
    const f = await fixture(), tid = await enqueue(f, '修改已有设计', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '保留原设计', asset_ids: [], base_version_id: id('wsv') }), tool('finish', { reply: 'Base version unavailable.' }, 2)])]);
    await assertFailure(tid, 'generate_website', 'NOT_FOUND'); assert.equal((await business(f)).website_jobs, 0);
  });
  await t.test('prepare_publication 无真实候选时失败且不创建发布状态', async () => {
    const f = await fixture(), tid = await enqueue(f, '准备发布审核');
    await run([exchange([tool('prepare_publication', {}), tool('finish', { reply: 'No candidate yet.' }, 2)])]);
    await assertFailure(tid, 'prepare_publication', 'WEBSITE_VERSION_REQUIRED');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_publications WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
  });
  await t.test('30 个跨餐厅综合任务触发配额，fixture 只插成功轮次且绑定真实本人会话', async () => {
    const f = await fixture(), anotherRid = await restaurant(f.actor), asset = await upload(f);
    const tid = await enqueue(f, '识别菜单', { asset_ids: [asset.id], image_consent: true });
    await run([exchange([tool('recognize_menu', { asset_ids: [asset.id] })])]);
    const otherRestaurant = { ...f, rid: anotherRid };
    const websiteTid = await enqueue(otherRestaurant, '生成不含照片的候选', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '简洁候选网站', asset_ids: [] })])]);
    assert.equal((await storedTurn(websiteTid)).status, 'succeeded');
    const existing = (await owner.query(`SELECT count(*)::int AS n FROM (
      SELECT id FROM conversation_turns WHERE requesting_user_id=$1 UNION ALL
      SELECT id FROM menu_jobs WHERE requesting_user_id=$1 UNION ALL
      SELECT id FROM website_jobs WHERE requesting_user_id=$1) tasks`, [f.actor.userId])).rows[0].n;
    assert.equal(existing, 4);
    const snapshot = await readConversationWorkspace(owner, anotherRid), quotaInput = await input(otherRestaurant);
    for (let index = existing; index < 30; index++) {
      const message = `配额历史测试夹具${index}`;
      const fingerprint = createHash('sha256').update(JSON.stringify(stableConversationValue({ ...quotaInput, message }))).digest('hex');
      await owner.query(`INSERT INTO conversation_turns(id,restaurant_id,requesting_user_id,session_id,idempotency_key,
        request_fingerprint,message,input_snapshot,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'succeeded')`,
      [id('ctn'), anotherRid, f.actor.userId, f.actor.sessionId, id('quota'), fingerprint, message, JSON.stringify(snapshot)]);
    }
    const before = await state({ ...f, rid: anotherRid });
    const response = await request('POST', path(anotherRid, '/turns'), f.actor, await input({ ...f, rid: anotherRid }), { 'idempotency-key': id('turn') });
    assert.equal(response.statusCode, 429); assert.equal(response.json().code, 'AI_DAILY_LIMIT');
    assert.equal((await state({ ...f, rid: anotherRid })).turns.length, before.turns.length);
    assert.deepEqual((await state(otherRestaurant)).usage, before.usage);
    assert.deepEqual(before.usage, { calls: 1, known_calls: 1, unknown_calls: 0, total_tokens: 120 });
    assert.equal((await calls(tid)).length, 1);
    const otherOwner = await fixture(), accepted = await enqueue(otherOwner); await cancel(otherOwner, accepted);
  });
  await t.test('同一 original turn 并发 claim 不重复 provider，调用数小于等于二', async () => {
    const f = await fixture(), tid = await enqueue(f), fake = held(finish());
    const work = runConversationBatch(pool, config, fake.client);
    try {
      await bounded(fake.entered);
      assert.equal(await bounded(runConversationBatch(pool, config, fake.client)), 0);
      assert.equal((await calls(tid)).length, 1);
    } finally { fake.release(); assert.equal(await bounded(work), 1); }
    assert.equal(fake.count(), 1); assert.ok((await calls(tid)).length <= 2);
    assert.equal((await storedTurn(tid)).status, 'succeeded');
  });
  await t.test('两个共享 worker 槽位占满时 batch 返回数字零，不调用 provider', async () => {
    const f = await fixture(), tid = await enqueue(f), guards = [await owner.connect(), await owner.connect()];
    const fake = scripted([]);
    try {
      for (const [slot, guard] of guards.entries()) await guard.query('SELECT pg_advisory_lock(771042,$1::integer)', [slot]);
      assert.equal(await bounded(runConversationBatch(pool, config, fake.client)), 0); assert.equal(fake.count(), 0);
      assert.equal((await storedTurn(tid)).status, 'queued'); assert.equal((await calls(tid)).length, 0);
    } finally {
      for (const [slot, guard] of guards.entries()) { try { await guard.query('SELECT pg_advisory_unlock(771042,$1::integer)', [slot]); } finally { guard.release(); } }
    }
    await cancel(f, tid);
  });
  await t.test('真实调用 unknown 用量保留 null，不虚构零；计数仅限本餐厅', async () => {
    const f = await fixture(), foreign = await fixture(), tid = await enqueue(f);
    await run([finish(null)]); assert.equal((await calls(tid))[0]!.usage_status, 'unknown');
    assert.deepEqual((await state(f)).usage, { calls: 1, known_calls: 0, unknown_calls: 1, total_tokens: null });
    const otherTid = await enqueue(foreign); await run([finish()]); assert.equal((await calls(otherTid)).length, 1);
    assert.deepEqual((await state(f)).usage, { calls: 1, known_calls: 0, unknown_calls: 1, total_tokens: null });
    assert.equal((await request('GET', path(f.rid), foreign.actor)).statusCode, 404);
  });
  await t.test('同餐厅真实 known 和 unknown 调用求和只累计已知 token', async () => {
    const f = await fixture(), tid = await enqueue(f);
    await run([exchange([tool('read_workspace', {})], null), finish()]);
    assert.equal((await calls(tid)).length, 2);
    assert.deepEqual((await state(f)).usage, { calls: 2, known_calls: 1, unknown_calls: 1, total_tokens: 120 });
  });
  await t.test('提供商失败但返回真实 usage 时保留 known，错误不泄露私有消息', async () => {
    const f = await fixture(), tid = await enqueue(f); let count = 0;
    const client: ConversationClient = async () => { count++; throw Object.assign(new ApiError(503, 'AI_TIMEOUT'), { usage }); };
    assert.equal(await bounded(runConversationBatch(pool, config, client)), 1); assert.equal(count, 1);
    const call = (await calls(tid))[0]!; assert.equal(call.status, 'failed'); assert.equal(call.usage_status, 'known');
    assert.equal(call.response, null); assert.equal((await storedTurn(tid)).error_code, 'AI_TIMEOUT');
    assert.deepEqual((await state(f)).usage, { calls: 1, known_calls: 1, unknown_calls: 0, total_tokens: 120 });
  });
  await t.test('事件按 sequence 字符串分页 200 条，不混入其他餐厅并恢复完整 turn', async () => {
    const f = await fixture(), foreign = await fixture(), tid = await enqueue(f); await run([finish()]);
    const otherTid = await enqueue(foreign); await run([finish()]);
    for (let index = 0; index < 205; index++) {
      await owner.query(`INSERT INTO conversation_events(id,turn_id,restaurant_id,event_type,payload)
        VALUES($1,$2,$3,'tool_started',$4)`, [id('cev'), tid, f.rid, JSON.stringify({ fixture_index: index })]);
    }
    const first = await state(f); assert.equal(first.events.length, 200); assert.equal(first.next_cursor, first.events.at(-1)!.sequence);
    assert.ok(first.events.every(event => typeof event.sequence === 'string' && /^[1-9][0-9]*$/.test(event.sequence) && event.turn_id === tid));
    assert.ok(first.events.every((event, index) => index === 0 || BigInt(event.sequence) > BigInt(first.events[index - 1]!.sequence)));
    const second = await state(f, first.next_cursor!); assert.equal(second.events.length, 9);
    assert.ok(second.events.every(event => BigInt(event.sequence) > BigInt(first.next_cursor!)));
    assert.ok(!second.events.some(event => event.turn_id === otherTid)); assert.deepEqual(second.turns, first.turns);
    const empty = await state(f, second.next_cursor!); assert.deepEqual(empty.events, []); assert.equal(empty.next_cursor, null);
  });
  await t.test('动作回执更新故障时业务、审计和动作原子回滚，真实调用保留', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '名称改为必须回滚');
    let injected = 0;
    // 仅在真实连接上注入回执持久化错误；所有授权查询和事务仍由实际应用角色执行。
    const wrapped = new Proxy(pool, { get(target, property) {
      if (property === 'connect') return async () => {
        const client = await target.connect();
        return new Proxy(client, { get(db, field) {
          if (field === 'query') return ((...args: unknown[]) => {
            if (typeof args[0] === 'string' && args[0].includes('UPDATE conversation_actions SET status=$2,result=$3')) {
              injected++; throw new Error('测试动作回执故障');
            }
            return Reflect.apply(db.query, db, args);
          }) as PoolClient['query'];
          const value = Reflect.get(db, field); return typeof value === 'function' ? value.bind(db) : value;
        } });
      };
      const value = Reflect.get(target, property); return typeof value === 'function' ? value.bind(target) : value;
    } });
    await run([exchange([tool('update_restaurant_info', { basic: { name: '必须回滚' } })])], undefined, wrapped);
    assert.equal(injected, 1); assert.deepEqual(await business(f), before); assert.equal((await actions(tid)).length, 0);
    assert.equal((await calls(tid)).length, 1); assert.equal((await calls(tid))[0]!.usage_status, 'known');
    assert.equal((await storedTurn(tid)).status, 'failed');
    assert.deepEqual((await state(f)).events.map(event => event.type), ['turn_started', 'turn_failed']);
  });
  await t.test('先读到人工 v2 的 workspace 回执不能推进冻结餐厅 v1 写前提', async () => {
    const f = await fixture(), tid = await enqueue(f, '请把名称改为旧轮指定名称');
    const original = await storedTurn(tid); assert.equal(original.input_snapshot.restaurant_revision, 1);
    const detail = await request('GET', `/restaurants/${f.rid}`, f.actor);
    const manual = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { name: '人工版本二名称' },
      { 'if-match': detail.headers.etag as string });
    assert.equal(manual.statusCode, 200); assert.equal(manual.json().revision, 2);
    const before = await business(f);
    await run([exchange([tool('read_workspace', {}), tool('update_restaurant_info', { basic: { name: '旧轮指定名称' } }, 2),
      tool('finish', { reply: 'Revision changed.' }, 3)])], messages => {
      const current = messages.at(-1)!; assert.equal(typeof current.content, 'string');
      const seed = JSON.parse(current.content as string);
      assert.equal(seed.message, original.message); assert.deepEqual(seed.initial_workspace, original.input_snapshot);
    });
    const receipts = await actions(tid); assert.equal(receipts[0]!.tool_name, 'read_workspace'); assert.equal(receipts[0]!.status, 'succeeded');
    const observed = receipts[0]!.result as { restaurant_revision: number; restaurant: { name: string } };
    assert.equal(observed.restaurant_revision, 2); assert.equal(observed.restaurant.name, '人工版本二名称');
    await assertFailure(tid, 'update_restaurant_info', 'RESTAURANT_REVISION_CONFLICT');
    assert.deepEqual(await business(f), before); assert.deepEqual((await storedTurn(tid)).input_snapshot, original.input_snapshot);
    assert.equal((await storedTurn(tid)).message, original.message); assert.equal((await calls(tid)).length, 1);
  });
  await t.test('先读人工新菜单的 workspace 回执不能推进冻结菜单 revision', async () => {
    const f = await fixture(), initial = await editMenu(f), tid = await enqueue(f, '请保存招牌面条价格12');
    const original = await storedTurn(tid); assert.equal(original.input_snapshot.menu_revision, initial.revision);
    const manual = await editMenu(f, { ...menuData, warnings: ['人工新菜单必须保留'] }, initial.revision);
    assert.equal(manual.revision, initial.revision + 1); const before = await business(f);
    await run([exchange([tool('read_workspace', {}), tool('save_menu_draft', { data: menuData }, 2),
      tool('finish', { reply: 'Menu revision changed.' }, 3)])], messages => {
      const current = messages.at(-1)!; assert.equal(typeof current.content, 'string');
      const seed = JSON.parse(current.content as string);
      assert.equal(seed.message, original.message); assert.deepEqual(seed.initial_workspace, original.input_snapshot);
    });
    const read = (await actions(tid))[0]!; assert.equal(read.tool_name, 'read_workspace'); assert.equal(read.status, 'succeeded');
    const observed = read.result as { menu_revision: number; menu_draft: MenuState['draft'] };
    assert.equal(observed.menu_revision, manual.revision); assert.deepEqual(observed.menu_draft, manual);
    await assertFailure(tid, 'save_menu_draft', 'MENU_REVISION_CONFLICT');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, manual);
    assert.deepEqual(await business(f), before); assert.deepEqual((await storedTurn(tid)).input_snapshot, original.input_snapshot);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, 1);
  });
  await t.test('无害提问中的 opening_hours 空数组必须待确认，只有店主确认才清空真实时段', async () => {
    const f = await fixture(), detail = await request('GET', `/restaurants/${f.rid}`, f.actor);
    const timezone = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { timezone: 'Europe/London' },
      { 'if-match': detail.headers.etag as string });
    assert.equal(timezone.statusCode, 200);
    const hours = await request('PUT', `/restaurants/${f.rid}/opening-hours`, f.actor, { intervals: [interval] },
      { 'if-match': timezone.headers.etag as string });
    assert.equal(hours.statusCode, 200); assert.deepEqual(hours.json().intervals, [interval]);
    const before = await business(f), tid = await enqueue(f, 'What can you help me with?');
    const fake = await run([exchange([tool('update_restaurant_info', { opening_hours: [] })])]);
    assert.equal((await storedTurn(tid)).status, 'waiting_confirmation'); assert.deepEqual(await business(f), before);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, [interval]);
    const action = (await actions(tid))[0]!; assert.equal(action.status, 'pending');
    const result = action.result as { needs_user_confirmation: boolean; changes: unknown };
    assert.equal(result.needs_user_confirmation, true);
    assert.deepEqual(result.changes, [{ field: 'opening_hours', before: [interval], after: [] }]);
    assert.equal(await bounded(runConversationBatch(pool, config, fake.client)), 0); assert.equal(fake.count(), 1);
    assert.equal((await confirm(f, tid, action.id)).statusCode, 202);
    const cleared = await business(f); assert.equal(cleared.hours, 0); assert.equal(cleared.revision, before.revision + 1);
    assert.equal(cleared.timezone, before.timezone); assert.equal(cleared.name, before.name);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, []);
    assert.equal((await calls(tid)).length, 1);
    const replay = await confirm(f, tid, action.id); assert.equal(replay.statusCode, 202); assert.deepEqual(await business(f), cleared);
  });
  await t.test('空 categories 和 warnings 的菜单删除候选始终 pending，不静默清空人工菜单', async () => {
    const f = await fixture(), initial = await confirmedMenu(f), before = await business(f);
    const empty: MenuData = { categories: [], warnings: [] };
    for (const message of ['What is next?', '清空菜单候选，但仍需我点击确认']) {
      const tid = await enqueue(f, message);
      await run([exchange([tool('save_menu_draft', { data: empty })])]);
      assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
      const action = (await actions(tid))[0]!; assert.equal(action.status, 'pending');
      assert.equal((action.result as { needs_user_confirmation: boolean }).needs_user_confirmation, true);
      assert.deepEqual(action.arguments, { data: empty });
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, initial);
      assert.deepEqual(await business(f), before); assert.equal((await calls(tid)).length, 1);
      await cancel(f, tid);
    }
  });
  await t.test('非空菜品但 warnings 为空也不能被原文命中误当完整菜单授权', async () => {
    const f = await fixture(), initial = await confirmedMenu(f), before = await business(f);
    const candidate: MenuData = { categories: [{ name: '新分类', items: [
      { name: '新菜品', description: '清晰描述', price_text: '18', review_note: '请核对' },
    ] }], warnings: [] };
    const tid = await enqueue(f, '新分类 新菜品 清晰描述 18 请核对');
    await run([exchange([tool('save_menu_draft', { data: candidate })])]);
    assert.equal((await storedTurn(tid)).status, 'waiting_confirmation'); assert.equal((await actions(tid))[0]!.status, 'pending');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, initial);
    assert.deepEqual(await business(f), before); await cancel(f, tid);
  });
  await t.test('待确认轮次未知用量不重发模型，确认及确认重放只使用真实持久动作', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, 'Please suggest an update.');
    const fake = await run([exchange([tool('update_restaurant_info', { basic: { name: '需要人工批准的名称' } })], null)]);
    const action = (await actions(tid))[0]!; assert.equal(action.status, 'pending');
    assert.equal((await storedTurn(tid)).status, 'waiting_confirmation'); assert.deepEqual(await business(f), before);
    assert.deepEqual((await state(f)).usage, { calls: 1, known_calls: 0, unknown_calls: 1, total_tokens: null });
    assert.equal(await bounded(runConversationBatch(pool, config, fake.client)), 0); assert.equal(fake.count(), 1);
    assert.equal((await confirm(f, tid, id('cac'))).statusCode, 404); assert.deepEqual(await business(f), before);
    const first = await confirm(f, tid, action.id); assert.equal(first.statusCode, 202);
    const committed = await business(f); assert.equal(committed.name, '需要人工批准的名称');
    const replay = await confirm(f, tid, action.id); assert.equal(replay.statusCode, 202); assert.deepEqual(replay.json(), first.json());
    assert.deepEqual(await business(f), committed); assert.equal((await calls(tid)).length, 1); assert.equal(fake.count(), 1);
    assert.deepEqual((await state(f)).usage, { calls: 1, known_calls: 0, unknown_calls: 1, total_tokens: null });
  });
  await t.test('待确认动作不授予同店主新会话确认权，仍只允许原绑定会话', async () => {
    const f = await fixture(), before = await business(f), p = await pending(f);
    const flow = await request('GET', '/auth/csrf', undefined, undefined, { origin: config.appOrigin }); assert.equal(flow.statusCode, 200);
    const login = await request('POST', '/auth/login', { cookie: cookie(flow, FLOW_COOKIE), csrf: flow.json().csrf_token },
      { email: f.actor.email, password });
    assert.equal(login.statusCode, 200);
    const otherSession = { ...f.actor, cookie: cookie(login, SESSION_COOKIE), csrf: login.json().csrf_token };
    assert.notEqual(otherSession.cookie, f.actor.cookie);
    assert.equal((await request('POST', path(f.rid, `/turns/${p.tid}/confirm`), otherSession, { action_id: p.action.id })).statusCode, 401);
    assert.deepEqual(await business(f), before); assert.equal((await actions(p.tid))[0]!.status, 'pending');
    assert.equal((await calls(p.tid)).length, 1);
    assert.equal((await confirm(f, p.tid, p.action.id)).statusCode, 202);
    assert.equal((await business(f)).revision, before.revision + 1); assert.equal((await calls(p.tid)).length, 1);
  });
  await t.test('provider 等待期间真实会话到期，迟到回包仅补账不写业务', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '名称改为到期后禁止写入');
    const fake = held(exchange([tool('update_restaurant_info', { basic: { name: '到期后禁止写入' } })]));
    const work = runConversationBatch(pool, config, fake.client);
    try {
      await bounded(fake.entered);
      await owner.query("UPDATE auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.actor.sessionId]);
    } finally { fake.release(); assert.equal(await bounded(work), 1); }
    assert.equal((await storedTurn(tid)).error_code, 'CONVERSATION_CONTEXT_REVOKED');
    assert.deepEqual(await business(f), before); assert.equal((await actions(tid)).length, 0); assert.equal(fake.count(), 1);
    assert.equal((await calls(tid))[0]!.usage_status, 'known');
    assert.equal((await request('GET', path(f.rid), f.actor)).statusCode, 401);
  });
  await t.test('确认前绑定会话到期返回 401，pending 内容不提交也不触发模型', async () => {
    const f = await fixture(), before = await business(f), p = await pending(f);
    const session = (await owner.query('SELECT expires_at FROM auth_sessions WHERE id=$1', [f.actor.sessionId])).rows[0];
    await owner.query("UPDATE auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [f.actor.sessionId]);
    try {
      assert.equal((await confirm(f, p.tid, p.action.id)).statusCode, 401); assert.deepEqual(await business(f), before);
      assert.equal((await actions(p.tid))[0]!.status, 'pending'); assert.equal((await calls(p.tid)).length, 1);
      const fake = scripted([]); assert.equal(await bounded(runConversationBatch(pool, config, fake.client)), 0); assert.equal(fake.count(), 0);
    } finally {
      await owner.query('UPDATE auth_sessions SET expires_at=$2 WHERE id=$1', [f.actor.sessionId, session.expires_at]);
      await cancel(f, p.tid);
    }
  });
});
