import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'package.json'));
const ts = require('typescript'), React = require('react');
const extensions = Object.fromEntries(['.ts', '.tsx', '.css'].map(key => [key, Module._extensions[key]]));
const globals = Object.fromEntries(['window', 'document', 'fetch', 'sessionStorage'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const RID = 'restaurant_fixture_000001', UID = 'user_fixture_00000001', TID = `ctn_${'t'.repeat(24)}`, AID = `cac_${'a'.repeat(24)}`, JID = `mnj_${'j'.repeat(24)}`, ASSET = `ast_${'s'.repeat(24)}`;
const WJID = `wsj_${'w'.repeat(24)}`, WVID = `wsv_${'v'.repeat(24)}`;
const DATE = '2026-12-09T10:00:00.000Z', CSRF = 'fixture-csrf-'.repeat(4), BASE = `/api/v1/restaurants/${RID}`;
let transport, calls, timers, counter, storage, responder, unexpected, streamCalls, streamResponder;
const harnesses = new Set();
const tick = () => new Promise(done => setImmediate(done));
function source(filename) {
  const output = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true,
  }, fileName: filename }).outputText;
  return output.replace(/require\(["'](\.\.?\/[^"']+)\.js["']\)/g, (match, relative) => {
    for (const extension of ['.ts', '.tsx']) {
      const target = resolve(dirname(filename), relative + extension);
      if (existsSync(target)) return `require(${JSON.stringify(target)})`;
    }
    return match;
  });
}
function content(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(content).join('');
  return content(node.props?.children);
}
function collect(node, predicate, found = []) {
  if (Array.isArray(node)) node.forEach(child => collect(child, predicate, found));
  else if (node && typeof node === 'object' && node.props) { if (predicate(node)) found.push(node); collect(node.props.children, predicate, found); }
  return found;
}
function hooks(filename, initial) {
  const slots = []; let index = 0, needsRender = true, disposed = false, tree, props = initial;
  const same = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const slot = (kind, initialize) => {
    const current = index++; slots[current] ??= { kind, ...initialize() };
    assert.equal(slots[current].kind, kind); return slots[current];
  };
  const stub = { ...React,
    useState(initial) {
      const item = slot('state', () => ({ value: typeof initial === 'function' ? initial() : initial }));
      item.set ??= next => { assert.equal(disposed, false, '卸载后不得更新组件'); const value = typeof next === 'function' ? next(item.value) : next; if (!Object.is(value, item.value)) { item.value = value; needsRender = true; } };
      return [item.value, item.set];
    },
    useRef(initial) { return slot('ref', () => ({ value: { current: initial } })).value; },
    useCallback(callback, deps) {
      const item = slot('callback', () => ({ deps: undefined, value: callback }));
      if (!same(item.deps, deps)) { item.deps = deps; item.value = callback; } return item.value;
    },
    useEffect(callback, deps) {
      const item = slot('effect', () => ({ deps: undefined, cleanup: undefined, pending: false }));
      if (!same(item.deps, deps)) { item.deps = deps; item.callback = callback; item.pending = true; }
    },
  };
  const path = resolve(root, 'src', filename), module = new Module(path);
  const localRequire = createRequire(path); module.filename = path; module.paths = Module._nodeModulePaths(dirname(path));
  module.require = name => {
    if (name === 'react') return stub;
    const loaded = localRequire(name);
    if (filename === 'AgentWorkspace.tsx' && name === './conversation-client') return { ...loaded,
      conversationClient: { ...loaded.conversationClient, stream(rid, tid, onUpdate, signal) {
        const call = { rid, tid, onUpdate, signal }; streamCalls.push(call); return streamResponder(call);
      } } };
    return loaded;
  };
  module._compile(source(path), path); const Component = module.exports.default;
  function commit() {
    for (let guard = 0; guard < 50; guard++) {
      if (needsRender) { index = 0; needsRender = false; tree = Component(props); }
      for (const item of slots) if (item.kind === 'effect' && item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
      if (!needsRender) return;
    }
    assert.fail('组件状态未稳定');
  }
  const h = {
    get tree() { return tree; }, commit,
    elements(predicate) { return collect(tree, predicate); }, text() { return content(tree); },
    setProps(next) { props = { ...props, ...next }; needsRender = true; commit(); },
    button(label) { const matches = collect(tree, node => node.type === 'button' && content(node) === label); assert.equal(matches.length, 1, `唯一按钮：${label}`); return matches[0]; },
    click(label) { const button = h.button(label); assert.notEqual(button.props.disabled, true, `按钮可用：${label}`); const result = button.props.onClick(); commit(); return result; },
    input(id) { const matches = collect(tree, node => node.props.id === id); assert.equal(matches.length, 1); return matches[0]; },
    change(id, value, commitNow = true) { h.input(id).props.onChange({ target: { value } }); if (commitNow) commit(); },
    child(name) { const matches = collect(tree, node => typeof node.type === 'function' && node.type.name === name); assert.equal(matches.length, 1, `唯一子组件：${name}`); return matches[0]; },
    async settle() { for (let i = 0; i < 8; i++) { await tick(); commit(); } },
    unmount() { if (disposed) return; for (const item of slots) if (item.kind === 'effect') item.cleanup?.(); disposed = true; harnesses.delete(h); },
  };
  harnesses.add(h); commit(); return h;
}
function json(value, status = 200, headers = {}) { return new Response(status === 204 ? null : JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json', ...headers } }); }
function restaurant(overrides = {}) {
  return { id: RID, name: 'Cedar', description: null, cuisine_label: null, country_code: null, region: null, city: null, address_line1: null, address_line2: null,
    postal_code: null, contact_email: null, phone: null, timezone: 'UTC', currency_code: null, primary_locale: 'en', slug: 'cedar', revision: 7, role: 'owner', status: 'draft',
    reservation_enabled: false, created_at: DATE, updated_at: DATE, readiness: { profile_complete: false, missing_fields: [] }, ...overrides };
}
function asset(overrides = {}) {
  return { id: ASSET, restaurant_id: RID, kind: 'restaurant_photo', origin: 'upload', original_filename: 'room.jpg', mime_type: 'image/jpeg', size_bytes: 3,
    checksum: 'a'.repeat(64), width_px: 10, height_px: 10, alt_text: null, rights_confirmed_at: DATE, safety_status: 'approved', status: 'ready', revision: 1,
    created_at: DATE, updated_at: DATE, can_delete: true, content_url: `${BASE}/assets/${overrides.id ?? ASSET}/content`, ...overrides };
}
function menuData(name = 'Rice') { return { categories: [{ name: 'Dinner', items: [{ name, description: null, price_text: '$18', review_note: 'Verify serving size' }] }], warnings: ['Check every price'] }; }
function snapshot({ profile = {}, intervals = [], draft = null, jobs = [], assets = [] } = {}) {
  const r = restaurant(profile), etag = `"restaurant-${RID}-v${r.revision}"`;
  return { restaurant: { data: r, etag }, hours: { data: { restaurant_id: RID, restaurant_revision: r.revision, timezone: r.timezone, intervals }, etag },
    menu: { draft, jobs, model: 'vision-model', model_configured: true, input_mode: 'vision', pdf_supported: false }, assets,
    website: { agent: { id: null, revision: 0, messages: [], design_brief: '' }, versions: [], jobs: [], publication: { revision: 0, slug: null, url: null, published_version_id: null, deployment_mode: 'unconfigured' },
      model: 'website-model', model_configured: true, menu_recognition_enabled: true, menu: { revision: draft?.revision ?? 0, status: draft?.status ?? 'empty', item_count: draft?.data.categories.reduce((n, c) => n + c.items.length, 0) ?? 0 } } };
}
function snapshotWithPreview(options) {
  const current = snapshot(options);
  current.website.versions = [websiteVersion()];
  return current;
}
async function refreshFromPreview(h) {
  h.child('WebsitePanel').props.onRefreshState(); h.commit(); await h.settle();
}
function menuDraft(revision = 1) { return { revision, status: 'draft', data: menuData(), source_asset_ids: [], confirmed_at: null }; }
function action(overrides = {}) { return { id: AID, action_index: 1, tool_name: 'update_restaurant_info', arguments: {}, status: 'pending', result: { needs_user_confirmation: true, expected_restaurant_revision: 7, expected_menu_revision: 0, changes: [{ field: 'name', before: 'Cedar', after: 'Maple' }] }, ...overrides }; }
function turn(overrides = {}) { return { id: TID, restaurant_id: RID, requesting_user_id: UID, message: 'Please update my restaurant', asset_ids: [], image_consent: false, public_assets_confirmed: false,
  status: 'waiting_confirmation', error_code: null, reply: null, created_at: DATE, updated_at: DATE, actions: [action()], ...overrides }; }
function conversation(turns = [], events = []) { return { turns, events, next_cursor: events.at(-1)?.sequence ?? null, model_configured: true, usage: { calls: 0, known_calls: 0, unknown_calls: 0, total_tokens: null } }; }
function responses(readSnapshot, readConversation, write = () => { throw new Error('未预期写入'); }) {
  responder = (url, options) => {
    if (options.method === 'POST' || options.method === 'PATCH' || options.method === 'PUT') return write(url, options);
    const current = readSnapshot();
    if (url.startsWith(`${BASE}/conversation?`)) {
      const after = new URLSearchParams(url.split('?')[1]).get('after'); const state = readConversation();
      const events = state.events.filter(event => BigInt(event.sequence) > BigInt(after)); return json({ ...state, events, next_cursor: events.at(-1)?.sequence ?? null });
    }
    if (url === BASE) return json(current.restaurant.data, 200, { 'X-Resource-ETag': current.restaurant.etag, ETag: `W/${current.restaurant.etag}` });
    if (url === `${BASE}/opening-hours`) return json(current.hours.data, 200, { 'X-Resource-ETag': current.hours.etag, ETag: `W/${current.hours.etag}` });
    if (url === `${BASE}/menu`) return json(current.menu);
    if (url === `${BASE}/website`) return json(current.website);
    if (url === `${BASE}/assets?limit=20`) return json({ items: current.assets, has_more: false, next_cursor: null, storage_mode: 'local' });
    throw new Error(`未预期接口 ${url}`);
  };
}
function info(initial = snapshot()) {
  const dirty = [], conflicts = [], refreshes = [], busy = [];
  const h = hooks('AgentInfoPanel.tsx', { snapshot: initial, active: true, busy: false, stale: false,
    onBusyChange: value => busy.push(value), onDirtyChange: value => dirty.push(value), onSaved: async () => {}, onConflict: () => conflicts.push(true), onRefresh: () => refreshes.push(true) });
  return Object.assign(h, { dirty, conflicts, refreshes, busy });
}
function workspace() {
  const dirty = [];
  return Object.assign(hooks('AgentWorkspace.tsx', { id: RID, active: true, locales: ['en'], busy: false, onBusyChange() {}, onDirtyChange: value => dirty.push(value), onUpdated() {} }), { dirty });
}
function writes() { return calls.filter(call => ['POST', 'PATCH', 'PUT'].includes(call.options.method)); }
function uploads() { return writes().filter(call => call.url.startsWith(`${BASE}/assets?`)); }
function turnPosts() { return writes().filter(call => call.url === `${BASE}/conversation/turns`); }
function composer(h) { return h.elements(n => n.type === 'form' && n.props.className === 'agent-composer')[0]; }
function messageInput(h) { return h.elements(n => n.type === 'textarea')[0]; }
function enterMessage(h, value) { messageInput(h).props.onChange({ target: { value } }); h.commit(); }
function send(h, commitNow = true) { composer(h).props.onSubmit({ preventDefault() {} }); if (commitNow) h.commit(); }
function attach(h, files, method = 'picker') {
  let prevented = false;
  const preventDefault = () => { prevented = true; };
  if (method === 'drop') {
    composer(h).props.onDragOver({ dataTransfer: { types: ['Files'] }, preventDefault }); assert.equal(prevented, true);
    prevented = false; composer(h).props.onDrop({ dataTransfer: { files }, preventDefault }); assert.equal(prevented, true);
  } else if (method === 'paste') {
    messageInput(h).props.onPaste({ clipboardData: { files }, preventDefault }); assert.equal(prevented, true);
  } else {
    const input = h.elements(n => n.type === 'input' && n.props.type === 'file')[0], target = { files, value: files[0]?.name ?? '' };
    input.props.onChange({ target }); assert.equal(target.value, '', '原生选择框复位，允许重新选同名文件');
  }
  h.commit();
}
function imageFile(name = 'room.jpg', type = 'image/jpeg') { return new File(['abc'], name, { type }); }
function uploaded(file, id = ASSET) { return asset({ id, original_filename: file.name, mime_type: file.type }); }
function uploadResponse(file, id = ASSET) { return json(uploaded(file, id), 201, { 'X-Resource-ETag': `"asset-${id}-v1"` }); }
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
function runTimers(ms) { const matches = [...timers.entries()].filter(([, item]) => item.ms === ms); for (const [id, item] of matches) { timers.delete(id); item.fn(); } return matches.length; }
function menuEvent(sequence = '1') { return { sequence, type: 'tool_succeeded', turn_id: TID, payload: { action_id: AID, tool_name: 'recognize_menu', changed_blocks: ['menu'] } }; }
function recognizedTurn(overrides = {}) { return turn({ status: 'succeeded', actions: [action({ tool_name: 'recognize_menu', status: 'succeeded', result: { job_id: JID, pending_job: true, changed_blocks: ['menu'], status: 'queued' } })], ...overrides }); }
function menuJob(status, overrides = {}) { return { id: JID, status, result_revision: status === 'succeeded' ? 1 : null, error_code: status === 'failed' ? 'AI_OUTPUT_INVALID' : null, created_at: DATE, ...overrides }; }
const legacyWebsiteReply = 'Website generation is queued and will create a new candidate version. Review the result in the website panel. Nothing has been published.';
function websiteJob(status, overrides = {}) { return { id: WJID, kind: 'generate', status, result_version_id: status === 'succeeded' ? WVID : null, error_code: status === 'failed' ? 'WEBSITE_HTML_INVALID' : null, created_at: DATE, ...overrides }; }
function websiteVersion(overrides = {}) { return { id: WVID, restaurant_id: RID, version_number: 1, summary: 'Saved candidate', checksum: 'a'.repeat(64), asset_ids: [], created_at: DATE, ...overrides }; }
function websiteAction(overrides = {}) { return action({ tool_name: 'generate_website', status: 'succeeded', result: { job_id: WJID, status: 'queued', pending_job: true, changed_blocks: ['website'], await_website_result: true, ...overrides } }); }
function turnProgress(h) { return h.elements(n => n.type === 'p' && n.props.role === 'status').map(content); }
function replies(h) { return h.elements(n => n.type === 'p' && n.props.className === 'agent-reply').map(content); }
before(() => {
  const compile = (module, filename) => module._compile(source(filename), filename); Module._extensions['.ts'] = compile; Module._extensions['.tsx'] = compile; Module._extensions['.css'] = () => {};
  transport = require(resolve(root, 'src/api.ts'));
});
beforeEach(() => {
  calls = []; timers = new Map(); storage = new Map(); counter = 0; unexpected = []; streamCalls = [];
  streamResponder = ({ signal }) => new Promise((_, reject) => {
    const abort = () => reject(new DOMException('测试取消', 'AbortError'));
    signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
  });
  const listenerTarget = () => {
    const target = new EventTarget();
    return { addEventListener: target.addEventListener.bind(target), removeEventListener: target.removeEventListener.bind(target), dispatchEvent: target.dispatchEvent.bind(target) };
  };
  globalThis.window = { ...listenerTarget(), setTimeout(fn, ms) { const id = ++counter; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } };
  globalThis.document = { ...listenerTarget(), hidden: false };
  globalThis.sessionStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  responder = () => { throw new Error('未配置测试响应'); };
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options }); if (url === '/api/v1/auth/csrf') return json({ csrf_token: CSRF });
    try { return responder(String(url), options); } catch (error) { unexpected.push(error.message); throw error; }
  };
  transport.clearCsrf();
});
afterEach(async () => {
  for (const h of [...harnesses].reverse()) h.unmount(); await tick();
  assert.deepEqual(unexpected, []); assert.equal(timers.size, 0, '轮询和请求计时器必须释放'); transport.clearCsrf();
});
after(() => {
  for (const [key, handler] of Object.entries(extensions)) { if (handler) Module._extensions[key] = handler; else delete Module._extensions[key]; }
  for (const [key, descriptor] of Object.entries(globals)) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key]; }
});

