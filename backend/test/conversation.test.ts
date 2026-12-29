import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createDecipheriv, createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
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
import { closeInterruptedConversationCalls, runConversationBatch as processConversationBatch, type ConversationClient } from '../src/conversation-worker.js';
import { prepareConversationImages } from '../src/conversation-images.js';
import { readConversationWorkspace, runConversationAction, stableConversationValue, validateConversationTool } from '../src/conversation-tools.js';
import type { ConversationActionRecord, ConversationCallRecord, ConversationState, ConversationTurnRecord } from '../src/conversation-types.js';
import type { WebsiteAgentObservation, WebsiteToolCall, WebsiteToolMessage } from '../src/website-agent-types.js';
import { runWebsiteAgent } from '../src/website-react.js';
import type { AiTokenUsage } from '../src/ai-usage-types.js';
import type { MenuData } from '../src/menu-data.js';
import { lockConversationMenuSources, menuFingerprint, type MenuJob, type MenuState } from '../src/menu-access.js';
import { runMenuJobs, type MenuRecognizer } from '../src/menu-worker.js';
import type { WebsiteJob, WebsiteVersion } from '../src/website-access.js';
import { runWebsiteJobs, validateWebsiteGenerationBase, type WebsiteJobClient } from '../src/website-worker.js';
import { readWebsiteSource, websiteSourceChecksum, websiteSourceStatus } from '../src/website-source.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';

