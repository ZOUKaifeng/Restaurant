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
const DATE = '2026-12-09T10:00:00.000Z', CSRF = 'fixture-csrf-'.repeat(4), BASE = `/api/v1/restaurants/${RID}`;
let transport, calls, timers, counter, storage, responder, unexpected;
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
  module.require = name => name === 'react' ? stub : localRequire(name);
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
    reservation_enabled: false, created_at: DATE, updated_at: DATE, readiness: { ready_for_publication: false, missing_fields: [] }, ...overrides };
}
function asset() {
  return { id: ASSET, restaurant_id: RID, kind: 'restaurant_photo', origin: 'upload', original_filename: 'room.jpg', mime_type: 'image/jpeg', size_bytes: 3,
    checksum: 'a'.repeat(64), width_px: 10, height_px: 10, alt_text: null, rights_confirmed_at: DATE, safety_status: 'approved', status: 'ready', revision: 1,
    created_at: DATE, updated_at: DATE, can_delete: true, content_url: `${BASE}/assets/${ASSET}/content` };
}
function menuData(name = 'Rice') { return { categories: [{ name: 'Dinner', items: [{ name, description: null, price_text: '$18', review_note: 'Verify serving size' }] }], warnings: ['Check every price'] }; }
function snapshot({ profile = {}, intervals = [], draft = null, jobs = [], assets = [] } = {}) {
  const r = restaurant(profile), etag = `"restaurant-${RID}-v${r.revision}"`;
  return { restaurant: { data: r, etag }, hours: { data: { restaurant_id: RID, restaurant_revision: r.revision, timezone: r.timezone, intervals }, etag },
    menu: { draft, jobs, model: 'vision-model', model_configured: true, input_mode: 'vision', pdf_supported: false }, assets,
    website: { agent: { id: null, revision: 0, messages: [], design_brief: '' }, versions: [], jobs: [], publication: { revision: 0, slug: null, url: null, published_version_id: null, deployment_mode: 'unconfigured' },
      model: 'website-model', model_configured: true, menu_recognition_enabled: true, menu: { revision: draft?.revision ?? 0, status: draft?.status ?? 'empty', item_count: draft?.data.categories.reduce((n, c) => n + c.items.length, 0) ?? 0 } } };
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
function runTimers(ms) { const matches = [...timers.entries()].filter(([, item]) => item.ms === ms); for (const [id, item] of matches) { timers.delete(id); item.fn(); } return matches.length; }
function menuEvent(sequence = '1') { return { sequence, type: 'tool_succeeded', turn_id: TID, payload: { action_id: AID, tool_name: 'recognize_menu', changed_blocks: ['menu'] } }; }
function recognizedTurn() { return turn({ status: 'succeeded', actions: [action({ tool_name: 'recognize_menu', status: 'succeeded', result: { job_id: JID, pending_job: true, changed_blocks: ['menu'], status: 'queued' } })] }); }
before(() => {
  const compile = (module, filename) => module._compile(source(filename), filename); Module._extensions['.ts'] = compile; Module._extensions['.tsx'] = compile; Module._extensions['.css'] = () => {};
  transport = require(resolve(root, 'src/api.ts'));
});
beforeEach(() => {
  calls = []; timers = new Map(); storage = new Map(); counter = 0; unexpected = [];
  const listenerTarget = () => ({ addEventListener() {}, removeEventListener() {} });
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
test('Info干净采用后首次人工保存提交新强ETag和用户修改，而非旧资料', async () => {
  const h = info(); const fresh = snapshot({ profile: { name: 'Maple', revision: 8 } }); h.setProps({ snapshot: fresh });
  h.change('agent-description', 'Local description');
  responder = (url, options) => { assert.equal(url, BASE); assert.equal(options.headers.get('If-Match'), fresh.restaurant.etag); assert.deepEqual(JSON.parse(options.body), { description: 'Local description' }); return json(restaurant({ name: 'Maple', description: 'Local description', revision: 9 }), 200, { 'X-Resource-ETag': `"restaurant-${RID}-v9"` }); };
  h.elements(n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} }); h.commit(); await h.settle(); assert.equal(writes().length, 1);
});
test('初始明确名称仅聊天；输入、普通AI文字及无写入读取不能展开Info', async () => {
  const current = snapshot({ profile: { name: 'Explicit name' } }); let state = conversation(); responses(() => current, () => state);
  const h = workspace(); await h.settle(); assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.match(h.text(), /Share your restaurant name/);
  h.elements(n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Please help' } }); h.commit(); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  state = conversation([turn({ status: 'succeeded', actions: [], reply: '<b>Only a reply</b>' })]); h.setProps({ active: false }); h.setProps({ active: true }); await h.settle();
  assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(writes().length, 0); assert.ok(h.text().includes('<b>Only a reply</b>'));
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
  let current = snapshot({ profile: { description: 'Existing facts' } }), state = conversation([turn({ status: 'succeeded', actions: [] })]); responses(() => current, () => state);
  const parent = workspace(); await parent.settle(); const child = hooks('AgentInfoPanel.tsx', parent.child('AgentInfoPanel').props);
  current = snapshot({ profile: { name: 'Maple', description: 'Existing facts', revision: 8 } });
  state = conversation([turn({ status: 'succeeded', actions: [action({ status: 'succeeded', result: { changed_blocks: ['restaurant'], restaurant_revision: 8 } })] })], [{ sequence: '1', type: 'tool_succeeded', turn_id: TID, payload: { action_id: AID, tool_name: 'update_restaurant_info', changed_blocks: ['restaurant'] } }]);
  parent.click('Check result'); await parent.settle(); child.setProps(parent.child('AgentInfoPanel').props); parent.commit();
  assert.equal(child.input('agent-name').props.value, 'Maple'); assert.equal(parent.dirty.at(-1), false); assert.equal(child.button('Save details').props.disabled, true); assert.equal(writes().length, 0);
});
test('父子即时dirty：晚服务端版本不覆盖编辑，必须显式刷新确认后才采用', async () => {
  let current = snapshot({ profile: { description: 'Existing facts' } }); responses(() => current, () => conversation([turn({ status: 'succeeded', actions: [] })]));
  const parent = workspace(); await parent.settle(); const child = hooks('AgentInfoPanel.tsx', parent.child('AgentInfoPanel').props);
  child.change('agent-name', 'Local name', false); parent.commit(); assert.equal(parent.dirty.at(-1), true);
  current = snapshot({ profile: { name: 'Server name', description: 'Existing facts', revision: 8 } }); parent.click('Check result'); await parent.settle();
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
test('新上传真实资产不冒充Agent已写入Info，上传权与图片AI许可互不替代', async () => {
  let current = snapshot(); responses(() => current, () => conversation(), (url, options) => {
    assert.ok(url.startsWith(`${BASE}/assets?`)); assert.equal(new URLSearchParams(url.split('?')[1]).get('rights_confirmed'), 'true'); assert.equal(options.body.name, 'room.jpg');
    current = snapshot({ assets: [asset()] }); return json(asset(), 201, { 'X-Resource-ETag': `"asset-${ASSET}-v1"` });
  });
  const h = workspace(); await h.settle(); const file = new File(['abc'], 'room.jpg', { type: 'image/jpeg' });
  h.elements(n => n.type === 'input' && n.props.type === 'file')[0].props.onChange({ target: { files: [file], value: 'room.jpg' } }); h.commit();
  assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(h.button('Upload files').props.disabled, true);
  const rights = h.elements(n => n.type === 'label' && content(n).includes('I own or have permission'))[0];
  collect(rights, n => n.type === 'input')[0].props.onChange({ target: { checked: true } }); h.commit(); h.click('Upload files'); await h.settle();
  assert.equal(writes().length, 1); assert.ok(writes()[0].url.includes('/assets?')); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  assert.match(h.text(), /room\.jpg · Uploaded/); assert.ok(h.elements(n => n.type === 'input' && n.props.type === 'checkbox').filter(n => n.props.checked).length === 1);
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
test('待确认改名只显示必要review，未写入前不能伪造持久资料或Info', async () => {
  const current = snapshot(); responses(() => current, () => conversation([turn()])); const h = workspace(); await h.settle(); assert.equal(h.elements(n => n.type === 'aside').length, 0);
  h.click('Review changes'); assert.equal(h.elements(n => n.props.role === 'dialog').length, 1); assert.equal(h.button('Confirm changes').props.disabled, true); assert.equal(h.elements(n => n.type === 'aside').length, 0); assert.equal(writes().length, 0);
});