test('Info已打开：Agent新名称与版本被干净采用，不误报dirty或保存旧名称', () => {
  const h = info(); h.setProps({ snapshot: snapshot({ profile: { name: 'Maple', revision: 8 } }) });
  assert.equal(h.input('agent-name').props.value, 'Maple'); assert.equal(h.dirty.at(-1), false); assert.equal(h.dirty.includes(true), false);
  assert.equal(h.button('Save details').props.disabled, true); assert.equal(h.conflicts.length, 0); assert.equal(writes().length, 0);
});
test('Info独立基线：未提交本地修改在新版本到来时保留，即时dirty回调且保存被保护', () => {
  const h = info(); h.change('agent-name', 'Local name', false); assert.equal(h.dirty.at(-1), true, '用户事件内立即报告脏稿');
  h.setProps({ snapshot: snapshot({ profile: { name: 'Server name', revision: 8 } }) });
  assert.equal(h.input('agent-name').props.value, 'Local name'); assert.equal(h.dirty.at(-1), true); assert.equal(h.conflicts.length, 1);
  assert.equal(h.elements(n => n.type === 'fieldset')[0].props.disabled, true);
  h.elements(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} }); h.commit(); assert.equal(writes().length, 0);
  h.click('Discard manual edits'); assert.equal(h.refreshes.length, 1); assert.equal(h.input('agent-name').props.value, 'Local name');
  h.click('Discard and reload…'); assert.equal(h.refreshes.length, 2);
  const fresh = info(snapshot({ profile: { name: 'Server name', revision: 8 } })); assert.equal(fresh.input('agent-name').props.value, 'Server name'); assert.equal(fresh.dirty.at(-1), false);
});
for (const block of ['hours', 'menu']) test(`Info干净${block}采用新基线，已有人工确认同时失效`, () => {
  const old = snapshot({ draft: menuDraft() }); const h = info(old);
  const review = h.elements(n => n.type === 'input' && n.props.type === 'checkbox')[0]; review.props.onChange({ target: { checked: true } }); h.commit();
  const next = block === 'hours' ? snapshot({ draft: menuDraft(), profile: { revision: 8 }, intervals: [{ weekday: 1, opens_at_local: '10:00', closes_at_local: '20:00', closes_day_offset: 0, accepts_requests: false, sort_order: 0 }] }) : snapshot({ draft: { ...menuDraft(2), data: menuData('Noodles') } });
  h.setProps({ snapshot: next }); assert.equal(h.dirty.at(-1), false); assert.equal(h.dirty.includes(true), false);
  assert.equal(h.button('Confirm saved menu').props.disabled, true);
  if (block === 'hours') assert.ok(h.elements(n => n.type === 'input' && n.props.value === '10:00').length);
  else assert.ok(h.elements(n => n.type === 'input' && n.props.value === 'Noodles').length);
});
for (const block of ['hours', 'menu']) test(`Info人工${block}编辑立即报告并在服务端新版本下保留`, () => {
  const old = snapshot({ draft: menuDraft(), intervals: [{ weekday: 1, opens_at_local: '10:00', closes_at_local: '20:00', closes_day_offset: 0, accepts_requests: false, sort_order: 0 }] }); const h = info(old);
  const input = h.elements(n => n.type === 'input' && n.props.value === (block === 'hours' ? '10:00' : 'Rice'))[0];
  input.props.onChange({ target: { value: block === 'hours' ? '11:00' : 'Local dish' } }); assert.equal(h.dirty.at(-1), true);
  h.setProps({ snapshot: snapshot({ profile: { revision: 8 }, draft: menuDraft(2) }) });
  assert.ok(h.elements(n => n.type === 'input' && n.props.value === (block === 'hours' ? '11:00' : 'Local dish')).length);
  assert.ok(h.elements(n => n.type === 'fieldset').every(n => n.props.disabled)); assert.equal(writes().length, 0);
});
test('Info 保存营业时间时保留原兼容值，新时段使用 false，界面不展示逐段预约开关', async () => {
  const old = { weekday: 1, opens_at_local: '10:00', closes_at_local: '20:00', closes_day_offset: 0, accepts_requests: true, sort_order: 0 };
  const initial = snapshot({ intervals: [old] }), h = info(initial);
  assert.doesNotMatch(h.text(), /Accept reservation requests/);
  const setTime = (index, value) => { h.elements(n => n.type === 'input' && n.props.type === 'time')[index].props.onChange({ target: { value } }); h.commit(); };
  setTime(0, '11:00'); h.click('Add interval'); setTime(2, '08:00'); setTime(3, '10:00');
  const intervals = [{ ...old, opens_at_local: '11:00' }, { ...old, opens_at_local: '08:00', closes_at_local: '10:00', accepts_requests: false, sort_order: 1 }];
  responder = (url, options) => {
    assert.equal(url, `${BASE}/opening-hours`); assert.equal(options.method, 'PUT');
    assert.equal(options.headers.get('If-Match'), initial.hours.etag);
    assert.deepEqual(JSON.parse(options.body), { intervals });
    const saved = snapshot({ profile: { revision: 8 }, intervals }).hours;
    return json(saved.data, 200, { 'X-Resource-ETag': saved.etag });
  };
  assert.equal(h.button('Save hours').props.disabled, false);
  h.elements(n => n.type === 'form')[1].props.onSubmit({ preventDefault() {} }); h.commit(); await h.settle();
  assert.equal(writes().length, 1); assert.deepEqual(h.conflicts, []);
});
test('Info干净采用后首次人工保存提交新强ETag和用户修改，而非旧资料', async () => {
  const h = info(); const fresh = snapshot({ profile: { name: 'Maple', revision: 8 } }); h.setProps({ snapshot: fresh });
  h.change('agent-description', 'Local description');
  responder = (url, options) => { assert.equal(url, BASE); assert.equal(options.headers.get('If-Match'), fresh.restaurant.etag); assert.deepEqual(JSON.parse(options.body), { description: 'Local description' }); return json(restaurant({ name: 'Maple', description: 'Local description', revision: 9 }), 200, { 'X-Resource-ETag': `"restaurant-${RID}-v9"` }); };
  h.elements(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} }); h.commit(); await h.settle(); assert.equal(writes().length, 1);
});
test('初始明确名称仅聊天；输入、普通AI文字及无写入读取不能展开Info', async () => {
  const current = snapshot({ profile: { name: 'Explicit name' } }); let state = conversation(); responses(() => current, () => state);
  const h = workspace(); await h.settle(); assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.match(h.text(), /Start with your menu/);
  h.elements(n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Please help' } }); h.commit(); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  state = conversation([turn({ status: 'succeeded', actions: [], reply: '<b>Only a reply</b>' })]); h.setProps({ active: false }); h.setProps({ active: true }); await h.settle();
  assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(writes().length, 0); assert.ok(h.text().includes('<b>Only a reply</b>'));
});
test('聊天底部不显示常驻结果检查或模型用量，只在读取失败时允许只读恢复', async () => {
  const state = { ...conversation([turn({ status: 'succeeded', actions: [], reply: 'Saved candidate is ready.' })]),
    usage: { calls: 2, known_calls: 1, unknown_calls: 1, total_tokens: 1234 } };
  responses(() => snapshot(), () => state);
  const read = responder;
  let failReading = false;
  responder = (url, options) => failReading && url.startsWith(`${BASE}/conversation?`)
    ? json({ code: 'SERVICE_UNAVAILABLE' }, 503) : read(url, options);
  const h = workspace(); await h.settle();
  assert.ok(composer(h)); assert.match(h.text(), /Saved candidate is ready/);
  assert.doesNotMatch(h.text(), /Check result|Recorded model usage|1234 known tokens/);
  failReading = true;
  h.setProps({ active: false }); h.setProps({ active: true }); await h.settle();
  assert.ok(h.button('Check result'));
  failReading = false;
  h.click('Check result'); await h.settle();
  assert.doesNotMatch(h.text(), /Check result|Recorded model usage/);
  assert.equal(writes().length, 0);
});
test('已有真实网站但仅名称：默认Preview可切Info编辑名称，无网站时仍不展示右栏', async () => {
  const current = snapshot({ profile: { timezone: null } });
  current.website.versions = [{ id: `wsv_${'v'.repeat(24)}`, restaurant_id: RID, version_number: 1, summary: 'Saved draft', checksum: 'a'.repeat(64), asset_ids: [], created_at: DATE }];
  responses(() => current, () => conversation());
  const parent = workspace(); assert.equal(parent.elements(n => n.type === 'aside').length, 0, '授权读取前不显示假资料'); await parent.settle();
  assert.equal(parent.elements(n => n.type === 'aside').length, 1); assert.equal(parent.button('Preview').props['aria-pressed'], true);
  assert.notEqual(parent.button('Info').props.disabled, true);
  const infoContainer = () => parent.elements(n => n.type === 'div' && n.props.children?.type?.name === 'AgentInfoPanel')[0];
  assert.equal(infoContainer().props.hidden, true); parent.click('Info'); assert.equal(infoContainer().props.hidden, false);
  const child = hooks('AgentInfoPanel.tsx', parent.child('AgentInfoPanel').props);
  assert.equal(child.input('agent-name').props.value, 'Cedar'); assert.equal(child.elements(n => n.type === 'fieldset')[0].props.disabled, false);
  child.change('agent-name', 'Edited name'); parent.commit(); assert.equal(child.input('agent-name').props.value, 'Edited name'); assert.equal(parent.dirty.at(-1), true);
  parent.click('Preview'); assert.equal(infoContainer().props.hidden, true); parent.click('Info'); assert.equal(infoContainer().props.hidden, false);
  assert.equal(child.input('agent-name').props.value, 'Edited name'); assert.equal(writes().length, 0, '切换和编辑不会假造持久写入');
  child.unmount(); parent.unmount();
  responses(() => snapshot({ profile: { timezone: null } }), () => conversation()); const empty = workspace(); await empty.settle();
  assert.equal(empty.elements(n => n.type === 'aside').length, 0); assert.equal(empty.elements(n => typeof n.type === 'function' && n.type.name === 'AgentInfoPanel').length, 0);
});
test('既有非平凡Info保持开放：Agent已提交新名称同步干净子编辑器', async () => {
  let current = snapshot({ profile: { description: 'Existing facts' } }), state = conversation([turn({ status: 'running', actions: [] })]); responses(() => current, () => state);
  const parent = workspace(); await parent.settle(); const child = hooks('AgentInfoPanel.tsx', parent.child('AgentInfoPanel').props);
  current = snapshot({ profile: { name: 'Maple', description: 'Existing facts', revision: 8 } });
  state = conversation([turn({ status: 'succeeded', actions: [action({ status: 'succeeded', result: { changed_blocks: ['restaurant'], restaurant_revision: 8 } })] })], [{ sequence: '1', type: 'tool_succeeded', turn_id: TID, payload: { action_id: AID, tool_name: 'update_restaurant_info', changed_blocks: ['restaurant'] } }]);
  assert.equal(runTimers(2000), 1); await parent.settle(); child.setProps(parent.child('AgentInfoPanel').props); parent.commit();
  assert.equal(child.input('agent-name').props.value, 'Maple'); assert.equal(parent.dirty.at(-1), false); assert.equal(child.button('Save details').props.disabled, true); assert.equal(writes().length, 0);
});
test('父子即时dirty：晚服务端版本不覆盖编辑，必须显式刷新确认后才采用', async () => {
  let current = snapshotWithPreview({ profile: { description: 'Existing facts' } }); responses(() => current, () => conversation([turn({ status: 'succeeded', actions: [] })]));
  const parent = workspace(); await parent.settle(); const child = hooks('AgentInfoPanel.tsx', parent.child('AgentInfoPanel').props);
  child.change('agent-name', 'Local name', false); parent.commit(); assert.equal(parent.dirty.at(-1), true);
  current = snapshotWithPreview({ profile: { name: 'Server name', description: 'Existing facts', revision: 8 } }); await refreshFromPreview(parent);
  child.commit(); child.setProps(parent.child('AgentInfoPanel').props);
  assert.equal(child.input('agent-name').props.value, 'Local name'); assert.equal(parent.child('AgentInfoPanel').props.stale, true);
  child.elements(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} }); child.commit(); assert.equal(writes().length, 0);
  parent.click('Discard and reload…'); assert.equal(parent.child('AgentInfoPanel').props.snapshot.restaurant.data.name, 'Cedar');
  parent.click('Discard and reload'); await parent.settle();
  const fresh = parent.child('AgentInfoPanel'); assert.equal(fresh.props.snapshot.restaurant.data.name, 'Server name'); assert.equal(fresh.props.stale, false);
  child.unmount(); const nextChild = hooks('AgentInfoPanel.tsx', fresh.props); parent.commit(); assert.equal(nextChild.input('agent-name').props.value, 'Server name'); assert.equal(parent.dirty.at(-1), false);
});
for (const status of ['waiting_confirmation', 'queued', 'running']) test(`恢复未知cancel：${status}只在用户点击且GET核查后重试原ID/空正文`, async () => {
  storage.set(`conversation-attempt:${RID}`, JSON.stringify({ kind: 'cancel', restaurantId: RID, turnId: TID, body: {} }));
  let state = conversation([turn({ status })]); responses(() => snapshot(), () => state, (url, options) => { assert.equal(url, `${BASE}/conversation/turns/${TID}/cancel`); assert.equal(options.body, '{}'); state = conversation([turn({ status: 'cancelled' })]); return json(null, 204); });
  const h = workspace(); await h.settle(); assert.equal(writes().length, 0); assert.equal(storage.size, 1);
  const before = calls.length; h.click('Retry original cancel'); await h.settle();
  const subsequent = calls.slice(before); assert.ok(subsequent[0].url.endsWith('/conversation?after=0'), '先读取真实状态'); assert.equal(writes().length, 1); assert.equal(storage.size, 0); assert.equal(h.elements(n => n.type === 'button' && content(n) === 'Retry original cancel').length, 0);
});
for (const status of ['cancelled', 'succeeded', 'failed']) test(`恢复cancel已终态${status}：只读自动清原记录，不自动POST`, async () => {
  storage.set(`conversation-attempt:${RID}`, JSON.stringify({ kind: 'cancel', restaurantId: RID, turnId: TID, body: {} }));
  responses(() => snapshot(), () => conversation([turn({ status })])); const h = workspace(); await h.settle(); assert.equal(storage.size, 0); assert.equal(writes().length, 0); assert.equal(h.elements(n => n.type === 'button' && content(n) === 'Retry original cancel').length, 0);
});
test('手动cancel预检发现已成功：清跟踪不再重发取消，也不取消其他turn', async () => {
  storage.set(`conversation-attempt:${RID}`, JSON.stringify({ kind: 'cancel', restaurantId: RID, turnId: TID, body: {} }));
  let state = conversation([turn()]); responses(() => snapshot(), () => state); const h = workspace(); await h.settle();
  state = conversation([turn({ status: 'succeeded' }), turn({ id: `ctn_${'o'.repeat(24)}` })]); h.click('Retry original cancel'); await h.settle(); assert.equal(writes().length, 0); assert.equal(storage.size, 0);
});
for (const phase of ['preflight', 'post']) test(`未知cancel后${phase}403：原记录仍可再次手动核查，不永久锁死`, async () => {
  storage.set(`conversation-attempt:${RID}`, JSON.stringify({ kind: 'cancel', restaurantId: RID, turnId: TID, body: {} }));
  let fail = false; responses(() => snapshot(), () => conversation([turn()]), () => fail ? json({ code: 'CSRF_REQUIRED' }, 403) : json(null, 204));
  const baseResponder = responder;
  responder = (url, options) => fail && phase === 'preflight' && url.endsWith('/conversation?after=0') ? json({ code: 'FORBIDDEN' }, 403) : baseResponder(url, options);
  const h = workspace(); await h.settle(); fail = true; h.click('Retry original cancel'); await h.settle();
  assert.equal(storage.size, 1); assert.equal(h.button('Retry original cancel').props.disabled, false); assert.equal(writes().length, phase === 'post' ? 1 : 0);
  fail = false; h.click('Retry original cancel'); await h.settle(); assert.equal(writes().length, phase === 'post' ? 2 : 1);
});
test('首次cancel403明确拒绝：不误报终态，允许再次显式取消，无自动重试', async () => {
  responses(() => snapshot(), () => conversation([turn()]), () => json({ code: 'CSRF_REQUIRED' }, 403));
  const h = workspace(); await h.settle(); h.click('Cancel turn…'); h.click('Confirm cancellation'); await h.settle();
  assert.equal(writes().length, 1); assert.equal(storage.size, 0); assert.equal(h.button('Confirm cancellation').props.disabled, false);
});
test('首次cancel超时且仍待确认：保留原ID，可手动GET后重试，不自动POST', async () => {
  let fail = true, state = conversation([turn()]);
  responses(() => snapshot(), () => state, (url, options) => fail ? new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('测试超时', 'AbortError')), { once: true })) : (state = conversation([turn({ status: 'cancelled' })]), json(null, 204)));
  const h = workspace(); await h.settle(); h.click('Cancel turn…'); h.click('Confirm cancellation'); await h.settle();
  assert.equal(runTimers(20000), 1); await h.settle(); assert.equal(writes().length, 1); assert.equal(storage.size, 1); assert.equal(h.button('Retry original cancel').props.disabled, false); assert.equal(h.elements(n => n.props.role === 'dialog').length, 0, '原取消弹窗不能遮挡手动重试入口');
  const original = JSON.parse(storage.values().next().value); assert.equal(original.turnId, TID); assert.deepEqual(original.body, {});
  fail = false; h.click('Retry original cancel'); await h.settle(); assert.equal(writes().length, 2); assert.equal(storage.size, 0); assert.equal(h.elements(n => n.props.role === 'dialog').length, 0);
});
test('首次cancel响应丢失但服务端已终态：复读清记录与弹窗，无取消重放', async () => {
  let state = conversation([turn()]); responses(() => snapshot(), () => state, () => { state = conversation([turn({ status: 'cancelled' })]); return Promise.reject(new Error('模拟取消响应丢失')); });
  const h = workspace(); await h.settle(); h.click('Cancel turn…'); h.click('Confirm cancellation'); await h.settle();
  assert.equal(writes().length, 1); assert.equal(storage.size, 0); assert.equal(h.elements(n => n.props.role === 'dialog').length, 0);
});
test('快速识图在下次读取前成功：无观察到active job仍以原jobID及真实草稿修订打开Info', async () => {
  let current = snapshot(), state = conversation([turn({ status: 'running', actions: [] })]); responses(() => current, () => state); const h = workspace(); await h.settle(); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  current = snapshot({ draft: menuDraft(), jobs: [{ id: JID, status: 'succeeded', error_code: null, result_revision: 1, created_at: DATE }] }); state = conversation([recognizedTurn()], [menuEvent()]);
  assert.equal(runTimers(2000), 1); await h.settle(); assert.equal(h.child('AgentInfoPanel').props.snapshot.menu.draft.data.categories[0].items[0].name, 'Rice'); assert.equal(h.button('Info').props['aria-pressed'], true); assert.equal(writes().length, 0);
});
for (const failure of ['queued', 'failed', 'wrong-id', 'no-draft', 'wrong-revision']) test(`菜单入队不能假称真实写入：${failure}不展开Info`, async () => {
  let current = snapshot(), state = conversation([turn({ status: 'running', actions: [] })]); responses(() => current, () => state); const h = workspace(); await h.settle();
  const job = { id: failure === 'wrong-id' ? `mnj_${'x'.repeat(24)}` : JID, status: failure === 'queued' ? 'queued' : failure === 'failed' ? 'failed' : 'succeeded', error_code: failure === 'failed' ? 'AI_OUTPUT_INVALID' : null, result_revision: failure === 'queued' || failure === 'failed' ? null : failure === 'wrong-revision' ? 2 : 1, created_at: DATE };
  current = snapshot({ draft: failure === 'no-draft' ? null : menuDraft(), jobs: [job] }); state = conversation([recognizedTurn()], [menuEvent()]); assert.equal(runTimers(2000), 1); await h.settle();
  assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(writes().length, 0);
});
test('快速菜单成功既有action无增量事件：原jobID触发只读新菜单，不依赖active观察', async () => {
  let current = snapshot(), state = conversation([turn({ status: 'running', actions: [] })]); responses(() => current, () => state); const h = workspace(); await h.settle();
  current = snapshot({ draft: menuDraft(), jobs: [{ id: JID, status: 'succeeded', result_revision: 1, error_code: null, created_at: DATE }] }); state = conversation([recognizedTurn()]);
  assert.equal(runTimers(2000), 1); await h.settle(); assert.equal(h.child('AgentInfoPanel').props.snapshot.menu.draft.revision, 1); assert.equal(writes().length, 0);
});
test('截图轮次只显示一条真实进度：读截图、关联菜单排队及执行、准备回复、实际finish', async () => {
  const assets = [asset()], attachment = { asset_ids: [ASSET], image_consent: true };
  let current = snapshot({ assets }), state = conversation([turn({ ...attachment, status: 'queued', actions: [] })]);
  responses(() => current, () => state);
  const h = workspace(); await h.settle(); enterMessage(h, 'Follow-up');
  const poll = async () => { assert.equal(runTimers(2000), 1); await h.settle(); };
  assert.deepEqual(turnProgress(h), []);
  state = conversation([turn({ ...attachment, status: 'running', actions: [action({ tool_name: 'read_workspace', status: 'succeeded', result: {} })] })]);
  await poll(); assert.deepEqual(turnProgress(h), ['Reading screenshots…']); assert.deepEqual(replies(h), []);
  assert.doesNotMatch(h.text(), /Working ·/);
  state = conversation([recognizedTurn({ ...attachment, status: 'running' })]);
  for (const status of ['queued', 'running']) {
    current = snapshot({ assets, jobs: [menuJob(status)] });
    await poll(); assert.deepEqual(turnProgress(h), ['Reading menu…']); assert.deepEqual(replies(h), []);
    assert.doesNotMatch(h.text(), /Background tools are working|Working ·/);
    assert.match(h.text(), new RegExp(`Starting menu recognition · ${status}`));
    assert.equal(h.button('Send').props.disabled, true);
  }
  current = snapshot({ assets, draft: menuDraft(), jobs: [menuJob('succeeded')] });
  await poll(); assert.deepEqual(turnProgress(h), ['Preparing reply…']); assert.deepEqual(replies(h), []);
  assert.equal(h.child('AgentInfoPanel').props.snapshot.menu.draft.status, 'draft');
  const reply = 'I saved an unconfirmed draft with one dish.';
  const finish = action({ id: `cac_${'f'.repeat(24)}`, action_index: 2, tool_name: 'finish', status: 'succeeded', result: { reply } });
  state = conversation([recognizedTurn({ ...attachment, reply, actions: [...recognizedTurn().actions, finish] })]);
  await poll(); assert.deepEqual(turnProgress(h), []); assert.deepEqual(replies(h), [reply]);
  assert.equal(h.button('Send').props.disabled, false); assert.equal(runTimers(2000), 0); assert.equal(writes().length, 0);
});