let pool: Pool, owner: Pool, app: FastifyInstance, config: Config, root: string;
let sequence = 0, fixtureSequence = 0;
let cleaned = false;
const password = '对话测试-Valid-Password-2026!';
const tables = 'website_domains,photo_candidates,conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_references,asset_upload_intents,assets,reservations,reservation_events,reservation_access_tokens,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';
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
  // hijack 的成功 SSE 使用原生响应头；普通 JSON 和错误响应仍校验请求标识。
  if (response.statusCode !== 200 || !String(response.headers['content-type']).startsWith('text/event-stream')) {
    assert.ok(response.headers['x-request-id']);
  }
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
async function replyPreview(tid: string): Promise<string | null> {
  const row = (await owner.query<{ reply_preview: string | null }>(
    'SELECT reply_preview FROM conversation_turns WHERE id=$1', [tid])).rows[0];
  assert.ok(row); return row.reply_preview;
}
type ReplySnapshot = Pick<ConversationTurnRecord, 'status' | 'reply'> & { turn_id: string; preview: string | null };
function replyStream(response: Awaited<ReturnType<typeof request>>) {
  assert.equal(response.statusCode, 200);
  assert.match(String(response.headers['content-type']), /^text\/event-stream\b/);
  assert.equal(response.headers['x-content-type-options'], 'nosniff');
  assert.equal(response.headers['x-accel-buffering'], 'no');
  assert.ok(response.body.endsWith('\n\n'));
  const events = response.body.replace(/\r\n/g, '\n').split('\n\n').flatMap(frame => {
    const lines = frame.split('\n').filter(line => line && !line.startsWith(':'));
    if (!lines.length) return [];
    assert.equal(lines.length, 2, '每个命名事件只包含事件名和一行 JSON');
    assert.match(lines[0]!, /^event: (reply|terminal)$/);
    assert.match(lines[1]!, /^data: /);
    const data = JSON.parse(lines[1]!.slice(6)) as ReplySnapshot;
    assert.deepEqual(Object.keys(data).sort(), ['preview', 'reply', 'status', 'turn_id']);
    assert.match(data.turn_id, /^ctn_[A-Za-z0-9_-]{24}$/);
    assert.ok(['queued', 'running', 'waiting_confirmation', 'succeeded', 'failed', 'cancelled'].includes(data.status));
    assert.ok(data.preview === null || typeof data.preview === 'string' && Array.from(data.preview).length <= 8000);
    assert.ok(data.reply === null || typeof data.reply === 'string');
    if (data.status !== 'running') assert.equal(data.preview, null);
    if (!['succeeded', 'waiting_confirmation'].includes(data.status)) assert.equal(data.reply, null);
    const event = lines[0]!.slice(7);
    assert.equal(event, ['queued', 'running'].includes(data.status) ? 'reply' : 'terminal');
    return [{ event, data }];
  });
  assert.ok(events.length > 0);
  for (const hidden of ['actions', 'arguments', 'tool_calls', 'reasoning', 'response', 'input_snapshot']) {
    assert.ok(!response.body.includes(hidden), '回复流不得包含动作、模型正文、原始参数或隐藏思维字段');
  }
  return events;
}
async function actions(tid: string): Promise<ConversationActionRecord[]> {
  return (await owner.query<ConversationActionRecord>('SELECT * FROM conversation_actions WHERE turn_id=$1 ORDER BY action_index', [tid])).rows;
}
async function requireReceipt(tid: string, name = 'recognize_menu'): Promise<ConversationActionRecord> {
  const action = (await actions(tid)).find(row => row.tool_name === name);
  const turn = await storedTurn(tid);
  assert.ok(action, `缺少 ${name} 收据：turn.status=${turn.status}，turn.error_code=${turn.error_code}`);
  return action;
}
// 仅测试连接记录 SQLSTATE 和数据库对象名，不记录 SQL 参数、原始 message 或 detail。
function diagnosticDatabase(database: Pool): Pool {
  return new Proxy(database, { get(target, field) {
    if (field === 'connect') return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(db, key) {
        if (key === 'query') return (async (...args: unknown[]) => {
          try { return await Reflect.apply(db.query, db, args); }
          catch (error) {
            const pg = error as Record<string, unknown>;
            if (typeof pg.code === 'string' && /^[0-9A-Z]{5}$/.test(pg.code)) {
              const metadata = Object.fromEntries(['code', 'schema', 'table', 'constraint', 'routine'].flatMap(field =>
                typeof pg[field] === 'string' && /^[A-Za-z0-9_]+$/.test(pg[field] as string) ? [[field, pg[field]]] : []));
              const operator = typeof pg.message === 'string' && /^operator does not exist: ([a-z ]+ [@><=?&|+*/-]+ [a-z ]+)$/.exec(pg.message)?.[1];
              const location = typeof pg.where === 'string' && /PL\/pgSQL function ([A-Za-z0-9_.]+)\(\) line ([0-9]+)/.exec(pg.where);
              console.error('测试 PostgreSQL 错误', JSON.stringify({ ...metadata, ...(operator ? { operator } : {}),
                ...(location ? { function: location[1], line: Number(location[2]) } : {}) }));
            }
            throw error;
          }
        }) as PoolClient['query'];
        const value = Reflect.get(db, key); return typeof value === 'function' ? value.bind(db) : value;
      } });
    };
    const value = Reflect.get(target, field); return typeof value === 'function' ? value.bind(target) : value;
  } });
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
type InspectMessages = (messages: WebsiteToolMessage[], index: number) => void | Promise<void>;
function scripted(responses: Exchange[], inspect?: InspectMessages) {
  let count = 0;
  const client: ConversationClient = async (_config, messages, tools, options) => {
    const index = count++;
    assert.ok(count <= responses.length && count <= 2, '假客户端最多两次调用，禁止无限重试');
    assert.ok(tools.some(entry => entry.function.name === 'finish'));
    assert.equal(options.maxTokens, 16000); assert.equal(options.timeoutMs, 75000);
    await inspect?.(messages, index);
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
function runConversationBatch(database: Pool, settings: Config, client: ConversationClient,
  recognizeMenu: MenuRecognizer = async () => { throw new Error('此测试未预期调用菜单识别器'); },
  websiteClient?: WebsiteJobClient) {
  return processConversationBatch(database, settings, client, recognizeMenu, websiteClient);
}
async function run(responses: Exchange[], inspect?: InspectMessages, database = pool, recognizeMenu?: MenuRecognizer,
  websiteClient: WebsiteJobClient = noWebsiteClient) {
  const fake = scripted(responses, inspect);
  assert.equal(await bounded(runConversationBatch(diagnosticDatabase(database), config, fake.client, recognizeMenu, websiteClient)), 1);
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
async function pending(f: Fixture, name = 'update_restaurant_info', args: unknown = { basic: { name: '未授权候选名称' } },
  message = '请先提出建议，不要推断我的资料') {
  const attachment = name === 'confirm_menu' ? {} : { asset_ids: [(await upload(f)).id], image_consent: false };
  const before = await business(f);
  const tid = await enqueue(f, message, attachment);
  await run([exchange([tool(name, args)])]);
  assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
  const rows = await actions(tid); assert.equal(rows.length, 1); assert.equal(rows[0]!.status, 'pending');
  assert.deepEqual(await business(f), before);
  return { tid, action: rows[0]!, before };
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
async function upload(f: Fixture, kind = 'menu_source', mime: 'image/jpeg' | 'image/png' = 'image/jpeg', background = '#789abc') {
  const image = sharp({ create: { width: 24, height: 16, channels: 3, background } });
  const bytes = await (mime === 'image/png' ? image.png() : image.jpeg()).toBuffer();
  const response = await request('POST', `/restaurants/${f.rid}/assets?kind=${kind}&original_filename=fixture.${mime === 'image/png' ? 'png' : 'jpg'}&rights_confirmed=true`,
    f.actor, bytes, { 'content-type': mime, 'idempotency-key': id('upload') });
  assert.equal(response.statusCode, 201);
  const asset = (await owner.query<{ id: string; checksum: string; storage_key: string; revision: number }>('SELECT * FROM assets WHERE id=$1', [response.json().id])).rows[0]!;
  const stored = await readFile(join(root, asset.storage_key));
  assert.equal(createHash('sha256').update(stored).digest('hex'), asset.checksum);
  assert.equal((await sharp(stored).metadata()).format, mime === 'image/png' ? 'png' : 'jpeg');
  return { ...asset, bytes: stored };
}
async function createPhoto(f: Fixture, background?: string) { return upload(f, 'restaurant_photo', 'image/png', background); }
async function enqueueMenuFixture(tid: string, assetIds: string[], status: 'running' | 'cancelled' | 'succeeded' = 'succeeded') {
  const runningTurn = (await owner.query<ConversationTurnRecord>(`UPDATE conversation_turns SET status='running',lease_token=$2,
    lease_expires_at=clock_timestamp()+interval '3 minutes' WHERE id=$1 AND status='queued' RETURNING *`, [tid, randomUUID()])).rows[0];
  assert.ok(runningTurn);
  const outcome = await bounded(runConversationAction(diagnosticDatabase(pool), config, runningTurn, 1, 'recognize_menu', { asset_ids: assetIds }));
  const receipt = await requireReceipt(tid);
  assert.equal(receipt.status, 'succeeded'); assert.deepEqual(receipt.result, outcome.result);
  const { job_id: jid, status: jobStatus } = outcome.result;
  assert.equal(jobStatus, 'queued'); assert.ok(typeof jid === 'string');
  const job = await storedMenuJob(jid);
  assert.equal(job.status, 'queued');
  if (status !== 'running') await owner.query(`UPDATE conversation_turns SET status=$2,lease_token=NULL,lease_expires_at=NULL WHERE id=$1`, [tid, status]);
  return { receipt, job };
}
const fakeMenuRecognizer: MenuRecognizer = async (_config, images) => {
  assert.ok(images.length > 0);
  return { data: structuredClone(menuData), model: 'deepseek-flash', usage };
};
const fixtureWebsiteOutput = { html_body: '<main class="fixture"><restaurant-name/><restaurant-menu/></main>',
  css: '.fixture{padding:1rem}', summary: '测试候选', model: 'fixture-model', usage };
const fixtureWebsiteClient: WebsiteJobClient = {
  chat: async () => { throw new Error('测试禁止发送网站聊天调用'); },
  generate: async (_config, _brief, _snapshot, beforeSend) => {
    assert.ok(beforeSend); await beforeSend(); return structuredClone(fixtureWebsiteOutput);
  },
};
const noWebsiteClient: WebsiteJobClient = {
  chat: async () => { throw new Error('测试未预期发送网站调用'); },
  generate: async () => { throw new Error('测试未预期生成网站'); },
};
async function storedMenuJob(jid: string): Promise<MenuJob & { request_fingerprint: string }> {
  return (await owner.query<MenuJob & { request_fingerprint: string }>('SELECT * FROM menu_jobs WHERE id=$1', [jid])).rows[0]!;
}
// 只替换真实测试连接读取的任务副本，避免为损坏来历绕过数据库不可变约束。
function menuJobSnapshotPool(jid: string, alter: (job: MenuJob) => MenuJob,
  alterAsset?: (asset: Record<string, unknown>) => Record<string, unknown>): Pool {
  return new Proxy(pool, { get(target, field) {
    if (field === 'connect') return async () => {
      const client = await target.connect();
      return new Proxy(client, { get(db, key) {
        if (key === 'query') return (async (...args: unknown[]) => {
          const result = await Reflect.apply(db.query, db, args);
          if (typeof args[0] === 'string' && /SELECT \* FROM menu_jobs/.test(args[0])) {
            result.rows = result.rows.map((job: MenuJob) => job.id === jid ? alter(structuredClone(job)) : job);
          }
          if (alterAsset && typeof args[0] === 'string' && /FROM assets WHERE restaurant_id/.test(args[0])) {
            result.rows = result.rows.map((asset: Record<string, unknown>) => alterAsset(structuredClone(asset)));
          }
          return result;
        }) as PoolClient['query'];
        const value = Reflect.get(db, key); return typeof value === 'function' ? value.bind(db) : value;
      } });
    };
    const value = Reflect.get(target, field); return typeof value === 'function' ? value.bind(target) : value;
  } });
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
function modelToolResult(messages: WebsiteToolMessage[], call: WebsiteToolCall): Record<string, unknown> {
  const results = messages.filter(message => message.role === 'tool' && message.tool_call_id === call.id);
  assert.equal(results.length, 1, `${call.function.name} 必须有且只有一份模型可见工具结果`);
  return JSON.parse(results[0]!.content as string);
}
function assertNeedsTimezone(result: Record<string, unknown>) {
  assert.ok(result.needs_timezone === true || result.status === 'needs_timezone' || result.code === 'NEEDS_TIMEZONE',
    '工具回执应告知缺少时区，而不是静默丢弃营业时段');
}
function profileChanges(result: Record<string, unknown>) {
  assert.equal(result.needs_user_confirmation, true);
  assert.ok(Array.isArray(result.changes));
  const changes = (result.changes as { field: string; after: unknown }[]).map(({ field, after }) => [field, after]);
  assert.equal(changes.length, new Set(changes.map(([field]) => field)).size);
  return Object.fromEntries(changes);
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
    const f = await fixture(), screenshot = await upload(f);
    const tid = await enqueue(f, '请提取附件中的资料', { asset_ids: [screenshot.id], image_consent: false });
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
  await t.test('中文“好 洛杉矶时间”由模型转成 IANA 时区后直接修改并 finish', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '好 洛杉矶时间');
    const original = await storedTurn(tid);
    assert.deepEqual(original.asset_ids, []); assert.equal(original.message.includes('America/Los_Angeles'), false);
    await run([exchange([tool('update_restaurant_info', { contact: { timezone: 'America/Los_Angeles' } }),
      tool('finish', { reply: 'Timezone updated.' }, 2)])]);
    const current = await business(f), turn = await storedTurn(tid), receipts = await actions(tid);
    assert.equal(current.timezone, 'America/Los_Angeles'); assert.equal(current.revision, before.revision + 1);
    assert.equal(current.name, before.name); assert.equal(current.hours, before.hours);
    assert.equal(turn.status, 'succeeded'); assert.equal(turn.reply, 'Timezone updated.');
    assert.deepEqual(turn.input_snapshot, original.input_snapshot);
    assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual(receipts[0]!.result, { restaurant_revision: current.revision, changed_blocks: ['restaurant'], changed_fields: ['timezone'] });
    assert.equal((await calls(tid)).length, 1);
  });
  await t.test('文本别名和格式转换无需原文字面命中，留白无需清空关键词', async () => {
    const f = await fixture(), before = await business(f);
    const tid = await enqueue(f, '名称用月亮面馆的英文，城市用伦敦的英文，简介写成英文的手工汤面小店，电话采用英国国际格式：020 7946 0123');
    const expected = { name: 'Moon Noodles', description: 'Handmade noodle soup restaurant.', city: 'London', phone: '+442079460123' };
    const original = await storedTurn(tid);
    for (const value of Object.values(expected)) assert.equal(original.message.includes(value), false);
    await run([exchange([tool('update_restaurant_info', { basic: { name: expected.name, description: expected.description },
      location: { city: expected.city }, contact: { phone: expected.phone } }), tool('finish', { reply: 'Profile normalized.' }, 2)])]);
    const current = (await request('GET', `/restaurants/${f.rid}`, f.actor)).json();
    for (const [field, value] of Object.entries(expected)) assert.equal(current[field], value);
    assert.equal(current.revision, before.revision + 1);
    const receipts = await actions(tid);
    assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual((receipts[0]!.result as { changed_fields: string[] }).changed_fields.slice().sort(), Object.keys(expected).sort());
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, 1);
    const clearedTid = await enqueue(f, '这些补充信息先留白，只保留店名');
    const clearedInput = await storedTurn(clearedTid);
    for (const keyword of ['清空', '删除', 'description', 'city', 'phone']) assert.equal(clearedInput.message.includes(keyword), false);
    await run([exchange([tool('update_restaurant_info', { basic: { description: null }, location: { city: null }, contact: { phone: null } }),
      tool('finish', { reply: 'Optional details left blank.' }, 2)])]);
    const cleared = (await request('GET', `/restaurants/${f.rid}`, f.actor)).json();
    assert.equal(cleared.name, expected.name); assert.equal(cleared.description, null); assert.equal(cleared.city, null); assert.equal(cleared.phone, null);
    assert.equal(cleared.revision, current.revision + 1); assert.equal(cleared.timezone, current.timezone);
    const clearedReceipts = await actions(clearedTid);
    assert.deepEqual(clearedReceipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual((clearedReceipts[0]!.result as { changed_fields: string[] }).changed_fields.slice().sort(), ['city', 'description', 'phone']);
    assert.equal((await storedTurn(clearedTid)).status, 'succeeded'); assert.equal((await calls(clearedTid)).length, 1);
  });
  await t.test('纯问题仅 finish，不修改资料、时段、菜单或网站侧栏', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, 'What can you help me with?');
    await run([finish()]);
    assert.deepEqual(await business(f), before); assert.equal((await actions(tid)).length, 1);
    assert.equal((await actions(tid))[0]!.tool_name, 'finish');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM menu_drafts WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
  });
  await t.test('同店同会话连续两轮：文本历史无 tool_calls，第二轮真实修改并 finish 仅调用一次', async t => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('假客户端测试禁止真实网络'); });
    const f = await fixture(), draft = await editMenu(f), before = await business(f);
    const first = await enqueue(f, 'What can you help me with?'), firstInput = await storedTurn(first);
    await run([exchange([tool('finish', { reply: 'I can help with your restaurant.' })])]);
    assert.equal((await storedTurn(first)).status, 'succeeded');
    assert.equal((await storedTurn(first)).reply, 'I can help with your restaurant.');
    const second = await enqueue(f, '请把名称改为连续对话面馆'), secondInput = await storedTurn(second);
    assert.notEqual(first, second);
    assert.equal(firstInput.session_id, secondInput.session_id);
    assert.equal(secondInput.input_snapshot.restaurant_revision, before.revision);
    assert.equal(secondInput.input_snapshot.menu_revision, draft.revision);
    const response = exchange([tool('update_restaurant_info', { basic: { name: '连续对话面馆' } }),
      tool('finish', { reply: 'Name updated.' }, 2)]);
    let inspected = false;
    await run([response], messages => {
      assert.deepEqual(messages.slice(1, -1), [{ role: 'user', content: firstInput.message },
        { role: 'assistant', content: 'I can help with your restaurant.' }]);
      const assistant = messages.find(message => message.role === 'assistant');
      assert.ok(assistant);
      assert.equal(Object.hasOwn(assistant, 'tool_calls'), false);
      const current = messages.at(-1)!;
      assert.equal(current.role, 'user'); assert.equal(typeof current.content, 'string');
      assert.deepEqual(JSON.parse(current.content as string).initial_workspace, secondInput.input_snapshot);
      inspected = true;
    });
    assert.ok(inspected);
    const current = await business(f), completed = await storedTurn(second), receipts = await actions(second);
    assert.equal(current.name, '连续对话面馆'); assert.equal(current.revision, before.revision + 1);
    assert.equal(completed.status, 'succeeded'); assert.equal(completed.reply, 'Name updated.');
    assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual(receipts[0]!.result, { restaurant_revision: current.revision, changed_blocks: ['restaurant'], changed_fields: ['name'] });
    for (const [tid, original] of [[first, firstInput], [second, secondInput]] as const) {
      assert.deepEqual((await storedTurn(tid)).input_snapshot, original.input_snapshot);
      const recorded = await calls(tid);
      assert.equal(recorded.length, 1); assert.equal(recorded[0]!.status, 'completed');
      assert.equal(recorded[0]!.usage_status, 'known'); assert.equal(Number(recorded[0]!.total_tokens), usage.total_tokens);
    }
    assert.deepEqual((await calls(second))[0]!.response, { message: response.message });
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, draft);
    assert.equal(network.mock.callCount(), 0);
  });
  await t.test('失败历史保留用户文本但不伪造 assistant；安全 AI_REQUEST_REJECTED 保留且下一轮可 finish', async t => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('假客户端测试禁止真实网络'); });
    const f = await fixture(), before = await business(f), first = await enqueue(f, '上一轮未收到答复');
    let count = 0;
    const client: ConversationClient = async () => { count++; throw Object.assign(new ApiError(503, 'AI_REQUEST_REJECTED'),
      { provider_http_status: 400, provider_body: 'Do not record this private provider body.' }); };
    assert.equal(await bounded(runConversationBatch(pool, config, client)), 1);
    assert.equal(count, 1);
    const failed = await storedTurn(first), recorded = await calls(first);
    assert.equal(failed.status, 'failed'); assert.equal(failed.error_code, 'AI_REQUEST_REJECTED'); assert.equal(failed.reply, null);
    assert.equal(recorded.length, 1); assert.equal(recorded[0]!.status, 'failed');
    assert.equal(recorded[0]!.error_code, 'AI_REQUEST_REJECTED'); assert.equal(recorded[0]!.usage_status, 'unknown');
    assert.deepEqual(recorded[0]!.response, { diagnostic: { provider_http_status: 400 } });
    assert.equal(recorded[0]!.total_tokens, null);
    assert.deepEqual(await actions(first), []);
    const second = await enqueue(f, '请继续回答'), original = await storedTurn(second);
    await run([finish()], messages => {
      assert.deepEqual(messages.slice(1, -1), [{ role: 'user', content: failed.message }]);
      assert.equal(messages.some(message => message.role === 'assistant'), false);
    });
    assert.equal((await storedTurn(second)).status, 'succeeded'); assert.equal((await calls(second)).length, 1);
    assert.deepEqual((await actions(second)).map(row => [row.tool_name, row.status]), [['finish', 'succeeded']]);
    assert.deepEqual((await storedTurn(second)).input_snapshot, original.input_snapshot);
    assert.deepEqual(await business(f), before);
    const history = await state(f);
    assert.equal(history.turns.find(turn => turn.id === first)!.error_code, 'AI_REQUEST_REJECTED');
    assert.deepEqual(history.usage, { calls: 2, known_calls: 1, unknown_calls: 1, total_tokens: usage.total_tokens });
    assert.equal(network.mock.callCount(), 0);
  });
  await t.test('附件首轮后两轮纯文本继续：历史回复无 tool_calls，旧图片不重发', async t => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('假客户端测试禁止真实网络'); });
    const f = await fixture(), asset = await upload(f), before = await business(f);
    const first = await enqueue(f, '读取本轮附件', { asset_ids: [asset.id], image_consent: true });
    const firstInput = await storedTurn(first);
    let inspected = false;
    await run([exchange([tool('finish', { reply: 'Attachment received.' })])], messages => {
      const current = messages.at(-1)!;
      assert.equal(current.role, 'user'); assert.ok(Array.isArray(current.content));
      assert.equal(current.content.filter(part => part.type === 'image_url').length, 1);
      inspected = true;
    });
    assert.ok(inspected); assert.equal((await storedTurn(first)).status, 'succeeded');
    const expectedHistory: WebsiteToolMessage[] = [{ role: 'user', content: firstInput.message },
      { role: 'assistant', content: 'Attachment received.' }];
    for (const message of ['请继续说明', '再说明下一步']) {
      const tid = await enqueue(f, message), original = await storedTurn(tid);
      await run([finish()], messages => {
        assert.deepEqual(messages.slice(1, -1), expectedHistory);
        for (const history of messages) {
          assert.equal(typeof history.content, 'string');
          if (history.role === 'assistant') assert.equal(Object.hasOwn(history, 'tool_calls'), false);
        }
        assert.ok(!JSON.stringify(messages).includes('data:image'));
        const current = JSON.parse(messages.at(-1)!.content as string);
        assert.equal(current.message, message); assert.deepEqual(current.authorized_asset_ids, []);
        assert.equal(current.image_consent, false); assert.deepEqual(current.initial_workspace, original.input_snapshot);
      });
      assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await storedTurn(tid)).reply, 'Done.');
      assert.equal((await calls(tid)).length, 1); assert.equal((await calls(tid))[0]!.status, 'completed');
      assert.deepEqual((await actions(tid)).map(row => [row.tool_name, row.status]), [['finish', 'succeeded']]);
      assert.deepEqual((await storedTurn(tid)).input_snapshot, original.input_snapshot);
      expectedHistory.push({ role: 'user', content: message }, { role: 'assistant', content: 'Done.' });
    }
    assert.equal((await calls(first)).length, 1);
    assert.deepEqual((await storedTurn(first)).input_snapshot, firstInput.input_snapshot);
    assert.deepEqual(await business(f), before);
    assert.equal(network.mock.callCount(), 0);
  });
  await t.test('模型自由正文不是完成信号，第二次结构化 finish 才完成', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, 'Explain the workflow.');
    await run([{ message: { role: 'assistant', content: '不能当作完成回执', tool_calls: [] }, usage }, finish()], (messages, index) => {
      if (index === 1) assert.ok(messages.some(message => typeof message.content === 'string' && message.content.includes('Plain text is not a completion signal')));
    });
    assert.equal((await calls(tid)).length, 2); assert.equal((await storedTurn(tid)).status, 'succeeded');
    assert.deepEqual(await business(f), before);
  });
  await t.test('截图资料先 pending，无业务写入，正确 action 明确确认只提交一次', async () => {
    const f = await fixture(), p = await pending(f), before = p.before;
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
  for (const imageConsent of [false, true]) {
    await t.test(`有附件的资料修改即使原文完全命中也 pending，image_consent=${imageConsent}`, async () => {
      const f = await fixture(), screenshot = await upload(f), before = await business(f);
      const tid = await enqueue(f, '请把名称改为截图面馆', { asset_ids: [screenshot.id], image_consent: imageConsent });
      await run([exchange([tool('update_restaurant_info', { basic: { name: '截图面馆' } })]), ...(imageConsent ? [finish()] : [])]);
      const receipt = await requireReceipt(tid, 'update_restaurant_info');
      assert.equal(receipt.status, 'pending'); assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
      assert.deepEqual(profileChanges(receipt.result as Record<string, unknown>), { name: '截图面馆' });
      assert.deepEqual(await business(f), before);
      assert.deepEqual((await actions(tid)).map(row => [row.tool_name, row.status]),
        imageConsent ? [['update_restaurant_info', 'pending'], ['finish', 'succeeded']] : [['update_restaurant_info', 'pending']]);
      await cancel(f, tid);
      assert.equal((await storedTurn(tid)).status, 'cancelled'); assert.deepEqual(await business(f), before);
      assert.equal((await calls(tid)).length, imageConsent ? 2 : 1);
    });
  }
  await t.test('确认拒绝替换 action_id 及客户端篡改参数或 revision', async () => {
    const f = await fixture(), p = await pending(f), before = p.before;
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
  await t.test('只提供营业时段但缺时区时，返回待补时区且不写营业时段', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '营业时间为09:00到18:00');
    await run([exchange([tool('update_restaurant_info', { opening_hours: [interval] }), tool('finish', { reply: 'Timezone is needed.' }, 2)])]);
    const receipt = await requireReceipt(tid, 'update_restaurant_info');
    assertNeedsTimezone(receipt.result as Record<string, unknown>);
    assert.notEqual(receipt.status, 'pending');
    assert.deepEqual(await business(f), before);
  });
  await t.test('营业资料截图没给时区：省略时段，其他分组字段仍可一起确认', async () => {
    const f = await fixture(), screenshot = await createPhoto(f), before = await business(f);
    const tid = await enqueue(f, '请从 Google 截图提取餐厅和营业资料。', { asset_ids: [screenshot.id], image_consent: true });
    const name = '截图中的营业店名', city = 'London';
    await run([exchange([tool('update_restaurant_info', {
      basic: { name }, location: { city }, opening_hours: [interval],
    })]), exchange([tool('finish', { reply: 'Please review the profile. I need the time zone to save the hours.' }, 2)])]);
    const receipts = await actions(tid);
    assert.equal(receipts.length, 2); assert.equal(receipts[0]!.status, 'pending');
    const result = receipts[0]!.result as Record<string, unknown>;
    assertNeedsTimezone(result);
    assert.deepEqual(profileChanges(result), { name, city });
    assert.deepEqual(await business(f), before);
    assert.equal((await confirm(f, tid, receipts[0]!.id)).statusCode, 202);
    const restaurant = (await request('GET', `/restaurants/${f.rid}`, f.actor)).json();
    assert.equal(restaurant.name, name); assert.equal(restaurant.city, city); assert.equal(restaurant.timezone, before.timezone);
    assert.equal(restaurant.revision, before.revision + 1);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, []);
  });
  await t.test('无效或重叠营业时段不产生业务动作与写入', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '09:00 18:00');
    await run([exchange([tool('update_restaurant_info', { opening_hours: [interval, interval] }), tool('finish', { reply: 'Invalid hours.' }, 2)])]);
    assert.deepEqual(await business(f), before); assert.deepEqual((await actions(tid)).map(row => row.tool_name), ['finish']);
  });
  await t.test('文本时区别名和归一化时段一次提交共享餐厅 revision', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '伦敦时间，周一上午九点到下午六点营业');
    await run([exchange([tool('update_restaurant_info', { contact: { timezone: 'Europe/London' }, opening_hours: [interval] }),
      tool('finish', { reply: 'Hours updated.' }, 2)])]);
    const current = await business(f); assert.equal(current.timezone, 'Europe/London'); assert.equal(current.hours, 1);
    assert.equal(current.revision, before.revision + 1);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, [interval]);
    assert.equal((await actions(tid))[0]!.status, 'succeeded');
  });
  for (const withScreenshot of [false, true]) {
    await t.test(`${withScreenshot ? '截图' : '文本'}提交相同营业时段不伪造变更或增加 revision`, async () => {
      const f = await fixture(), detail = await request('GET', `/restaurants/${f.rid}`, f.actor);
      const zone = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { timezone: 'Europe/London' },
        { 'if-match': detail.headers.etag as string });
      assert.equal(zone.statusCode, 200);
      const existing = { ...interval, accepts_requests: false };
      const saved = await request('PUT', `/restaurants/${f.rid}/opening-hours`, f.actor, { intervals: [existing] },
        { 'if-match': zone.headers.etag as string });
      assert.equal(saved.statusCode, 200);
      const attachment = withScreenshot ? { asset_ids: [(await upload(f)).id], image_consent: true } : {};
      const before = await business(f), tid = await enqueue(f, '周一上午九点到下午六点，维持现有安排', attachment);
      const update = tool('update_restaurant_info', { opening_hours: [existing] });
      const done = tool('finish', { reply: 'Hours unchanged.' }, 2);
      await run(withScreenshot ? [exchange([update]), exchange([done])] : [exchange([update, done])]);
      assert.deepEqual(await business(f), before);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, [existing]);
      const receipts = await actions(tid);
      assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
      assert.deepEqual(receipts[0]!.result, { restaurant_revision: before.revision, changed_blocks: [], changed_fields: [] });
      assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, withScreenshot ? 2 : 1);
    });
  }
  await t.test('纯文本营业安排留白无需字面清空关键词，直接清空并 finish', async () => {
    const f = await fixture(), detail = await request('GET', `/restaurants/${f.rid}`, f.actor);
    const zone = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { timezone: 'Europe/London' },
      { 'if-match': detail.headers.etag as string });
    assert.equal(zone.statusCode, 200);
    const saved = await request('PUT', `/restaurants/${f.rid}/opening-hours`, f.actor, { intervals: [interval] },
      { 'if-match': zone.headers.etag as string });
    assert.equal(saved.statusCode, 200);
    const before = await business(f), tid = await enqueue(f, '营业安排先留白');
    await run([exchange([tool('update_restaurant_info', { opening_hours: [] }), tool('finish', { reply: 'Hours left blank.' }, 2)])]);
    const current = await business(f);
    assert.equal(current.hours, 0); assert.equal(current.revision, before.revision + 1);
    assert.equal(current.timezone, before.timezone); assert.equal(current.name, before.name);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, []);
    const receipts = await actions(tid);
    assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual((receipts[0]!.result as { changed_fields: string[] }).changed_fields, ['opening_hours']);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, 1);
  });
  await t.test('纯文本非空 closed_weekdays 仍需人工确认，不因原文命中直接提交', async () => {
    const f = await fixture(), detail = await request('GET', `/restaurants/${f.rid}`, f.actor);
    const zone = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { timezone: 'Europe/London' },
      { 'if-match': detail.headers.etag as string });
    assert.equal(zone.statusCode, 200);
    const existing = [interval, { ...interval, weekday: 2 }];
    const saved = await request('PUT', `/restaurants/${f.rid}/opening-hours`, f.actor, { intervals: existing },
      { 'if-match': zone.headers.etag as string });
    assert.equal(saved.statusCode, 200);
    const before = await business(f), tid = await enqueue(f, '周二休息，周一09:00到18:00营业');
    assert.deepEqual((await storedTurn(tid)).asset_ids, []);
    await run([exchange([tool('update_restaurant_info', { closed_weekdays: [2] })])]);
    const receipt = await requireReceipt(tid, 'update_restaurant_info');
    assert.equal(receipt.status, 'pending'); assert.equal((await storedTurn(tid)).status, 'waiting_confirmation');
    assert.deepEqual(profileChanges(receipt.result as Record<string, unknown>), { opening_hours: [interval] });
    assert.deepEqual(await business(f), before);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, existing);
    assert.equal((await confirm(f, tid, receipt.id)).statusCode, 202);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, [interval]);
    assert.equal((await business(f)).revision, before.revision + 1); assert.equal((await calls(tid)).length, 1);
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
    const f = await fixture(), p = await pending(f), before = p.before;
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
  await t.test('图片菜单候选先 pending，批准仅保存 draft；编辑和 confirm 是独立人工动作', async () => {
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
  await t.test('纯文本菜单非字面归一化值直接保存草稿，但 confirm_menu 仍需人工动作', async () => {
    const f = await fixture(), before = await business(f);
    const data: MenuData = { categories: [{ name: 'Signature', items: [
      { name: 'Clear noodle soup', description: 'Handmade noodles in clear broth.', price_text: '¥12.00', review_note: null },
    ] }], warnings: [] };
    const tid = await enqueue(f, '招牌类放清汤面，手工面配清汤，标价十二元，分类菜名和说明用英文');
    const original = await storedTurn(tid);
    assert.deepEqual(original.asset_ids, []);
    for (const value of [data.categories[0]!.name, ...Object.values(data.categories[0]!.items[0]!).filter(value => value !== null)]) {
      assert.equal(original.message.includes(value), false);
    }
    await run([exchange([tool('save_menu_draft', { data }), tool('finish', { reply: 'Unconfirmed draft saved.' }, 2)])]);
    const saved = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
    assert.equal(saved.status, 'draft'); assert.equal(saved.revision, 1); assert.equal(saved.confirmed_at, null);
    assert.deepEqual(saved.data, data); assert.deepEqual(saved.source_asset_ids, []);
    const receipts = await actions(tid);
    assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['save_menu_draft', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual(receipts[0]!.arguments, { data });
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await storedTurn(tid)).reply, 'Unconfirmed draft saved.');
    assert.deepEqual((await storedTurn(tid)).input_snapshot, original.input_snapshot);
    const current = await business(f);
    for (const field of ['name', 'description', 'revision', 'timezone', 'hours', 'menu_jobs', 'website_jobs'] as const) assert.equal(current[field], before[field]);
    assert.equal((await calls(tid)).length, 1);
    const confirmTid = await enqueue(f, '确认刚才的菜单');
    await run([exchange([tool('confirm_menu', {}), tool('finish', { reply: 'Please click to confirm.' }, 2)])]);
    const confirmation = await requireReceipt(confirmTid, 'confirm_menu');
    assert.equal(confirmation.status, 'pending'); assert.equal((confirmation.result as { needs_user_confirmation: boolean }).needs_user_confirmation, true);
    assert.equal((await storedTurn(confirmTid)).status, 'waiting_confirmation');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, saved);
    assert.equal((await confirm(f, confirmTid, confirmation.id)).statusCode, 202);
    const confirmed = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
    assert.equal(confirmed.status, 'confirmed'); assert.equal(confirmed.revision, saved.revision + 1); assert.ok(confirmed.confirmed_at);
    assert.deepEqual(confirmed.data, data); assert.equal((await calls(confirmTid)).length, 1);
  });
  await t.test('图片识别草稿仍须人工审核，模型 confirm_menu 不能越过审核和确认', async () => {
    const f = await fixture(), photo = await createPhoto(f);
    const tid = await enqueue(f, '识别本轮菜单', { asset_ids: [photo.id], image_consent: true });
    await run([exchange([tool('recognize_menu', { asset_ids: [photo.id] })]), finish()], undefined, pool, fakeMenuRecognizer);
    const draft = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
    assert.equal(draft.status, 'draft'); assert.equal(draft.confirmed_at, null);
    assert.deepEqual(draft.data, menuData); assert.deepEqual(draft.source_asset_ids, [photo.id]);
    assert.equal((await storedTurn(tid)).status, 'succeeded');
    const p = await pending(f, 'confirm_menu', {});
    const busy = await request('POST', path(f.rid, '/turns'), f.actor, await input(f, '另起一轮菜单审核请求'), { 'idempotency-key': id('conversation') });
    assert.equal(busy.statusCode, 409); assert.equal(busy.json().code, 'CONVERSATION_BUSY');
    assert.equal((await actions(p.tid))[0]!.status, 'pending');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, draft);
    const reviewedData = { ...menuData, warnings: ['人工已核对图片中的菜名与价格'] };
    const reviewed = await editMenu(f, reviewedData, draft.revision);
    assert.equal(reviewed.status, 'draft'); assert.equal(reviewed.confirmed_at, null);
    const stale = await confirm(f, p.tid, p.action.id);
    assert.equal(stale.statusCode, 409); assert.equal(stale.json().code, 'MENU_REVISION_CONFLICT');
    assert.equal((await actions(p.tid))[0]!.status, 'pending');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, reviewed);
    await cancel(f, p.tid);
    const reviewedPending = await pending(f, 'confirm_menu', {}, '请确认人工审核后的菜单');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, reviewed);
    assert.equal((await confirm(f, reviewedPending.tid, reviewedPending.action.id)).statusCode, 202);
    const confirmed = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
    assert.equal(confirmed.status, 'confirmed'); assert.equal(confirmed.revision, reviewed.revision + 1); assert.ok(confirmed.confirmed_at);
    assert.deepEqual(confirmed.data, reviewedData);
    assert.equal((await calls(p.tid)).length, 1); assert.equal((await calls(reviewedPending.tid)).length, 1);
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
  for (const menuFirst of [false, true]) {
    await t.test(`混合菜单照片和 Google 营业资料截图：${menuFirst ? '菜单' : '资料'}工具先返回也只汇总一次`, async t => {
      const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('混合图片集成测试禁止真实网络'); });
      const f = await fixture(), photo = await createPhoto(f), screenshot = await createPhoto(f, '#d69343');
      assert.notEqual(photo.checksum, screenshot.checksum);
      const before = await business(f);
      const expected = { name: '明月面馆', city: 'London', phone: '+442079460123', timezone: 'Europe/London', opening_hours: [{ ...interval, accepts_requests: false }] };
      const patch = { basic: { name: expected.name }, location: { city: expected.city },
        contact: { phone: expected.phone, timezone: expected.timezone }, opening_hours: [interval] };
      const data: MenuData = { categories: [{ name: '招牌', items: [menuData.categories[0]!.items[0]!,
        { name: '汤面', description: null, price_text: null, review_note: '价格不清楚' },
      ] }], warnings: ['请核对菜单照片上的价格。'] };
      const tid = await enqueue(f, '从菜单照片识别菜品，并从 Google 截图提取餐厅资料与营业时间。',
        { asset_ids: [screenshot.id, photo.id], image_consent: true });
      const original = await storedTurn(tid);
      const profile = tool('update_restaurant_info', patch, menuFirst ? 2 : 1);
      const recognize = tool('recognize_menu', { asset_ids: [photo.id] }, menuFirst ? 1 : 2);
      const premature = tool('finish', { reply: 'Premature summary: recognition not checked.' }, 3);
      const summary = 'An unconfirmed menu draft has two items. Please review the prices and confirm the proposed profile changes.';
      let recognitions = 0;
      const recognizer: MenuRecognizer = async (_config, images, beforeSend) => {
        assert.equal(++recognitions, 1);
        assert.deepEqual(images, [{ mime_type: 'image/png', bytes: photo.bytes }]);
        assert.ok(beforeSend); await beforeSend();
        return { data, model: 'deepseek-flash', usage };
      };
      const fake = await run([
        exchange([...(menuFirst ? [recognize, profile] : [profile, recognize]), premature]),
        exchange([tool('finish', { reply: summary }, 4)]),
      ], async (messages, index) => {
        if (index === 0) {
          const user = messages.at(-1)!;
          assert.equal(user.role, 'user'); assert.ok(Array.isArray(user.content));
          assert.equal(user.content.filter(part => part.type === 'image_url').length, 2);
          const ids = user.content.flatMap(part => part.type === 'text' ? [JSON.parse(part.text).asset_id] : []).filter(Boolean);
          assert.deepEqual([...ids].sort(), [photo.id, screenshot.id].sort());
          return;
        }
        assert.equal(recognitions, 1);
        const menu = modelToolResult(messages, recognize);
        assert.equal(menu.status, 'succeeded'); assert.equal(menu.category_count, 1); assert.equal(menu.item_count, 2);
        assert.deepEqual(menu.warnings, data.warnings); assert.equal(menu.menu_revision, 1);
        assert.deepEqual(profileChanges(modelToolResult(messages, profile)), expected);
        const persisted = (await owner.query(`SELECT revision,status,data,source_asset_ids,confirmed_at
          FROM menu_drafts WHERE restaurant_id=$1`, [f.rid])).rows[0];
        assert.deepEqual(persisted, { revision: menu.menu_revision, status: 'draft', data, source_asset_ids: [photo.id], confirmed_at: null });
        assert.ok(!(await actions(tid)).some(action => action.tool_name === 'finish' && action.status === 'succeeded'));
        const running = await storedTurn(tid);
        assert.equal(running.status, 'running'); assert.equal(running.reply, null);
      }, pool, recognizer);
      assert.equal(recognitions, 1);
      assert.deepEqual((await calls(tid)).map(call => call.status), ['completed', 'completed']);
      const turn = (await state(f)).turns.find(row => row.id === tid)!;
      assert.equal(turn.status, 'waiting_confirmation'); assert.equal(turn.reply, summary);
      const receipts = turn.actions.filter(action => action.status === 'pending');
      assert.equal(receipts.length, 1); assert.equal(receipts[0]!.tool_name, 'update_restaurant_info');
      assert.deepEqual(profileChanges(receipts[0]!.result as Record<string, unknown>), expected);
      const staged = (await request('GET', `/restaurants/${f.rid}`, f.actor)).json();
      assert.equal(staged.name, before.name); assert.equal(staged.revision, before.revision);
      assert.equal(staged.city, (original.input_snapshot.restaurant as Record<string, unknown>).city);
      assert.equal(staged.phone, (original.input_snapshot.restaurant as Record<string, unknown>).phone);
      assert.equal(staged.timezone, before.timezone);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, []);
      const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
      const unconfirmed = menu.draft;
      assert.equal(original.input_snapshot.menu_revision, 0); assert.equal(unconfirmed?.revision, 1);
      assert.equal(menu.jobs.length, 1); assert.equal(menu.jobs[0]!.status, 'succeeded');
      assert.equal(menu.jobs[0]!.result_revision, unconfirmed.revision);
      assert.equal((await confirm(f, tid, receipts[0]!.id)).statusCode, 202);
      const committed = (await request('GET', `/restaurants/${f.rid}`, f.actor)).json();
      for (const field of ['name', 'city', 'phone', 'timezone'] as const) assert.equal(committed[field], expected[field]);
      assert.equal(committed.revision, before.revision + 1);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, expected.opening_hours);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, unconfirmed);
      assert.equal((await storedTurn(tid)).status, 'succeeded');
      assert.deepEqual((await storedTurn(tid)).input_snapshot, original.input_snapshot);
      assert.equal((await confirm(f, tid, receipts[0]!.id)).statusCode, 202);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}`, f.actor)).json(), committed);
      assert.equal(await bounded(runConversationBatch(pool, config, fake.client, recognizer)), 0);
      assert.equal(await bounded(runMenuJobs(pool, config, recognizer)), 0);
      assert.equal(recognitions, 1); assert.equal(fake.count(), 2); assert.equal(network.mock.callCount(), 0);
    });
  }
  for (const terminal of ['cancelled', 'failed'] as const) {
    await t.test(`菜单已提交、第二次模型调用后 ${terminal}：保留草稿，不写资料也不重放`, async t => {
      const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('恢复测试禁止真实网络'); });
      const f = await fixture(), photo = await createPhoto(f), before = await business(f);
      const message = '请先识别菜单，再提出资料修改。', key = id('conversation');
      const extra = { asset_ids: [photo.id], image_consent: true };
      const body = await input(f, message, extra);
      const tid = await enqueue(f, message, extra, key);
      const profile = tool('update_restaurant_info', { basic: { name: '不得自动提交的资料' } });
      const recognize = tool('recognize_menu', { asset_ids: [photo.id] }, 2);
      const first = exchange([profile, recognize, tool('finish', { reply: 'Do not use this early reply.' }, 3)]);
      let enter!: (messages: WebsiteToolMessage[]) => void, release!: () => void;
      const entered = new Promise<WebsiteToolMessage[]>(resolve => { enter = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      let modelCalls = 0, recognitions = 0;
      const client: ConversationClient = async (_config, messages) => {
        if (++modelCalls === 1) return structuredClone(first);
        assert.equal(modelCalls, 2, '终态前不得重新调用');
        enter(messages); await released;
        if (terminal === 'failed') throw new ApiError(503, 'AI_REQUEST_REJECTED');
        return exchange([tool('finish', { reply: 'Do not let this late reply revive the cancelled turn.' }, 4)]);
      };
      const recognizer: MenuRecognizer = async (_config, images) => {
        assert.equal(++recognitions, 1);
        assert.deepEqual(images, [{ mime_type: 'image/png', bytes: photo.bytes }]);
        return fakeMenuRecognizer(_config, images);
      };
      const work = runConversationBatch(diagnosticDatabase(pool), config, client, recognizer);
      let draft: MenuState['draft'], profileId: string;
      try {
        const messages = await bounded(entered);
        assert.equal(modelToolResult(messages, recognize).status, 'succeeded');
        assert.deepEqual(profileChanges(modelToolResult(messages, profile)), { name: '不得自动提交的资料' });
        draft = ((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState).draft;
        assert.equal(draft?.status, 'draft'); assert.equal(draft.confirmed_at, null);
        assert.deepEqual(draft.data, menuData); assert.deepEqual(draft.source_asset_ids, [photo.id]);
        const receipt = await requireReceipt(tid, 'update_restaurant_info');
        assert.equal(receipt.status, 'pending'); profileId = receipt.id;
        if (terminal === 'cancelled') await bounded(cancel(f, tid));
      } finally {
        release();
        assert.equal(await bounded(work), 1);
      }
      const turn = await storedTurn(tid);
      assert.equal(turn.status, terminal); assert.equal(turn.reply, null);
      if (terminal === 'failed') assert.equal(turn.error_code, 'AI_REQUEST_REJECTED');
      const rows = await actions(tid);
      assert.equal(rows.filter(row => row.tool_name === 'recognize_menu').length, 1);
      assert.equal(rows.filter(row => row.tool_name === 'update_restaurant_info').length, 1);
      assert.ok(!rows.some(row => row.tool_name === 'finish' && row.status === 'succeeded'));
      assert.equal((await bounded(confirm(f, tid, profileId))).statusCode, 409);
      const replay = await request('POST', path(f.rid, '/turns'), f.actor, body, { 'idempotency-key': key });
      assert.equal(replay.statusCode, 202); assert.deepEqual(replay.json(), { turn_id: tid, status: terminal });
      assert.equal(await bounded(runConversationBatch(pool, config, client, recognizer)), 0);
      assert.equal(await bounded(runMenuJobs(pool, config, recognizer)), 0);
      const next = await enqueue(f, '请继续说明，不重跑识别。');
      await run([finish()], messages => {
        assert.ok(!JSON.stringify(messages).includes('data:image'));
        assert.ok(!messages.some(msg => msg.role === 'tool'));
      }, pool, recognizer);
      assert.equal((await storedTurn(next)).status, 'succeeded');
      assert.equal((await calls(tid)).length, 2); assert.equal(modelCalls, 2); assert.equal(recognitions, 1);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, draft);
      const after = await business(f);
      assert.equal(after.name, before.name); assert.equal(after.revision, before.revision); assert.equal(after.menu_jobs, 1);
      assert.equal(network.mock.callCount(), 0);
    });
  }
  await t.test('菜单识别失败保留原草稿，第二次模型调用仍看到可确认的资料', async t => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('菜单失败测试禁止真实网络'); });
    const f = await fixture(), photo = await createPhoto(f), draft = await editMenu(f), before = await business(f);
    const tid = await enqueue(f, '识别新菜单照片，并从附件提出资料修改。', { asset_ids: [photo.id], image_consent: true });
    const profile = tool('update_restaurant_info', { basic: { description: '截图中可单独确认的描述' } });
    const recognize = tool('recognize_menu', { asset_ids: [photo.id] }, 2);
    const summary = 'Menu recognition failed. The existing draft is unchanged; please review the proposed description.';
    let recognitions = 0;
    const recognizer: MenuRecognizer = async (_config, images) => {
      assert.equal(++recognitions, 1);
      assert.deepEqual(images, [{ mime_type: 'image/png', bytes: photo.bytes }]);
      throw new ApiError(503, 'AI_TIMEOUT');
    };
    const fake = await run([exchange([profile, recognize]), exchange([tool('finish', { reply: summary })])], (messages, index) => {
      if (index === 1) {
        const result = modelToolResult(messages, recognize);
        assert.equal(result.status, 'failed');
        assert.deepEqual(profileChanges(modelToolResult(messages, profile)), { description: '截图中可单独确认的描述' });
      }
    }, pool, recognizer);
    const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
    assert.deepEqual(menu.draft, draft); assert.equal(menu.jobs.length, 1);
    assert.equal(menu.jobs[0]!.status, 'failed'); assert.equal(menu.jobs[0]!.error_code, 'AI_TIMEOUT');
    assert.equal(menu.jobs[0]!.result_revision, null);
    const turn = await storedTurn(tid);
    assert.equal(turn.status, 'waiting_confirmation'); assert.equal(turn.reply, summary);
    assert.equal((await business(f)).description, before.description);
    const receipt = await requireReceipt(tid, 'update_restaurant_info');
    assert.equal((await confirm(f, tid, receipt.id)).statusCode, 202);
    assert.equal((await business(f)).description, '截图中可单独确认的描述');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, draft);
    assert.equal(await bounded(runConversationBatch(pool, config, fake.client, recognizer)), 0);
    assert.equal(await bounded(runMenuJobs(pool, config, recognizer)), 0);
    assert.equal(recognitions, 1); assert.equal(fake.count(), 2); assert.equal(network.mock.callCount(), 0);
  });
  await t.test('新式同轮菜单任务取消后，独立 worker 也不发送或重试', async () => {
    const f = await fixture(), photo = await createPhoto(f);
    const tid = await enqueue(f, '请读取菜单', { asset_ids: [photo.id], image_consent: true });
    const running = (await owner.query<ConversationTurnRecord>(`UPDATE conversation_turns SET status='running',lease_token=$2,
      lease_expires_at=clock_timestamp()+interval '3 minutes' WHERE id=$1 RETURNING *`, [tid, randomUUID()])).rows[0]!;
    const { result } = await runConversationAction(pool, config, running, 1, 'recognize_menu', { asset_ids: [photo.id] }, true);
    assert.equal(result.await_menu_result, true);
    assert.equal(typeof result.job_id, 'string');
    await cancel(f, tid);
    let sends = 0;
    const recognizer: MenuRecognizer = async () => { sends++; throw new Error('Cancelled recognition must not run'); };
    assert.equal(await bounded(runMenuJobs(pool, config, recognizer)), 1);
    assert.equal(await bounded(runMenuJobs(pool, config, recognizer)), 0);
    assert.equal(sends, 0);
    assert.equal((await storedMenuJob(result.job_id as string)).error_code, 'JOB_INTERRUPTED');
    assert.equal((await owner.query('SELECT id FROM ai_model_calls WHERE menu_job_id=$1', [result.job_id])).rowCount, 0);
  });
  await t.test('混合轮次错把非菜单识别为空时不会清掉已保存菜单', async () => {
    const f = await fixture(), photo = await createPhoto(f), prior = await editMenu(f);
    const tid = await enqueue(f, '请读取图片', { asset_ids: [photo.id], image_consent: true });
    const recognition = tool('recognize_menu', { asset_ids: [photo.id] });
    await run([exchange([recognition]), finish()], (messages, index) => {
      if (index === 1) assert.equal(modelToolResult(messages, recognition).code, 'MENU_EMPTY');
    }, pool, async () => ({ data: { categories: [], warnings: ['No menu in this screenshot.'] }, model: 'deepseek-flash', usage }));
    const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
    assert.deepEqual(menu.draft, prior); assert.equal(menu.jobs[0]?.error_code, 'MENU_EMPTY');
    assert.equal((await storedTurn(tid)).status, 'succeeded');
  });
  await t.test('截图只修改看见的星期，明确休息日截断跨夜，确认时不能写入未审核的时间', async () => {
    const f = await fixture(), rid = f.rid, screenshot = await createPhoto(f);
    const detail = await request('GET', `/restaurants/${rid}`, f.actor);
    const zone = await request('PATCH', `/restaurants/${rid}`, f.actor, { timezone: 'Europe/London' }, { 'if-match': detail.headers.etag as string });
    assert.equal(zone.statusCode, 200);
    const late = { ...interval, opens_at_local: '20:00', closes_at_local: '02:00', closes_day_offset: 1 };
    const sunday = { ...interval, weekday: 7 };
    const saved = await request('PUT', `/restaurants/${rid}/opening-hours`, f.actor,
      { intervals: [late, { ...interval, weekday: 2 }, sunday] }, { 'if-match': zone.headers.etag as string });
    assert.equal(saved.statusCode, 200);
    const tid = await enqueue(f, '截图中的周二休息，周三开门；其他日期没显示。', { asset_ids: [screenshot.id], image_consent: true });
    const wed = { ...interval, weekday: 3 };
    await run([exchange([tool('update_restaurant_info', { opening_hours: [wed], closed_weekdays: [2] })]), finish()]);
    const receipt = await requireReceipt(tid, 'update_restaurant_info');
    const result = receipt.result as Record<string, unknown>;
    const expected = [{ ...late, closes_at_local: '00:00' }, { ...wed, accepts_requests: false }, sunday];
    assert.deepEqual(profileChanges(result), { opening_hours: expected });
    await owner.query('UPDATE conversation_actions SET result=$2 WHERE id=$1', [receipt.id, JSON.stringify({ ...result, changes: [] })]);
    assert.equal((await confirm(f, tid, receipt.id)).statusCode, 409);
    assert.deepEqual((await request('GET', `/restaurants/${rid}/opening-hours`, f.actor)).json().intervals, saved.json().intervals);
    await owner.query('UPDATE conversation_actions SET result=$2 WHERE id=$1', [receipt.id, JSON.stringify(result)]);
    assert.equal((await confirm(f, tid, receipt.id)).statusCode, 202);
    assert.deepEqual((await request('GET', `/restaurants/${rid}/opening-hours`, f.actor)).json().intervals, expected);
  });
  await t.test('独立菜单 worker 执行真实工具入队任务并永久保留素材引用', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '识别这张菜单', { asset_ids: [asset.id], image_consent: true });
    const { receipt, job } = await enqueueMenuFixture(tid, [asset.id]);
    const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
    assert.equal(menu.jobs.length, 1); assert.equal(menu.jobs[0]!.id, job.id); assert.equal(menu.jobs[0]!.status, 'queued');
    assert.equal(job.restaurant_id, f.rid); assert.equal(job.requesting_user_id, f.actor.userId); assert.equal(job.expected_revision, 0);
    assert.deepEqual(job.input.asset_ids, [asset.id]); assert.equal(job.sources[0]!.checksum, asset.checksum);
    assert.deepEqual(job.input.conversation_source, { turn_id: tid, action_id: receipt.id });
    assert.equal(job.sources[0]!.source_kind, 'menu_source');
    assert.equal(await bounded(runMenuJobs(pool, config, fakeMenuRecognizer)), 1);
    assert.equal((await storedMenuJob(job.id)).status, 'succeeded');
    assert.equal((await owner.query("SELECT id FROM asset_references WHERE resource_id=$1 AND asset_id=$2 AND purpose='menu_job'", [job.id, asset.id])).rowCount, 1);
    assert.deepEqual(await calls(tid), []);
  });
  await t.test('直接上传 restaurant_photo PNG 可识别成非空未确认草稿，素材角色和服务端来历冻结', async () => {
    const f = await fixture(), photo = await createPhoto(f), before = (await owner.query('SELECT * FROM assets WHERE id=$1', [photo.id])).rows[0];
    const tid = await enqueue(f, '识别这张菜单照片', { asset_ids: [photo.id], image_consent: true, public_assets_confirmed: true });
    const { receipt, job } = await enqueueMenuFixture(tid, [photo.id]);
    assert.equal(job.requesting_user_id, f.actor.userId);
    assert.deepEqual(job.input.conversation_source, { turn_id: tid, action_id: receipt.id });
    const internalRequest = { asset_ids: [photo.id], consent_to_ai_processing: true as const, expected_revision: 0,
      conversation_source: { turn_id: tid, action_id: receipt.id } };
    assert.equal(job.request_fingerprint, menuFingerprint(f.rid, internalRequest));
    assert.notEqual(job.request_fingerprint, menuFingerprint(f.rid, { asset_ids: [photo.id], consent_to_ai_processing: true, expected_revision: 0 }));
    assert.deepEqual(job.sources, [{ id: photo.id, source_kind: 'restaurant_photo', mime_type: 'image/png', checksum: before.checksum,
      size_bytes: before.size_bytes, storage_key: before.storage_key, storage_backend: before.storage_backend }]);
    let count = 0;
    const client: MenuRecognizer = async (_config, images, beforeSend) => {
      assert.equal(++count, 1); assert.equal(images.length, 1); assert.equal(images[0]!.mime_type, 'image/png');
      assert.deepEqual(images[0]!.bytes, photo.bytes); assert.ok(beforeSend); await beforeSend();
      return fakeMenuRecognizer(_config, images);
    };
    assert.equal(await bounded(runMenuJobs(pool, config, client)), 1); assert.equal(count, 1);
    assert.equal((await storedMenuJob(job.id)).status, 'succeeded');
    const menu = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json() as MenuState;
    assert.equal(menu.draft!.status, 'draft'); assert.equal(menu.draft!.confirmed_at, null);
    assert.ok(menu.draft!.data.categories.reduce((n, category) => n + category.items.length, 0) > 0);
    assert.deepEqual(menu.draft!.source_asset_ids, [photo.id]);
    assert.deepEqual((await owner.query('SELECT * FROM assets WHERE id=$1', [photo.id])).rows[0], before);
    assert.equal((await owner.query("SELECT id FROM asset_references WHERE purpose='menu_job' AND resource_id=$1", [job.id])).rowCount, 1);
    assert.throws(() => validateConversationTool('recognize_menu', { asset_ids: [photo.id], conversation_source: job.input.conversation_source }),
      { code: 'TOOL_ARGUMENTS_INVALID' });
  });
  for (const turnStatus of ['running', 'cancelled'] as const) {
    await t.test(`已提交 recognize_menu 收据不要求 turn 保持活动，${turnStatus} 仍执行原 queued 任务`, async () => {
      const f = await fixture(), photo = await createPhoto(f);
      const tid = await enqueue(f, '识别照片', { asset_ids: [photo.id], image_consent: true });
      const { job } = await enqueueMenuFixture(tid, [photo.id], turnStatus);
      assert.equal((await storedTurn(tid)).status, turnStatus);
      assert.equal(await bounded(runMenuJobs(pool, config, fakeMenuRecognizer)), 1);
      assert.equal((await storedMenuJob(job.id)).status, 'succeeded');
      if (turnStatus === 'running') await cancel(f, tid);
    });
  }
  await t.test('发送 hook 前聊天来源变化立即停止，零计费且不重发', async () => {
    const f = await fixture(), photo = await createPhoto(f);
    const tid = await enqueue(f, '识别照片', { asset_ids: [photo.id], image_consent: true });
    const { job: { id: jid } } = await enqueueMenuFixture(tid, [photo.id]);
    let entered = 0, paid = 0;
    const changed: MenuRecognizer = async (_config, images, beforeSend) => {
      entered++; assert.deepEqual(images[0]!.bytes, photo.bytes);
      await owner.query('UPDATE assets SET checksum=$2 WHERE id=$1', [photo.id, '0'.repeat(64)]);
      assert.ok(beforeSend); await beforeSend(); paid++;
      return fakeMenuRecognizer(_config, images);
    };
    assert.equal(await bounded(runMenuJobs(pool, config, changed)), 1); assert.equal(entered, 1); assert.equal(paid, 0);
    assert.equal((await storedMenuJob(jid)).error_code, 'MENU_SOURCE_UNAVAILABLE');
    assert.equal((await owner.query('SELECT id FROM ai_model_calls WHERE menu_job_id=$1', [jid])).rowCount, 0);
    assert.equal((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft.revision, 0);
    assert.equal(await bounded(runMenuJobs(pool, config, changed)), 0); assert.equal(entered, 1);
  });
  await t.test('聊天来源锁拒绝伪造或非执行中收据，失败前不写业务记录', async () => {
    const f = await fixture(), photo = await createPhoto(f), tid = await enqueue(f, '仅读取资料', { asset_ids: [photo.id], image_consent: true });
    await run([finish()]);
    const action = (await actions(tid))[0]!, before = await business(f), db = await pool.connect();
    try {
      for (const origin of [{ turn_id: id('ctn'), action_id: id('cac') }, { turn_id: tid, action_id: id('cac') },
        { turn_id: tid, action_id: action.id }]) {
        await assert.rejects(lockConversationMenuSources(db, f.rid, f.actor.userId, [photo.id], origin), { code: 'ASSET_NOT_AUTHORIZED' });
      }
      await assert.rejects(lockConversationMenuSources(db, f.rid, id('usr'), [photo.id], { turn_id: tid, action_id: action.id }),
        { code: 'ASSET_NOT_AUTHORIZED' });
    } finally { db.release(); }
    assert.deepEqual(await business(f), before);
    assert.equal((await owner.query('SELECT id FROM menu_drafts WHERE restaurant_id=$1', [f.rid])).rowCount, 0);
    assert.equal((await owner.query("SELECT id FROM asset_references WHERE restaurant_id=$1 AND purpose='menu_job'", [f.rid])).rowCount, 0);
  });
  for (const mode of ['absent_origin', 'null_origin', 'bad_id', 'extra_origin_field', 'missing_turn', 'wrong_turn', 'missing_action',
    'wrong_user', 'pending_action', 'failed_action', 'wrong_tool', 'wrong_job_result', 'consent_revoked', 'unselected_asset',
    'missing_kind', 'wrong_kind', 'stale_checksum', 'stale_role', 'unsafe', 'rights_revoked', 'not_ready', 'missing_ref'] as const) {
    await t.test(`菜单 worker 在像素读取和 provider 前拒绝 ${mode}`, async () => {
      const f = await fixture(), photo = await createPhoto(f);
      const tid = await enqueue(f, '识别本轮图片', { asset_ids: [photo.id], image_consent: true, public_assets_confirmed: true });
      const { receipt, job: original } = await enqueueMenuFixture(tid, [photo.id]);
      const jid = original.id;
      const frozen = (await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft;
      let otherTurn = id('ctn'), wrongUser = f.actor.userId;
      if (mode === 'wrong_turn') { otherTurn = await enqueue(f, '其他轮次'); await run([finish()]); }
      if (mode === 'wrong_user') wrongUser = (await actor()).userId;
      if (mode === 'pending_action' || mode === 'failed_action') await owner.query('UPDATE conversation_actions SET status=$2 WHERE id=$1',
        [receipt.id, mode === 'pending_action' ? 'pending' : 'failed']);
      if (mode === 'wrong_tool') await owner.query("UPDATE conversation_actions SET tool_name='finish' WHERE id=$1", [receipt.id]);
      if (mode === 'wrong_job_result') await owner.query('UPDATE conversation_actions SET result=$2 WHERE id=$1',
        [receipt.id, JSON.stringify({ job_id: id('mnj') })]);
      if (mode === 'consent_revoked') await owner.query('UPDATE conversation_turns SET image_consent=false WHERE id=$1', [tid]);
      if (mode === 'unselected_asset') await owner.query("UPDATE conversation_turns SET asset_ids='{}' WHERE id=$1", [tid]);
      if (mode === 'stale_checksum') await owner.query('UPDATE assets SET checksum=$2 WHERE id=$1', [photo.id, '0'.repeat(64)]);
      if (mode === 'stale_role') await owner.query("UPDATE assets SET kind='dish_photo' WHERE id=$1", [photo.id]);
      if (mode === 'missing_ref') await owner.query("DELETE FROM asset_references WHERE purpose='menu_job' AND resource_id=$1", [jid]);
      const sourcePool = menuJobSnapshotPool(jid, job => {
        if (mode === 'absent_origin') delete job.input.conversation_source;
        if (mode === 'null_origin') (job.input as unknown as Record<string, unknown>).conversation_source = null;
        if (mode === 'bad_id') job.input.conversation_source!.turn_id = 'invalid';
        if (mode === 'extra_origin_field') Object.assign(job.input.conversation_source!, { authorized: true });
        if (mode === 'missing_turn' || mode === 'wrong_turn') job.input.conversation_source!.turn_id = otherTurn;
        if (mode === 'missing_action') job.input.conversation_source!.action_id = id('cac');
        if (mode === 'wrong_user') job.requesting_user_id = wrongUser;
        if (mode === 'missing_kind') delete job.sources[0]!.source_kind;
        if (mode === 'wrong_kind') job.sources[0]!.source_kind = 'menu_source';
        return job;
      }, asset => {
        if (mode === 'unsafe') asset.safety_status = 'pending';
        if (mode === 'rights_revoked') asset.rights_confirmed_at = null;
        if (mode === 'not_ready') asset.status = 'deleted';
        return asset;
      });
      let storageReads = 0, paid = 0;
      const guardedConfig = new Proxy(config, { get(target, field) {
        if (field === 'storageMode') storageReads++;
        return Reflect.get(target, field);
      } });
      const noPaid: MenuRecognizer = async () => { paid++; return { data: menuData, model: 'deepseek-flash', usage }; };
      assert.equal(await bounded(runMenuJobs(sourcePool, guardedConfig, noPaid)), 1);
      assert.equal(paid, 0); assert.equal(storageReads, 0);
      const failed = await storedMenuJob(jid);
      assert.equal(failed.status, 'failed'); assert.equal(failed.error_code, 'MENU_SOURCE_UNAVAILABLE');
      assert.deepEqual(failed.input, original.input); assert.deepEqual(failed.sources, original.sources);
      assert.equal((await owner.query('SELECT id FROM ai_model_calls WHERE menu_job_id=$1', [jid])).rowCount, 0);
      assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, frozen);
      assert.equal((await owner.query("SELECT id FROM asset_references WHERE purpose='menu_job' AND resource_id=$1", [jid])).rowCount, 0);
      assert.equal(await bounded(runMenuJobs(pool, guardedConfig, noPaid)), 0); assert.equal(paid, 0);
    });
  }
  await t.test('recognize_menu 没有本轮图片许可时拒绝，无菜单任务', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '只看元数据', { asset_ids: [asset.id] });
    await run([exchange([tool('recognize_menu', { asset_ids: [asset.id] }), tool('finish', { reply: 'Consent required.' }, 2)])]);
    await assertFailure(tid, 'recognize_menu', 'CONSENT_REQUIRED'); assert.equal((await business(f)).menu_jobs, 0);
  });
  await t.test('recognize_menu 不能选择未在本轮授权的真实素材', async () => {
    const f = await fixture(), selected = await upload(f), other = await upload(f);
    const tid = await enqueue(f, '只识别第一张图', { asset_ids: [selected.id], image_consent: true });
    await run([exchange([tool('recognize_menu', { asset_ids: [other.id] })]), exchange([tool('finish', { reply: 'Not authorized.' }, 2)])]);
    await assertFailure(tid, 'recognize_menu', 'ASSET_NOT_AUTHORIZED'); assert.equal((await business(f)).menu_jobs, 0);
  });
  await t.test('recognize_menu 绑定初始菜单 revision，人工编辑后不排新任务', async () => {
    const f = await fixture(), asset = await upload(f), tid = await enqueue(f, '识别菜单', { asset_ids: [asset.id], image_consent: true });
    const edited = await editMenu(f);
    await run([exchange([tool('recognize_menu', { asset_ids: [asset.id] })]), exchange([tool('finish', { reply: 'Menu changed.' }, 2)])]);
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
    const frozen = { version_id: base.id, checksum: base.checksum, source_checksum: source.source_checksum,
      html_body: source.html_body, css: source.css };
    let count = 0;
    const output = { html_body: '<main class="derived"><restaurant-name/><restaurant-menu/></main>',
      css: '.derived{padding:2rem}', summary: '增加留白的候选', model: 'fixture-derived-model', usage };
    const client: WebsiteJobClient = {
      chat: async () => { assert.fail('生成任务不得发送聊天请求'); },
      generate: async (_config, brief, snapshot, beforeSend) => {
        assert.equal(++count, 1, '网站生成最多发送一次');
        assert.deepEqual(JSON.parse(brief).base_design, frozen);
        assert.ok(snapshot.menu);
        assert.ok(beforeSend); await beforeSend();
        return structuredClone(output);
      },
    };
    await run([exchange([tool('generate_website', { brief: '保留原布局，仅增加留白', asset_ids: [], base_version_id: base.id })]),
      finish()], undefined, pool, undefined, client);
    const receipt = (await actions(tid)).find(action => action.tool_name === 'generate_website')!;
    assert.equal(receipt.status, 'succeeded');
    const result = receipt.result as { job_id: string; base_version_id: string; pending_job: boolean;
      website_outcome: { status: string; version_id: string } };
    assert.equal(result.base_version_id, base.id); assert.equal(result.pending_job, true);
    assert.equal(result.website_outcome.status, 'succeeded');
    const job = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [result.job_id])).rows[0]!;
    assert.equal(job.status, 'succeeded'); assert.equal(job.input.base_version_id, base.id);
    assert.deepEqual(job.input.base_source, frozen);
    assert.deepEqual(JSON.parse(job.input.brief!).base_design, frozen);
    assert.equal(await validateWebsiteGenerationBase(pool, job), base.id);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM website_jobs WHERE status IN ('queued','running')")).rows[0].n, 0);
    const finished = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [job.id])).rows[0]!;
    assert.equal(finished.status, 'succeeded'); assert.equal(finished.result_version_id, result.website_outcome.version_id);
    assert.deepEqual(finished.input, job.input);
    const version = (await owner.query<WebsiteVersion>('SELECT * FROM website_versions WHERE id=$1', [finished.result_version_id])).rows[0]!;
    assert.notEqual(version.id, base.id); assert.equal(version.version_number, 2);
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
    assert.equal((await calls(tid)).length, 2); assert.equal((await storedTurn(tid)).status, 'succeeded');
    assert.equal(count, 1);
  });
  await t.test('写死事实的旧基版可通过 Agent 修复为可编辑候选，原版本和来源保持不变', async () => {
    const f = await fixture(); await confirmedMenu(f);
    const base = await insertGeneratedWebsiteFixture(owner, f.rid, 1, {
      html_body: `<main class="original"><restaurant-name/><restaurant-menu/><p>${(await owner.query('SELECT name FROM restaurants WHERE id=$1', [f.rid])).rows[0].name}</p></main>`,
      css: '.original{padding:1rem}', summary: '原始合法候选',
    });
    const source = await readWebsiteSource(owner, f.rid, base.id); assert.ok(source);
    assert.equal(source.origin, 'generation'); assert.equal(source.base_version_id, null);
    assert.equal(await websiteSourceStatus(pool, base), 'incompatible');
    assert.equal(await websiteSourceStatus(pool, base, { purpose: 'generation' }), 'available');
    const original = (await owner.query('SELECT * FROM website_versions WHERE id=$1', [base.id])).rows[0];
    const originalSource = (await owner.query('SELECT * FROM website_version_sources WHERE version_id=$1', [base.id])).rows[0];
    const tid = await enqueue(f, '保留原候选布局，仅增加留白', { public_assets_confirmed: true });
    const frozen = { version_id: base.id, checksum: base.checksum, source_checksum: source.source_checksum,
      html_body: source.html_body, css: source.css };
    let count = 0;
    const output = { html_body: '<main class="derived"><restaurant-name/><restaurant-menu/></main>',
      css: '.derived{padding:2rem}', summary: '增加留白的候选', model: 'fixture-derived-model', usage };
    const client: WebsiteJobClient = {
      chat: async () => { assert.fail('生成任务不得发送聊天请求'); },
      generate: async (_config, brief, snapshot, beforeSend) => {
        assert.equal(++count, 1, '网站生成最多发送一次');
        assert.deepEqual(JSON.parse(brief).base_design, frozen);
        assert.ok(snapshot.menu);
        assert.ok(beforeSend); await beforeSend();
        return structuredClone(output);
      },
    };
    await run([exchange([tool('generate_website', { brief: '保留原布局，仅增加留白', asset_ids: [], base_version_id: base.id })]),
      finish()], undefined, pool, undefined, client);
    const receipt = (await actions(tid)).find(action => action.tool_name === 'generate_website')!;
    assert.equal(receipt.status, 'succeeded');
    const result = receipt.result as { job_id: string; base_version_id: string; pending_job: boolean;
      website_outcome: { status: string; version_id: string } };
    assert.equal(result.base_version_id, base.id); assert.equal(result.pending_job, true);
    assert.equal(result.website_outcome.status, 'succeeded');
    const job = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [result.job_id])).rows[0]!;
    assert.equal(job.status, 'succeeded'); assert.equal(job.input.base_version_id, base.id);
    assert.deepEqual(job.input.base_source, frozen);
    assert.deepEqual(JSON.parse(job.input.brief!).base_design, frozen);
    assert.equal(await validateWebsiteGenerationBase(pool, job), base.id);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM website_jobs WHERE status IN ('queued','running')")).rows[0].n, 0);
    const finished = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [job.id])).rows[0]!;
    assert.equal(finished.status, 'succeeded'); assert.equal(finished.result_version_id, result.website_outcome.version_id);
    assert.deepEqual(finished.input, job.input);
    const version = (await owner.query<WebsiteVersion>('SELECT * FROM website_versions WHERE id=$1', [finished.result_version_id])).rows[0]!;
    assert.notEqual(version.id, base.id); assert.equal(version.version_number, 2);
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
    assert.equal((await calls(tid)).length, 2); assert.equal((await storedTurn(tid)).status, 'succeeded');
    assert.equal(count, 1);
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
  await t.test('原文无图片词但 use_uploaded_images 为 true：保存真实 job、菜单快照和素材引用，绝不发布', async () => {
    const f = await fixture(), menu = await confirmedMenu(f), asset = await upload(f, 'restaurant_photo');
    const tid = await enqueue(f, '按现有资料生成一个简洁首页', { public_assets_confirmed: true });
    assert.deepEqual((await storedTurn(tid)).asset_ids, []);
    await run([exchange([tool('generate_website', { brief: '简洁明亮的餐厅网站', asset_ids: [asset.id], use_uploaded_images: true })]), finish()],
      undefined, pool, undefined, fixtureWebsiteClient);
    const receipt = (await actions(tid))[0]!, result = receipt.result as { job_id: string; pending_job: boolean;
      website_outcome: { status: string; version_id: string } };
    assert.equal(receipt.status, 'succeeded'); assert.equal(result.pending_job, true);
    assert.equal(result.website_outcome.status, 'succeeded');
    const job = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [result.job_id])).rows[0]!;
    assert.equal(job.status, 'succeeded'); assert.equal(job.kind, 'generate'); assert.equal(job.restaurant_id, f.rid);
    assert.equal(job.requesting_user_id, f.actor.userId); assert.deepEqual(job.input.asset_ids, [asset.id]);
    assert.equal(job.input.public_assets_confirmed, true);
    assert.equal((job.input as WebsiteJob['input'] & { expected_menu_revision: number }).expected_menu_revision, menu.revision);
    assert.equal(job.input.expected_restaurant_revision, (await storedTurn(tid)).input_snapshot.restaurant_revision);
    assert.deepEqual(job.snapshot.menu, { revision: menu.revision, data: menu.data });
    assert.equal(job.snapshot.assets[0]!.checksum, asset.checksum); assert.equal(job.snapshot.restaurant.id, f.rid);
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM asset_references WHERE resource_id=$1 AND purpose='website_job' AND asset_id=$2", [job.id, asset.id])).rows[0].n, 1);
    assert.deepEqual((await owner.query('SELECT revision,published_version_id FROM website_publications WHERE restaurant_id=$1', [f.rid])).rows, [{ revision: 0, published_version_id: null }]);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 1);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, 2);
  });
  for (const imageFlag of ['false', 'omitted'] as const) {
    await t.test(`选择图片 ID 但 use_uploaded_images ${imageFlag === 'false' ? '为 false' : '缺省'} 时，原文要求使用照片也拒绝建站`, async () => {
      const f = await fixture(); await confirmedMenu(f);
      const photo = await upload(f, 'restaurant_photo');
      const tid = await enqueue(f, '使用这张照片生成网页', { asset_ids: [photo.id], image_consent: true, public_assets_confirmed: true });
      const args = { brief: '简洁明亮的餐厅网站', asset_ids: [photo.id], ...(imageFlag === 'false' ? { use_uploaded_images: false } : {}) };
      await run([exchange([tool('generate_website', args), tool('finish', { reply: 'Photos were not used.' }, 2)])],
        undefined, pool, undefined, fixtureWebsiteClient);
      await assertFailure(tid, 'generate_website', 'TOOL_ARGUMENTS_INVALID');
      assert.equal((await business(f)).website_jobs, 0);
      assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
      assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await calls(tid)).length, 1);
    });
  }
  await t.test('建站真实失败后等待终态再总结，不创建候选也不自动发布', async () => {
    const f = await fixture(); await confirmedMenu(f);
    const tid = await enqueue(f, '生成网站', { public_assets_confirmed: true });
    const failedClient: WebsiteJobClient = {
      chat: async () => { throw new Error('测试禁止发送聊天调用'); },
      generate: async () => { throw new ApiError(503, 'AI_TIMEOUT'); },
    };
    const summary = 'Website generation failed. No new candidate was saved and nothing was published.';
    const fake = await run([exchange([tool('generate_website', { brief: '简洁候选', asset_ids: [] })]),
      exchange([tool('finish', { reply: summary }, 2)])], (messages, index) => {
      if (index === 1) {
        const outcome = JSON.parse(messages.find(message => message.role === 'user' && typeof message.content === 'string' &&
          message.content.includes('website_outcome'))!.content as string).website_outcome;
        assert.equal(outcome.status, 'failed'); assert.equal(outcome.code, 'AI_TIMEOUT');
      }
    }, pool, undefined, failedClient);
    const receipt = (await actions(tid)).find(action => action.tool_name === 'generate_website')!;
    const result = receipt.result as { job_id: string; website_outcome: { status: string; code: string; job_id: string; version_saved: boolean } };
    assert.equal(result.website_outcome.status, 'failed'); assert.equal(result.website_outcome.code, 'AI_TIMEOUT');
    assert.equal(result.website_outcome.job_id, result.job_id); assert.equal(result.website_outcome.version_saved, false);
    assert.equal((await owner.query("SELECT status FROM website_jobs WHERE id=$1", [result.job_id])).rows[0].status, 'failed');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
    assert.deepEqual((await owner.query('SELECT revision,published_version_id FROM website_publications WHERE restaurant_id=$1', [f.rid])).rows,
      [{ revision: 0, published_version_id: null }]);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await storedTurn(tid)).reply, summary);
    assert.equal(fake.count(), 2); assert.equal((await calls(tid)).length, 2);
  });
  await t.test('同轮建站多次进度累计超过三分钟仍续租父轮次，保存不可变候选后 finish', async () => {
    const f = await fixture(); await confirmedMenu(f);
    const tid = await enqueue(f, '生成网站', { public_assets_confirmed: true });
    const draft = { html_body: '<main><restaurant-name/><restaurant-description/><restaurant-address/><restaurant-contact/><restaurant-hours/><restaurant-menu/><restaurant-reservation/></main>',
      css: 'main{padding:2rem}', summary: '持续推进的候选' };
    const plan = (status: string) => ({ items: [{ id: 'layout', title: '生成并校验候选', status }] });
    const rounds = [
      [tool('read_context', {}), tool('update_plan', plan('pending'), 2)],
      [tool('write_draft', draft, 3), tool('validate_draft', {}, 4)],
      [tool('update_plan', plan('completed'), 5)],
      [tool('finish', {}, 6)],
    ];
    const observed: WebsiteAgentObservation[] = [], callElapsed: number[] = [];
    let count = 0, elapsed = 0, initial: WebsiteJob | undefined;
    const client: WebsiteJobClient = { ...noWebsiteClient,
      react: async (value, brief, snapshot, observe) => {
        const receipt = await requireReceipt(tid, 'generate_website');
        const { job_id: jid } = receipt.result as { job_id: string };
        initial = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [jid])).rows[0]!;
        assert.equal(initial.status, 'running'); assert.deepEqual(initial.snapshot, snapshot);
        const runner = (await storedTurn(tid)).lease_token; assert.ok(runner);
        return runWebsiteAgent(value, brief, snapshot, async observation => {
          assert.equal(observation.event.status, 'ok');
          const call = observation.event.model_call;
          if (call?.status === 'completed') { elapsed += 60000; callElapsed.push(60000); }
          const synthetic = structuredClone(observation);
          synthetic.progress.elapsed_ms = elapsed;
          if (synthetic.event.model_call) synthetic.event.model_call.elapsed_ms = call?.status === 'completed' ? 60000 : 0;
          // 只缩短本夹具仍有效的父租约，不改时钟或等待真实模型耗时。
          const shortened = await owner.query(`UPDATE conversation_turns SET lease_expires_at=clock_timestamp()+interval '30 seconds'
            WHERE id=$1 AND restaurant_id=$2 AND requesting_user_id=$3 AND status='running' AND lease_token=$4
            AND lease_expires_at>clock_timestamp() RETURNING lease_expires_at>clock_timestamp() AS lease_valid`,
          [tid, f.rid, f.actor.userId, runner]);
          assert.equal(shortened.rowCount, 1); assert.equal(shortened.rows[0].lease_valid, true);
          await observe(synthetic);
          const parent = (await owner.query(`SELECT status,lease_token,
            lease_expires_at>clock_timestamp()+interval '2 minutes' AS renewed FROM conversation_turns WHERE id=$1`, [tid])).rows[0];
          assert.deepEqual(parent, { status: 'running', lease_token: runner, renewed: true });
          const stored = (await owner.query('SELECT progress,trace FROM website_jobs WHERE id=$1', [jid])).rows[0];
          assert.deepEqual(stored.progress, synthetic.progress.phase === 'ready' ? { ...synthetic.progress, phase: 'checking' } : synthetic.progress); assert.deepEqual(stored.trace.at(-1), synthetic.event);
          observed.push(synthetic);
        }, async (_config, _messages, _tools, options) => {
          assert.ok(count < rounds.length, '假网站客户端禁止额外调用');
          assert.equal(options?.timeoutMs, 75000);
          return { ...exchange(rounds[count++]!), usage };
        });
      },
    };
    const summary = 'The candidate was saved. Nothing was published.';
    await run([exchange([tool('generate_website', { brief: '简洁候选', asset_ids: [] })]),
      exchange([tool('finish', { reply: summary }, 2)])], (messages, index) => {
      if (index === 1) {
        const outcome = JSON.parse(messages.find(message => message.role === 'user' && typeof message.content === 'string' &&
          message.content.includes('website_outcome'))!.content as string).website_outcome;
        assert.equal(outcome.status, 'succeeded'); assert.equal(outcome.version_saved, true);
      }
    }, pool, undefined, client);
    assert.equal(count, 4); assert.deepEqual(callElapsed, [60000, 60000, 60000, 60000]);
    assert.ok(callElapsed.every(ms => ms <= 75000)); assert.ok(elapsed > 180000);
    assert.deepEqual(observed.filter(obs => obs.event.action === 'model_call_completed').map(obs => obs.progress.elapsed_ms),
      [60000, 120000, 180000, 240000]);
    assert.ok(observed.some(obs => obs.event.action === 'model_call_started' && obs.progress.elapsed_ms === 180000));
    assert.equal(observed.at(-1)!.event.action, 'finish'); assert.ok(initial);
    const job = (await owner.query<WebsiteJob>('SELECT * FROM website_jobs WHERE id=$1', [initial.id])).rows[0]!;
    assert.equal(job.status, 'succeeded'); assert.deepEqual(job.input, initial.input); assert.deepEqual(job.snapshot, initial.snapshot);
    assert.equal(job.progress?.phase, 'ready'); assert.equal(job.progress?.elapsed_ms, 240000);
    assert.deepEqual((await owner.query('SELECT elapsed_ms::int AS elapsed_ms FROM website_model_calls WHERE job_id=$1 ORDER BY call_index', [job.id])).rows,
      callElapsed.map(elapsed_ms => ({ elapsed_ms })));
    const version = (await owner.query<WebsiteVersion>('SELECT * FROM website_versions WHERE id=$1', [job.result_version_id])).rows[0]!;
    assert.equal(createHash('sha256').update(version.html).digest('hex'), version.checksum);
    const source = await readWebsiteSource(owner, f.rid, version.id); assert.ok(source);
    assert.equal(source.origin, 'generation'); assert.equal(source.source_job_id, job.id);
    assert.equal(source.source_checksum, websiteSourceChecksum(draft)); assert.equal(await websiteSourceStatus(pool, version), 'available');
    await assert.rejects(owner.query("UPDATE website_versions SET snapshot='{}' WHERE id=$1", [version.id]), { code: '23514' });
    assert.deepEqual((await owner.query('SELECT * FROM website_versions WHERE id=$1', [version.id])).rows[0], version);
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 1);
    assert.deepEqual((await owner.query('SELECT revision,published_version_id FROM website_publications WHERE restaurant_id=$1', [f.rid])).rows,
      [{ revision: 0, published_version_id: null }]);
    assert.deepEqual((await actions(tid)).map(action => [action.tool_name, action.status]), [['generate_website', 'succeeded'], ['finish', 'succeeded']]);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await storedTurn(tid)).reply, summary);
    assert.equal((await calls(tid)).length, 2);
  });
  await t.test('新式同轮建站任务取消后，独立 worker 也不发送或生成候选', async () => {
    const f = await fixture(); await confirmedMenu(f);
    const tid = await enqueue(f, '生成网站', { public_assets_confirmed: true });
    const running = (await owner.query<ConversationTurnRecord>(`UPDATE conversation_turns SET status='running',lease_token=$2,
      lease_expires_at=clock_timestamp()+interval '3 minutes' WHERE id=$1 RETURNING *`, [tid, randomUUID()])).rows[0]!;
    const { result } = await runConversationAction(pool, config, running, 1, 'generate_website',
      { brief: '简洁候选', asset_ids: [] }, true);
    assert.equal(result.await_website_result, true);
    assert.equal(typeof result.job_id, 'string');
    await cancel(f, tid);
    let sends = 0;
    const client: WebsiteJobClient = {
      chat: async () => { sends++; throw new Error('Cancelled website job must not send'); },
      generate: async () => { sends++; throw new Error('Cancelled website job must not send'); },
    };
    assert.equal(await bounded(runWebsiteJobs(pool, config, client)), 1);
    assert.equal(await bounded(runWebsiteJobs(pool, config, client)), 0);
    assert.equal(sends, 0);
    assert.equal((await owner.query('SELECT status FROM website_jobs WHERE id=$1', [result.job_id])).rows[0].status, 'failed');
    assert.equal((await owner.query('SELECT count(*)::int AS n FROM website_versions WHERE restaurant_id=$1', [f.rid])).rows[0].n, 0);
  });
  await t.test('图片处理许可不能替代公开许可，generate_website 无公开许可不得入队', async () => {
    const f = await fixture(), asset = await upload(f, 'restaurant_photo');
    const tid = await enqueue(f, '用这张照片生成网站', { asset_ids: [asset.id], image_consent: true });
    await run([exchange([tool('generate_website', { brief: '使用这张照片', asset_ids: [asset.id], use_uploaded_images: true }), tool('finish', { reply: 'Public consent required.' }, 2)])]);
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
    const tid = await enqueue(f, '用这张照片生成网站', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '使用这张照片', asset_ids: [asset.id], use_uploaded_images: true }), tool('finish', { reply: 'Not authorized.' }, 2)])]);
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
    await enqueueMenuFixture(tid, [asset.id]);
    const otherRestaurant = { ...f, rid: anotherRid };
    const websiteTid = await enqueue(otherRestaurant, '生成不含照片的候选', { public_assets_confirmed: true });
    await run([exchange([tool('generate_website', { brief: '简洁候选网站', asset_ids: [] })]), finish()],
      undefined, pool, undefined, fixtureWebsiteClient);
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
    assert.deepEqual(before.usage, { calls: 2, known_calls: 2, unknown_calls: 0, total_tokens: 240 });
    assert.deepEqual(await calls(tid), []);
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
  await t.test('事件游标跨十进制位数仍按 bigint 排序，超出 JS 安全整数也不丢精度', async () => {
    const f = await fixture(), foreign = await fixture();
    const tid = await enqueue(f), otherTid = await enqueue(foreign);
    const expected = ['9999999999999998', '9999999999999999', '10000000000000000'];
    for (const sequence of [expected[2]!, expected[0]!, expected[1]!]) {
      await owner.query(`INSERT INTO conversation_events(id,turn_id,restaurant_id,sequence,event_type,payload)
        OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,$4::bigint,'tool_started','{}'::jsonb)`, [id('cev'), tid, f.rid, sequence]);
    }
    await owner.query(`INSERT INTO conversation_events(id,turn_id,restaurant_id,sequence,event_type,payload)
      OVERRIDING SYSTEM VALUE VALUES ($1,$2,$3,$4::bigint,'tool_started','{}'::jsonb)`, [id('cev'), otherTid, foreign.rid, '10000000000000001']);
    const first = await state(f, '9999999999999997');
    assert.deepEqual(first.events.map(event => event.sequence), expected);
    assert.equal(first.next_cursor, expected[2]);
    assert.ok(first.events.every(event => event.turn_id === tid));
    const next = await state(f, expected[0]);
    assert.deepEqual(next.events.map(event => event.sequence), expected.slice(1));
    assert.equal(next.next_cursor, expected[2]);
    assert.deepEqual((await state(f, expected[2])).events, []);
    await cancel(f, tid); await cancel(foreign, otherTid);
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
  await t.test('截图未提取到营业日期时 opening_hours 空数组不静默清空真实时段', async () => {
    const f = await fixture(), detail = await request('GET', `/restaurants/${f.rid}`, f.actor);
    const timezone = await request('PATCH', `/restaurants/${f.rid}`, f.actor, { timezone: 'Europe/London' },
      { 'if-match': detail.headers.etag as string });
    assert.equal(timezone.statusCode, 200);
    const hours = await request('PUT', `/restaurants/${f.rid}/opening-hours`, f.actor, { intervals: [interval] },
      { 'if-match': timezone.headers.etag as string });
    assert.equal(hours.statusCode, 200); assert.deepEqual(hours.json().intervals, [interval]);
    const screenshot = await upload(f), before = await business(f);
    const tid = await enqueue(f, 'What can you help me with?', { asset_ids: [screenshot.id], image_consent: true });
    const fake = await run([exchange([tool('update_restaurant_info', { opening_hours: [] })]), finish()]);
    assert.equal((await storedTurn(tid)).status, 'succeeded'); assert.equal((await storedTurn(tid)).reply, 'Done.');
    assert.deepEqual(await business(f), before);
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/opening-hours`, f.actor)).json().intervals, [interval]);
    const receipts = await actions(tid);
    assert.deepEqual(receipts.map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.deepEqual(receipts[0]!.result, { restaurant_revision: before.revision, changed_blocks: [], changed_fields: [] });
    assert.equal(await bounded(runConversationBatch(pool, config, fake.client)), 0); assert.equal(fake.count(), 2);
    assert.equal((await calls(tid)).length, 2);
    assert.deepEqual(await business(f), before);
  });
  await t.test('图片轮次空 categories 和 warnings 的菜单删除候选仍 pending，不静默清空人工菜单', async () => {
    const f = await fixture(), initial = await confirmedMenu(f), screenshot = await upload(f), before = await business(f);
    const empty: MenuData = { categories: [], warnings: [] };
    for (const message of ['What is next?', '清空菜单候选，但仍需我点击确认']) {
      const tid = await enqueue(f, message, { asset_ids: [screenshot.id], image_consent: true });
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
  await t.test('图片轮次非空菜品和空 warnings 即使原文命中仍需审核', async () => {
    const f = await fixture(), initial = await confirmedMenu(f), screenshot = await upload(f), before = await business(f);
    const candidate: MenuData = { categories: [{ name: '新分类', items: [
      { name: '新菜品', description: '清晰描述', price_text: '18', review_note: '请核对' },
    ] }], warnings: [] };
    const tid = await enqueue(f, '新分类 新菜品 清晰描述 18 请核对', { asset_ids: [screenshot.id], image_consent: true });
    await run([exchange([tool('save_menu_draft', { data: candidate })])]);
    assert.equal((await storedTurn(tid)).status, 'waiting_confirmation'); assert.equal((await actions(tid))[0]!.status, 'pending');
    assert.deepEqual((await request('GET', `/restaurants/${f.rid}/menu`, f.actor)).json().draft, initial);
    assert.deepEqual(await business(f), before); await cancel(f, tid);
  });
  await t.test('待确认轮次未知用量不重发模型，确认及确认重放只使用真实持久动作', async () => {
    const f = await fixture(), screenshot = await upload(f), before = await business(f);
    const tid = await enqueue(f, 'Please suggest an update.', { asset_ids: [screenshot.id], image_consent: false });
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
    const f = await fixture(), p = await pending(f), before = p.before;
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
    const f = await fixture(), p = await pending(f), before = p.before;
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

test('真实 PostgreSQL 回复预览与 SSE：阶段、终态、权限和列约束', { concurrency: false }, async t => {
  await t.test('await 回调后预览已入库但没有最终回复或业务；SSE 按顺序观察预览更新和唯一最终事件', async () => {
    const f = await fixture(), before = await business(f), name = '预览测试最终名称';
    const tid = await enqueue(f, `请把名称改为${name}`), first = 'I am checking the profile.', next = 'The profile update is ready.';
    const finalReply = 'Profile updated.', hiddenContent = 'FAKE_MODEL_CONTENT_DO_NOT_STREAM', hiddenReasoning = 'FAKE_REASONING_DO_NOT_STREAM';
    const output = exchange([tool('update_restaurant_info', { basic: { name } }), tool('finish', { reply: finalReply }, 2)]);
    output.message.content = hiddenContent;
    Object.assign(output.message, { reasoning_content: hiddenReasoning });
    const fake = held(output);
    let emit!: NonNullable<Parameters<ConversationClient>[3]['onReplyPreview']>;
    const client: ConversationClient = async (...args) => {
      assert.ok(args[3].onReplyPreview); emit = args[3].onReplyPreview;
      await emit(first);
      return fake.client(...args);
    };
    const work = runConversationBatch(pool, config, client);
    let stream: ReturnType<typeof request> | undefined, streamed: Awaited<ReturnType<typeof request>> | undefined;
    try {
      await bounded(fake.entered);
      assert.equal(await replyPreview(tid), first); assert.equal((await storedTurn(tid)).status, 'running');
      assert.equal((await storedTurn(tid)).reply, null); assert.deepEqual(await actions(tid), []);
      assert.deepEqual(await business(f), before);
      assert.equal((await calls(tid))[0]!.status, 'started');
      const history = (await state(f)).turns.find(turn => turn.id === tid)!;
      assert.equal(history.reply, null); assert.deepEqual(history.actions, []);
      stream = request('GET', path(f.rid, `/turns/${tid}/stream`), f.actor);
      await pause(300); await emit(next); await pause(300);
      assert.equal(await replyPreview(tid), next); assert.equal((await storedTurn(tid)).reply, null);
      assert.deepEqual(await actions(tid), []); assert.deepEqual(await business(f), before);
    } finally {
      fake.release(); assert.equal(await bounded(work), 1);
      if (stream) streamed = await bounded(stream);
    }
    assert.ok(streamed);
    const events = replyStream(streamed), terminal = events.filter(entry => entry.event === 'terminal');
    assert.deepEqual(events[0]!.data, { turn_id: tid, status: 'running', preview: first, reply: null });
    const updated = events.findIndex(entry => entry.data.preview === next);
    assert.ok(updated > 0 && updated < events.length - 1, '250ms 轮询必须在最终事件之前观察后续预览');
    assert.deepEqual(terminal, [{ event: 'terminal', data: { turn_id: tid, status: 'succeeded', preview: null, reply: finalReply } }]);
    assert.equal(events.at(-1), terminal[0]); assert.equal(events.filter(entry => entry.data.reply === finalReply).length, 1);
    for (const secret of [hiddenContent, hiddenReasoning, name]) assert.ok(!streamed.body.includes(secret));
    assert.equal(fake.count(), 1); assert.equal(await replyPreview(tid), null);
    assert.equal((await storedTurn(tid)).reply, finalReply); assert.equal((await business(f)).name, name);
    assert.deepEqual((await actions(tid)).map(row => [row.tool_name, row.status]), [['update_restaurant_info', 'succeeded'], ['finish', 'succeeded']]);
    assert.equal((await calls(tid))[0]!.usage_status, 'known');
  });
  await t.test('取消清空已暂存预览，后续回调不复活预览；迟到 known usage 保留且不执行动作', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f, '名称改为取消后不能落库');
    const preview = 'An update is being prepared.', late = 'LATE_PREVIEW_DO_NOT_STREAM', lateReply = 'LATE_FINAL_DO_NOT_STREAM';
    const fake = held(exchange([tool('update_restaurant_info', { basic: { name: '取消后不能落库' } }), tool('finish', { reply: lateReply }, 2)]));
    let lateEmissions = 0;
    const client: ConversationClient = async (...args) => {
      const emit = args[3].onReplyPreview; assert.ok(emit);
      await emit(preview);
      const result = await fake.client(...args);
      for (const text of [late, null, 'x'.repeat(8001)]) { await emit(text); lateEmissions++; }
      return result;
    };
    const work = runConversationBatch(pool, config, client);
    let stream: ReturnType<typeof request> | undefined, streamed: Awaited<ReturnType<typeof request>> | undefined;
    try {
      await bounded(fake.entered); assert.equal(await replyPreview(tid), preview);
      assert.equal((await storedTurn(tid)).reply, null); assert.deepEqual(await actions(tid), []);
      stream = request('GET', path(f.rid, `/turns/${tid}/stream`), f.actor);
      await pause(300); await cancel(f, tid);
      assert.equal(await replyPreview(tid), null);
      await closeInterruptedConversationCalls(pool);
      assert.equal((await calls(tid))[0]!.usage_status, 'unknown');
    } finally {
      fake.release(); assert.equal(await bounded(work), 1);
      if (stream) streamed = await bounded(stream);
    }
    assert.ok(streamed); const events = replyStream(streamed);
    assert.ok(events.some(entry => entry.event === 'reply' && entry.data.preview === preview));
    assert.deepEqual(events.filter(entry => entry.event === 'terminal'), [
      { event: 'terminal', data: { turn_id: tid, status: 'cancelled', preview: null, reply: null } },
    ]);
    for (const secret of [late, lateReply]) assert.ok(!streamed.body.includes(secret));
    assert.equal(lateEmissions, 3); assert.equal(fake.count(), 1);
    const turn = await storedTurn(tid), recorded = await calls(tid);
    assert.equal(turn.status, 'cancelled'); assert.equal(turn.reply, null); assert.equal(await replyPreview(tid), null);
    assert.deepEqual(await actions(tid), []); assert.deepEqual(await business(f), before);
    assert.equal(recorded.length, 1); assert.equal(recorded[0]!.status, 'completed'); assert.equal(recorded[0]!.usage_status, 'known');
    assert.equal(Number(recorded[0]!.prompt_tokens), usage.prompt_tokens);
    assert.equal(Number(recorded[0]!.completion_tokens), usage.completion_tokens);
    assert.equal(Number(recorded[0]!.total_tokens), usage.total_tokens);
    const history = await state(f);
    assert.deepEqual(history.usage, { calls: 1, known_calls: 1, unknown_calls: 0, total_tokens: 120 });
    assert.deepEqual(history.events.map(event => event.type), ['turn_started', 'turn_cancelled']);
  });
  await t.test('null 回调撤回预览；损坏的最终工具载荷失败并清空预览，不写最终回复或动作', async () => {
    const f = await fixture(), before = await business(f), tid = await enqueue(f), preview = 'This is only a preview.';
    const invalidReply = 'INVALID_FINAL_DO_NOT_STREAM';
    const fake = held(exchange([tool('finish', { reply: invalidReply }), tool('finish', { reply: invalidReply })]));
    let emit!: NonNullable<Parameters<ConversationClient>[3]['onReplyPreview']>;
    const client: ConversationClient = async (...args) => {
      assert.ok(args[3].onReplyPreview); emit = args[3].onReplyPreview;
      await emit(preview); return fake.client(...args);
    };
    const work = runConversationBatch(pool, config, client);
    let stream: ReturnType<typeof request> | undefined, streamed: Awaited<ReturnType<typeof request>> | undefined;
    try {
      await bounded(fake.entered); assert.equal(await replyPreview(tid), preview);
      stream = request('GET', path(f.rid, `/turns/${tid}/stream`), f.actor);
      await pause(300); await emit(null); assert.equal(await replyPreview(tid), null); await pause(300);
      assert.equal((await storedTurn(tid)).reply, null); assert.deepEqual(await actions(tid), []);
      await emit(preview); assert.equal(await replyPreview(tid), preview);
    } finally {
      fake.release(); assert.equal(await bounded(work), 1);
      if (stream) streamed = await bounded(stream);
    }
    assert.ok(streamed); const events = replyStream(streamed);
    const staged = events.findIndex(entry => entry.data.preview === preview);
    assert.ok(staged >= 0);
    assert.ok(events.slice(staged + 1).some(entry => entry.event === 'reply' && entry.data.preview === null));
    assert.deepEqual(events.filter(entry => entry.event === 'terminal'), [
      { event: 'terminal', data: { turn_id: tid, status: 'failed', preview: null, reply: null } },
    ]);
    assert.ok(!streamed.body.includes(invalidReply));
    const turn = await storedTurn(tid);
    assert.equal(turn.status, 'failed'); assert.equal(turn.error_code, 'AI_RESPONSE_INVALID');
    assert.equal(turn.reply, null); assert.equal(await replyPreview(tid), null); assert.deepEqual(await actions(tid), []);
    assert.deepEqual(await business(f), before); assert.equal(fake.count(), 1);
    assert.equal((await calls(tid))[0]!.usage_status, 'known');
    assert.deepEqual((await state(f)).events.map(event => event.type), ['turn_started', 'turn_failed']);
  });
  await t.test('待人工确认清空预览；terminal 只返回安全快照而不泄露 pending 动作参数', async () => {
    const f = await fixture(), screenshot = await upload(f), before = await business(f);
    const tid = await enqueue(f, '请先提出候选', { asset_ids: [screenshot.id], image_consent: false });
    const name = 'PENDING_ARGUMENT_DO_NOT_STREAM', fake = held(exchange([tool('update_restaurant_info', { basic: { name } })]));
    const client: ConversationClient = async (...args) => {
      assert.ok(args[3].onReplyPreview); await args[3].onReplyPreview('A suggestion is being prepared.');
      return fake.client(...args);
    };
    const work = runConversationBatch(pool, config, client);
    try { await bounded(fake.entered); assert.notEqual(await replyPreview(tid), null); }
    finally { fake.release(); assert.equal(await bounded(work), 1); }
    const turn = await storedTurn(tid); assert.equal(turn.status, 'waiting_confirmation'); assert.equal(await replyPreview(tid), null);
    const response = await bounded(request('GET', path(f.rid, `/turns/${tid}/stream`), f.actor));
    assert.deepEqual(replyStream(response), [{ event: 'terminal', data: { turn_id: tid, status: 'waiting_confirmation', preview: null, reply: turn.reply } }]);
    assert.ok(!response.body.includes(name)); assert.equal((await actions(tid))[0]!.status, 'pending');
    assert.deepEqual(await business(f), before); await cancel(f, tid);
  });
  await t.test('SSE 初始认证 401、外人及非本人的轮次 404、任何查询或非法路径参数 400', async () => {
    const f = await fixture(), foreign = await fixture(), tid = await enqueue(f), url = path(f.rid, `/turns/${tid}/stream`);
    assert.equal((await request('GET', url)).statusCode, 401);
    assert.equal((await request('GET', url, foreign.actor)).statusCode, 404);
    assert.equal((await request('GET', path(foreign.rid, `/turns/${tid}/stream`), foreign.actor)).statusCode, 404);
    assert.equal((await request('GET', path(f.rid, `/turns/${id('ctn')}/stream`), f.actor)).statusCode, 404);
    for (const query of ['?after=0', '?after=0&after=1', '?preview=true', '?reply=', '?status=running', '?after%5B%5D=0']) {
      const response = await request('GET', `${url}${query}`, f.actor);
      assert.equal(response.statusCode, 400); assert.ok(!String(response.headers['content-type']).includes('text/event-stream'));
    }
    for (const invalid of [path(f.rid, '/turns/not-a-turn/stream'), path('bad', `/turns/${tid}/stream`)]) {
      assert.equal((await request('GET', invalid, f.actor)).statusCode, 400);
    }
    await owner.query("UPDATE restaurant_members SET status='revoked' WHERE restaurant_id=$1 AND user_id=$2", [f.rid, f.actor.userId]);
    try {
      await owner.query(`INSERT INTO restaurant_members(id,restaurant_id,user_id,role,status) VALUES($1,$2,$3,'owner','active')`,
        [id('mem'), f.rid, foreign.actor.userId]);
      assert.equal((await request('GET', url, foreign.actor)).statusCode, 404, '接任店主也不能读取其他用户的轮次');
      assert.equal((await request('GET', url, f.actor)).statusCode, 404, '原用户失去餐厅成员资格后不能读取自己的轮次');
    } finally {
      await owner.query("UPDATE restaurant_members SET status='revoked' WHERE restaurant_id=$1 AND user_id=$2", [f.rid, foreign.actor.userId]);
      await owner.query("UPDATE restaurant_members SET status='active' WHERE restaurant_id=$1 AND user_id=$2", [f.rid, f.actor.userId]);
    }
    await owner.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1', [f.actor.sessionId]);
    try { assert.equal((await request('GET', url, f.actor)).statusCode, 401); }
    finally { await owner.query('UPDATE auth_sessions SET revoked_at=NULL WHERE id=$1', [f.actor.sessionId]); }
    await run([finish()]);
    assert.deepEqual(replyStream(await bounded(request('GET', url, f.actor))), [
      { event: 'terminal', data: { turn_id: tid, status: 'succeeded', preview: null, reply: 'Done.' } },
    ]);
    assert.deepEqual(await replyPreview(tid), null);
  });
  for (const boundary of ['expired_lease', 'revoked_session', 'revoked_member'] as const) {
    await t.test(`预览回调重查 ${boundary}，不覆盖原预览；失败终态清空且迟到用量保留`, async () => {
      const f = await fixture(), before = await business(f), tid = await enqueue(f), preview = 'A valid running preview.';
      const fake = held(finish()); let ignored = false;
      const client: ConversationClient = async (...args) => {
        const emit = args[3].onReplyPreview; assert.ok(emit); await emit(preview);
        const result = await fake.client(...args);
        await emit('REVOKED_PREVIEW_DO_NOT_STREAM'); await emit(null);
        ignored = await replyPreview(tid) === preview;
        return result;
      };
      const work = runConversationBatch(pool, config, client);
      let stream: ReturnType<typeof request> | undefined, streamed: Awaited<ReturnType<typeof request>> | undefined;
      try {
        await bounded(fake.entered); assert.equal(await replyPreview(tid), preview);
        if (boundary === 'expired_lease') {
          await owner.query("UPDATE conversation_turns SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [tid]);
          stream = request('GET', path(f.rid, `/turns/${tid}/stream`), f.actor);
          await pause(300);
        }
        if (boundary === 'revoked_session') await owner.query('UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=$1', [f.actor.sessionId]);
        if (boundary === 'revoked_member') await owner.query("UPDATE restaurant_members SET status='revoked' WHERE restaurant_id=$1 AND user_id=$2", [f.rid, f.actor.userId]);
      } finally {
        fake.release(); assert.equal(await bounded(work), 1);
        if (stream) streamed = await bounded(stream);
      }
      assert.ok(ignored); const turn = await storedTurn(tid);
      assert.equal(turn.status, 'failed'); assert.equal(turn.error_code, boundary === 'expired_lease' ? 'JOB_INTERRUPTED' : 'CONVERSATION_CONTEXT_REVOKED');
      assert.equal(turn.reply, null); assert.equal(await replyPreview(tid), null);
      assert.deepEqual(await actions(tid), []); assert.deepEqual(await business(f), before);
      assert.equal((await calls(tid))[0]!.usage_status, 'known'); assert.equal(Number((await calls(tid))[0]!.total_tokens), 120);
      if (streamed) {
        const events = replyStream(streamed);
        assert.ok(events.every(entry => entry.data.preview === null), '过期租约即使仍为 running 也不能流出预览');
        assert.equal(events[0]!.data.status, 'running'); assert.equal(events.at(-1)!.event, 'terminal');
      }
    });
  }
  await t.test('migration019 CHECK 限制仅 running 可暂存且最多 8000 字符，应用角色不能修改轮次身份', async () => {
    const f = await fixture(), foreign = await fixture(), tid = await enqueue(f), original = await storedTurn(tid);
    for (const status of ['queued', 'waiting_confirmation', 'succeeded', 'failed', 'cancelled'] as const) {
      await pool.query('UPDATE conversation_turns SET status=$2 WHERE id=$1', [tid, status]);
      await assert.rejects(pool.query('UPDATE conversation_turns SET reply_preview=$2 WHERE id=$1', [tid, '不得暂存']),
        { code: '23514', constraint: 'conversation_reply_preview_valid' });
      assert.equal(await replyPreview(tid), null);
    }
    await pool.query(`UPDATE conversation_turns SET status='running',lease_token=$2,lease_expires_at=clock_timestamp()+interval '3 minutes' WHERE id=$1`,
      [tid, randomUUID()]);
    const maximum = '界'.repeat(8000);
    assert.equal((await pool.query('UPDATE conversation_turns SET reply_preview=$2 WHERE id=$1', [tid, maximum])).rowCount, 1);
    assert.equal(await replyPreview(tid), maximum);
    await assert.rejects(pool.query('UPDATE conversation_turns SET reply_preview=$2 WHERE id=$1', [tid, `${maximum}界`]),
      { code: '23514', constraint: 'conversation_reply_preview_valid' });
    await assert.rejects(pool.query("UPDATE conversation_turns SET status='waiting_confirmation' WHERE id=$1", [tid]),
      { code: '23514', constraint: 'conversation_reply_preview_valid' });
    for (const [column, value] of [['id', id('ctn')], ['restaurant_id', foreign.rid],
      ['requesting_user_id', foreign.actor.userId], ['session_id', foreign.actor.sessionId]] as const) {
      await assert.rejects(pool.query(`UPDATE conversation_turns SET ${column}=$2 WHERE id=$1`, [tid, value]), { code: '42501' });
    }
    const unchanged = await storedTurn(tid);
    for (const column of ['id', 'restaurant_id', 'requesting_user_id', 'session_id'] as const) assert.equal(unchanged[column], original[column]);
    assert.equal(await replyPreview(tid), maximum); await cancel(f, tid); assert.equal(await replyPreview(tid), null);
  });
});

test('真实图片候选闭环：工具生成不入库、Save 幂等、隔离、再调整、过期及失败不重发', async () => {
  const { cleanupPhotos } = await import('../src/photos.js');
  config.photo = { project: 'photo-fixture-project', location: 'global', model: 'gemini-3.1-flash-lite-image' };
  const f = await fixture(), other = await fixture(), source = await upload(f, 'dish_photo');
  const png = await sharp({ create: { width: 80, height: 60, channels: 3, background: '#dcb987' } }).png().toBuffer();
  let generations = 0;
  const provider: import('../src/photo-provider.js').PhotoProvider = async (settings, prompt, images) => {
    generations++; assert.equal(settings.project, config.photo!.project); assert.equal(prompt, 'Improve lighting only');
    assert.ok(images.length >= 1); assert.ok(images[0]!.bytes.length > 0);
    return { bytes: png, mime: 'image/png', usage: { totalTokenCount: 42 } };
  };
  const tid = await enqueue(f, 'Improve lighting only', { asset_ids: [source.id], image_consent: true });
  const script = scripted([exchange([tool('enhance_photo', { source_asset_id: source.id, prompt: 'Improve lighting only' })]), finish()]);
  assert.equal(await processConversationBatch(diagnosticDatabase(pool), config, script.client, undefined, noWebsiteClient, provider), 1);
  assert.equal(generations, 1, JSON.stringify({ turn: (await storedTurn(tid)).error_code, actions: await actions(tid) })); assert.equal(script.count(), 2);
  const action = (await actions(tid)).find(a => a.tool_name === 'enhance_photo')!;
  const cid = (action.result as { candidate_id: string }).candidate_id;
  assert.ok(cid); assert.equal((await storedTurn(tid)).status, 'succeeded');
  const endpoint = `/restaurants/${f.rid}/photo-candidates`;
  const listing = await request('GET', endpoint, f.actor);
  assert.equal(listing.statusCode, 200, listing.body);
  assert.equal(listing.json().items[0].status, 'ready');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM assets WHERE restaurant_id=$1', [f.rid])).rows[0].n, 1);
  const preview = await request('GET', `${endpoint}/${cid}/content`, f.actor);
  assert.equal(preview.statusCode, 200); assert.match(String(preview.headers['content-type']), /image\/png/);
  assert.equal((await request('GET', endpoint, other.actor)).statusCode, 404);
  assert.equal((await request('POST', `${endpoint}/${cid}/save`, other.actor, {})).statusCode, 404);
  assert.equal((await request('POST', `${endpoint}/${cid}/save`, { ...f.actor, csrf: 'bad' }, {})).statusCode, 403);
  const saves = await Promise.all([request('POST', `${endpoint}/${cid}/save`, f.actor, {}), request('POST', `${endpoint}/${cid}/save`, f.actor, {})]);
  for (const response of saves) assert.equal(response.statusCode, 200, response.body);
  assert.equal(saves[0]!.json().saved_asset_id, saves[1]!.json().saved_asset_id);
  const saved = saves[0]!.json().saved_asset_id;
  const asset = await request('GET', `/restaurants/${f.rid}/assets/${saved}`, f.actor);
  assert.equal(asset.json().origin, 'ai_enhanced');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM assets WHERE restaurant_id=$1', [f.rid])).rows[0].n, 2);
  assert.equal(generations, 1);

  const adjustTid = await enqueue(f, 'Improve lighting only');
  const adjustScript = scripted([exchange([tool('enhance_photo', { source_asset_id: source.id, parent_candidate_id: cid, prompt: 'Improve lighting only' })]), finish()]);
  await processConversationBatch(pool, config, adjustScript.client, undefined, noWebsiteClient, async (settings, prompt, images) => {
    assert.equal(images.length, 2); return provider(settings,prompt,images);
  });
  const adjusted = (await actions(adjustTid)).find(a => a.tool_name === 'enhance_photo')!;
  const adjustedId = (adjusted.result as { candidate_id: string }).candidate_id;
  assert.equal(generations, 2);
  await owner.query("UPDATE photo_candidates SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [adjustedId]);
  assert.equal((await request('POST', `${endpoint}/${adjustedId}/save`, f.actor, {})).statusCode, 409);
  await cleanupPhotos(pool,config);
  assert.equal((await request('GET', `${endpoint}/${adjustedId}/content`, f.actor)).statusCode, 404);
  assert.equal((await request('GET', `/restaurants/${f.rid}/assets/${saved}/content`, f.actor)).statusCode, 200);

  const failureTid = await enqueue(f, 'Improve lighting only', { asset_ids: [source.id], image_consent: true });
  const failureScript = scripted([exchange([tool('enhance_photo', { source_asset_id: source.id, prompt: 'Improve lighting only' })]), finish()]);
  let failures=0;
  await processConversationBatch(pool,config,failureScript.client,undefined,noWebsiteClient,async()=>{failures++;throw new ApiError(503,'PHOTO_RESULT_UNKNOWN');});
  assert.equal(failures,1);
  const failure = (await actions(failureTid)).find(a=>a.tool_name==='enhance_photo')!;
  assert.equal((failure.result as { code: string }).code,'PHOTO_RESULT_UNKNOWN');
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM assets WHERE restaurant_id=$1',[f.rid])).rows[0].n,2);

  const deniedTid = await enqueue(f,'Optimize without authorized attachment');
  await run([exchange([tool('enhance_photo',{source_asset_id:source.id,prompt:'Improve lighting only'})]),finish()]);
  await assertFailure(deniedTid,'enhance_photo','CONSENT_REQUIRED');

  // Saving through chat uses the same idempotent path and requires a later user turn.
  const saveTid = await enqueue(f,'Save that photo');
  await run([exchange([tool('save_photo_to_library',{candidate_id:cid})]),finish()]);
  assert.equal((await actions(saveTid)).find(a=>a.tool_name==='save_photo_to_library')!.status,'succeeded');
  delete config.photo;
});

test('Info 多语言配置：租户隔离、CSRF、修订冲突、译文确认与原文变更失效',async()=>{
 const f=await fixture(),other=await fixture(),url=`/restaurants/${f.rid}/website-languages`;
 const initial=await request('GET',url,f.actor);assert.equal(initial.statusCode,200,initial.body);
 const view=initial.json(),etag=String(initial.headers.etag);
 assert.equal(view.source_locale,'en');assert.deepEqual(view.locales,['en']);
 const body={primary_locale:'en',locales:['en','es','zh-CN'],source_hash:view.source_hash,translations:{es:{source_hash:view.source_hash,content:{...view.source,name:'Restaurante'},confirmed:false}}};
 assert.equal((await request('GET',url,other.actor)).statusCode,404);
 assert.equal((await request('PUT',url,{...f.actor,csrf:'bad'},body,{'if-match':etag})).statusCode,403);
 const saved=await request('PUT',url,f.actor,body,{'if-match':etag});assert.equal(saved.statusCode,200,saved.body);
 assert.equal(saved.json().status.es,'draft');assert.equal(saved.json().status['zh-CN'],'missing');
 assert.equal((await request('PUT',url,f.actor,body,{'if-match':etag})).statusCode,412);
 body.translations.es.confirmed=true;body.locales=['en','es'];
 const confirmed=await request('PUT',url,f.actor,body,{'if-match':String(saved.headers.etag)});assert.equal(confirmed.statusCode,200,confirmed.body);assert.equal(confirmed.json().status.es,'confirmed');
 const changed=await request('PATCH',`/restaurants/${f.rid}`,f.actor,{name:'New source name'},{'if-match':String(confirmed.headers.etag)});assert.equal(changed.statusCode,200,changed.body);
 const stale=await request('GET',url,f.actor);assert.equal(stale.json().status.es,'stale');
 assert.equal((await request('PUT',url,f.actor,body,{'if-match':String(stale.headers.etag)})).statusCode,409);
});

test('原创插画不需要上传，明确保存后才入库，保留来源且禁止转作实拍', async t => {
  config.photo = { project: 'photo-fixture-project', location: 'global', model: 'gemini-nano-banana-3' };
  t.after(() => { delete config.photo; });
  const f = await fixture(), other = await fixture();
  const tid = await enqueue(f, 'Draw a screen print');
  const script = scripted([exchange([tool('generate_illustration',{prompt:'A screen print'})]),finish()]);
  const png = await sharp({create:{width:160,height:160,channels:3,background:'#b75'}}).png().toBuffer();
  await processConversationBatch(diagnosticDatabase(pool),config,script.client,undefined,noWebsiteClient,async (_,prompt,images,mode)=>{
    assert.equal(mode,'illustration'); assert.equal(prompt,'A screen print'); assert.deepEqual(images,[]);
    return {bytes:png,mime:'image/png',usage:null};
  });
  const url = '/restaurants/'+f.rid+'/photo-candidates';
  const candidate = (await request('GET',url,f.actor)).json().items[0];
  assert.equal(candidate?.status,'ready', JSON.stringify(await actions(tid)));
  assert.equal(candidate.original_url,null);
  assert.equal(candidate.source_asset_id,null);
  assert.equal((await request('GET','/restaurants/'+f.rid+'/assets',f.actor)).json().items.length,0);
  const save = url+'/'+candidate.id+'/save';
  assert.equal((await request('POST',save,other.actor,{})).statusCode,404);
  const saved = await request('POST',save,f.actor,{});
  assert.equal(saved.statusCode,200,saved.body);
  const aid = saved.json().saved_asset_id;
  assert.equal((await request('POST',save,f.actor,{})).json().saved_asset_id,aid);
  assert.equal((await request('GET','/restaurants/'+f.rid+'/assets/'+aid,f.actor)).json().origin,'ai_illustration');
  const web = await enqueue(f,'Use this illustration on the site',{public_assets_confirmed:true});
  await run([exchange([tool('generate_website',{brief:'Display the selected illustration',asset_ids:[aid],use_uploaded_images:true})]),finish()],
    undefined,pool,undefined,{...fixtureWebsiteClient,generate:async () => ({...fixtureWebsiteOutput,html_body:`<main><restaurant-image data-asset-id="${aid}"/></main>`})});
  const receipt = (await actions(web))[0]!.result as { website_outcome: { status:string;version_id:string } };
  assert.equal(receipt.website_outcome.status,'succeeded');
  const version = (await owner.query('SELECT html FROM website_versions WHERE restaurant_id=$1 AND id=$2',[f.rid,receipt.website_outcome.version_id])).rows[0];
  assert.match(version.html,/site-illustration-label/);
  assert.ok(version.html.includes('__SITE_ASSET_'+aid+'__'));
  const edit = await enqueue(f,'Change only the spacing',{public_assets_confirmed:true});
  await run([exchange([tool('generate_website',{brief:'Add space',asset_ids:[],base_version_id:receipt.website_outcome.version_id})]),finish()],
    undefined,pool,undefined,{...fixtureWebsiteClient,generate:async (_config,_brief,snapshot) => {
      assert.deepEqual(snapshot.assets.map(a=>a.id),[aid]);
      return {...fixtureWebsiteOutput,html_body:`<main><restaurant-image data-asset-id="${aid}"/></main>`};
    }});
  const edited = (await actions(edit))[0]!.result as {job_id:string;website_outcome:{status:string;version_id:string}};
  assert.equal(edited.website_outcome.status,'succeeded');
  const job = (await owner.query('SELECT input FROM website_jobs WHERE id=$1',[edited.job_id])).rows[0];
  assert.deepEqual(job.input.preserve_image_ids,[aid]);
  assert.equal(job.input.image_vision_confirmed,undefined);
  const remove = await enqueue(f,'Remove the illustration',{public_assets_confirmed:true});
  await run([exchange([tool('generate_website',{brief:'Remove artwork',asset_ids:[],remove_image_ids:[aid],base_version_id:edited.website_outcome.version_id})]),finish()],
    undefined,pool,undefined,fixtureWebsiteClient);
  const removed = (await actions(remove))[0]!.result as {website_outcome:{status:string;version_id:string}};
  assert.equal(removed.website_outcome.status,'succeeded');
  assert.deepEqual((await owner.query('SELECT asset_ids FROM website_versions WHERE id=$1',[removed.website_outcome.version_id])).rows[0].asset_ids,[]);
  const denied = await enqueue(f,'Enhance',{asset_ids:[aid],image_consent:true});
  await run([exchange([tool('enhance_photo',{source_asset_id:aid,prompt:'Improve lighting'})]),finish()]);
  await assertFailure(denied,'enhance_photo','ASSET_NOT_AUTHORIZED');
});

test('对话中指定满屏封面只允许已授权的实拍，可沿用基版照片且不另行传输像素', async () => {
  const f = await fixture(), photo = await upload(f,'restaurant_photo'), logo = await upload(f,'logo','image/png');
  const brief = 'Place the storefront in the full-screen opening';
  for (const args of [
    {asset_ids:[],cover_asset_id:photo.id},
    {asset_ids:[logo.id],use_uploaded_images:true,cover_asset_id:logo.id},
  ]) {
    const tid = await enqueue(f,brief,{public_assets_confirmed:true});
    await run([exchange([tool('generate_website',{brief,...args}),tool('finish',{reply:'Choose an approved photo.'},2)])]);
    await assertFailure(tid,'generate_website','TOOL_ARGUMENTS_INVALID');
  }
  assert.equal((await business(f)).website_jobs,0);
  const output = {...fixtureWebsiteOutput, html_body:`<section><restaurant-image data-layout="cover" data-asset-id="${photo.id}"></restaurant-image><div><h1><restaurant-name></restaurant-name></h1></div></section><main><restaurant-menu></restaurant-menu></main>`};
  let base:string|undefined;
  for (const step of ['create','edit']) {
    const tid = await enqueue(f,brief,{public_assets_confirmed:true});
    const selected = step==='create' ? {asset_ids:[photo.id],use_uploaded_images:true} : {asset_ids:[],base_version_id:base};
    await run([exchange([tool('generate_website',{brief,...selected,cover_asset_id:photo.id})]),finish()],
      undefined,pool,undefined,{...fixtureWebsiteClient,generate:async()=>output});
    const receipt = (await actions(tid))[0]!.result as {job_id:string;website_outcome:{status:string;version_id:string}};
    assert.equal(receipt.website_outcome.status,'succeeded');
    const job = (await owner.query('SELECT input FROM website_jobs WHERE id=$1',[receipt.job_id])).rows[0];
    assert.equal(job.input.photo_layout,'cover');
    assert.equal(job.input.required_asset_id,photo.id);
    assert.equal(job.input.image_vision_confirmed,undefined);
    base = receipt.website_outcome.version_id;
  }
});
