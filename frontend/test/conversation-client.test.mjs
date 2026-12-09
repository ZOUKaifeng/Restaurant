import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'package.json'));
const ts = require('typescript'), React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const handlers = Object.fromEntries(['.ts', '.tsx', '.css'].map(key => [key, Module._extensions[key]]));
const originalGlobals = Object.fromEntries(['window', 'fetch', 'sessionStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const RID = 'restaurant_fixture_000001', TID = `ctn_${'t'.repeat(24)}`, AID = `cac_${'a'.repeat(24)}`, ASSET = `ast_${'i'.repeat(24)}`;
const CSRF = 'fixture-csrf-'.repeat(4), KEY = '12345678-1234-4234-8234-123456789abc';
const DATE = '2026-12-09T10:00:00.000Z';
let client, transport, calls, timers, responder, counter;
const response = (value, status = 200) => new Response(status === 204 ? null : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
function state() {
  return { turns: [{ id: TID, restaurant_id: RID, requesting_user_id: 'user_fixture_00000001', message: 'My restaurant is Cedar', asset_ids: [ASSET], image_consent: false,
    public_assets_confirmed: false, status: 'succeeded', error_code: null, reply: '<script>not executable</script>', created_at: DATE, updated_at: DATE,
    actions: [{ id: AID, action_index: 1, tool_name: 'update_restaurant_info', arguments: { basic: { name: 'Cedar' } }, status: 'succeeded', result: { changed_blocks: ['restaurant'] } }] }],
    events: [{ sequence: '9007199254740993', type: 'tool_succeeded', turn_id: TID, payload: { action_id: AID, changed_blocks: ['restaurant'] } }], next_cursor: '9007199254740993', model_configured: true,
    usage: { calls: 1, known_calls: 0, unknown_calls: 1, total_tokens: null } };
}
function input() { return { message: 'My restaurant is Cedar', asset_ids: [ASSET], image_consent: false, public_assets_confirmed: false, expected_restaurant_revision: 7, expected_menu_revision: 0 }; }
before(() => {
  const compile = (module, filename) => {
    const output = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
    }, fileName: filename }).outputText;
    const resolved = output.replace(/require\(["'](\.\.?\/[^"']+)\.js["']\)/g, (match, relative) => {
      for (const extension of ['.ts', '.tsx']) {
        const target = resolve(dirname(filename), relative + extension);
        if (existsSync(target)) return `require(${JSON.stringify(target)})`;
      }
      return match;
    });
    module._compile(resolved, filename);
  };
  Module._extensions['.ts'] = compile; Module._extensions['.tsx'] = compile; Module._extensions['.css'] = () => {};
  transport = require(resolve(root, 'src/api.ts')); client = require(resolve(root, 'src/conversation-client.ts'));
});
beforeEach(() => {
  calls = []; timers = new Map(); counter = 0;
  globalThis.window = { setTimeout(fn, ms) { const id = ++counter; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } };
  globalThis.sessionStorage = { getItem() { return null; }, setItem() {}, removeItem() {} };
  responder = () => { throw new Error('未配置测试响应'); };
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return url === '/api/v1/auth/csrf' ? response({ csrf_token: CSRF }) : responder(url, options); };
  transport.clearCsrf();
});
afterEach(() => { assert.equal(timers.size, 0); transport.clearCsrf(); });
after(() => {
  for (const [key, handler] of Object.entries(handlers)) { if (handler) Module._extensions[key] = handler; else delete Module._extensions[key]; }
  for (const [key, descriptor] of Object.entries(originalGlobals)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
});

test('前端公开会话类型精确匹配后端视图，不引入带Date的记录或运行时依赖', () => {
  const filename = resolve(root, 'test', '__conversation_type_fixture__.ts');
  const source = `
    import type * as Front from '../src/conversation-types';
    import type * as Back from '../../backend/src/conversation-types';
    type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
    type Assert<T extends true> = T;
    type State = Assert<Equal<Front.ConversationState, Back.ConversationState>>;
    type Turn = Assert<Equal<Front.ConversationTurnView, Back.ConversationTurnView>>;
    type Action = Assert<Equal<Front.ConversationActionView, Back.ConversationActionView>>;
    type Event = Assert<Equal<Front.ConversationEventView, Back.ConversationEventView>>;
  `;
  const options = { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, skipLibCheck: true, noEmit: true, types: [] };
  const host = ts.createCompilerHost(options), read = host.getSourceFile.bind(host);
  host.getSourceFile = (path, languageVersion, onError, create) => path === filename ? ts.createSourceFile(filename, source, languageVersion, true) : read(path, languageVersion, onError, create);
  const program = ts.createProgram([filename], options, host);
  assert.deepEqual(ts.getPreEmitDiagnostics(program).map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
  assert.equal(existsSync(filename), false); assert.equal(calls.length, 0);
});
test('会话读取校验大整数游标、未知用量和公开字段，不透传额外秘密', async () => {
  const data = state(); data.input_snapshot = { secret: 'not for UI' }; data.turns[0].lease_token = 'private'; data.turns[0].actions[0].private_source = 'private';
  responder = () => response(data);
  const result = await client.conversationClient.get(RID, '9007199254740992');
  assert.equal(result.next_cursor, '9007199254740993'); assert.equal(result.usage.total_tokens, null);
  assert.equal('input_snapshot' in result, false); assert.equal('lease_token' in result.turns[0], false); assert.equal('private_source' in result.turns[0].actions[0], false);
  assert.equal(calls[0].url, `/api/v1/restaurants/${RID}/conversation?after=9007199254740992`);
  assert.deepEqual(client.eventBlocks(result.events[0]), ['restaurant']);
  assert.equal(calls[0].options.credentials, 'same-origin'); assert.equal(calls[0].options.cache, 'no-store'); assert.equal(calls[0].options.redirect, 'error');
});
for (const [name, mutate] of [
  ['错误餐厅', d => { d.turns[0].restaurant_id = 'restaurant_somebody_else'; }],
  ['非法状态', d => { d.turns[0].status = 'published'; }],
  ['重复动作', d => { d.turns[0].actions.push(d.turns[0].actions[0]); }],
  ['错误动作ID', d => { d.turns[0].actions[0].id = RID; }],
  ['非法素材ID', d => { d.turns[0].asset_ids = [RID]; }],
  ['非法日期', d => { d.turns[0].created_at = 'yesterday'; }],
  ['重复事件', d => { d.events.push(d.events[0]); }],
  ['游标不匹配', d => { d.next_cursor = '1'; }],
  ['用量不一致', d => { d.usage.known_calls = 2; }],
  ['缺少字段', d => { delete d.turns[0].image_consent; }],
]) test(`严格拒绝会话响应：${name}`, () => {
  const data = state(); mutate(data);
  assert.throws(() => client.readConversationState(data, RID), error => error instanceof transport.ApiError && error.code === 'RESPONSE_INVALID');
});
test('事件只认真实成功区块，不因打字、普通回答或未确认动作展开信息', () => {
  for (const type of ['tool_started', 'turn_succeeded', 'confirmation_required']) assert.deepEqual(client.eventBlocks({ ...state().events[0], type }), []);
  assert.deepEqual(client.eventBlocks({ ...state().events[0], payload: { changed_blocks: ['secret', { object: true }] } }), []);
});
test('新turn使用原始正文、真实CSRF和幂等键；图像许可false不会补造为true', async () => {
  responder = () => response({ turn_id: TID, status: 'queued' }, 202);
  const body = input(); await client.conversationClient.turn(RID, body, KEY);
  const call = calls.find(call => call.options.method === 'POST');
  assert.equal(call.options.body, JSON.stringify(body)); assert.equal(call.options.headers.get('X-CSRF-Token'), CSRF); assert.equal(call.options.headers.get('Idempotency-Key'), KEY);
  assert.equal(call.options.headers.get('Content-Type'), 'application/json'); assert.ok(call.options.signal instanceof AbortSignal);
  assert.equal(calls.filter(call => call.options.method === 'POST').length, 1);
});
test('confirm仅提交服务器action票据，cancel仅提交空对象且不冒称终态', async () => {
  responder = (url) => url.endsWith('/cancel') ? response(null, 204) : response({ turn_id: TID, status: 'running' }, 202);
  const accepted = await client.conversationClient.confirm(RID, TID, { action_id: AID }); assert.equal(accepted.status, 'running');
  await client.conversationClient.cancel(RID, TID);
  const writes = calls.filter(call => call.options.method === 'POST'); assert.equal(writes[0].options.body, JSON.stringify({ action_id: AID })); assert.equal(writes[1].options.body, '{}');
});
test('无效正文或额外工具字段在网络前拒绝', () => {
  for (const body of [{ ...input(), message: '  ' }, { ...input(), tool_name: 'publish' }, { ...input(), expected_menu_revision: 2147483647 }, { ...input(), image_consent: 'true' }, { ...input(), asset_ids: [ASSET, ASSET] }]) assert.throws(() => client.conversationClient.turn(RID, body, KEY), /REQUEST_INVALID/);
  assert.equal(calls.length, 0);
});
test('未知写入不自动重试；用户重试仍提交相同键和正文', async () => {
  responder = () => Promise.reject(new Error('模拟连接断开'));
  await assert.rejects(client.conversationClient.turn(RID, input(), KEY), error => client.conversationWriteUncertain(error));
  assert.equal(calls.filter(call => call.options.method === 'POST').length, 1);
  responder = () => response({ turn_id: TID, status: 'succeeded' }, 202);
  await client.conversationClient.turn(RID, input(), KEY);
  const writes = calls.filter(call => call.options.method === 'POST'); assert.equal(writes.length, 2); assert.equal(writes[0].options.body, writes[1].options.body); assert.equal(writes[0].options.headers.get('Idempotency-Key'), writes[1].options.headers.get('Idempotency-Key'));
});
test('预取消读取不访问网络，不遗留计时器', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.conversationClient.get(RID, '0', controller.signal), { name: 'AbortError' }); assert.equal(calls.length, 0);
});
test('空餐厅SSR只显示一条英文指南和聊天输入，没有内部tab或右栏占位', () => {
  const AgentWorkspace = require(resolve(root, 'src/AgentWorkspace.tsx')).default;
  const html = renderToStaticMarkup(React.createElement(AgentWorkspace, { id: RID, active: true, locales: ['en'], busy: false, onBusyChange() {}, onDirtyChange() {}, onUpdated() {} }));
  assert.equal((html.match(/Share your restaurant name, opening hours, or a few photos and screenshots\./g) ?? []).length, 1);
  assert.match(html, /Message your restaurant agent/); assert.doesNotMatch(html, /<aside|tab-nav|role="tab|Preview v|No design job|Restaurant details|type="checkbox"/);
  assert.equal(calls.length, 0);
});
test('紧凑网站真实组件仅有保存预览、历史和发布审核，不渲染旧工作台或设计聊天', () => {
  const WebsitePanel = require(resolve(root, 'src/WebsitePanel.tsx')).default;
  const website = { agent: { id: null, revision: 0, design_brief: '', messages: [] }, versions: [{ id: `wsv_${'v'.repeat(24)}`, restaurant_id: RID, version_number: 1, checksum: 'a'.repeat(64), summary: 'Saved draft', asset_ids: [], created_at: DATE }], jobs: [],
    publication: { revision: 0, published_version_id: null, slug: null, url: null, deployment_mode: 'unconfigured' }, model: 'configured-model', model_configured: true, menu: { revision: 0, status: 'empty', item_count: 0 }, menu_recognition_enabled: true };
  const html = renderToStaticMarkup(React.createElement(WebsitePanel, { compact: true, managedState: website, restaurant: { id: RID, name: 'Cedar', revision: 7, status: 'draft', readiness: { missing_fields: [] } }, active: false, busy: false, restaurantDirty: false,
    onBusyChange() {}, onJobsChange() {}, onDirtyChange() {}, onRestaurantConflict() {} }));
  assert.match(html, /History|Check result/); assert.match(html, /Open saved preview/); assert.match(html, /Publish saved preview/);
  assert.doesNotMatch(html, /Create a new AI design|Design brief|Ask about design|wb-editor|wb-workbench|Create a draft to preview/); assert.equal(calls.length, 0);
});
test('非平凡已有资料及营业时段验证不靠餐厅初始名称或虚构价格', () => {
  const { hasAgentInfo } = require(resolve(root, 'src/AgentWorkspace.tsx'));
  const { hoursProblem } = require(resolve(root, 'src/AgentInfoPanel.tsx'));
  const snapshot = { restaurant: { data: { name: 'Cedar', primary_locale: 'en' } }, hours: { data: { intervals: [] } }, menu: { draft: null }, assets: [] };
  assert.equal(hasAgentInfo(snapshot), false); snapshot.restaurant.data.description = 'Family kitchen'; assert.equal(hasAgentInfo(snapshot), true);
  assert.equal(hoursProblem([{ weekday: 7, opens_at_local: '23:00', closes_at_local: '01:00', closes_day_offset: 1, accepts_requests: false, sort_order: 0 }, { weekday: 1, opens_at_local: '00:30', closes_at_local: '02:00', closes_day_offset: 0, accepts_requests: false, sort_order: 1 }]), 'Opening intervals overlap, including overnight or Sunday boundaries.');
});