test('未找到关联菜单任务不从入队回执推断进度；其它后台任务仍显示，已有活动工具时不提示读截图', async () => {
  const unrelatedId = `mnj_${'x'.repeat(24)}`, assets = [asset()], unrelated = menuJob('running', { id: unrelatedId });
  let current = snapshot({ assets, jobs: [unrelated] }), state = conversation([recognizedTurn({ asset_ids: [ASSET], status: 'running' })]);
  responses(() => current, () => state); const h = workspace(); await h.settle();
  assert.deepEqual(turnProgress(h), []); assert.deepEqual(replies(h), []);
  assert.match(h.text(), /Background tools are working/);
  assert.match(h.text(), /Menu recognition · running/); assert.ok(!h.text().includes(unrelatedId));
  current = snapshot({ assets, jobs: [unrelated, menuJob('running')] });
  assert.equal(runTimers(2000), 1); await h.settle(); assert.deepEqual(turnProgress(h), ['Reading menu…']);
  const [background] = h.elements(n => n.type === 'details' && content(n).startsWith('Background tools are working'));
  assert.match(content(background), /Menu recognition · running/); assert.deepEqual(h.elements(n=>n.key===unrelatedId).map(n=>n.type), ["p"]); assert.doesNotMatch(content(background), new RegExp(JID));
  state = conversation([turn({ asset_ids: [ASSET], status: 'running', actions: [action({ tool_name: 'read_workspace', result: null })] })]);
  assert.equal(runTimers(2000), 1); await h.settle(); assert.deepEqual(turnProgress(h), []);
  assert.match(h.text(), /Working · 1/); assert.equal(writes().length, 0);
});

for (const outcome of ['succeeded', 'failed', 'unrelated', 'different-reply']) test(`旧菜单入队回复只按精确文案及真关联终态替换：${outcome}`, async () => {
  const legacyReply = 'Menu recognition is queued. The result will be an unconfirmed draft. Review it in the menu panel and explicitly confirm it.';
  const reply = outcome === 'different-reply' ? `${legacyReply} Thanks.` : legacyReply;
  let current = snapshot({ jobs: [menuJob('queued')] });
  responses(() => current, () => conversation([recognizedTurn({ reply })]));
  const h = workspace(); await h.settle();
  assert.deepEqual(turnProgress(h), []); assert.deepEqual(replies(h), [reply]);
  assert.match(h.text(), /Background tools are working/, '已结束的旧轮次不会占用行内进度');
  const job = outcome === 'failed' ? menuJob('failed') : menuJob('succeeded', outcome === 'unrelated' ? { id: `mnj_${'x'.repeat(24)}` } : {});
  current = snapshot({ draft: job.status === 'succeeded' ? menuDraft() : null, jobs: [job] });
  assert.equal(runTimers(2000), 1); await h.settle();
  assert.deepEqual(turnProgress(h), []); assert.doesNotMatch(h.text(), /Background tools are working/);
  assert.deepEqual(replies(h), ['succeeded', 'failed'].includes(outcome) ? [] : [reply]);
  if (outcome === 'succeeded') assert.match(h.text(), /Menu recognition completed\./);
  else if (outcome === 'failed') assert.match(h.text(), /Menu recognition failed\./);
  else assert.doesNotMatch(h.text(), /Menu recognition (completed|failed)\./);
  assert.equal(writes().length, 0);
});

test('截图建站同轮等待：入队只显示进度，真实候选出现后打开预览，最后保留模型总结', async () => {
  const assets = [asset()], old = websiteVersion({ id: `wsv_${'o'.repeat(24)}` }), candidate = websiteVersion({ version_number: 2 });
  const attachment = { asset_ids: [ASSET], image_consent: true, status: 'running' };
  const unrelated = websiteJob('running', { id: `wsj_${'x'.repeat(24)}`, kind: 'chat' });
  const current = snapshot({ assets }); current.website.versions = [old];
  let state = conversation([turn({ ...attachment, actions: [] })]);
  responses(() => current, () => state); const h = workspace(); await h.settle();
  const poll = async () => { assert.equal(runTimers(2000), 1); await h.settle(); };
  assert.deepEqual(turnProgress(h), ['Reading screenshots…']); h.click('Back to chat');
  state = conversation([turn({ ...attachment, actions: [websiteAction()] })]);
  await poll(); assert.deepEqual(turnProgress(h), ['Building website…']); assert.deepEqual(replies(h), []);
  assert.equal(h.child('WebsitePanel').key, old.id); assert.ok(h.button('Open Preview'));
  current.website.jobs = [websiteJob('running'), unrelated];
  await poll(); assert.deepEqual(turnProgress(h), ['Building website…']);
  assert.doesNotMatch(h.text(), /Starting website generation · succeeded|Working ·/);
  assert.match(h.text(), /Starting website generation · running/);
  const [background] = h.elements(n => n.type === 'details' && content(n).startsWith('Background tools are working'));
  assert.match(content(background), /Website generation · running/); assert.ok(!content(background).includes(unrelated.id)); assert.doesNotMatch(content(background), new RegExp(WJID));
  assert.deepEqual(h.child('WebsitePanel').props.managedState.jobs.map(job => job.id), [unrelated.id]);
  current.website.jobs = [websiteJob('succeeded')]; current.website.versions = [candidate, old];
  await poll(); assert.deepEqual(turnProgress(h), ['Preparing reply…']); assert.deepEqual(replies(h), []);
  assert.equal(h.button('Preview').props['aria-pressed'], true); assert.equal(h.child('WebsitePanel').key, candidate.id);
  const reply = 'I created a saved preview with your restaurant details. Nothing was published.';
  const finish = action({ id: `cac_${'f'.repeat(24)}`, action_index: 2, tool_name: 'finish', status: 'succeeded', result: { reply } });
  const receipt = websiteAction({ website_outcome: { status: 'succeeded', version_id: WVID } });
  state = conversation([turn({ ...attachment, status: 'succeeded', reply, actions: [receipt, finish] })]);
  await poll(); assert.deepEqual(turnProgress(h), []); assert.deepEqual(replies(h), [reply]);
  assert.equal(h.child('WebsitePanel').key, candidate.id); assert.equal(runTimers(2000), 0); assert.equal(writes().length, 0);
});

