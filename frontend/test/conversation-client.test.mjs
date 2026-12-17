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
  transport = require(resolve(root, 'src/api.ts'));
  const filename = resolve(root, 'src/conversation-client.ts'), isolated = new Module(filename);
  isolated.filename = filename; isolated.paths = Module._nodeModulePaths(dirname(filename));
  compile(isolated, filename); client = isolated.exports;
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
const streamPayload = (overrides = {}) => ({ turn_id: TID, status: 'running', preview: '累计预览', reply: null, ...overrides });
const frame = (value, event = 'reply') => `event: ${event}\ndata: ${JSON.stringify(value)}\n\n`;
function streamResponse(chunks = [], { close = true, mime = 'text/event-stream; charset=utf-8' } = {}) {
  let source, cancelled = 0;
  const body = new ReadableStream({ start(controller) {
    source = controller; for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
    if (close) controller.close();
  }, cancel() { cancelled++; } });
  return { response: new Response(body, { headers: { 'Content-Type': mime } }), get cancelled() { return cancelled; },
    push(chunk) { source.enqueue(new TextEncoder().encode(chunk)); }, close() { source.close(); } };
}
test('SSE只发同源只读GET，无CSRF、20秒超时或自动重放', async () => {
  const result = streamResponse([frame(streamPayload())]); responder = () => result.response;
  const updates = []; await client.conversationClient.stream(RID, TID, value => updates.push(value));
  assert.deepEqual(updates, [streamPayload()]); assert.equal(calls.length, 1); assert.equal(counter, 0);
  const { url, options } = calls[0]; assert.equal(url, `/api/v1/restaurants/${RID}/conversation/turns/${TID}/stream`);
  assert.equal(options.method, 'GET'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store'); assert.equal(options.redirect, 'error');
  assert.equal(options.headers.get('Accept'), 'text/event-stream'); assert.equal(options.headers.has('X-CSRF-Token'), false); assert.equal(options.body, undefined);
});
test('SSE在连接关闭前提前回调，取消未完成读取释放reader与信号监听且不取消任务', async () => {
  const result = streamResponse([frame(streamPayload())], { close: false }), controller = new AbortController(); responder = () => result.response;
  let notify, settled = false, listeners = 0;
  const early = new Promise(resolve => { notify = resolve; });
  const add = controller.signal.addEventListener.bind(controller.signal), remove = controller.signal.removeEventListener.bind(controller.signal);
  controller.signal.addEventListener = (...args) => { listeners++; return add(...args); };
  controller.signal.removeEventListener = (...args) => { listeners--; return remove(...args); };
  const reading = client.conversationClient.stream(RID, TID, notify, controller.signal);
  const observed = reading.then(() => { settled = true; }, error => { settled = true; throw error; });
  assert.deepEqual(await early, streamPayload()); assert.equal(settled, false); assert.equal(counter, 0);
  controller.abort(); await assert.rejects(observed, { name: 'AbortError' });
  assert.equal(result.cancelled, 1); assert.equal(result.response.body.locked, false); assert.equal(listeners, 0);
  assert.equal(calls.length, 1); assert.ok(calls.every(call => call.options.method === 'GET'));
});
test('SSE支持UTF8字节分块、CR/CRLF/LF、多行data和keepalive，不依赖ids或deltas', async () => {
  const payload = streamPayload({ preview: '完整中文累计预览', reply: '可空回复' });
  const multiline = JSON.stringify(payload, null, 2).split('\n').map(line => `data: ${line}`).join('\r\n');
  const encoded = new TextEncoder().encode(`\ufeff: keepalive\r\nevent: reply\r\n${multiline}\r\n\r\n: ping\r\revent: terminal\ndata: ${JSON.stringify(streamPayload({ status: 'succeeded', preview: null, reply: '完成' }))}\n\n`);
  responder = () => streamResponse([...encoded].map(byte => Uint8Array.of(byte))).response;
  const updates = []; await client.conversationClient.stream(RID, TID, value => updates.push(value));
  assert.deepEqual(updates, [payload, streamPayload({ status: 'succeeded', preview: null, reply: '完成' })]);
});
for (const status of ['queued', 'running', 'waiting_confirmation', 'succeeded', 'failed', 'cancelled']) test(`SSE严格接受合法reply状态${status}及空字段`, async () => {
  const payload = streamPayload({ status, preview: null }); responder = () => streamResponse([frame(payload)]).response;
  const updates = []; await client.conversationClient.stream(RID, TID, value => updates.push(value)); assert.deepEqual(updates, [payload]);
});
for (const status of ['waiting_confirmation', 'succeeded', 'failed', 'cancelled']) test(`SSE终态${status}回调后立即释放连接，不等服务端close或处理后续帧`, async () => {
  const payload = streamPayload({ status, preview: null, reply: '服务器终态' });
  const result = streamResponse([frame(payload, 'terminal') + frame(streamPayload())], { close: false }); responder = () => result.response;
  const updates = []; await client.conversationClient.stream(RID, TID, value => updates.push(value));
  assert.deepEqual(updates, [payload]); assert.equal(result.cancelled, 1); assert.equal(result.response.body.locked, false);
});
test('SSE字段8000边界有效，JSON转义后仍按真实字符串长度校验', async () => {
  const payload = streamPayload({ preview: '\n'.repeat(8000), reply: '中'.repeat(8000) });
  responder = () => streamResponse([frame(payload)]).response;
  const updates = []; await client.conversationClient.stream(RID, TID, value => updates.push(value)); assert.deepEqual(updates, [payload]);
});
for (const [name, payload, event = 'reply'] of [
  ['错误轮次', streamPayload({ turn_id: `ctn_${'x'.repeat(24)}` })],
  ['额外字段', { ...streamPayload(), secret: '不能透传' }],
  ['缺少字段', { turn_id: TID, status: 'running', preview: null }],
  ['未知状态', streamPayload({ status: 'done' })],
  ['非字符串预览', streamPayload({ preview: 12 })],
  ['非字符串回复', streamPayload({ reply: {} })],
  ['超长预览', streamPayload({ preview: 'x'.repeat(8001) })],
  ['超长回复', streamPayload({ reply: 'x'.repeat(8001) })],
  ['NUL预览', streamPayload({ preview: '\0' })],
  ['queued预览', streamPayload({ status: 'queued' })],
  ...['waiting_confirmation', 'succeeded', 'failed', 'cancelled'].map(status => [`${status}残留预览`, streamPayload({ status })]),
  ['running终态', streamPayload(), 'terminal'],
  ['queued终态', streamPayload({ status: 'queued', preview: null }), 'terminal'],
  ['未知事件', streamPayload(), 'delta'],
  ['无命名事件', streamPayload(), ''],
  ['数组负载', [streamPayload()]],
  ['空负载', null],
  ['不安全错误码', { code: 'secret <html>' }, 'error'],
  ['错误事件额外字段', { code: 'SERVER_ERROR', message: '不能透传' }, 'error'],
  ['错误事件缺少code', {}, 'error'],
]) test(`SSE拒绝无效负载并清理连接：${name}`, async () => {
  const result = streamResponse([frame(payload, event)], { close: false }); responder = () => result.response;
  let count = 0; await assert.rejects(client.conversationClient.stream(RID, TID, () => { count++; }), { code: 'RESPONSE_INVALID' });
  assert.equal(count, 0); assert.equal(result.cancelled, 1); assert.equal(result.response.body.locked, false); assert.equal(calls.length, 1);
});
for (const [name, data] of [
  ['非法JSON', 'event: reply\ndata: {invalid}\n\n'],
  ['无限制单行', `data: ${'x'.repeat(128001)}`],
  ['无限制多行', `event: reply\n${'data: x\n'.repeat(64001)}`],
  ['非法UTF8', Uint8Array.from([0xff, 0xfe, 0xff])],
]) test(`SSE拒绝${name}并释放reader`, async () => {
  const result = streamResponse([data], { close: false }); responder = () => result.response;
  await assert.rejects(client.conversationClient.stream(RID, TID, () => assert.fail('无效内容不得回调')), { code: 'RESPONSE_INVALID' });
  assert.equal(result.cancelled, 1); assert.equal(result.response.body.locked, false);
});
test('SSE安全error仅抛出码，不能伪造HTTP401通知', async () => {
  let expired = 0; const unsubscribe = transport.onSessionExpired(() => { expired++; });
  const result = streamResponse([frame({ code: 'SESSION_EXPIRED' }, 'error')], { close: false }); responder = () => result.response;
  try { await assert.rejects(client.conversationClient.stream(RID, TID, () => assert.fail()), { status: 502, code: 'SESSION_EXPIRED' }); assert.equal(expired, 0); }
  finally { unsubscribe(); }
  assert.equal(result.cancelled, 1);
});
test('SSE实际HTTP401即使响应不是JSON也通知会话过期，不调用回复', async () => {
  let expired = 0; const unsubscribe = transport.onSessionExpired(() => { expired++; });
  responder = () => new Response('Unauthorized', { status: 401 });
  try { await assert.rejects(client.conversationClient.stream(RID, TID, () => assert.fail()), { status: 401, code: 'REQUEST_FAILED' }); assert.equal(expired, 1); }
  finally { unsubscribe(); }
  assert.equal(calls.length, 1);
});
for (const mime of ['application/json', 'text/html', 'text/event-stream-fake', '']) test(`SSE必须返回正确MIME：${mime || '缺少MIME'}`, async () => {
  responder = () => streamResponse([frame(streamPayload())], { mime }).response;
  await assert.rejects(client.conversationClient.stream(RID, TID, () => assert.fail()), { code: 'RESPONSE_INVALID' });
});
test('SSE提前取消及非法ID不访问网络', async () => {
  const controller = new AbortController(); controller.abort();
  await assert.rejects(client.conversationClient.stream(RID, TID, () => assert.fail(), controller.signal), { name: 'AbortError' });
  await assert.rejects(client.conversationClient.stream(RID, 'not-a-turn', () => assert.fail()), { code: 'REQUEST_INVALID' }); assert.equal(calls.length, 0);
});
test('SSE有限连接关闭或读取网络失败只结束当前GET，由工作区决定只读重连', async () => {
  responder = () => streamResponse([frame(streamPayload()) + 'event: reply\ndata: {unfinished']).response;
  const updates = []; await client.conversationClient.stream(RID, TID, value => updates.push(value)); assert.deepEqual(updates, [streamPayload()]); assert.equal(calls.length, 1);
  responder = () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('连接断开')); } }), { headers: { 'Content-Type': 'text/event-stream' } });
  await assert.rejects(client.conversationClient.stream(RID, TID, () => assert.fail()), { status: 0, code: 'NETWORK_ERROR' }); assert.equal(calls.length, 2);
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