test('网站失败回执先于私有状态也能结束等待，保留旧预览及最终回复', async () => {
  const old = websiteVersion(), current = snapshot({ profile: { description: 'Saved facts' } });
  current.website.versions = [old]; current.website.jobs = [websiteJob('running')];
  let state = conversation([turn({ status: 'running', actions: [websiteAction()] })]);
  responses(() => current, () => state); const h = workspace(); await h.settle(); h.click('Info');
  const receipt = websiteAction({ website_outcome: { status: 'failed', error_code: 'WEBSITE_HTML_INVALID' } });
  state = conversation([turn({ status: 'running', actions: [receipt] })]);
  assert.equal(runTimers(2000), 1); await h.settle(); assert.deepEqual(turnProgress(h), ['Preparing reply…']);
  assert.equal(h.button('Info').props['aria-pressed'], true); assert.equal(h.child('WebsitePanel').key, old.id);
  assert.doesNotMatch(h.text(), /Background tools are working/);
  current.website.jobs = [websiteJob('failed')];
  const reply = 'The design could not be saved. Your previous version is unchanged.';
  state = conversation([turn({ status: 'succeeded', reply, actions: [receipt] })]);
  assert.equal(runTimers(2000), 1); await h.settle();
  assert.deepEqual(turnProgress(h), []); assert.deepEqual(replies(h), [reply]); assert.match(h.text(), /Website generation failed\./);
  assert.deepEqual(h.child('WebsitePanel').props.managedState.versions.map(version => version.id), [old.id]);
  assert.equal(runTimers(2000), 0); assert.equal(writes().length, 0);
});

test('回执中的成功版本 ID 不是预览：必须等私有状态出现实际候选', async () => {
  const current = snapshot(); let state = conversation([turn({ status: 'running', actions: [] })]);
  responses(() => current, () => state); const h = workspace(); await h.settle();
  const receipt = websiteAction({ website_outcome: { status: 'succeeded', version_id: WVID } });
  state = conversation([turn({ status: 'running', actions: [receipt] })]);
  assert.equal(runTimers(2000), 1); await h.settle(); assert.deepEqual(turnProgress(h), ['Preparing reply…']);
  assert.equal(h.elements(n => n.type === 'aside').length, 0);
  current.website.versions = [websiteVersion()]; current.website.jobs = [websiteJob('succeeded')];
  const reply = 'The preview contains your new website.';
  state = conversation([turn({ status: 'succeeded', reply, actions: [receipt] })]);
  assert.equal(runTimers(2000), 1); await h.settle();
  assert.deepEqual(replies(h), [reply]); assert.equal(h.button('Preview').props['aria-pressed'], true);
  assert.equal(h.child('WebsitePanel').key, WVID);
});

test('旧建站回复只显示关联任务的真实状态，旧轮次的任务不抑制后台状态', async () => {
  const current = snapshot(); current.website.jobs = [websiteJob('queued')];
  responses(() => current, () => conversation([turn({ status: 'succeeded', reply: legacyWebsiteReply, actions: [websiteAction({ await_website_result: false })] })]));
  const h = workspace(); await h.settle(); assert.deepEqual(turnProgress(h), []);
  assert.doesNotMatch(h.text(), /will create a new candidate/); assert.match(h.text(), /Website generation is queued\./);
  assert.match(h.text(), /Background tools are working/); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  current.website.jobs = [websiteJob('succeeded')]; current.website.versions = [websiteVersion()];
  assert.equal(runTimers(2000), 1); await h.settle(); assert.match(h.text(), /Website generation completed\./);
  assert.equal(h.button('Preview').props['aria-pressed'], true); assert.doesNotMatch(h.text(), /Background tools are working/);
  assert.equal(writes().length, 0);
});

test('旧建站任务不在私有列表时按 ID 跟踪到终态，也不误开放写入', async () => {
  const current = snapshot(); current.website.versions = [websiteVersion()];
  let status = 'running';
  responses(() => current, () => conversation([turn({ status: 'succeeded', reply: legacyWebsiteReply, actions: [websiteAction({ await_website_result: false })] })]));
  const fallback = responder, jobPath = `${BASE}/website/jobs/${WJID}`;
  responder = (url, options) => url === jobPath ? json(websiteJob(status)) : fallback(url, options);
  const h = workspace(); await h.settle(); enterMessage(h, 'Follow-up');
  assert.match(h.text(), /Website generation is running\./); assert.equal(h.button('Send').props.disabled, true);
  assert.equal(h.child('WebsitePanel').props.busy, true);
  status = 'succeeded'; assert.equal(runTimers(2000), 1); await h.settle();
  assert.match(h.text(), /Website generation completed\./); assert.equal(h.button('Send').props.disabled, false);
  assert.equal(calls.filter(call => call.url === jobPath).length, 2); assert.equal(runTimers(2000), 0);
});

for (const outcome of ['failed', 'missing', 'wrong-id', 'no-version', 'model-summary', 'exact-model-summary']) test(`旧建站精确回执查询与结果保护：${outcome}`, async () => {
  const current = snapshot(), summary = outcome === 'model-summary' ? `${legacyWebsiteReply} Thanks.` : legacyWebsiteReply;
  const isModelSummary = outcome.endsWith('model-summary');
  current.website.versions = [websiteVersion()];
  current.website.jobs = [websiteJob('succeeded', { id: `wsj_${'x'.repeat(24)}` })];
  const finish = action({ id: `cac_${'f'.repeat(24)}`, action_index: 2, tool_name: 'finish', status: 'succeeded', result: { reply: summary } });
  responses(() => current, () => conversation([turn({ status: 'succeeded', reply: summary,
    actions: [websiteAction({ await_website_result: false }), ...(outcome === 'exact-model-summary' ? [finish] : [])] })]));
  const fallback = responder, jobPath = `${BASE}/website/jobs/${WJID}`;
  responder = (url, options) => url !== jobPath ? fallback(url, options) : outcome === 'missing' ? json({ code: 'NOT_FOUND' }, 404)
    : json(websiteJob(outcome === 'failed' ? 'failed' : 'succeeded', outcome === 'wrong-id' ? { id: current.website.jobs[0].id } : outcome === 'no-version' ? { result_version_id: null } : {}));
  const h = workspace(); await h.settle();
  assert.equal(calls.filter(call => call.url === jobPath).length, isModelSummary ? 0 : 1);
  assert.deepEqual(replies(h), isModelSummary ? [summary] : []);
  assert.doesNotMatch(h.text(), /Website generation completed\./);
  if (outcome === 'failed') assert.match(h.text(), /Website generation failed\./);
  else if (!isModelSummary) assert.match(h.text(), /Website generation result is unavailable\./);
  assert.equal(h.child('WebsitePanel').key, WVID); assert.equal(runTimers(2000), 0); assert.equal(writes().length, 0);
});

test('Attach直接打开原生JPG/PNG多选：无附件类型、弹窗、上传按钮或许可替代UI', async () => {
  responses(() => snapshot(), () => conversation()); const h = workspace(); await h.settle();
  const input = h.elements(n => n.type === 'input' && n.props.type === 'file')[0]; let clicks = 0;
  input.props.ref.current = { click() { clicks++; } }; h.click('Attach');
  assert.equal(clicks, 1); assert.equal(input.props.accept, '.jpg,.jpeg,.png'); assert.equal(input.props.multiple, true);
  assert.equal(h.elements(n => n.props.role === 'dialog' || n.type === 'select').length, 0);
  attach(h, [imageFile()]); await h.settle();
  assert.equal(h.elements(n => n.type === 'input' && n.props.type === 'checkbox').length, 0);
  assert.doesNotMatch(h.text(), /Upload files|Attachment type|Website permissions|I authorize|I own or have permission|Without image consent|PDF/);
  assert.match(h.text(), /room\.jpg/); assert.equal(writes().length, 0); assert.equal(storage.size, 0);
  assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(h.button('Send').props.disabled, false);
  h.click('×'); assert.equal(h.button('Send').props.disabled, true);
});
test('已有素材可在Attach里引用：不重复上传，历史ID作为本轮授权图片直接进入turn', async () => {
  const saved = asset({ original_filename: 'dining-room.jpg' });
  let state = conversation(); const current = snapshot({ assets: [saved] });
  responses(() => current, () => state, (url, options) => {
    assert.equal(url, `${BASE}/conversation/turns`);
    const body = JSON.parse(options.body);
    assert.deepEqual(body, { message: 'Read the attached images and help me set up my restaurant.', asset_ids: [ASSET], image_consent: true,
      public_assets_confirmed: true, expected_restaurant_revision: 7, expected_menu_revision: 0 });
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]);
    return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle();
  const input = h.elements(n => n.type === 'input' && n.props.type === 'file')[0]; let clicks = 0;
  input.props.ref.current = { click() { clicks++; } };
  assert.equal(h.elements(n => n.props.className === 'agent-saved-assets').length, 0);
  h.click('Attach'); assert.equal(clicks, 0, '有已保存素材时先展示素材，不直接打开系统选择器');
  assert.equal(h.elements(n => n.props.className === 'agent-saved-assets').length, 1);
  assert.equal(h.elements(n => n.props.className === 'agent-saved-assets-head').length, 0, '面板不显示标题或说明');
  assert.doesNotMatch(h.text(), /Photos and files|Uploaded|Pending/);
  assert.ok(h.button('Choose from computer'));
  const thumb = () => h.elements(n => n.type === 'button' && n.props['aria-label'] === 'Use dining-room.jpg')[0];
  assert.ok(thumb()); assert.equal(thumb().props['aria-pressed'], false);
  thumb().props.onClick(); h.commit();
  assert.equal(thumb().props['aria-pressed'], true); assert.match(h.text(), /dining-room\.jpg/);
  assert.equal(h.button('Send').props.disabled, false);
  send(h); await h.settle();
  assert.equal(uploads().length, 0, '引用已上传素材不产生新的上传写入'); assert.equal(turnPosts().length, 1);
  assert.equal(h.elements(n => n.props.className === 'agent-attachments').length, 0);
  assert.equal(h.elements(n => n.props.className === 'agent-saved-assets').length, 0, 'Send后面板收起');
  h.click('Attach'); assert.equal(thumb().props['aria-pressed'], false, 'Send后待发送列表清空，缩略图回到未选中');
  thumb().props.onClick(); h.commit(); assert.equal(thumb().props['aria-pressed'], true, '同一素材可再次引用');
});
test('已有素材时Choose from computer仍走原生选择器，空素材库Attach行为不变', async () => {
  responses(() => snapshot({ assets: [asset()] }), () => conversation());
  const h = workspace(); await h.settle();
  const input = h.elements(n => n.type === 'input' && n.props.type === 'file')[0]; let clicks = 0;
  input.props.ref.current = { click() { clicks++; } };
  h.click('Attach'); h.click('Choose from computer'); assert.equal(clicks, 1);
  assert.equal(h.elements(n => n.props.className === 'agent-saved-assets').length, 0);
  responses(() => snapshot(), () => conversation()); const empty = workspace(); await empty.settle();
  const emptyInput = empty.elements(n => n.type === 'input' && n.props.type === 'file')[0]; let emptyClicks = 0;
  emptyInput.props.ref.current = { click() { emptyClicks++; } };
  empty.click('Attach'); assert.equal(emptyClicks, 1); assert.equal(empty.elements(n => n.props.className === 'agent-saved-assets').length, 0);
});
test('Attach小面板：无标题与状态文案、选中态细黑边、文件名+×待发送、Esc/外部点击/Send关闭', async () => {
  const saved = asset({ original_filename: 'dining-room.jpg' });
  let state = conversation();
  responses(() => snapshot({ assets: [saved] }), () => state, () => {
    state = conversation([turn({ asset_ids: [ASSET], status: 'succeeded', actions: [] })]);
    return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle();
  const panel = () => h.elements(n => n.props.className === 'agent-saved-assets');
  const thumb = () => h.elements(n => n.type === 'button' && n.props['aria-label'] === 'Use dining-room.jpg')[0];
  h.click('Attach'); assert.equal(panel().length, 1);
  assert.equal(h.elements(n => n.props.className === 'agent-saved-assets-head').length, 0);
  assert.doesNotMatch(h.text(), /Photos and files|Saved photos/);
  assert.equal(h.button('Choose from computer').props.disabled, false);
  assert.equal(h.elements(n => n.props.className === 'agent-chat agent-chat-empty agent-chat-picker-open').length, 1);
  thumb().props.onClick(); h.commit();
  assert.equal(thumb().props.className, 'agent-saved-asset selected');
  assert.equal(h.elements(n => n.props.className === 'agent-attachment-name').map(content).join(''), 'dining-room.jpg');
  assert.equal(h.button('×').props['aria-label'], 'Remove dining-room.jpg');
  assert.doesNotMatch(h.text(), /Uploaded|Pending|Upload unconfirmed/);
  document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })); h.commit();
  assert.equal(panel().length, 0, 'Esc收起面板');
  assert.equal(h.elements(n => n.props.className === 'agent-attachment-name').length, 1, '收起面板不移除待发送附件');
  h.click('Attach'); assert.equal(panel().length, 1);
  document.dispatchEvent(new Event('pointerdown')); h.commit();
  assert.equal(panel().length, 0, '点面板外收起');
  h.click('Attach'); assert.equal(panel().length, 1);
  send(h); await h.settle();
  assert.equal(panel().length, 0, 'Send成功收起面板');
  assert.equal(h.elements(n => n.props.className === 'agent-attachments').length, 0);
  assert.match(h.text(), /dining-room\.jpg/, 'Send后消息列出附件名留痕');
});
for (const method of ['picker', 'drop', 'paste']) test(`${method}图片仅选择不上传，图片单独Send使用中性消息及明确处理许可`, async () => {
  let current = snapshot(), state = conversation(); const file = imageFile('menu.png', 'image/png');
  responses(() => current, () => state, (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) {
      const query = new URLSearchParams(url.split('?')[1]); assert.equal(query.get('kind'), 'restaurant_photo'); assert.equal(query.get('rights_confirmed'), 'true');
      assert.equal(options.body, file); assert.equal(options.headers.get('Content-Type'), 'image/png'); assert.match(options.headers.get('Idempotency-Key'), /^[A-Za-z0-9_-]{16,128}$/);
      current = snapshot({ assets: [uploaded(file)] }); return uploadResponse(file);
    }
    assert.equal(url, `${BASE}/conversation/turns`); const body = JSON.parse(options.body);
    assert.deepEqual(body, { message: 'Read the attached images and help me set up my restaurant.', asset_ids: [ASSET], image_consent: true,
      public_assets_confirmed: true, expected_restaurant_revision: 7, expected_menu_revision: 0 });
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); attach(h, [file], method); await h.settle();
  assert.equal(writes().length, 0); assert.equal(h.button('Send').props.disabled, false); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  send(h); await h.settle(); assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 1);
  assert.equal(h.elements(n => n.type === 'aside').length, 0, '单纯上传不展开Info');
  assert.equal(h.elements(n => n.props.className === 'agent-attachments').length, 0); assert.equal(messageInput(h).props.value, '');
  assert.equal(storage.size, 0); assert.match(h.text(), /menu\.png/);
});
test('两张图片串行各上传一次，重复Send不重复写入，发送捕获的原消息与修订', async () => {
  const first = imageFile(), second = imageFile('logo.png', 'image/png'), secondId = `ast_${'l'.repeat(24)}`, firstReply = deferred(), secondReply = deferred();
  let current = snapshot(), state = conversation();
  responses(() => current, () => state, (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) return options.body === first ? firstReply.promise : secondReply.promise;
    assert.equal(url, `${BASE}/conversation/turns`); const body = JSON.parse(options.body);
    assert.deepEqual(body, { message: '  Build my restaurant website  ', asset_ids: [ASSET, secondId], image_consent: true, public_assets_confirmed: true,
      expected_restaurant_revision: 7, expected_menu_revision: 0 });
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); enterMessage(h, '  Build my restaurant website  '); attach(h, [first, second]);
  assert.equal(h.button('Send').props.disabled, false); send(h, false); send(h); await h.settle();
  assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 0); assert.equal(uploads()[0].options.body, first);
  assert.equal(messageInput(h).props.disabled, true); assert.equal(h.button('Sending…').props.disabled, true);
  firstReply.resolve(uploadResponse(first)); await h.settle(); assert.equal(uploads().length, 2); assert.equal(turnPosts().length, 0);
  assert.equal(uploads()[1].options.body, second); assert.notEqual(uploads()[0].options.headers.get('Idempotency-Key'), uploads()[1].options.headers.get('Idempotency-Key'));
  assert.match(h.text(), /room\.jpg/); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  current = snapshot({ profile: { revision: 8 }, draft: menuDraft(2), assets: [uploaded(first), uploaded(second, secondId)] });
  secondReply.resolve(uploadResponse(second, secondId)); await h.settle();
  assert.equal(uploads().length, 2); assert.equal(turnPosts().length, 1); assert.equal(h.elements(n => n.props.className === 'agent-attachments').length, 0);
});
for (const failure of ['lost-response', 'timeout']) test(`未知上传${failure}仅手动Send重试原文件和原键，不自动POST且冻结原消息修订`, async () => {
  const file = imageFile(); let fail = true, current = snapshot(), state = conversation();
  responses(() => current, () => state, (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) {
      if (fail) return failure === 'timeout' ? new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new DOMException('测试上传超时', 'AbortError')), { once: true })) : Promise.reject(new Error('模拟上传响应丢失'));
      current = snapshot({ profile: { revision: 8 }, draft: menuDraft(2), assets: [uploaded(file)] }); return uploadResponse(file);
    }
    assert.equal(url, `${BASE}/conversation/turns`); const body = JSON.parse(options.body);
    assert.equal(body.message, 'Original request'); assert.equal(body.expected_restaurant_revision, 7); assert.equal(body.expected_menu_revision, 0);
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); enterMessage(h, 'Original request'); attach(h, [file]); send(h); await h.settle();
  if (failure === 'timeout') { assert.equal(runTimers(90000), 1); await h.settle(); }
  assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 0); assert.equal(storage.size, 0);
  assert.match(h.text(), /room\.jpg/); assert.doesNotMatch(h.text(), /Upload unconfirmed| · (Uploaded|Pending|Uploading…)/); assert.equal(h.button('Send').props.disabled, false); assert.equal(messageInput(h).props.disabled, true);
  const key = uploads()[0].options.headers.get('Idempotency-Key');
  current = snapshot({ profile: { revision: 8 }, draft: menuDraft(2) }); h.setProps({ active: false }); h.setProps({ active: true }); await h.settle();
  assert.equal(uploads().length, 1, '恢复和轮询只读，不自动重放上传'); fail = false; send(h); await h.settle();
  assert.equal(uploads().length, 2); assert.equal(uploads()[1].options.body, file); assert.equal(uploads()[1].options.headers.get('Idempotency-Key'), key);
  assert.equal(turnPosts().length, 1);
});
for (const status of [403, 413, 422]) for (const recovery of ['text', 'new-file', 'same-file']) test(`明确上传拒绝${status}解除冻结，允许${recovery}人工修改后重新Send且无自动POST`, async () => {
  const file = imageFile(), replacement = imageFile('replacement.png', 'image/png'); let fail = true, current = snapshot(), state = conversation();
  responses(() => current, () => state, (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) {
      if (fail) return json({ code: 'UPLOAD_REJECTED' }, status);
      assert.equal(options.body, recovery === 'new-file' ? replacement : file);
      current = snapshot({ assets: [uploaded(options.body)] }); return uploadResponse(options.body);
    }
    assert.equal(url, `${BASE}/conversation/turns`); const body = JSON.parse(options.body);
    assert.equal(body.message, 'Edited after rejection'); assert.equal(body.expected_restaurant_revision, 7);
    assert.deepEqual(body.asset_ids, recovery === 'text' ? [] : [ASSET]); assert.equal(body.image_consent, recovery !== 'text');
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); enterMessage(h, 'Original request'); attach(h, [file]); send(h); await h.settle();
  assert.equal(turnPosts().length, 0); assert.equal(uploads().length, 1); assert.equal(storage.size, 0);
  assert.match(h.text(), /room\.jpg/); assert.equal(messageInput(h).props.disabled, false);
  assert.equal(h.button('×').props.disabled, false); assert.equal(h.button('Attach').props.disabled, false);
  const key = uploads()[0].options.headers.get('Idempotency-Key'); await h.settle(); assert.equal(uploads().length, 1);
  if (recovery !== 'same-file') h.click('×');
  enterMessage(h, 'Edited after rejection'); if (recovery === 'new-file') attach(h, [replacement]);
  h.setProps({ active: false }); h.setProps({ active: true }); await h.settle();
  assert.equal(writes().length, 1, '编辑、移除、重新选择及读取不发起写请求'); fail = false; send(h); await h.settle();
  assert.equal(turnPosts().length, 1); assert.equal(uploads().length, recovery === 'text' ? 1 : 2);
  if (recovery !== 'text') assert.notEqual(uploads()[1].options.headers.get('Idempotency-Key'), key, '明确无资产的拒绝后使用新上传尝试');
});
for (const rejection of [{ status: 502, code: 'UPLOAD_REJECTED' }, { status: 409, code: 'IDEMPOTENCY_IN_PROGRESS' }]) test(`未知上传${rejection.code}/${rejection.status}保持冻结及原键，只能手动Send重试`, async () => {
  responses(() => snapshot(), () => conversation(), () => json({ code: rejection.code }, rejection.status));
  const h = workspace(); await h.settle(); const file = imageFile(); attach(h, [file]); send(h); await h.settle();
  assert.equal(turnPosts().length, 0); assert.equal(uploads().length, 1); assert.equal(h.button('Send').props.disabled, false);
  assert.match(h.text(), /room\.jpg/); assert.equal(storage.size, 0); const key = uploads()[0].options.headers.get('Idempotency-Key');
  assert.equal(messageInput(h).props.disabled, true); assert.equal(h.button('×').props.disabled, true); assert.equal(h.button('Attach').props.disabled, true);
  attach(h, [imageFile('not-selected.png', 'image/png')]); assert.doesNotMatch(h.text(), /not-selected/);
  await h.settle(); assert.equal(uploads().length, 1); send(h); await h.settle();
  assert.equal(turnPosts().length, 0); assert.equal(uploads().length, 2); assert.equal(uploads()[1].options.body, file); assert.equal(uploads()[1].options.headers.get('Idempotency-Key'), key);
});
test('第二张明确上传拒绝后手动Send：成功资产不重传，失败图片使用新键，重新捕获消息', async () => {
  const first = imageFile(), second = imageFile('menu.png', 'image/png'), secondId = `ast_${'m'.repeat(24)}`; let fail = true, current = snapshot();
  responses(() => current, () => conversation(), (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) {
      if (options.body === first) return uploadResponse(first);
      if (fail) return json({ code: 'UPLOAD_REJECTED' }, 422);
      current = snapshot({ assets: [uploaded(first), uploaded(second, secondId)] }); return uploadResponse(second, secondId);
    }
    assert.equal(url, `${BASE}/conversation/turns`); assert.deepEqual(JSON.parse(options.body).asset_ids, [ASSET, secondId]);
    assert.equal(JSON.parse(options.body).message, 'Edited request'); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); attach(h, [first, second]); send(h); await h.settle();
  assert.equal(uploads().length, 2); assert.equal(turnPosts().length, 0); const secondKey = uploads()[1].options.headers.get('Idempotency-Key');
  assert.match(h.text(), /room\.jpg/); assert.match(h.text(), /menu\.png/); assert.equal(messageInput(h).props.disabled, false);
  assert.ok(h.elements(n => n.type === 'button' && content(n) === '×').every(n => !n.props.disabled));
  enterMessage(h, 'Edited request'); await h.settle(); assert.equal(uploads().length, 2);
  fail = false; send(h); await h.settle(); assert.equal(uploads().length, 3); assert.equal(turnPosts().length, 1);
  assert.equal(uploads().filter(call => call.options.body === first).length, 1); assert.equal(uploads()[2].options.body, second);
  assert.notEqual(uploads()[2].options.headers.get('Idempotency-Key'), secondKey);
});
test('真实PNG字节伪装JPG被上传接口明确422拒绝：保留成功资产，坏图及后续文件可移除并编辑后发送', async () => {
  const first = imageFile(), bad = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'bad.jpg', { type: 'image/jpeg' }), later = imageFile('later.jpg');
  let current = snapshot(), state = conversation();
  responses(() => current, () => state, async (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) {
      if (options.body === first) return uploadResponse(first);
      assert.equal(options.body, bad); assert.equal(options.headers.get('Content-Type'), 'image/jpeg');
      assert.deepEqual([...new Uint8Array(await options.body.arrayBuffer())], [137, 80, 78, 71, 13, 10, 26, 10]);
      return json({ code: 'ASSET_MIME_MISMATCH' }, 422);
    }
    assert.equal(url, `${BASE}/conversation/turns`); const body = JSON.parse(options.body);
    assert.equal(body.message, 'Use the remaining photo'); assert.deepEqual(body.asset_ids, [ASSET]); assert.equal(body.image_consent, true);
    current = snapshot({ assets: [uploaded(first)] }); state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]);
    return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); attach(h, [first, bad, later]); assert.equal(writes().length, 0); send(h); await h.settle();
  assert.equal(uploads().length, 2); assert.equal(turnPosts().length, 0); assert.equal(storage.size, 0);
  assert.match(h.text(), /room\.jpg/); assert.match(h.text(), /bad\.jpg/); assert.match(h.text(), /later\.jpg/);
  assert.equal(messageInput(h).props.disabled, false);
  for (const name of ['bad.jpg', 'later.jpg']) {
    const remove = h.elements(n => n.type === 'button' && n.props['aria-label'] === `Remove ${name}`)[0];
    assert.equal(remove.props.disabled, false); remove.props.onClick(); h.commit();
  }
  enterMessage(h, 'Use the remaining photo'); await h.settle(); assert.equal(writes().length, 2); send(h); await h.settle();
  assert.equal(uploads().length, 2, '剩余成功资产不重新上传'); assert.equal(turnPosts().length, 1);
});
test('上传成功后的明确turn拒绝不清成功资产，编辑后新turn使用新键且不重传图片', async () => {
  const file = imageFile(); let fail = true, current = snapshot(), state = conversation();
  responses(() => current, () => state, (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) { current = snapshot({ assets: [uploaded(file)] }); return uploadResponse(file); }
    assert.equal(url, `${BASE}/conversation/turns`); if (fail) return json({ code: 'REQUEST_INVALID' }, 422);
    const body = JSON.parse(options.body); assert.equal(body.message, 'New turn after rejection'); assert.deepEqual(body.asset_ids, [ASSET]);
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); attach(h, [file]); send(h); await h.settle();
  assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 1); assert.equal(storage.size, 0); assert.match(h.text(), /room\.jpg/);
  assert.equal(messageInput(h).props.disabled, false); assert.equal(h.button('×').props.disabled, false);
  const key = turnPosts()[0].options.headers.get('Idempotency-Key'); enterMessage(h, 'New turn after rejection'); await h.settle();
  assert.equal(turnPosts().length, 1); fail = false; send(h); await h.settle();
  assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 2); assert.notEqual(turnPosts()[1].options.headers.get('Idempotency-Key'), key);
});
for (const failure of ['pdf', 'gif', 'mime', 'empty', 'too-large', 'too-many', 'cumulative']) test(`附件${failure}整批校验先于任何写入`, async () => {
  responses(() => snapshot(), () => conversation()); const h = workspace(); await h.settle();
  const bad = failure === 'pdf' ? new File(['abc'], 'menu.pdf', { type: 'application/pdf' }) : failure === 'gif' ? imageFile('menu.gif', 'image/gif')
    : failure === 'mime' ? imageFile('menu.png', 'image/jpeg') : failure === 'empty' ? new File([], 'room.jpg', { type: 'image/jpeg' })
      : failure === 'too-large' ? new File([new Uint8Array(10 * 1024 * 1024 + 1)], 'room.jpg', { type: 'image/jpeg' }) : imageFile();
  if (failure === 'cumulative') { attach(h, Array.from({ length: 8 }, (_, i) => imageFile(`image-${i}.jpg`))); assert.equal(h.button('Attach').props.disabled, true); }
  attach(h, failure === 'too-many' ? Array.from({ length: 9 }, (_, i) => imageFile(`image-${i}.jpg`)) : [imageFile('valid.jpg'), bad], 'drop');
  assert.equal(h.elements(n => n.props.className === 'agent-attachments').length, failure === 'cumulative' ? 1 : 0);
  if (failure !== 'cumulative') { assert.equal(h.button('Send').props.disabled, true); send(h); }
  await h.settle(); assert.equal(writes().length, 0);
});
test('聊天允许8张普通图片而非前端限4张，菜单识别上限仍由后端工具执行', async () => {
  responses(() => snapshot(), () => conversation()); const h = workspace(); await h.settle(); attach(h, Array.from({ length: 8 }, (_, i) => imageFile(`image-${i}.jpg`)));
  assert.equal(h.elements(n => n.props.className === 'agent-attachments')[0].props.children.props.children.length, 8);
  assert.equal(h.button('Send').props.disabled, false); assert.equal(writes().length, 0);
});
for (const action of ['unmount', 'inactive']) test(`上传期间${action}中止写入，迟到成功不再上传下一张或发送turn`, async () => {
  const first = imageFile(), reply = deferred(); let signal;
  responses(() => snapshot(), () => conversation(), (url, options) => { assert.ok(url.startsWith(`${BASE}/assets?`)); signal = options.signal; return reply.promise; });
  const h = workspace(); await h.settle(); attach(h, [first, imageFile('menu.png', 'image/png')]); send(h); await h.settle();
  assert.equal(uploads().length, 1); if (action === 'unmount') h.unmount(); else h.setProps({ active: false });
  assert.equal(signal.aborted, true); reply.resolve(uploadResponse(first)); await tick(); if (action === 'inactive') await h.settle(); else await tick();
  assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 0); assert.equal(storage.size, 0);
});
test('未知turn保留精确body和key，只手动核查后重发turn，已上传图片不重传', async () => {
  const file = imageFile(); let fail = true, current = snapshot(), state = conversation();
  responses(() => current, () => state, (url, options) => {
    if (url.startsWith(`${BASE}/assets?`)) { current = snapshot({ assets: [uploaded(file)] }); return uploadResponse(file); }
    assert.equal(url, `${BASE}/conversation/turns`); if (fail) return Promise.reject(new Error('模拟turn响应丢失'));
    state = conversation([turn({ ...JSON.parse(options.body), status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); enterMessage(h, 'Build my website'); attach(h, [file]); send(h); await h.settle();
  assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 1); const original = turnPosts()[0], retained = JSON.parse(storage.get(`conversation-attempt:${RID}`));
  assert.equal(retained.key, original.options.headers.get('Idempotency-Key')); assert.deepEqual(retained.body, JSON.parse(original.options.body));
  assert.match(h.text(), /room\.jpg/); assert.equal(h.button('Send').props.disabled, true);
  await h.settle(); assert.equal(turnPosts().length, 1); current = snapshot({ profile: { revision: 8 }, draft: menuDraft(2), assets: [uploaded(file)] });
  fail = false; const before = calls.length; h.click('Retry original request'); await h.settle();
  assert.ok(calls[before].url.endsWith('/conversation?after=0')); assert.equal(uploads().length, 1); assert.equal(turnPosts().length, 2);
  assert.equal(turnPosts()[1].options.body, original.options.body); assert.equal(turnPosts()[1].options.headers.get('Idempotency-Key'), retained.key);
  assert.equal(storage.size, 0); assert.equal(h.elements(n => n.props.className === 'agent-attachments').length, 0);
});
test('重新挂载恢复未知turn仍只读，手动重试保留原资产IDs、许可、修订和幂等键', async () => {
  const body = { message: 'Original image request', asset_ids: [ASSET], image_consent: true, public_assets_confirmed: true,
    expected_restaurant_revision: 7, expected_menu_revision: 0 }, key = 'retained-turn-key-00000001';
  storage.set(`conversation-attempt:${RID}`, JSON.stringify({ kind: 'turn', restaurantId: RID, key, body }));
  let state = conversation(); responses(() => snapshot({ profile: { revision: 8 }, draft: menuDraft(2), assets: [asset()] }), () => state, (url, options) => {
    assert.equal(url, `${BASE}/conversation/turns`); assert.deepEqual(JSON.parse(options.body), body); assert.equal(options.headers.get('Idempotency-Key'), key);
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); assert.equal(writes().length, 0); assert.equal(messageInput(h).props.value, body.message);
  h.unmount(); const restored = workspace(); await restored.settle(); assert.equal(writes().length, 0); restored.click('Retry original request'); await restored.settle();
  assert.equal(turnPosts().length, 1); assert.equal(uploads().length, 0); assert.equal(storage.size, 0);
});
test('无图片建站消息不授予外部图像处理、不自动附上既有资产，也不发布', async () => {
  let state = conversation([turn({ status: 'succeeded', actions: [] })]); const current = snapshot({ assets: [asset()] });
  responses(() => current, () => state, (url, options) => {
    assert.equal(url, `${BASE}/conversation/turns`); const body = JSON.parse(options.body);
    assert.deepEqual(body.asset_ids, []); assert.equal(body.image_consent, false); assert.equal(body.public_assets_confirmed, true);
    state = conversation([turn({ ...body, status: 'succeeded', actions: [] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); assert.doesNotMatch(h.text(), /Website permissions|I authorize/); enterMessage(h, 'Build my website'); send(h); await h.settle();
  assert.equal(writes().length, 1); assert.equal(uploads().length, 0); assert.equal(calls.some(call => call.url.includes('/content')), false);
});
test('已有素材初次读取可显示Info，但初始明确名称本身不能触发', async () => {
  const current = snapshot({ assets: [asset()] }); responses(() => current, () => conversation()); const h = workspace(); await h.settle();
  assert.equal(h.child('AgentInfoPanel').props.snapshot.assets[0].original_filename, 'room.jpg'); assert.equal(writes().length, 0);
});
test('恢复cancel预检缺失原turn不取消其他turn且保留可核查的原记录', async () => {
  storage.set(`conversation-attempt:${RID}`, JSON.stringify({ kind: 'cancel', restaurantId: RID, turnId: TID, body: {} }));
  responses(() => snapshot(), () => conversation([turn({ id: `ctn_${'o'.repeat(24)}` })])); const h = workspace(); await h.settle();
  h.click('Retry original cancel'); await h.settle(); assert.equal(writes().length, 0); assert.equal(storage.size, 1); assert.equal(h.button('Retry original cancel').props.disabled, false);
});
for (const tool of ['save_menu_draft', 'confirm_menu']) test(`${tool}仍须核对当前精确菜单修订且勾选review，不因附件许可被绕过`, async () => {
  let current = snapshotWithPreview({ draft: menuDraft() });
  const pendingAction = action({ tool_name: tool, arguments: tool === 'save_menu_draft' ? { data: menuData() } : {},
    result: { needs_user_confirmation: true, expected_restaurant_revision: 7, expected_menu_revision: 1 } });
  let state = conversation([turn({ actions: [pendingAction] })]);
  responses(() => current, () => state, (url, options) => {
    assert.equal(url, `${BASE}/conversation/turns/${TID}/confirm`); assert.deepEqual(JSON.parse(options.body), { action_id: AID });
    state = conversation([turn({ status: 'succeeded', actions: [{ ...pendingAction, status: 'succeeded' }] })]); return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); h.click('Review menu'); assert.equal(h.button('Confirm changes').props.disabled, true);
  const checkbox = () => h.elements(n => n.type === 'input' && n.props.type === 'checkbox')[0];
  checkbox().props.onChange({ target: { checked: true } }); h.commit(); assert.equal(h.button('Confirm changes').props.disabled, false); assert.equal(writes().length, 0);
  current = snapshotWithPreview({ draft: menuDraft(2) });
  await refreshFromPreview(h); assert.equal(h.button('Confirm changes').props.disabled, true); assert.equal(checkbox().props.disabled, true);
  state = conversation([turn({ actions: [{ ...pendingAction, result: { ...pendingAction.result, expected_menu_revision: 2 } }] })]);
  await refreshFromPreview(h); assert.equal(h.button('Confirm changes').props.disabled, true, '已打开的审核不会复用勾选确认新的提案回执');
  h.click('Keep reviewing'); h.click('Review menu');
  assert.equal(h.button('Confirm changes').props.disabled, true); checkbox().props.onChange({ target: { checked: true } }); h.commit(); h.click('Confirm changes'); await h.settle();
  assert.equal(writes().length, 1); assert.equal(turnPosts().length, 0); assert.equal(uploads().length, 0);
});
test('混合截图真实菜单入草稿、资料仍只读待审：旧菜单修订不阻塞精确资料提案确认', async () => {
  const assets = [asset()], attachment = { asset_ids: [ASSET], image_consent: true };
  const proposal = action({ id: `cac_${'p'.repeat(24)}`, action_index: 2 });
  const actions = [...recognizedTurn().actions, proposal];
  let current = snapshot({ assets, jobs: [menuJob('running')] });
  let state = conversation([recognizedTurn({ ...attachment, status: 'running', actions })]);
  responses(() => current, () => state, (url, options) => {
    assert.equal(url, `${BASE}/conversation/turns/${TID}/confirm`); assert.deepEqual(JSON.parse(options.body), { action_id: proposal.id });
    current = snapshot({ profile: { name: 'Maple', revision: 8 }, draft: menuDraft(), assets, jobs: [menuJob('succeeded')] });
    state = conversation([recognizedTurn({ ...attachment, actions: [actions[0], { ...proposal, status: 'succeeded', result: { changed_blocks: ['restaurant'] } }] })]);
    return json({ turn_id: TID, status: 'queued' }, 202);
  });
  const h = workspace(); await h.settle(); assert.deepEqual(turnProgress(h), ['Reading menu…']); assert.deepEqual(replies(h), []);
  const reply = 'The menu draft is ready. Please review the proposed name change.';
  current = snapshot({ assets, draft: menuDraft(), jobs: [menuJob('succeeded')] });
  state = conversation([recognizedTurn({ ...attachment, status: 'waiting_confirmation', actions, reply })]);
  assert.equal(runTimers(2000), 1); await h.settle();
  assert.deepEqual(turnProgress(h), []); assert.deepEqual(replies(h), [reply]);
  const panel = h.child('AgentInfoPanel').props;
  assert.equal(panel.snapshot.restaurant.data.name, 'Cedar'); assert.equal(panel.snapshot.menu.draft.status, 'draft'); assert.equal(panel.busy, true);
  const child = hooks('AgentInfoPanel.tsx', panel);
  assert.equal(child.input('agent-name').props.value, 'Cedar'); assert.ok(child.elements(n => n.type === 'fieldset').every(n => n.props.disabled));
  assert.equal(child.button('Confirm saved menu').props.disabled, true); child.unmount();
  assert.equal(h.elements(n => n.type === 'button' && content(n) === 'Review menu').length, 0);
  h.click('Review changes'); assert.equal(h.button('Confirm changes').props.disabled, true);
  const checks = h.elements(n => n.type === 'input' && n.props.type === 'checkbox');
  assert.equal(checks.length, 1); assert.equal(checks[0].props.disabled, false);
  checks[0].props.onChange({ target: { checked: true } }); h.commit();
  assert.equal(h.button('Confirm changes').props.disabled, false); assert.equal(writes().length, 0);
  h.click('Confirm changes'); await h.settle();
  assert.equal(writes().length, 1); assert.equal(h.child('AgentInfoPanel').props.snapshot.restaurant.data.name, 'Maple');
  assert.equal(h.child('AgentInfoPanel').props.snapshot.menu.draft.status, 'draft');
});

function update(status = 'running', preview = 'Partial reply', reply = null) { return { turn_id: TID, status, preview, reply }; }
for (const status of ['waiting_confirmation', 'succeeded', 'failed', 'cancelled']) test(`SSE不订阅非活动轮次：${status}`, async () => {
  responses(() => snapshot(), () => conversation([turn({ status })]));
  const h = workspace(); await h.settle(); assert.equal(streamCalls.length, 0); assert.equal(writes().length, 0);
});
test('SSE只订阅已知当前轮次：提前回调可见，累计全文替换，轮询不重复连接且进度仍来自状态', async () => {
  const realClient = require(resolve(root, 'src/conversation-client.ts')).conversationClient, originalStream = realClient.stream;
  const pending = deferred();
  streamResponder = call => { call.onUpdate(update('running', '<b>真实预览</b>')); return pending.promise; };
  let state = conversation([turn({ status: 'queued', actions: [] })]); responses(() => snapshot(), () => state);
  const h = workspace(); assert.equal(streamCalls.length, 0); await h.settle();
  assert.deepEqual(replies(h), ['<b>真实预览</b>']); assert.equal(h.elements(n => n.type === 'b').length, 0);
  assert.equal(streamCalls.length, 1); assert.equal(streamCalls[0].tid, TID); assert.deepEqual(turnProgress(h), []);
  streamCalls[0].onUpdate(update('running', '完整累计回复')); h.commit(); assert.deepEqual(replies(h), ['完整累计回复']);
  state = conversation([turn({ status: 'running', actions: [] })]); assert.equal(runTimers(2000), 1); await h.settle();
  assert.equal(streamCalls.length, 1); assert.deepEqual(replies(h), ['完整累计回复']);
  streamCalls[0].onUpdate(update('queued', null)); h.commit(); assert.deepEqual(replies(h), []);
  h.unmount(); pending.resolve(); await tick(); assert.equal(realClient.stream, originalStream); assert.equal(writes().length, 0);
});
for (const status of ['waiting_confirmation', 'succeeded', 'failed', 'cancelled']) test(`SSE终态${status}立即清预览，触发权威读取且不双重展示流reply`, async () => {
  const pending = deferred(), read = deferred();
  streamResponder = () => pending.promise;
  let state = conversation([turn({ status: 'running', actions: [] })]); responses(() => snapshot(), () => state);
  const fallback = responder; let hold = false;
  responder = (url, options) => hold && url.startsWith(`${BASE}/conversation?`) ? read.promise : fallback(url, options);
  const h = workspace(); await h.settle(); streamCalls[0].onUpdate(update()); h.commit(); assert.deepEqual(replies(h), ['Partial reply']);
  hold = true; const before = calls.length;
  streamCalls[0].onUpdate(update(status, null, '非权威流回复')); h.commit();
  assert.deepEqual(replies(h), []); assert.ok(calls.slice(before).some(call => call.url.startsWith(`${BASE}/conversation?`)));
  streamCalls[0].onUpdate(update('running', '迟到预览')); h.commit(); assert.deepEqual(replies(h), []);
  state = conversation([turn({ status, actions: [], reply: '最终持久回复' })]); hold = false; read.resolve(json(state)); pending.resolve(); await h.settle();
  assert.deepEqual(replies(h), ['最终持久回复']); assert.equal(streamCalls[0].signal.aborted, true);
  assert.equal(runTimers(1000), 0); assert.equal(streamCalls.length, 1); assert.equal(writes().length, 0);
});
for (const status of ['failed', 'cancelled', 'succeeded', 'waiting_confirmation']) test(`轮询先观察${status}时立即隐藏预览并清理SSE`, async () => {
  let state = conversation([turn({ status: 'running', actions: [] })]); responses(() => snapshot(), () => state);
  const h = workspace(); await h.settle(); streamCalls[0].onUpdate(update()); h.commit();
  state = conversation([turn({ status, actions: [], reply: '已保存回复' })]); assert.equal(runTimers(2000), 1); await h.settle();
  assert.deepEqual(replies(h), ['已保存回复']); assert.equal(streamCalls[0].signal.aborted, true); assert.equal(writes().length, 0);
});
for (const close of ['eof', 'network']) test(`SSE${close}仅在有界延迟后重连读取，不重发写入且两秒轮询保留`, async () => {
  streamResponder = () => close === 'eof' ? Promise.resolve() : Promise.reject(new transport.ApiError(0, 'NETWORK_ERROR'));
  responses(() => snapshot(), () => conversation([turn({ status: 'running', actions: [] })]));
  const h = workspace(); await h.settle(); assert.equal(streamCalls.length, 1);
  assert.ok([...timers.values()].some(item => item.ms === 1000)); assert.ok([...timers.values()].some(item => item.ms === 2000));
  assert.equal(runTimers(1000), 1); await h.settle(); assert.equal(streamCalls.length, 2); assert.equal(writes().length, 0);
  h.setProps({ active: false }); assert.equal(runTimers(1000), 0); assert.equal(streamCalls.at(-1).signal.aborted, true);
});
test('SSE无效负载禁用该轮次并清预览，隐藏恢复仍不重订阅，轮询继续取权威结果', async () => {
  const pending = deferred(); streamResponder = call => { call.onUpdate(update()); return pending.promise; };
  let state = conversation([turn({ status: 'running', actions: [] })]); responses(() => snapshot(), () => state);
  const h = workspace(); await h.settle(); assert.deepEqual(replies(h), ['Partial reply']);
  pending.reject(new transport.ApiError(502, 'RESPONSE_INVALID')); await h.settle(); assert.deepEqual(replies(h), []);
  h.setProps({ active: false }); h.setProps({ active: true }); await h.settle(); assert.equal(streamCalls.length, 1);
  state = conversation([turn({ status: 'succeeded', actions: [], reply: '通过轮询完成' })]); assert.equal(runTimers(2000), 1); await h.settle();
  assert.deepEqual(replies(h), ['通过轮询完成']); assert.equal(writes().length, 0);
});
for (const reason of ['unmount', 'inactive', 'hidden', 'id', 'expired']) test(`SSE${reason}取消连接，迟到回调和结束不能更新组件或重连`, async () => {
  const pending = deferred(); streamResponder = () => pending.promise;
  responses(() => snapshot(), () => conversation([turn({ status: 'running', actions: [] })]));
  const fallback = responder; responder = (url, options) => url.includes('restaurant_fixture_000002') ? json({ code: 'NOT_FOUND' }, 404) : fallback(url, options);
  const h = workspace(); await h.settle(); const call = streamCalls[0]; call.onUpdate(update()); h.commit();
  if (reason === 'unmount') h.unmount();
  else if (reason === 'inactive') h.setProps({ active: false });
  else if (reason === 'hidden') { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')); h.commit(); }
  else if (reason === 'id') h.setProps({ id: 'restaurant_fixture_000002' });
  else { transport.notifySessionExpired(); h.commit(); }
  assert.equal(call.signal.aborted, true); call.onUpdate(update('running', '迟到文本')); pending.resolve(); await tick();
  if (reason !== 'unmount') { await h.settle(); assert.deepEqual(replies(h), []); }
  assert.equal(runTimers(1000), 0); assert.equal(streamCalls.length, 1); assert.equal(writes().length, 0);
});
test('切换活动轮次取消旧连接，旧回调不串入新轮次', async () => {
  const nextId = `ctn_${'n'.repeat(24)}`;
  let state = conversation([turn({ status: 'running', actions: [] })]); responses(() => snapshot(), () => state);
  const h = workspace(); await h.settle(); const previous = streamCalls[0]; previous.onUpdate(update()); h.commit();
  state = conversation([turn({ status: 'succeeded', actions: [] }), turn({ id: nextId, status: 'running', actions: [] })]);
  assert.equal(runTimers(2000), 1); await h.settle(); assert.equal(previous.signal.aborted, true); assert.equal(streamCalls.length, 2);
  previous.onUpdate(update('running', '旧轮预览')); streamCalls[1].onUpdate({ ...update('running', '新轮预览'), turn_id: nextId }); h.commit();
  assert.deepEqual(replies(h), ['新轮预览']); assert.equal(writes().length, 0);
});

test('待审餐厅资料仍因真实餐厅修订变化而过期，旧勾选不能提交', async () => {
  let current = snapshotWithPreview({ draft: menuDraft() });
  responses(() => current, () => conversation([turn()]));
  const h = workspace(); await h.settle(); h.click('Review changes');
  const checkbox = () => h.elements(n => n.type === 'input' && n.props.type === 'checkbox')[0];
  checkbox().props.onChange({ target: { checked: true } }); h.commit(); assert.equal(h.button('Confirm changes').props.disabled, false);
  current = snapshotWithPreview({ profile: { revision: 8 }, draft: menuDraft() });
  await refreshFromPreview(h);
  assert.equal(h.button('Confirm changes').props.disabled, true); assert.equal(checkbox().props.disabled, true); assert.equal(writes().length, 0);
});

test('最终网站发布仍由真实WebsitePanel保护：待确认菜单阻塞，无预览核查不能发布', async () => {
  const current = snapshot({ draft: menuDraft() });
  current.website.versions = [{ id: `wsv_${'v'.repeat(24)}`, restaurant_id: RID, version_number: 1, summary: 'Saved draft', checksum: 'a'.repeat(64), asset_ids: [], created_at: DATE }];
  current.website.publication.deployment_mode = 'local'; responses(() => current, () => conversation([turn()]));
  const parent = workspace(); await parent.settle(); const props = parent.child('WebsitePanel').props;
  assert.equal(props.compact, true); assert.equal(props.busy, true, '待确认Agent操作仍阻塞网站写入');
  const child = hooks('WebsitePanel.tsx', { ...props, active: false });
  assert.equal(child.button('Publish saved preview').props.disabled, true); child.button('Publish saved preview').props.onClick(); await child.settle();
  assert.equal(child.elements(n => n.type === 'button' && /Confirm.*publish|Publish now/i.test(content(n))).length, 0);
  assert.equal(writes().length, 0); assert.equal(child.elements(n => n.props.role === 'dialog').length, 0);
});
test('待确认改名只显示必要review，未写入前不能伪造持久资料或Info', async () => {
  const current = snapshot(); responses(() => current, () => conversation([turn()])); const h = workspace(); await h.settle(); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  h.click('Review changes'); assert.equal(h.elements(n => n.props.role === 'dialog').length, 1); assert.equal(h.button('Confirm changes').props.disabled, true); assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(writes().length, 0);
});


test('Info 同时修改资料和时段仍可原子保存，失败保留两份草稿', async () => {
  const old = { weekday: 1, opens_at_local: '10:00', closes_at_local: '20:00', closes_day_offset: 0, accepts_requests: true, sort_order: 0 };
  const initial = snapshot({ intervals: [old] }), h = info(initial);
  h.change('agent-description', 'New description');
  h.elements(n => n.type === 'input' && n.props.type === 'time')[0].props.onChange({ target: { value: '11:00' } }); h.commit();
  assert.equal(h.button('Save details').props.disabled, true);
  assert.equal(h.button('Save hours').props.disabled, true);
  assert.equal(h.button('Save all changes').props.disabled, false);
  responder = (url, options) => {
    assert.equal(url, `${BASE}/content`); assert.equal(options.method, 'PATCH');
    assert.equal(options.headers.get('If-Match'), initial.restaurant.etag);
    assert.deepEqual(JSON.parse(options.body), { restaurant_patch: { description: 'New description' }, opening_hours: [{ ...old, opens_at_local: '11:00' }] });
    return json({ code: 'REVISION_CONFLICT', message: 'Changed', details: [] }, 412);
  };
  h.click('Save all changes'); await h.settle();
  assert.equal(writes().length, 1); assert.equal(h.conflicts.length, 1);
  assert.equal(h.input('agent-description').props.value, 'New description');
  assert.equal(h.elements(n => n.type === 'input' && n.props.type === 'time')[0].props.value, '11:00');
});

test('内容更新选中新候选后，后台同步不重挂预览面板', async () => {
  const old = websiteVersion({ id: `wsv_${'o'.repeat(24)}` }), candidate = websiteVersion({ version_number: 2 });
  const current = snapshot(); current.website.versions = [old];
  responses(() => current, () => conversation()); const h = workspace(); await h.settle();
  const key = h.child('WebsitePanel').key;
  h.child('WebsitePanel').props.onContentVersionSelected(candidate.id);
  current.website.versions = [candidate, old];
  h.child('WebsitePanel').props.onContentSaved(); h.commit(); await h.settle();
  assert.equal(h.child('WebsitePanel').key, key);
});

test('旧官网修复入口填入实际基版并保留已有消息，不自动启动收费生成', async () => {
  const current = snapshot(); current.website.versions = [websiteVersion()];
  responses(() => current, () => conversation()); const h = workspace(); await h.settle();
  const textarea = () => h.elements(n => n.type === 'textarea')[0];
  textarea().props.onChange({ target: { value: 'Keep my colors.' } }); h.commit();
  h.child('WebsitePanel').props.onRepairBindings(WVID); h.commit();
  assert.match(textarea().props.value, /^Keep my colors\./);
  assert.ok(!textarea().props.value.includes(WVID));
  assert.match(h.text(), /Enable content editing/);
  assert.match(textarea().props.value, /do not publish/);
  assert.equal(writes().length, 0);
});

test('原创插画只显示一张预览，直到点击保存才写入素材库', async () => {
  const restaurantId = 'rst_' + 'r'.repeat(24), candidateId = 'phc_' + 'p'.repeat(24);
  const path = `/api/v1/restaurants/${restaurantId}/photo-candidates/${candidateId}`;
  const photo = { id: candidateId, restaurant_id: restaurantId, status: 'ready', prompt: 'Screen print',
    source_asset_id: null, original_url: null, parent_candidate_id: null, saved_asset_id: null,
    error_code: null, expires_at: DATE, preview_url: path + '/content' };
  let saves = 0;
  responder = url => {
    if (url === path) return json(photo);
    assert.equal(url, path + '/save');
    return json({...photo, status: 'saved', saved_asset_id: 'ast_' + 'i'.repeat(24)});
  };
  const h = hooks('PhotoCandidateCard.tsx', { restaurantId, candidateId, active: true, busy: false,
    onSaved: () => saves++, onAdjust: () => assert.fail() });
  await h.settle();
  assert.equal(saves, 0);
  assert.match(h.text(), /AI illustration/);
  assert.doesNotMatch(h.text(), /Original|Continue adjusting/);
  assert.deepEqual(h.elements(n => n.type === 'img').map(n => n.props.src), [photo.preview_url]);
  h.click('Save to assets');
  await h.settle();
  assert.equal(saves, 1);
  assert.match(h.text(), /Saved to assets/);
});

test('候选图：仅在点击应用后保存，重复点击已保存图片不再发保存请求', async () => {
  const restaurantId = 'rst_' + 'r'.repeat(24), candidateId = 'phc_' + 'p'.repeat(24);
  const path = `/api/v1/restaurants/${restaurantId}/photo-candidates/${candidateId}`;
  const original = 'ast_' + 'o'.repeat(24);
  const photo = { id:candidateId, restaurant_id:restaurantId, status:'ready', prompt:'Natural light',
    source_asset_id:original, original_url:`/api/v1/restaurants/${restaurantId}/assets/${original}/content`,
    parent_candidate_id:null, saved_asset_id:null, error_code:null, expires_at:DATE, preview_url:path+'/content' };
  const steps = [];
  responder = url => {
    if (url === path) return json(photo);
    assert.equal(url,path+'/save'); steps.push('save');
    return json({...photo,status:'saved',saved_asset_id:ASSET});
  };
  const h = hooks('PhotoCandidateCard.tsx', { restaurantId, candidateId, active:true, busy:false,
    onSaved:()=>assert.fail(), onAdjust:()=>assert.fail(), onUse:async (...args)=>{steps.push(args);} });
  await h.settle(); assert.equal(writes().length,0);
  h.click('Use on website'); assert.equal(h.button('Use on website').props.disabled,true); await h.settle();
  assert.deepEqual(steps, ['save',[ASSET,original]]);
  h.click('Use on website'); await h.settle();
  assert.deepEqual(steps, ['save',[ASSET,original],[ASSET,original]]); assert.equal(writes().length,1);
});

test('从素材创建草稿只引用最新版本，替换原图，保留其余图片，成功后切到预览', async () => {
  const old = 'ast_'+'o'.repeat(24), keep = 'ast_'+'k'.repeat(24);
  const current = snapshotWithPreview({assets:[asset()]});
  current.website.versions.push(websiteVersion({id:'wsv_'+'b'.repeat(24),version_number:2,asset_ids:[old,keep]}));
  const base = current.website.versions[1].id;
  responses(()=>current,()=>conversation(),(url,options)=>{
    assert.equal(url,BASE+'/website/generations');
    const body=JSON.parse(options.body);
    assert.deepEqual(body.asset_ids,[keep,ASSET]); assert.equal(body.required_asset_id,ASSET);
    assert.equal(body.base_version_id,base); assert.equal(body.image_vision_confirmed,undefined);
    current.website.jobs=[websiteJob('queued')];
    return json({job_id:WJID,status:'queued'},202);
  });
  const h=workspace(); await h.settle(); h.click('Assets');
  await h.child('AssetsPanel').props.onUse(ASSET,old); h.commit(); await h.settle();
  assert.match(h.text(),/Creating your website draft/);
  const next = websiteVersion({id:'wsv_'+'n'.repeat(24),version_number:3,asset_ids:[keep,ASSET]});
  current.website.versions=[next,...current.website.versions];
  current.website.jobs=[websiteJob('succeeded',{result_version_id:next.id})];
  assert.equal(runTimers(2000),1); await h.settle();
  assert.equal(h.child('WebsitePanel').key,next.id); assert.equal(h.button('Preview').props['aria-pressed'],true);
  assert.match(h.text(),/New preview ready/); assert.equal(writes().length,1);
});

test('未确认的应用操作不自动重试，不用另一张图片重放，手动重试沿用原请求', async () => {
  const current=snapshotWithPreview({assets:[asset()]});
  responses(()=>current,()=>conversation(),()=>{
    if (writes().length===1) return json({code:'REQUEST_FAILED'},503);
    current.website.jobs=[websiteJob('failed')];
    return json({job_id:WJID,status:'queued'},202);
  });
  const h=workspace(); await h.settle(); h.click('Assets');
  await h.child('AssetsPanel').props.onUse(ASSET); h.commit(); await h.settle();
  assert.match(h.text(),/unconfirmed/); assert.equal(h.child('AssetsPanel').props.useDisabled,true);
  await h.child('AssetsPanel').props.onUse('ast_'+'x'.repeat(24)); await h.settle();
  assert.equal(writes().length,1);
  h.click('Retry draft request'); await h.settle();
  assert.equal(writes().length,2);
  const [first,second]=writes().map(w=>w.options);
  assert.equal(first.body,second.body); assert.equal(first.headers.get('Idempotency-Key'),second.headers.get('Idempotency-Key'));
  assert.match(h.text(),/Draft failed/); assert.equal(h.child('AssetsPanel').props.useDisabled,false);
});

test('已入队的草稿不在最近列表时可单独查询，读不到时允许用户再次检查', async () => {
  const current=snapshotWithPreview({assets:[asset()]});
  responses(()=>current,()=>conversation(),()=>json({job_id:WJID,status:'queued'},202));
  const fallback=responder; let missing=true;
  responder=(url,options)=>url===BASE+'/website/jobs/'+WJID ? missing ? json({},404) : json(websiteJob('failed')) : fallback(url,options);
  const h=workspace(); await h.settle(); h.click('Assets');
  await h.child('AssetsPanel').props.onUse(ASSET); h.commit(); await h.settle();
  assert.match(h.text(),/Draft status unavailable/);
  missing=false; h.click('Check draft'); await h.settle();
  assert.match(h.text(),/Draft failed/); assert.equal(writes().length,1);
});

test('点选网页元素只添加编辑上下文，发送后隐藏标记和内部版本号', async () => {
  let state=conversation(); const current=snapshotWithPreview();
  responses(()=>current,()=>state,(url,options)=>{
    assert.equal(url,BASE+'/conversation/turns');
    const body=JSON.parse(options.body);
    const [text,meta]=body.message.split('\n\n[Editor selection] ');
    assert.equal(text,'Make this smaller');
    assert.deepEqual(JSON.parse(meta),{base_version_id:WVID,element_path:'h1:nth-child(1)',selected_text:'Cedar'});
    state=conversation([turn({...body,status:'succeeded',actions:[]})]);
    return json({turn_id:TID,status:'queued'},202);
  });
  const h=workspace(); await h.settle();
  h.child('WebsitePanel').props.onPick({label:'Cedar',version:WVID,path:'h1:nth-child(1)'}); h.commit();
  assert.equal(writes().length,0); assert.match(h.text(),/Cedar/);
  enterMessage(h,'Make this smaller'); send(h); await h.settle();
  assert.equal(writes().length,1); assert.match(h.text(),/Make this smaller/); assert.doesNotMatch(h.text(),/Editor selection|wsv_/);
});

test('素材下载按序读取，只有限流的 GET 按 Retry-After 补读一次', async () => {
  const {readAssetBytes}=require(resolve(root,'src/asset-reads.ts'));
  const gate=deferred(); const seen=[];
  const first=readAssetBytes(undefined,()=>{seen.push('first');return gate.promise;});
  const second=readAssetBytes(undefined,async()=>{seen.push('second');return new Blob(['2']);});
  await tick(); assert.deepEqual(seen,['first']); gate.resolve(new Blob(['1'])); await Promise.all([first,second]);
  assert.deepEqual(seen,['first','second']); let n=0;
  const retry=readAssetBytes(undefined,async()=>{if(++n===1) throw new transport.ApiError(429,'ASSET_TRANSFER_BUSY',[],5);return new Blob(['3']);});
  await tick(); assert.equal(n,1); assert.equal(runTimers(5000),1); await retry; assert.equal(n,2);
});

test('实拍门店默认满屏，菜品默认原比例，插画与标志不提供满屏选项', () => {
  const {defaultLayout, placementInput} = require('./src/photo-placement.ts');
  assert.equal(defaultLayout(asset()),'cover');
  assert.equal(defaultLayout(asset({origin:'ai_enhanced'})),'cover');
  assert.equal(defaultLayout(asset({kind:'dish_photo'})),'inline');
  assert.equal(defaultLayout(asset({kind:'logo'})),undefined);
  assert.equal(defaultLayout(asset({origin:'ai_illustration'})),undefined);
  const current = snapshotWithPreview({assets:[asset()]});
  for(const layout of ['cover','inline']){
    const input = placementInput(current,ASSET,null,layout);
    assert.equal(input.photo_layout,layout);
    assert.equal(input.required_asset_id,ASSET);
    assert.equal(input.brief.includes('data-layout="cover"'),layout==='cover');
    assert.equal(input.image_vision_confirmed,undefined);
  }
});


test('慢素材与资料接口不挡历史对话，素材分页逐步显示且加载期间不伪装空对话', async () => {
  const current = snapshot({ profile: { description: 'Saved facts' }, assets: [asset()] });
  responses(() => current, () => conversation([turn({ status: 'succeeded', actions: [], reply: 'Previous reply' })]));
  const read = responder, details = deferred(), firstPage = deferred(), secondPage = deferred();
  responder = (url, options) => url === BASE ? details.promise : url === `${BASE}/assets?limit=20` ? firstPage.promise
    : url === `${BASE}/assets?limit=20&cursor=page2.${'a'.repeat(43)}` ? secondPage.promise : read(url, options);
  const h = workspace();
  assert.match(h.text(), /Loading your conversation/); assert.doesNotMatch(h.text(), /Start with your menu/);
  await h.settle(); assert.match(h.text(), /Previous reply/); assert.equal(h.button('Send').props.disabled, true);
  details.resolve(read(BASE, { method: 'GET' })); await h.settle();
  firstPage.resolve(json({ items: [asset()], has_more: true, next_cursor: 'page2.' + 'a'.repeat(43), storage_mode: 'local' }));
  await h.settle();
  assert.deepEqual(h.child('AgentInfoPanel').props.snapshot.assets.map(item => item.id), [ASSET]);
  enterMessage(h, 'Continue'); assert.equal(h.button('Send').props.disabled, false, '素材余页不阻止聊天');
  const older = asset({ id: 'ast_' + 'b'.repeat(24) });
  secondPage.resolve(json({ items: [older], has_more: false, next_cursor: null, storage_mode: 'local' })); await h.settle();
  assert.equal(h.child('AgentInfoPanel').props.snapshot.assets.length, 2);
  assert.doesNotMatch(h.text(), /Loading saved photos/); assert.equal(writes().length, 0);
});

test('素材分页完成不会重置已核对的菜单', () => {
  const current = snapshot({ draft: menuDraft() });
  const h = info(current);
  const reviewed = h.elements(n => n.type === 'input' && n.props.type === 'checkbox')[0];
  reviewed.props.onChange({ target: { checked: true } }); h.commit();
  h.setProps({ snapshot: { ...current, assets: [asset()] } });
  assert.equal(h.button('Confirm saved menu').props.disabled, false);
});

test('素材面板复用已加载列表，历史事件不会二次读取，刷新文件不重读菜单或网站', async () => {
  const current = snapshotWithPreview({ assets: [asset()] });
  const saved = { sequence: '1', type: 'tool_succeeded', turn_id: TID, payload: { changed_blocks: ['assets'] } };
  responses(() => current, () => conversation([turn({ status: 'succeeded', actions: [] })], [saved]));
  const h = workspace(); await h.settle(); h.click('Assets');
  const panel = hooks('AssetsPanel.tsx', h.child('AssetsPanel').props); await panel.settle();
  assert.match(panel.text(), /room.jpg/);
  assert.equal(calls.filter(call => call.url === BASE + '/assets?limit=20').length, 1);
  const before = calls.length;
  current.assets = [asset({ original_filename: 'changed.jpg' })];
  panel.click('Refresh files'); await h.settle();
  panel.setProps(h.child('AssetsPanel').props);
  assert.match(panel.text(), /changed.jpg/);
  assert.deepEqual(calls.slice(before).map(call => call.url), [BASE + '/assets?limit=20']);
  await refreshFromPreview(h);
  assert.equal(calls.filter(call => call.url === BASE + '/assets?limit=20').length, 2);
});

test('素材失败后可单独重试，保留历史对话并允许发送', async () => {
  const current = snapshot({ assets: [asset()] });
  responses(() => current, () => conversation([turn({ status: 'succeeded', actions: [], reply: 'Still here' })]));
  const read = responder;
  responder = (url, options) => url === BASE + '/assets?limit=20' ? json({ code: 'UPSTREAM_UNAVAILABLE' }, 503) : read(url, options);
  const h = workspace(); await h.settle();
  assert.match(h.text(), /Still here/); enterMessage(h, 'Next'); assert.equal(h.button('Send').props.disabled, false);
  const before = calls.length;
  responder = read; h.click('Retry saved files'); await h.settle();
  assert.deepEqual(calls.slice(before).map(call => call.url), [BASE + '/assets?limit=20']);
  assert.equal(h.child('AgentInfoPanel').props.snapshot.assets[0].id, ASSET);
  assert.doesNotMatch(h.text(), /Retry saved files/);
});

test('慢历史附件名称只在后台补读，聊天与已验证资料先显示', async () => {
  const current = snapshot({ profile: { description: 'Saved facts' } });
  responses(() => current, () => conversation([turn({ status: 'succeeded', actions: [], asset_ids: [ASSET], reply: 'Attached history' })]));
  const read = responder, attachment = deferred();
  responder = (url, options) => url === `${BASE}/assets/${ASSET}` ? attachment.promise : read(url, options);
  const h = workspace(); await h.settle(); assert.match(h.text(), /Attached history/);
  assert.ok(h.child('AgentInfoPanel')); enterMessage(h, 'Next message'); assert.equal(h.button('Send').props.disabled, false);
  attachment.resolve(json(asset({ status: 'deleted' }), 200, { 'X-Resource-ETag': `"asset-${ASSET}-v1"` })); await h.settle();
  assert.match(h.text(), /room.jpg/); assert.equal(writes().length, 0);
});

test('保存后的完整快照只读一次，后续会话核查不再次读取所有资料', async () => {
  let current = snapshot({ profile: { description: 'Saved facts' } });
  responses(() => current, () => conversation()); const h = workspace(); await h.settle();
  current = snapshot({ profile: { description: 'Updated facts', revision: 8 } });
  const before = calls.length; await h.child('AgentInfoPanel').props.onSaved(); h.commit(); await h.settle();
  const after = calls.slice(before);
  for (const path of [BASE, `${BASE}/opening-hours`, `${BASE}/menu`, `${BASE}/website`])
    assert.equal(after.filter(call => call.url === path).length, 1, path);
  assert.equal(after.filter(call => call.url.startsWith(`${BASE}/assets?`)).length, 0);
  assert.equal(h.child('AgentInfoPanel').props.snapshot.restaurant.data.revision, 8);
});

test('无新回复的后台刷新保留阅读位置，不亮起 New reply', async () => {
  let state = conversation([turn({ status: 'succeeded', actions: [], reply: 'Old reply' })]);
  responses(() => snapshotWithPreview(), () => state); const h = workspace(); await h.settle();
  h.elements(node => node.props.role === 'log')[0].props.onScroll({ currentTarget: { scrollHeight: 900, scrollTop: 100, clientHeight: 300 } });
  await refreshFromPreview(h); assert.doesNotMatch(h.text(), /New reply/);
  state = conversation([turn({ status: 'succeeded', actions: [], reply: 'New reply text' })]);
  await refreshFromPreview(h); assert.ok(h.button('New reply ↓'));
});

test('读取短暂失败有限退避，恢复后清提示，所有自动重试保持 GET', async () => {
  responses(() => snapshot(), () => conversation([turn({ status: 'succeeded', actions: [], reply: 'Recovered reply' })]));
  const read = responder; let remaining = 2;
  responder = (url, options) => url.startsWith(`${BASE}/conversation?`) && remaining-- > 0 ? json({ code: 'SERVICE_UNAVAILABLE' }, 503) : read(url, options);
  const h = workspace(); await h.settle(); assert.ok(h.button('Check result'));
  assert.equal(runTimers(1000), 1); await h.settle(); assert.equal(runTimers(2000), 1); await h.settle();
  assert.match(h.text(), /Recovered reply/); assert.doesNotMatch(h.text(), /Check result/); assert.equal(writes().length, 0);
});

test('后续刷新遇到资料读取失败时保留原会话和版本，恢复后同时更新', async () => {
  let current = snapshot({ profile: { description: 'Before' } }), state = conversation([turn({ status: 'succeeded', actions: [], reply: 'History' })]);
  responses(() => current, () => state); const read = responder; let fail = false;
  responder = (url, options) => fail && url === BASE ? json({ code: 'SERVICE_UNAVAILABLE' }, 503) : read(url, options);
  const h = workspace(); await h.settle(); current = snapshot({ profile: { description: 'After', revision: 8 } }); fail = true;
  state = conversation([turn({ status: 'succeeded', reply: 'Changed', actions: [] })], [{ sequence: '1', type: 'tool_succeeded', turn_id: TID, payload: { changed_blocks: ['restaurant'] } }]);
  h.setProps({ active: false }); h.setProps({ active: true }); await h.settle(); assert.match(h.text(), /History/);
  assert.equal(h.child('AgentInfoPanel').props.snapshot.restaurant.data.revision, 7);
  fail = false; assert.equal(runTimers(1000), 1); await h.settle();
  assert.match(h.text(), /Changed/);
  assert.equal(h.child('AgentInfoPanel').props.snapshot.restaurant.data.revision, 8);
});

test('历史已保存图片初读、重试图片、切回标签页均不触发保存刷新', async () => {
  const restaurantId = 'rst_' + 'r'.repeat(24), candidateId = 'phc_' + 'p'.repeat(24);
  const path = `/api/v1/restaurants/${restaurantId}/photo-candidates/${candidateId}`;
  responder = () => json({ id: candidateId, restaurant_id: restaurantId, status: 'saved', prompt: 'Art', source_asset_id: null,
    original_url: null, parent_candidate_id: null, saved_asset_id: ASSET, error_code: null, expires_at: DATE, preview_url: path + '/content' });
  let saves = 0;
  const h = hooks('PhotoCandidateCard.tsx', { restaurantId, candidateId, active: true, busy: false, onSaved: () => saves++, onAdjust() {} });
  await h.settle(); assert.equal(saves, 0);
  h.elements(node => node.type === 'img')[0].props.onError(); h.commit(); h.click('Reload images'); await h.settle();
  h.setProps({ active: false }); h.setProps({ active: true }); await h.settle(); assert.equal(saves, 0);
  assert.equal(writes().length, 0);
});

test('历史已保存的优化图片匹配素材缩略图，分页未到时不会先下载原文件', async () => {
  const restaurantId = 'rst_' + 'r'.repeat(24), candidateId = 'phc_' + 'p'.repeat(24);
  const path = `/api/v1/restaurants/${restaurantId}/photo-candidates/${candidateId}`;
  const original = asset({ restaurant_id: restaurantId }), saved = asset({ restaurant_id: restaurantId, id: 'ast_' + 'f'.repeat(24), origin: 'ai_enhanced' });
  responder = () => json({ id: candidateId, restaurant_id: restaurantId, status: 'saved', prompt: 'Edit', source_asset_id: original.id,
    original_url: `/api/v1/restaurants/${restaurantId}/assets/${original.id}/content`, parent_candidate_id: null,
    saved_asset_id: saved.id, error_code: null, expires_at: DATE, preview_url: path + '/content' });
  const h = hooks('PhotoCandidateCard.tsx', { restaurantId, candidateId, active: true, busy: false, filesLoading: true,
    onSaved: () => assert.fail(), onAdjust() {}, onUse() {} });
  await h.settle(); assert.equal(h.elements(n => n.type === 'img').length, 0);
  assert.equal(h.button('Use on website').props.disabled, true);
  h.setProps({ assets: [original, saved], filesLoading: false });
  assert.deepEqual(h.elements(n => n.type?.name === 'SavedAssetImage').map(n => n.props.asset.id), [original.id, saved.id]);
  assert.equal(h.button('Use on website').props.disabled, false);
  assert.equal(calls.length, 1);
});

test('图片保存响应丢失后手动核查只通知一次，不自动重放保存', async () => {
  const restaurantId = 'rst_' + 'r'.repeat(24), candidateId = 'phc_' + 'p'.repeat(24);
  const path = `/api/v1/restaurants/${restaurantId}/photo-candidates/${candidateId}`;
  let status = 'ready', saves = 0;
  responder = (url, options) => {
    if (options.method === 'POST') { status = 'saved'; return json({ code: 'UPSTREAM_UNAVAILABLE' }, 503); }
    assert.equal(url, path);
    return json({ id: candidateId, restaurant_id: restaurantId, status, prompt: 'Art', source_asset_id: null,
      original_url: null, parent_candidate_id: null, saved_asset_id: status === 'saved' ? ASSET : null, error_code: null, expires_at: DATE, preview_url: path + '/content' });
  };
  const h = hooks('PhotoCandidateCard.tsx', { restaurantId, candidateId, active: true, busy: false, onSaved: () => saves++, onAdjust() {} });
  await h.settle(); h.click('Save to assets'); await h.settle(); assert.equal(saves, 0);
  h.click('Check result'); await h.settle(); assert.equal(saves, 1);
  h.setProps({ active: false }); h.setProps({ active: true }); await h.settle(); assert.equal(saves, 1); assert.equal(writes().length, 1);
});


test('域名设置折叠时不请求，展开后读取，关闭只停止查询不丢已输入域名', async () => {
  responder = url => { assert.equal(url, `${BASE}/website-domain`); return json({ available: true, domain: null }); };
  window.setInterval = (fn, ms) => { const id = ++counter; timers.set(id, { fn, ms }); return id; };
  window.clearInterval = id => timers.delete(id);
  const h = hooks('WebsiteDomainPanel.tsx', { restaurantId: RID, active: true }); await h.settle(); assert.equal(calls.length, 0);
  const toggle = open => { h.elements(node => node.type === 'details')[0].props.onToggle({ currentTarget: { open } }); h.commit(); };
  toggle(true); await h.settle(); assert.equal(calls.length, 1);
  h.elements(node => node.type === 'input')[0].props.onChange({ target: { value: 'www.cedar.test' } }); h.commit();
  toggle(false); await h.settle(); assert.equal(timers.size, 0);
  assert.equal(h.elements(node => node.type === 'input')[0].props.value, 'www.cedar.test');
  toggle(true); await h.settle(); assert.equal(calls.length, 2); assert.equal(writes().length, 0);
});
