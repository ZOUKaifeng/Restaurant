import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 内存 TS loader、真实 SSR、ReactDOM hooks 与提交边界 harness；不使用浏览器或真实网络。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'package.json'));
const ts = require('typescript'), React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { parseFragment } = require('parse5');
const extensions = Object.fromEntries(['.ts', '.tsx', '.css'].map(name => [name, Module._extensions[name]]));
const globals = Object.fromEntries(['window', 'document', 'fetch', 'IS_REACT_ACT_ENVIRONMENT'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const cache = new Set(Object.keys(require.cache));
const UID = `usr_${'u'.repeat(24)}`, UID2 = `usr_${'v'.repeat(24)}`;
const NOW = '2026-03-01T10:00:00.123456Z';
let client, pricing, billing, transport, calls, timers, nextTimer, responder, unexpected;
const harnesses = new Set();
function compiledSource(filename) {
  const output = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true, moduleResolution: ts.ModuleResolutionKind.NodeJs,
  }, fileName: filename }).outputText;
  return output.replace(/require\(["'](\.\.?\/[^"']+)\.js["']\)/g, (match, relative) => {
    for (const extension of ['.ts', '.tsx']) {
      const target = resolve(dirname(filename), relative + extension);
      if (existsSync(target)) return `require(${JSON.stringify(target)})`;
    }
    return match;
  });
}
const load = name => require(resolve(root, 'src', name));
const response = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
function deferred() {
  let resolvePromise;
  const promise = new Promise(yes => { resolvePromise = yes; });
  return { promise, resolve: resolvePromise };
}
const turn = () => new Promise(done => setImmediate(done));
const id = (prefix, index) => `${prefix}_${String(index).padStart(24, '0')}`;
function catalog() {
  return { schema_version: 'billing-catalog-v2', billing_model: 'subscription_with_credit_addons', currency: 'USD', payment_enabled: false,
    plans: ['maintain', 'build'].map((code, index) => ({ id: id('bpv', index + 4), code, name: ['Maintain', 'Build'][index], version: 2, status: 'draft',
      ai: { mode: 'limited', monthly_credits: [0, 2000][index], tokens_per_credit: 100, allocation_status: 'confirmed', grant_schedule: 'service_month' }, hosted_site_limit: 1,
      prices: [{ id: id('bpr', index + 8), interval: 'month', amount_minor: [990, 2900][index], currency: 'USD', status: 'draft' }] })),
    credit_packs: [500, 1000, 2000, 5000].map((credits, i) => creditPack({ id: id('bcp', i + 1), name: credits + ' credits', credits,
      amount_minor: [700, 1400, 2800, 7000][i], validity_policy: 'never_expires' })), addons_status: 'draft' };
}
function creditPack(patch = {}) {
  return { id: id('bcp', 1), name: 'Recorded draft pack', credits: 500, amount_minor: 1234, currency: 'USD', tokens_per_credit: 100, validity_policy: 'unconfirmed', validity_days: null, status: 'draft', ...patch };
}
function packCatalog(packs = [creditPack()]) { return { ...catalog(), credit_packs: packs, addons_status: packs.length ? 'draft' : 'not_configured' }; }
function subscription(patch = {}) {
  return { id: id('bsu', 1), plan_id: id('bpv', 5), plan_code: 'build', plan_name: 'Build', price_id: id('bpr', 9), interval: 'month', amount_minor: 2900, currency: 'USD', status: 'incomplete',
    period_start: null, period_end: null, paid_through: null, cancel_requested_at: null, revision: 1, ...patch };
}
function overview(patch = {}) {
  return { schema_version: 'billing-overview-v1', mode: 'observation', payment_enabled: false, account: null, subscription: null, seed_eligibility: 'not_granted',
    credits: { status: 'not_configured', enforced: false, available: null, reserved: null, consumed: null }, addons_status: 'not_configured', generated_at: NOW, ...patch };
}
const account = () => ({ id: id('bla', 1), status: 'active' });
function testPeriod(patch = {}) {
  return { id: id('aqp', 1), starts_at: '2026-11-01T00:00:00.000000Z', ends_at: '2026-12-01T00:00:00.000000Z',
    granted_at: '2026-11-19T00:00:00.000001Z', timezone: 'UTC', origin: 'development_test', tokens_per_credit: 100, auto_renew: false, ...patch };
}
function testOverview(credits = {}, patch = {}) {
  return overview({ account: account(), generated_at: '2026-11-19T10:00:00.123456Z',
    credits: { status: 'development_test', enforced: false, granted: 10000, available: 10000, reserved: 0, consumed: 0, period: testPeriod(), ...credits }, ...patch });
}
function setup(data = catalog(), personal = overview()) {
  responder = request => {
    if (request.url === '/api/v1/billing/catalog') return response(data);
    if (request.url === '/api/v1/billing/overview') return response(personal);
    throw new Error(`未配置接口 ${request.url}`);
  };
}
const apiError = (status = 502, code = 'BILLING_RESPONSE_INVALID') => error => {
  assert.ok(error instanceof transport.ApiError); assert.equal(error.status, status); assert.equal(error.code, code); return true;
};
const requests = path => calls.filter(request => request.url === `/api/v1/billing/${path}`);
function checkGet(request) {
  assert.equal(request.options.method, 'GET');
  for (const [key, value] of Object.entries({ credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin' })) assert.equal(request.options[key], value);
  assert.equal(request.options.body, undefined); assert.equal(request.options.headers.get('Accept'), 'application/json');
  assert.equal(request.options.headers.get('X-CSRF-Token'), null); assert.ok(request.options.signal instanceof AbortSignal);
  assert.equal(new URL(request.url, window.location.origin).search, '');
}
function nodes(node, predicate) {
  const result = [];
  function walk(item) { if (predicate(item)) result.push(item); (item.childNodes ?? []).forEach(walk); }
  walk(node); return result;
}
const attr = (node, key) => (node.attrs ?? []).find(item => item.name === key)?.value;
const text = node => node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(text).join('');
function pricingMarkup(data = catalog(), extra = {}) {
  return renderToStaticMarkup(React.createElement(pricing.PricingCatalogView, { catalog: client.validateCatalog(data), onPackChange() {}, ...extra }));
}
const billingMarkup = data => renderToStaticMarkup(React.createElement(billing.BillingOverviewView, { overview: client.validateOverview(data) }));

before(() => {
  const compile = (module, filename) => module._compile(compiledSource(filename), filename);
  Module._extensions['.ts'] = compile; Module._extensions['.tsx'] = compile; Module._extensions['.css'] = () => {};
  transport = load('api.ts'); client = load('billing-client.ts'); pricing = load('PricingPage.tsx'); billing = load('BillingPage.tsx');
});
beforeEach(() => {
  calls = []; timers = new Map(); nextTimer = 0; unexpected = [];
  responder = () => { throw new Error('不得访问真实网络'); };
  globalThis.window = { location: { pathname: '/pricing', origin: 'https://localhost:5173', hash: '', search: '' },
    setTimeout(fn, ms) { const value = ++nextTimer; timers.set(value, { fn, ms }); return value; }, clearTimeout(value) { timers.delete(value); } };
  globalThis.document = { documentElement: { lang: 'en' } };
  globalThis.fetch = async (url, options) => {
    const request = { url: String(url), options }; calls.push(request);
    if (request.url === '/api/v1/auth/csrf') return response({ csrf_token: 'csrf-fixture-'.repeat(4) });
    try { return responder(request); } catch (error) { unexpected.push(error.message); throw error; }
  };
  transport.clearCsrf();
});
afterEach(async () => {
  for (const h of [...harnesses].reverse()) h.unmount();
  await turn(); assert.deepEqual(unexpected, []); assert.equal(timers.size, 0, '计费请求定时器不得泄漏');
  assert.ok(calls.every(request => request.options.method === 'GET'), '只读计费页面不得提交付款或业务写入');
  transport.clearCsrf();
});
after(() => {
  for (const [name, handler] of Object.entries(extensions)) { if (handler) Module._extensions[name] = handler; else delete Module._extensions[name]; }
  for (const [name, descriptor] of Object.entries(globals)) { if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name]; }
  for (const name of Object.keys(require.cache)) if (!cache.has(name) && name.startsWith(resolve(root, 'src') + '/')) delete require.cache[name];
});

test('development_test匹配真实Billing union，数值是积分不是raw tokens，null分支原样保留', async () => {
  const schema = JSON.parse(readFileSync(resolve(root, '../backend/contracts/billing.openapi.json'), 'utf8')).components.schemas;
  for (const credits of [{}, { consumed: 10, available: 9990 }, { consumed: 0.01, available: 9999.99 },
    { consumed: 10000.01, available: -0.01 }, { granted: Number.MAX_SAFE_INTEGER / 100, available: Number.MAX_SAFE_INTEGER / 100 }]) {
    const data = testOverview(credits), original = structuredClone(data), actual = client.validateOverview(data);
    assert.deepEqual(actual, original); assert.deepEqual(data, original);
    assert.deepEqual(Object.keys(actual.credits).sort(), schema.BillingCreditsObservation.oneOf[1].required.toSorted());
    assert.deepEqual(Object.keys(actual.credits.period).sort(), schema.AiCreditPeriod.required.toSorted());
    assert.equal(actual.subscription, null); assert.equal(actual.payment_enabled, false); assert.equal(actual.credits.enforced, false);
  }
  setup(catalog(), testOverview()); assert.deepEqual(await client.readOverview(), testOverview());
  assert.equal(calls.length, 1); calls.forEach(checkGet);
  assert.deepEqual(client.validateOverview(overview()).credits, overview().credits);
});
test('Billing积分formatter精确百分位，负数只允许available，支持安全上限展示投影', () => {
  for (const [value, expected] of [[0, '0'], [0.01, '0.01'], [0.29, '0.29'], [10000, '10,000'], [9990, '9,990'], [9999.99, '9,999.99'],
    [Number.MAX_SAFE_INTEGER / 100, '90,071,992,547,409.9']]) assert.equal(client.formatBillingCredits(value), expected);
  assert.equal(client.formatBillingCredits(-0.01, true), '-0.01'); assert.equal(client.formatBillingCredits(-Number.MAX_SAFE_INTEGER / 100, true), '-90,071,992,547,409.9');
  for (const value of [null, undefined, '10000', 1n, NaN, Infinity, 0.001, 1.234, Number.MAX_SAFE_INTEGER / 100 + 1]) {
    assert.throws(() => client.formatBillingCredits(value), apiError());
  }
  assert.throws(() => client.formatBillingCredits(-0.01), apiError());
});
for (const field of ['available', 'reserved', 'consumed', 'granted']) test(`development_test ${field}校验有限百分位与安全上限，不准nullable伪零`, () => {
  for (const value of [null, undefined, '1', NaN, Infinity, 0.001, 1.234, Number.MAX_SAFE_INTEGER / 100 + 1,
    -Number.MAX_SAFE_INTEGER / 100 - 1, ...(field === 'available' ? [] : [-0.01])]) {
    const data = testOverview({ [field]: value }); assert.throws(() => client.validateOverview(data), apiError());
  }
});
for (const [label, mutate] of [
  ['强制额度', data => { data.credits.enforced = true; }], ['payment', data => { data.payment_enabled = true; }],
  ['无账户', data => { data.account = null; }], ['未知credit字段', data => { data.credits.price = 0; }],
  ['假status', data => { data.credits.status = 'paid'; }], ['period为null', data => { data.credits.period = null; }],
  ['生成早于授额微秒', data => { data.generated_at = '2026-11-19T00:00:00.000000Z'; }],
  ['生成等于到期', data => { data.generated_at = data.credits.period.ends_at; }],
]) test(`development_test拒绝${label}`, () => { const data = testOverview(); mutate(data); assert.throws(() => client.validateOverview(data), apiError()); });
for (const [label, patch] of [
  ['period ID', { id: id('bla', 1) }], ['非UTC', { timezone: 'Asia/Shanghai' }], ['付费origin', { origin: 'subscription' }],
  ['换算', { tokens_per_credit: 1000 }], ['续发', { auto_renew: true }], ['未知字段', { granted: 10000 }],
  ['非法月', { starts_at: '2026-13-01T00:00:00.000000Z' }], ['非月首', { starts_at: '2026-11-02T00:00:00.000000Z' }],
  ['三位精度', { starts_at: '2026-11-01T00:00:00.000Z' }], ['非UTC格式', { ends_at: '2026-12-01T00:00:00.000000+00:00' }],
  ['结束非午夜', { ends_at: '2026-12-01T00:00:00.000001Z' }], ['结束非下月', { ends_at: '2027-01-01T00:00:00.000000Z' }],
  ['授额早于周期', { granted_at: '2026-10-31T23:59:59.999999Z' }], ['授额等于周期终点', { granted_at: '2026-12-01T00:00:00.000000Z' }],
]) test(`Billing共享period拒绝${label}并返回BILLING错误`, () => {
  const data = testOverview({ period: testPeriod(patch) }); assert.throws(() => client.validateOverview(data), apiError());
});
test('development_test credits与period逐个必填，未配置分支仍拒绝任何授额字段', () => {
  for (const key of Object.keys(testOverview().credits)) {
    const data = testOverview(); delete data.credits[key]; assert.throws(() => client.validateOverview(data), apiError());
  }
  for (const key of Object.keys(testPeriod())) {
    const data = testOverview(); delete data.credits.period[key]; assert.throws(() => client.validateOverview(data), apiError());
  }
  for (const patch of [{ granted: 0 }, { period: testPeriod() }, { available: 0 }, { status: 'development_test' }]) {
    assert.throws(() => client.validateOverview(overview({ credits: { ...overview().credits, ...patch } })), apiError());
  }
});
test('configured Billing SSR真实10000/9990/百分位/负余额，不声称订阅付费、付款或周期续发', () => {
  for (const [credits, granted, available, consumed] of [
    [{}, '10,000', '10,000', '0'], [{ consumed: 10, available: 9990 }, '10,000', '9,990', '10'],
    [{ consumed: 0.01, available: 9999.99 }, '10,000', '9,999.99', '0.01'],
    [{ consumed: 10000.01, available: -0.01 }, '10,000', '-0.01', '10,000.01'],
  ]) {
    const html = billingMarkup(testOverview(credits)), doc = parseFragment(html);
    const section = nodes(doc, node => node.tagName === 'section' && attr(node, 'aria-label') === 'Credits')[0];
    assert.deepEqual(nodes(section, node => node.tagName === 'dd').map(text), [granted, available, consumed, '0']);
    for (const phrase of ['Test allowance · this month', 'This calendar month · UTC', '2026-11-01 – 2026-11-30', 'Not a paid subscription', 'No paid plan',
      'Test credits applied to calls started after grant. Earlier history is not deducted.', '2026-12-01 00:00:00.000000 UTC', '(exclusive)', 'No automatic renewal or next-month grant', 'no hard limit is enforced']) assert.ok(text(section).includes(phrase), phrase);
    assert.match(text(doc), /No subscription/); assert.doesNotMatch(text(doc), /PayPal|Payment successful|Current plan|No credit allowance yet|1000000|1,000,000|\btokens?\b|\$/i);
    assert.equal(nodes(doc, node => ['a', 'button'].includes(node.tagName)).length, 0);
  }
  const changed = billingMarkup(testOverview({ granted: 123.45, available: 120.15, consumed: 3, reserved: 0.3 }));
  assert.match(changed, /123.45/); assert.match(changed, /120.15/); assert.doesNotMatch(changed, /10,000/);
});
test('测试额度与订阅记录独立，不推断付款/Unlimited权益，Pricing公开目录不发额度', async () => {
  const personal = testOverview({}, { subscription: subscription({ status: 'active' }) });
  const doc = parseFragment(billingMarkup(personal));
  assert.match(text(doc), /not proof of payment or entitlement/); assert.match(text(doc), /Not a paid subscription/);
  assert.match(text(doc), /Subscription records do not prove a paid plan/); assert.doesNotMatch(text(doc), /No paid plan|Payment successful/);
  setup(catalog(), testOverview()); const h = pricingReader({ authenticated: true, userId: UID }); await h.settle();
  assert.doesNotMatch(h.text(), /Test allowance|Credits left|Payment successful/);
  assert.equal(requests('overview').length, 0); assert.equal(requests('catalog').length, 1); calls.forEach(checkGet);
});
test('Billing hooks展示真实配置额度，暂停后同user只新GET，旧晚包不能恢复余额', async () => {
  setup(catalog(), testOverview()); const h = overviewReader(); await h.settle(); assert.match(h.text(), /Credits left10,000/);
  h.renderProps({ active: false }); assert.doesNotMatch(h.text(), /10,000|Test allowance/); h.commit();
  const late = deferred(); responder = () => late.promise; h.setProps({ active: true }); const old = requests('overview').at(-1);
  h.setProps({ active: false }); setup(catalog(), testOverview({ consumed: 10, available: 9990 })); h.setProps({ active: true }); await h.settle();
  assert.match(h.text(), /Credits left9,990/); const updates = h.updates.length;
  late.resolve(response(testOverview())); await h.settle(); assert.equal(h.updates.length, updates); assert.ok(old.options.signal.aborted);
  assert.equal(requests('overview').length, 3); assert.equal(requests('catalog').length, 0); calls.forEach(checkGet);
});
test('Billing配置余额user首次render、expiry和卸载隔离，不渲染未校验quota', async () => {
  setup(catalog(), testOverview()); const h = overviewReader(); await h.settle(); assert.match(h.text(), /10,000/);
  setup(); h.renderProps({ userId: UID2 }); assert.doesNotMatch(h.text(), /10,000|Test allowance/); h.commit(); await h.settle(); assert.match(h.text(), /No credit allowance yet/);
  setup(catalog(), testOverview()); h.setProps({ userId: UID }); await h.settle(); assert.match(h.text(), /10,000/);
  transport.notifySessionExpired(); h.commit(); assert.doesNotMatch(h.text(), /10,000|Test allowance/); h.unmount();
  const late = deferred(); responder = () => late.promise; const fresh = overviewReader(); fresh.unmount(); const updates = fresh.updates.length;
  late.resolve(response(testOverview())); await turn(); assert.equal(fresh.updates.length, updates);
  setup(catalog(), testOverview({ available: null })); const invalid = overviewReader(); await invalid.settle();
  assert.match(invalid.text(), /failed validation/); assert.doesNotMatch(invalid.text(), /10,000|Test allowance|No credit allowance yet/);
});
test('真实ReactDOM Billing与TokenBalance hooks读取配置number、不启动浏览器、不接模型或支付', async () => {
  setup(catalog(), testOverview({ consumed: 0.01, available: 9999.99 }));
  const b = await reactRoot(billing.default, { plans: true, userId: UID, active: true, busy: false, navigate() {} });
  try {
    await b.settle(); assert.match(b.text(), /Credits left9,999.99/); assert.match(b.text(), /Used credits0.01/);
    await b.setProps({ active: false }); assert.equal(b.text(), '');
  } finally { await b.unmount(); }
  const t = { calls: 1, known_usage_calls: 1, pending_calls: 0, unknown_usage_calls: 0, prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 };
  const usage = { mode: 'observation', policy_version: 'observation-v1', generated_at: '2026-11-19T10:00:00.123456Z', billing_account: account(),
    quota: { configured: true, enforced: false, granted_tokens: 1000000, available_tokens: 999999, consumed_tokens: 1, reserved_tokens: 0, period: testPeriod() },
    calendar_month_totals: { period_id: testPeriod().id, totals: t }, filters: { restaurant_id: null, feature: null, origin: null, from: null, to: null },
    account_totals: t, filtered_totals: t, by_feature: [{ feature: 'website_chat', ...t }], legacy: { aggregate_jobs: 0, known_total_tokens: 0, unknown_usage_jobs: 0 } };
  responder = request => { assert.equal(request.url, '/api/v1/ai/usage'); return response(usage); };
  const balance = await reactRoot(load('TokenBalance.tsx').default, { userId: UID, active: true, refreshKey: '/app', busy: false, navigate() {} });
  try {
    await balance.settle(); assert.equal(balance.text(), 'Credits left · 9,999.99');
    usage.quota.consumed_tokens = 1000; usage.quota.available_tokens = 999000;
    t.prompt_tokens = 1000; t.total_tokens = 1000; usage.by_feature[0].prompt_tokens = 1000; usage.by_feature[0].total_tokens = 1000;
    await balance.setProps({ refreshKey: '/account/usage' }); await balance.settle(); assert.equal(balance.text(), 'Credits left · 9,990');
    await balance.setProps({ active: false }); assert.equal(balance.text(), '');
    assert.equal(calls.length, 4); calls.forEach(checkGet);
  } finally { await balance.unmount(); }
});

test('正式Pricing公开路由不等待me，Billing路由在会话未确认前不展示私有信息', () => {
  const routing = load('routing.ts');
  window.location.pathname = '/pricing'; assert.equal(routing.readRoute().page, 'pricing');
  window.location.pathname = '/account/billing'; assert.equal(routing.readRoute().page, 'billing');
  const App = load('App.tsx').default;
  const publicHtml = renderToStaticMarkup(React.createElement(App, { initialRoute: { page: 'pricing', path: '/pricing', token: null } }));
  assert.match(publicHtml, /Plans for your restaurant/); assert.doesNotMatch(publicHtml, /Checking your account session/);
  assert.match(publicHtml, /href="\/pricing"/);
  const privateHtml = renderToStaticMarkup(React.createElement(App, { initialRoute: { page: 'billing', path: '/account/billing', token: null } }));
  assert.match(privateHtml, /Checking your account session/);
  assert.doesNotMatch(privateHtml, /Recorded subscription|billing-overview|No confirmed credit balance/);
  assert.equal(calls.length, 0);
});

// 与 Usage 相同的 slot / effect cleanup 调度，只保留本批所需方法。
function hooksHarness(filename, initialProps, options = {}) {
  const slots = [], updates = [];
  let index = 0, expectedHooks = null, renderNeeded = false, disposed = false, props = initialProps, tree;
  const same = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  function slot(kind, initialize) {
    const position = index++; if (!slots[position]) slots[position] = { kind, ...initialize() };
    assert.equal(slots[position].kind, kind); return slots[position];
  }
  const stub = { ...React,
    useState(initial) {
      const item = slot('state', () => ({ value: typeof initial === 'function' ? initial() : initial }));
      item.set ??= next => {
        assert.ok(!disposed, '卸载后禁止 setState');
        const value = typeof next === 'function' ? next(item.value) : next;
        updates.push(value); if (!Object.is(value, item.value)) { item.value = value; renderNeeded = true; }
      };
      return [item.value, item.set];
    },
    useRef(initial) { return slot('ref', () => ({ value: { current: initial } })).value; },
    useEffect(callback, deps) {
      const item = slot('effect', () => ({ deps: undefined, cleanup: undefined, pending: false }));
      if (!same(item.deps, deps)) { item.deps = deps; item.callback = callback; item.pending = true; }
    },
  };
  const injected = new Set((options.reactModules ?? []).map(name => resolve(root, 'src', name))), isolatedModules = new Map();
  function compile(path) {
    if (isolatedModules.has(path)) return isolatedModules.get(path).exports;
    const isolated = new Module(path, require.cache[require.resolve('react')]);
    isolated.filename = path; isolated.paths = Module._nodeModulePaths(dirname(path)); isolatedModules.set(path, isolated);
    const localRequire = createRequire(path);
    isolated.require = name => { if (name === 'react') return stub; const dependency = localRequire.resolve(name); return injected.has(dependency) ? compile(dependency) : localRequire(name); };
    isolated._compile(compiledSource(path), path); return isolated.exports;
  }
  const exports = compile(resolve(root, 'src', filename));
  const Component = (options.select ?? (value => value.default))(exports);
  function render() {
    assert.ok(!disposed); index = 0; renderNeeded = false; tree = Component(props);
    expectedHooks ??= index; assert.equal(index, expectedHooks); return tree;
  }
  function commit() {
    for (let guard = 0; guard < 20; guard += 1) {
      if (renderNeeded) render();
      for (const item of slots) if (item.kind === 'effect' && item.pending) { item.pending = false; item.cleanup?.(); item.cleanup = item.callback(); }
      if (!renderNeeded) return;
    }
    assert.fail('harness 渲染未稳定');
  }
  function expanded(node) {
    if (Array.isArray(node)) return node.map(expanded);
    if (!React.isValidElement(node)) return node;
    if (typeof node.type === 'function' && options.expandChildren !== false) return expanded(node.type(node.props));
    return { type: node.type, key: node.key, props: { ...node.props, children: expanded(node.props.children) } };
  }
  function elements(predicate) {
    const result = [];
    function walk(node) {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (!node || typeof node !== 'object' || !node.props) return;
      if (predicate(node)) result.push(node); walk(node.props.children);
    }
    walk(expanded(tree)); return result;
  }
  function content(node) {
    if (Array.isArray(node)) return node.map(content).join('');
    if (node === null || node === undefined || typeof node === 'boolean') return '';
    return typeof node === 'object' ? content(node.props?.children) : String(node);
  }
  const h = { get tree() { return tree; }, updates, elements, content, commit,
    text() { return content(expanded(tree)); },
    button(label) { const matches = elements(node => node.type === 'button' && content(node) === label); assert.equal(matches.length, 1, label); return matches[0]; },
    click(label) { const node = h.button(label); assert.ok(!node.props.disabled); node.props.onClick(); commit(); },
    renderProps(next) { props = { ...props, ...next }; render(); },
    setProps(next) { h.renderProps(next); commit(); },
    async settle() { await turn(); if (!disposed) commit(); },
    unmount() { if (disposed) return; for (const item of slots) if (item.kind === 'effect') { item.cleanup?.(); item.cleanup = undefined; } disposed = true; harnesses.delete(h); },
  };
  render(); commit(); harnesses.add(h); return h;
}
const pricingReader = (props = {}) => hooksHarness('PricingPage.tsx', { navigate() {}, busy: false, authenticated: false, userId: null, ...props });
const billingReader = (props = {}) => hooksHarness('BillingPage.tsx', { userId: UID, busy: false, navigate() {}, ...props }, { reactModules: ['PricingPage.tsx'], select: value => value.default({ userId: UID, active: true, busy: false, navigate() {} }).type });
function overviewReader(props = {}) {
  return hooksHarness('BillingPage.tsx', { userId: UID, active: true, ...props }, { select: value => current => {
    const state = value.useBillingOverview(current.userId, current.active);
    return React.createElement('div', null, state.data ? React.createElement(value.BillingOverviewView, { overview: state.data }) : state.error ?? 'Loading');
  } });
}

// 最小内存 host 仅提供 ReactDOM 所需节点操作；真实 React 调度 hooks 和事件，不启动浏览器。
async function reactRoot(Component, initialProps) {
  class HostNode {
    constructor(nodeType, name, ownerDocument) {
      this.nodeType = nodeType; this.nodeName = name; this.tagName = name; this.ownerDocument = ownerDocument;
      this.namespaceURI = 'http://www.w3.org/1999/xhtml'; this.childNodes = []; this.parentNode = null;
      this.attributes = new Map(); this.listeners = new Map(); this.style = { setProperty(name, value) { this[name] = value; } };
    }
    appendChild(node) { if (node.parentNode) node.parentNode.removeChild(node); this.childNodes.push(node); node.parentNode = this; return node; }
    removeChild(node) { const index = this.childNodes.indexOf(node); assert.notEqual(index, -1); this.childNodes.splice(index, 1); node.parentNode = null; return node; }
    insertBefore(node, before) { if (node.parentNode) node.parentNode.removeChild(node); const index = this.childNodes.indexOf(before); assert.notEqual(index, -1); this.childNodes.splice(index, 0, node); node.parentNode = this; return node; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    addEventListener(name, callback, options) { const capture = typeof options === 'boolean' ? options : !!options?.capture; const list = this.listeners.get(name) ?? []; list.push({ callback, capture }); this.listeners.set(name, list); }
    removeEventListener(name, callback) { this.listeners.set(name, (this.listeners.get(name) ?? []).filter(item => item.callback !== callback)); }
    get firstChild() { return this.childNodes[0] ?? null; }
    get textContent() { return this.nodeType === 3 ? this.nodeValue : this.childNodes.map(node => node.textContent).join(''); }
    set textContent(value) {
      if (this.nodeType === 3) { this.nodeValue = String(value); return; }
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = []; if (value) this.appendChild(this.ownerDocument.createTextNode(String(value)));
    }
  }
  const doc = new HostNode(9, '#document', null);
  doc.createElement = name => new HostNode(1, name.toUpperCase(), doc);
  doc.createElementNS = (_, name) => doc.createElement(name);
  doc.createTextNode = value => { const node = new HostNode(3, '#text', doc); node.nodeValue = value; return node; };
  doc.documentElement = doc.createElement('html'); doc.body = doc.createElement('body'); doc.activeElement = doc.body;
  doc.defaultView = window; window.HTMLElement = HostNode; window.HTMLIFrameElement = class {}; globalThis.document = doc;
  const actEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT; globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const container = doc.createElement('div'); doc.body.appendChild(container);
  const root = require('react-dom/client').createRoot(container);
  let props = initialProps;
  const find = predicate => {
    const result = []; function walk(node) { if (predicate(node)) result.push(node); node.childNodes.forEach(walk); } walk(container); return result;
  };
  const h = {
    text: () => container.textContent,
    elements: find,
    async setProps(next) { props = { ...props, ...next }; await React.act(async () => { root.render(React.createElement(Component, props)); }); },
    async settle() { await React.act(async () => { await turn(); }); },
    async click(label) {
      const matches = find(node => node.tagName === 'BUTTON' && node.textContent === label); assert.equal(matches.length, 1);
      const target = matches[0]; assert.equal(target.getAttribute('disabled'), null);
      await React.act(async () => {
        const event = { type: 'click', target, button: 0, bubbles: true, preventDefault() {}, stopPropagation() {} };
        for (const { callback, capture } of container.listeners.get('click') ?? []) if (!capture) callback(event);
      });
    },
    async unmount() { try { await React.act(async () => { root.unmount(); }); } finally { globalThis.IS_REACT_ACT_ENVIRONMENT = actEnvironment; } },
  };
  await h.setProps({}); return h;
}

test('目录与概览精确匹配真实共享 OpenAPI，null 与拟定额度完整保留', () => {
  const schemas = JSON.parse(readFileSync(resolve(root, '../backend/contracts/billing.openapi.json'), 'utf8')).components.schemas;
  const data = client.validateCatalog(catalog()), personal = client.validateOverview(overview());
  assert.deepEqual(data, catalog()); assert.deepEqual(personal, overview());
  for (const [value, name] of [[data, 'BillingCatalog'], [data.plans[0], 'BillingPlan'], [data.plans[0].ai, 'BillingAi'], [data.plans[0].prices[0], 'BillingPrice'], [data.credit_packs[0], 'BillingCreditPack'], [personal, 'BillingOverview'], [personal.credits, 'BillingCreditsObservation'], [client.validateOverview(overview({ account: account(), subscription: subscription() })).subscription, 'BillingSubscriptionView']]) {
    assert.deepEqual(Object.keys(value).sort(), (schemas[name].required ?? schemas[name].oneOf[0].required).toSorted());
  }
  assert.deepEqual(data.plans.map(item => item.prices.map(price => price.amount_minor)), [[990], [2900]]);
  assert.deepEqual(data.plans.map(item => item.ai.monthly_credits), [0, 2000]);
});
for (const [name, get] of [['根', data => data], ['套餐', data => data.plans[0]], ['AI', data => data.plans[0].ai], ['价格', data => data.plans[0].prices[0]]]) {
  test(`目录${name}拒绝未知字段与每一个缺失必填字段`, () => {
    const extra = catalog(); get(extra).private_field = '不得显示'; assert.throws(() => client.validateCatalog(extra), apiError());
    for (const key of Object.keys(get(catalog()))) { const data = catalog(); delete get(data)[key]; assert.throws(() => client.validateCatalog(data), apiError()); }
  });
}
for (const [label, mutate] of [
  ['第三档', data => data.plans.push({ ...data.plans[0], code: 'pro' })],
  ['旧版目录', data => data.schema_version = 'billing-catalog-v1'],
  ['种子报价', data => data.seed_offer = { amount_minor: 3990 }],
  ['已删除无限档', data => data.plans[1].code = 'unlimited'],
  ['重复 code', data => data.plans[1].code = 'maintain'], ['重复套餐 ID', data => data.plans[1].id = data.plans[0].id],
  ['额外报价', data => data.plans[0].prices.push(structuredClone(data.plans[0].prices[0]))],
  ['年价', data => data.plans[0].prices[0].interval = 'year'], ['跨套餐重复价格 ID', data => data.plans[1].prices[0].id = data.plans[0].prices[0].id],
  ['错误套餐前缀', data => data.plans[0].id = id('bpr', 1)], ['错误价格前缀', data => data.plans[0].prices[0].id = id('bpv', 1)],
  ['错误币种', data => data.currency = 'EUR'], ['零币种', data => data.plans[0].prices[0].currency = 0],
  ['启用支付', data => data.payment_enabled = true], ['残缺加购', data => data.credit_packs.push({ amount_minor: 100 })],
  ['有限档 null 额度', data => data.plans[0].ai.monthly_credits = null], ['Build 零额度', data => data.plans[1].ai.monthly_credits = 0],
  ['有限档 Unlimited mode', data => data.plans[0].ai.mode = 'unlimited'], ['Proposed 已授予', data => data.plans[0].ai.allocation_status = 'proposed'],
]) test(`目录拒绝${label}`, () => { const data = catalog(); mutate(data); assert.throws(() => client.validateCatalog(data), apiError()); });
for (const [name, get, key, minimum] of [
  ['月价', data => data.plans[0].prices[0], 'amount_minor', 0],
  ['版本', data => data.plans[0], 'version', 1], ['额度', data => data.plans[0].ai, 'monthly_credits', 0],
  ['积分换算', data => data.plans[0].ai, 'tokens_per_credit', 1], ['站点预算', data => data.plans[0], 'hosted_site_limit', 0],
]) test(`${name}必须为安全整数，最小值 ${minimum}`, () => {
  for (const value of [Number.MAX_SAFE_INTEGER + 1, -1, 0.5, '100', undefined, ...(minimum ? [0] : [])]) {
    const data = catalog(); get(data)[key] = value; assert.throws(() => client.validateCatalog(data), apiError());
  }
});
for (const [name, get] of [['根', data => data], ['账户', data => data.account], ['订阅', data => data.subscription], ['积分', data => data.credits]]) {
  test(`概览${name}拒绝未知字段与每一个缺失必填字段`, () => {
    const base = () => overview({ account: account(), subscription: subscription() });
    const extra = base(); get(extra).secret = '不得显示'; assert.throws(() => client.validateOverview(extra), apiError());
    for (const key of Object.keys(get(base()))) { const data = base(); delete get(data)[key]; assert.throws(() => client.validateOverview(data), apiError()); }
  });
}
for (const [label, mutate] of [
  ['零余额', data => data.credits.available = 0], ['零预留', data => data.credits.reserved = 0], ['零已用', data => data.credits.consumed = 0],
  ['假积分授予', data => data.credits.status = 'configured'], ['强制额度', data => data.credits.enforced = true],
  ['错误账户前缀', data => data.account.id = id('usr', 1)], ['错误订阅前缀', data => data.subscription.id = id('bpr', 1)],
  ['错误 plan 前缀', data => data.subscription.plan_id = id('bpr', 1)], ['错误 price 前缀', data => data.subscription.price_id = id('bpv', 1)],
  ['无账户却有订阅', data => data.account = null], ['未知状态', data => data.subscription.status = 'paid'],
  ['未知 Seed 状态', data => data.seed_eligibility = 'eligible'], ['非 USD', data => data.subscription.currency = 'CNY'],
  ['不安全金额', data => data.subscription.amount_minor = Number.MAX_SAFE_INTEGER + 1], ['零 revision', data => data.subscription.revision = 0],
  ['非法日期', data => data.generated_at = '2026-02-30T10:00:00.123456Z'], ['非法时间', data => data.generated_at = '2026-03-01T24:00:00.123456Z'],
  ['非 UTC', data => data.generated_at = '2026-03-01T10:00:00.123+00:00'], ['四位小数', data => data.generated_at = '2026-03-01T10:00:00.1234Z'],
  ['周期缺失一端', data => data.subscription.period_start = NOW], ['结束早于开始', data => { data.subscription.period_start = NOW; data.subscription.period_end = '2026-03-01T10:00:00.123455Z'; }],
]) test(`概览拒绝${label}`, () => { const data = overview({ account: account(), subscription: subscription() }); mutate(data); assert.throws(() => client.validateOverview(data), apiError()); });
test('订阅校验已知价格归属与 code，允许真实历史和私有 Seed ID，不猜成当前价格', () => {
  const data = overview({ account: account(), subscription: subscription() });
  assert.deepEqual(client.validateOverview(data, catalog()), data);
  for (const patch of [{ plan_code: 'maintain' }, { price_id: id('bpr', 8) }, { amount_minor: 100 }, { interval: 'year' }]) {
    assert.throws(() => client.validateOverview({ ...data, subscription: subscription(patch) }, catalog()), apiError());
  }
  const seed = overview({ account: account(), subscription: subscription({ plan_id: id('bpv', 3), plan_code: 'unlimited', plan_name: 'Unlimited', price_id: id('bpr', 7), amount_minor: 3990 }) });
  assert.deepEqual(client.validateOverview(seed, catalog()), seed);
  const historical = overview({ account: account(), subscription: subscription({ plan_id: id('bpv', 50), price_id: id('bpr', 50), plan_name: 'Historical build' }) });
  assert.deepEqual(client.validateOverview(historical, catalog()), historical);
  const micro = overview({ account: account(), subscription: subscription({ period_start: NOW, period_end: '2026-03-01T10:00:00.123457Z' }) });
  assert.deepEqual(client.validateOverview(micro), micro);
  assert.equal(client.validateOverview(overview({ generated_at: '2026-03-01T10:00:00.123Z' })).generated_at, '2026-03-01T10:00:00.123Z');
});

test('真实 transport 公开 GET 与 session GET，无参数、CSRF、写入或额外 me', async () => {
  setup(); const controller = new AbortController();
  assert.deepEqual(await client.readCatalog(controller.signal), catalog()); assert.deepEqual(await client.readOverview(controller.signal), overview());
  assert.equal(calls.length, 2); calls.forEach(checkGet);
  let expired = 0; const unsubscribe = transport.onSessionExpired(() => { expired += 1; });
  responder = () => response({ code: 'UNAUTHENTICATED' }, 401, { 'WWW-Authenticate': 'Session' });
  try {
    await assert.rejects(client.readCatalog(), apiError(401, 'UNAUTHENTICATED')); assert.equal(expired, 0); assert.equal(calls.length, 3);
    await assert.rejects(client.readOverview(), apiError(401, 'UNAUTHENTICATED')); assert.equal(expired, 1);
    assert.equal(requests('overview').length, 2); assert.equal(calls.filter(request => request.url === '/api/v1/auth/csrf').length, 1);
  } finally { unsubscribe(); }
});
test('错误响应不变成成功，预取消不请求，网络和超时 status 0 清晰映射', async () => {
  responder = () => response({ invalid: true }); await assert.rejects(client.readCatalog(), apiError());
  responder = () => response({ code: 'SERVICE_UNAVAILABLE' }, 503); await assert.rejects(client.readOverview(), apiError(503, 'SERVICE_UNAVAILABLE'));
  responder = () => Promise.reject(new Error('网络不可达')); await assert.rejects(client.readCatalog(), apiError(0, 'NETWORK_ERROR'));
  assert.match(client.billingErrorMessage(new transport.ApiError(0, 'NETWORK_ERROR')), /Unable to reach/);
  const cancelled = new AbortController(); cancelled.abort(); const count = calls.length;
  await assert.rejects(client.readOverview(cancelled.signal), error => error.name === 'AbortError'); assert.equal(calls.length, count);
  responder = request => new Promise((_, reject) => request.options.signal.addEventListener('abort', () => reject(new Error('超时')), { once: true }));
  const timed = client.readOverview(); [...timers.values()][0].fn(); await assert.rejects(timed, apiError(0, 'REQUEST_TIMEOUT'));
  assert.match(client.billingErrorMessage(new transport.ApiError(0, 'REQUEST_TIMEOUT')), /timed out/);
});

test('真实两档按月定价，四个积分包独立显示，三个付款按钮均锁定', () => {
  const doc = parseFragment(pricingMarkup());
  const cards = nodes(doc, node => node.tagName === 'article');
  assert.deepEqual(cards.map(node => attr(node, 'aria-label')), ['Maintain plan', 'Build plan']);
  assert.match(text(cards[0]), /\$9\.90.*1 hosted website.*No monthly AI credits/);
  assert.match(text(cards[1]), /\$29\.00.*1 hosted website.*2,000 AI credits per month.*Save \$8\.90/);
  const packs = nodes(doc, node => node.tagName === 'label');
  assert.equal(packs.length, 4);
  for (const [i, amount] of ['$7.00', '$14.00', '$28.00', '$70.00'].entries()) assert.ok(text(packs[i]).includes(amount));
  assert.match(text(doc), /Plan credits reset every month and are used first.*Purchased credits never expire/);
  assert.doesNotMatch(text(doc), /PayPal|checkout|Unlimited|\bPro\b|year|seed|\$99\.00|\$199\.00/i);
  const buttons = nodes(doc, node => node.tagName === 'button');
  assert.equal(buttons.length, 3); assert.ok(buttons.every(node => attr(node, 'disabled') !== undefined));
  assert.equal(nodes(doc, node => node.tagName === 'a' || node.tagName === 'form').length, 0);
});
for (const [name, mutate, expected] of [
  ['匹配包', () => {}, 890],
  ['加购涨价', data => data.credit_packs[2].amount_minor = 3101, 1191],
  ['低价加购', data => data.credit_packs[2].amount_minor = 1800, null],
  ['不匹配积分', data => data.plans[1].ai.monthly_credits = 1999, null],
  ['过期', data => data.credit_packs[2].status = 'retired', null],
  ['缺少托管价', data => data.plans[0].prices = [], null],
  ['不同托管范围', data => data.plans[1].hosted_site_limit = 2, null],
  ['比率不同', data => data.credit_packs[2].tokens_per_credit = 10, null],
  ['缺少档位', data => data.plans.pop(), null],
  ['同额度多包', data => data.credit_packs[0].credits = 2000, null],
  ['超界', data => data.plans[0].prices[0].amount_minor = Number.MAX_SAFE_INTEGER, null],
]) test(`节省金额按目录比较 ${name}`, () => {
  const data = catalog(); mutate(data);
  assert.equal(client.monthlySaving(client.validateCatalog(data)), expected);
  const html = pricingMarkup(data);
  if (expected === null) assert.doesNotMatch(html, /Save \$/);
  else assert.ok(html.includes('Save ' + client.formatBillingAmount(expected)));
});
for (const authenticated of [true, false]) test(`公开目录只请求一次，不请求私人账单，模拟已登录 ${authenticated}`, async () => {
  setup(catalog(), overview({ seed_eligibility: 'approved' }));
  const h = pricingReader({ authenticated, userId: UID }); await h.settle();
  assert.match(h.text(), /Payments are not enabled/);
  assert.doesNotMatch(h.text(), /Seed|Unlimited|\$39\.90/);
  assert.equal(h.elements(node => node.type === 'a')[0].props.href, authenticated ? '/app' : '/auth/register');
  h.setProps({ authenticated: !authenticated, userId: UID2 });
  const radios = h.elements(node => node.type === 'input');
  assert.deepEqual(radios.map(node => node.props.checked), [true, false, false, false]);
  radios[3].props.onChange(); h.commit();
  assert.match(h.text(), /5,000 credits · No expiryBuy for \$70\.00/);
  assert.deepEqual(h.elements(node => node.type === 'input').map(node => node.props.checked), [false, false, false, true]);
  assert.equal(requests('catalog').length, 1); assert.equal(requests('overview').length, 0); calls.forEach(checkGet);
});
test('Billing 新账户正常显示无订阅与未配置积分，不造零余额或 Unlimited；私有记录仅呈现 server fields', async () => {
  const html = billingMarkup(overview()); assert.match(html, /No subscription/); assert.match(html, /No subscription/); assert.match(html, /No credit allowance yet/); assert.doesNotMatch(html, /Credit add-ons/);
  assert.doesNotMatch(html, /Unlimited|\$|PayPal/i);
  const creditSection = nodes(parseFragment(html), node => node.tagName === 'section' && attr(node, 'aria-label') === 'Credits')[0];
  assert.doesNotMatch(text(creditSection), /\b0\b/);
  setup(); const paths = [], h = billingReader({ busy: true, navigate: path => paths.push(path) }); await h.settle();
  assert.match(h.text(), /No purchases yet/); assert.doesNotMatch(h.text(), /No subscription|2,000 AI credits per month/);
  assert.equal(requests('overview').length, 1); assert.equal(requests('catalog').length, 0); calls.forEach(checkGet);
  h.setProps({ busy: false }); const links = h.elements(node => node.type === 'a'); assert.deepEqual(links.map(node => node.props.href), ['/account/billing/plans']);
  links[0].props.onClick({ button: 0, preventDefault() {} }); assert.deepEqual(paths, ['/account/billing/plans']); assert.equal(calls.length, 1);
  const record = billingMarkup(overview({ account: account(), subscription: subscription({ status: 'active', period_start: NOW, period_end: '2026-04-01T10:00:00.123456Z' }) }));
  assert.match(record, /Recorded subscription/); assert.match(record, /not proof of payment or entitlement/); assert.doesNotMatch(record, /Current plan|No active subscription/);
  assert.match(record, /Build/); assert.match(record, /\$29\.00/); assert.match(record, /UTC/);
  assert.ok(nodes(parseFragment(record), node => node.tagName === 'details').every(node => attr(node, 'open') === undefined));
});
for (const status of ['incomplete', 'active', 'past_due', 'suspended', 'cancelled', 'expired']) test(`Billing ${status} 仅展示记录，不宣称付款或权益`, () => {
  const html = billingMarkup(overview({ account: account(), subscription: subscription({ status }) }));
  assert.match(html, /Recorded subscription/); assert.match(html, /not proof of payment or entitlement/); assert.match(html, /Payments are not enabled/);
  assert.doesNotMatch(html, /Current plan|No active subscription|No subscription|Payment successful/); assert.ok(html.includes(status));
});
test('Billing 外壳 active false 返回 null，按当前 user immutable key；卸载后晚包不更新', async () => {
  assert.equal(billing.default({ userId: UID, active: false, busy: false, navigate() {} }), null);
  assert.equal(billing.default({ userId: UID, active: true, busy: false, navigate() {} }).key, UID);
  assert.equal(billing.default({ userId: UID2, active: true, busy: false, navigate() {} }).key, UID2);
  const late = deferred(); responder = () => late.promise; const h = billingReader(); const request = requests('overview')[0]; h.unmount(); const count = h.updates.length;
  late.resolve(response(overview({ account: account(), subscription: subscription({ plan_name: 'OLD PRIVATE' }) }))); await turn();
  assert.ok(request.options.signal.aborted); assert.equal(h.updates.length, count);
});
test('Billing hook 暂停立即隐藏私有数据并 abort；resume 同 user 也只读新快照', async () => {
  setup(catalog(), overview({ account: account(), subscription: subscription({ plan_name: 'PRIVATE FIRST' }) })); const h = overviewReader(); await h.settle(); assert.match(h.text(), /PRIVATE FIRST/);
  h.renderProps({ active: false }); assert.doesNotMatch(h.text(), /PRIVATE FIRST|Recorded subscription/); h.commit();
  const late = deferred(); responder = () => late.promise; h.setProps({ active: true }); const lateRequest = requests('overview').at(-1);
  h.setProps({ active: false }); setup(catalog(), overview()); h.setProps({ active: true }); await h.settle();
  late.resolve(response(overview({ account: account(), subscription: subscription({ plan_name: 'STALE RESUME' }) }))); await h.settle();
  assert.ok(lateRequest.options.signal.aborted); assert.doesNotMatch(h.text(), /PRIVATE FIRST|STALE RESUME/); assert.match(h.text(), /No subscription/);
});
test('Billing user 切换首次 render 隔离；旧请求在 cleanup 前到达也不 setState', async () => {
  const late = deferred(); responder = request => request.url.endsWith('/catalog') ? response(catalog()) : late.promise;
  const h = overviewReader(); await h.settle();
  h.renderProps({ userId: UID2 }); const count = h.updates.length;
  late.resolve(response(overview({ account: account(), subscription: subscription({ plan_name: 'OLD PRIVATE' }) }))); await turn(); assert.equal(h.updates.length, count);
  setup(catalog(), overview({ account: account(), subscription: subscription({ plan_name: 'SECOND USER' }) })); h.commit(); await h.settle();
  assert.equal(requests('overview').length, 2); assert.match(h.text(), /SECOND USER/); assert.doesNotMatch(h.text(), /OLD PRIVATE/);
});
test('会话 expiry 撤下已读 Billing，迟到响应不恢复 private data，公共价格保留', async () => {
  setup(catalog(), overview({ account: account(), subscription: subscription({ plan_name: 'PRIVATE PLAN' }), seed_eligibility: 'approved' }));
  const h = overviewReader(), p = pricingReader({ authenticated: true, userId: UID }); await h.settle(); await p.settle();
  assert.match(h.text(), /PRIVATE PLAN/); assert.doesNotMatch(p.text(), /Seed eligibility approved/);
  transport.notifySessionExpired(); h.commit(); p.commit(); assert.doesNotMatch(h.text(), /PRIVATE PLAN|Recorded subscription/); assert.doesNotMatch(p.text(), /Seed eligibility approved|\$39\.90/); assert.match(p.text(), /\$9\.90/);
  assert.match(h.text(), /session has expired/);
  h.unmount(); p.unmount(); const late = deferred();
  responder = request => request.url.endsWith('/catalog') ? response(catalog()) : late.promise;
  const fresh = overviewReader(); await fresh.settle();
  transport.notifySessionExpired(); fresh.commit(); const count = fresh.updates.length;
  late.resolve(response(overview({ account: account(), subscription: subscription({ plan_name: 'EXPIRED LATE PRIVATE' }) }))); await fresh.settle();
  assert.equal(fresh.updates.length, count); assert.doesNotMatch(fresh.text(), /EXPIRED LATE PRIVATE/);
});
for (const [status, data, pattern] of [[401, { code: 'UNAUTHENTICATED' }, /session has expired/], [403, { code: 'FORBIDDEN' }, /access is no longer/], [200, { invalid: true }, /failed validation/], [503, { code: 'SERVICE_UNAVAILABLE' }, /Unable to load billing/]]) {
  test(`Billing ${status} 错误明确，不造订阅积分或支付成功`, async () => {
    responder = () => response(data, status); const h = billingReader(); await h.settle(); assert.match(h.text(), pattern);
    assert.doesNotMatch(h.text(), /No subscription|No credit allowance yet|Payment successful|Recorded subscription/); assert.equal(requests('overview').length, 1);
  });
}
test('Pricing 接口失败不回落硬编码价格，卸载 catalog late 包不 setState', async () => {
  responder = () => response({ invalid: true }); const h = pricingReader(); await h.settle(); assert.match(h.text(), /failed validation/); assert.doesNotMatch(h.text(), /\$9\.90|\$29|\$99|\$199|Choose Build/);
  const late = deferred(); responder = () => late.promise; const fresh = pricingReader(); const request = requests('catalog').at(-1); fresh.unmount(); const count = fresh.updates.length;
  late.resolve(response(catalog())); await turn(); assert.ok(request.options.signal.aborted); assert.equal(fresh.updates.length, count);
});
test('真实 ReactDOM 订阅与额度独立，失效后撤下账单', async () => {
  setup(catalog(), overview({ account: account(), subscription: subscription({ status: 'active', paid_through: null }), seed_eligibility: 'approved' }));
  const b = await reactRoot(billing.default, { plans: true, navigate() {}, busy: false, active: true, userId: UID });
  try {
    await b.settle(); assert.match(b.text(), /Recorded subscription/); assert.match(b.text(), /not proof of payment or entitlement/);
    assert.match(b.text(), /No credit allowance yet/); assert.match(b.text(), /Paid throughNot set/); assert.doesNotMatch(b.text(), /Current plan|Payment successful/);
    const credits = b.elements(node => node.tagName === 'SECTION' && node.getAttribute('aria-label') === 'Credits')[0];
    assert.doesNotMatch(credits.textContent, /\b0\b/);
    await React.act(async () => { transport.notifySessionExpired(); });
    assert.doesNotMatch(b.text(), /Recorded subscription|Seed eligibility approved|No credit allowance yet/); assert.match(b.text(), /session has expired/);
  } finally { await b.unmount(); }
});
test('整数美分与历史订阅精度校验，不接受小数报价', () => {
  const data = catalog(); data.plans[0].prices[0].amount_minor = 0;
  assert.match(pricingMarkup(data), /\$0\.00/);
  for (const value of [0.1, -1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '100', null]) assert.throws(() => client.formatBillingAmount(value), apiError());
  assert.throws(() => client.validateOverview(overview({ account: account(), subscription: subscription({ amount_minor: 0.5 }) })), apiError());
});
for (const [field, value] of [['mode', 'enforced'], ['payment_enabled', true], ['seed_eligibility', false]]) test(`概览拒绝 ${field}=${value}，不推断成功、额度或种子资格`, () => {
  assert.throws(() => client.validateOverview(overview({ [field]: value })), apiError());
});
for (const status of ['draft', 'active', 'retired']) test(`加购包状态 ${status} 不能启用支付`, async () => {
  const data = packCatalog([creditPack({ status })]), html = pricingMarkup(data);
  assert.equal(html.includes('Buy for $12.34'), status !== 'retired');
  assert.equal(nodes(parseFragment(html), node => node.tagName === 'button' && attr(node, 'disabled') !== undefined).length, status === 'retired' ? 2 : 3);
  setup(data); assert.deepEqual(await client.readCatalog(), data); calls.forEach(checkGet);
});
test('积分包拒绝未知字段、缺失必填字段与重复 ID，addons_status 与目录真实一致', () => {
  const extra = packCatalog(); extra.credit_packs[0].unknown = true; assert.throws(() => client.validateCatalog(extra), apiError());
  for (const key of Object.keys(creditPack())) { const data = packCatalog(); delete data.credit_packs[0][key]; assert.throws(() => client.validateCatalog(data), apiError()); }
  assert.throws(() => client.validateCatalog(packCatalog([creditPack(), creditPack()])), apiError());
  assert.throws(() => client.validateCatalog({ ...packCatalog(), addons_status: 'not_configured' }), apiError());
  assert.throws(() => client.validateCatalog({ ...packCatalog([]), addons_status: 'draft' }), apiError());
});
for (const [field, values] of [
  ['credits', [0, -1, 0.5, null, Number.MAX_SAFE_INTEGER + 1]], ['tokens_per_credit', [0, -1, 0.5]],
  ['amount_minor', [-1, 0.5, '1234', Infinity]], ['validity_days', [0, -1, 0.5]],
  ['id', [id('bpr', 1), 'bcp_invalid']], ['name', ['', '\u0001']], ['currency', ['EUR']], ['status', ['available']],
]) test(`积分包 ${field} 严格校验，不允许虚假记录`, () => {
  for (const value of values) assert.throws(() => client.validateCatalog(packCatalog([creditPack({ [field]: value })])), apiError());
});
test('积分包零价及未知有效期合法，文本由 React 转义而非 HTML 注入', () => {
  const data = packCatalog([creditPack({ amount_minor: 0, name: '<img src=x onerror=alert(1)>' })]);
  assert.equal(client.validateCatalog(data).credit_packs[0].validity_days, null);
  const html = pricingMarkup(data); assert.match(html, /Buy for \$0\.00/); assert.doesNotMatch(html, /<img/);
  assert.equal(nodes(parseFragment(html), node => node.tagName === 'img').length, 0);
});
for (const paidThrough of [null, '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z']) test(`active + paid_through=${paidThrough} 仍是观测记录，显式提示不构成付款或权益`, () => {
  const html = billingMarkup(overview({ account: account(), subscription: subscription({ status: 'active', paid_through: paidThrough }) }));
  const section = nodes(parseFragment(html), node => node.tagName === 'section' && attr(node, 'aria-label') === 'Recorded subscription')[0];
  const visible = (section.childNodes ?? []).filter(node => node.tagName !== 'details').map(text).join('');
  assert.match(visible, /not proof of payment or entitlement/); assert.match(visible, /Payments are not enabled/); assert.match(visible, /Recorded statusactive/);
  assert.doesNotMatch(visible, /Current plan|No active subscription|Payment successful/);
});
for (const count of [0, 1, 2]) test(`稀疏公开目录 ${count} 档，禁止补齐推荐报价`, async () => {
  const data = packCatalog([]); data.plans = data.plans.slice(0, count);
  const html = pricingMarkup(data), fragment = parseFragment(html);
  assert.equal(nodes(fragment, node => node.tagName === 'article').length, count);
  assert.equal(nodes(fragment, node => node.tagName === 'button' && attr(node, 'disabled') !== undefined).length, count);
  assert.doesNotMatch(html, /NaN|undefined|Save \$|Extra AI credits/);
  if (count === 0) { assert.match(html, /No plans currently available/); assert.doesNotMatch(html, /\$|Maintain|Build/); }
  if (count < 2) assert.doesNotMatch(html, /\$29\.00/);
  setup(data); assert.deepEqual(await client.readCatalog(), data); calls.forEach(checkGet);
});
test('报价缺失不显示历史价格，目录请求失败可重试，重试无私有请求', async () => {
  const data = catalog(); data.plans[0].prices = [];
  responder = () => response({}, 503); const h = pricingReader(); await h.settle();
  assert.match(h.text(), /Unable to load/); setup(data); h.click('Try again'); await h.settle();
  assert.match(h.text(), /Price not configured/); assert.match(h.text(), /\$29\.00/);
  assert.doesNotMatch(h.text(), /Save \$|\$9\.90|\$59/); assert.equal(requests('catalog').length, 2);
  assert.equal(requests('overview').length, 0); calls.forEach(checkGet);
});
test('账单读取与公开价格独立，目录故障仍能查看本人测试余额', async () => {
  responder = request => request.url.endsWith('/catalog') ? response({}, 503) : response(testOverview());
  const h = await reactRoot(billing.default, { navigate() {}, busy: false, active: true, userId: UID });
  try {
    await h.settle(); assert.match(h.text(), /No purchases yet/); assert.equal(requests('catalog').length,0);
    await h.setProps({plans:true}); await h.settle();
    assert.match(h.text(), /Credits left10,000/); assert.match(h.text(), /Unable to load/);
    assert.doesNotMatch(h.text(), /\$|Choose Build/); calls.forEach(checkGet);
  } finally { await h.unmount(); }
});
for (const [policy, days, expected] of [['unconfirmed', null, 'Validity to be confirmed'], ['never_expires', null, 'No expiry'], ['days', 30, '30 days']]) test(`积分包 ${policy} 有效期契约完整保留并按真实策略展示 ${expected}`, async () => {
  const data = packCatalog([creditPack({ validity_policy: policy, validity_days: days })]);
  assert.deepEqual(client.validateCatalog(data), data);
  const section = nodes(parseFragment(pricingMarkup(data)), node => node.tagName === 'section' && attr(node, 'aria-label') === 'Credit add-ons')[0];
  assert.ok(text(section).includes(expected)); assert.equal(nodes(section, node => node.tagName === 'button' && attr(node, 'disabled') !== undefined).length, 1);
  for (const phrase of ['Validity to be confirmed', 'No expiry', '30 days']) if (phrase !== expected) assert.ok(!text(section).includes(phrase));
  setup(data); assert.deepEqual(await client.readCatalog(), data); assert.equal(calls.length, 1); calls.forEach(checkGet);
});
test('积分包 validity_policy 必填且严格保持 null 与正整数天数一致，旧缺字段响应不得猜测有效期', async () => {
  for (const pack of [
    creditPack({ validity_policy: 'days', validity_days: null }), creditPack({ validity_policy: 'unconfirmed', validity_days: 30 }),
    creditPack({ validity_policy: 'never_expires', validity_days: 30 }), creditPack({ validity_policy: 'unknown' }),
    creditPack({ validity_policy: null }), creditPack({ validity_policy: false }),
    ...[0, -1, 0.5, '30', Number.MAX_SAFE_INTEGER + 1, undefined].map(value => creditPack({ validity_policy: 'days', validity_days: value })),
  ]) assert.throws(() => client.validateCatalog(packCatalog([pack])), apiError());
  const data = packCatalog(); delete data.credit_packs[0].validity_policy;
  assert.throws(() => client.validateCatalog(data), apiError()); setup(data); await assert.rejects(client.readCatalog(), apiError());
  const h = pricingReader(); await h.settle(); assert.match(h.text(), /failed validation/); assert.doesNotMatch(h.text(), /No expiry|Recorded draft pack|\$12\.34/);
});
test('两档套餐横排，窄容器可以折叠到单列，积分包两列', () => {
  const css = readFileSync(resolve(root, 'src/billing-page.css'), 'utf8');
  assert.match(css, /billing-plan-grid \{[^}]*repeat\(2,/);
  assert.match(css, /@container[^}]*billing-plan-grid \{[^}]*minmax\(0,1fr\)/);
  assert.match(css, /billing-pack-picker fieldset \{[^}]*repeat\(2,/);
});
test('样式全部 scoped、正文14px标签11px、黑白灰细线，无依赖全局或大装饰', () => {
  const cssTree = require('css-tree'), selectors = [], declarations = [];
  const tree = cssTree.parse(readFileSync(resolve(root, 'src/billing-page.css'), 'utf8'), { onParseError(error) { throw error; } });
  cssTree.walk(tree, { enter(node) {
    if (node.type === 'Rule') node.prelude.children.forEach(selector => selectors.push(cssTree.generate(selector)));
    if (node.type === 'Declaration') declarations.push([node.property, cssTree.generate(node.value).trim()]);
  } });
  assert.ok(selectors.every(selector => selector.startsWith('.billing-page')));
  for (const pair of [['background', '#fff'], ['--billing-line', '#dedede'], ['font-size', '14px'], ['font-size', '11px'], ['color-scheme', 'light']]) assert.ok(declarations.some(([key, value]) => key === pair[0] && value === pair[1]));
  assert.ok(selectors.includes('.billing-page .billing-primary')); assert.ok(!declarations.some(([key]) => key === 'animation' || key === 'background-image'));
});

function sandboxData() {
  return { allow_checkout: true, plan: 1999.75, pack: 500, used: 0.25,
    orders: [{ id: '11111111-1111-4111-8111-111111111111', name: 'Build', kind: 'subscription', status: 'active',
      amount_minor: 2900, credits: 2000, created_at: NOW, item_id: id('bpr',9), request_key: '22222222-2222-4222-8222-222222222222' }],
    receipts: [{ id: 'PAYMENT123', name: 'Build', status: 'completed', amount_minor: 2900, credits: 2000,
      paid_at: NOW, expires_at: '2026-04-01T10:00:00.000Z' }] };
}
test('沙箱私有投影校验，现有订阅禁止重复购买，暂停后保留取消入口', () => {
  const sandbox = sandboxData();
  const data = overview({ account: account(), paypal_sandbox: sandbox });
  assert.deepEqual(client.validateOverview(data), data);
  const render = initial => renderToStaticMarkup(React.createElement(load('SandboxBilling.tsx').SandboxBilling,
    { initial, pricing: { catalog: catalog() }, busy: false }));
  const html = render(sandbox);
  assert.match(html, /2,499.75/); assert.match(html, /Current plan/); assert.match(html, /Buy for/);
  assert.doesNotMatch(html, /Subscribe to/);
  const paused = render({ ...sandbox, allow_checkout: false });
  assert.match(paused, /Cancel renewal/); assert.doesNotMatch(paused, /Buy for/);
  for (const change of [s => s.plan = -1, s => s.receipts.push(s.receipts[0]), s => s.orders[0].id = 'bad',
    s => s.orders[0].status = 'paid', s => s.allow_checkout = 'true', s => s.receipts[0].secret = 'no']) {
    const changed = structuredClone(data); change(changed.paypal_sandbox);
    assert.throws(() => client.validateOverview(changed), apiError());
  }
});
test('沙箱支付写请求必须有 CSRF，拒绝非 PayPal Sandbox 的跳转', async () => {
  const {item_id,request_key} = sandboxData().orders[0], signal = new AbortController().signal;
  const valid = 'https://www.sandbox.paypal.com/checkoutnow?token=test';
  for (const url of [valid, 'https://www.paypal.com/checkoutnow', 'https://www.sandbox.paypal.com.example.org/checkoutnow',
    'https://user@www.sandbox.paypal.com/checkoutnow','https://www.sandbox.paypal.com/unknown','bad-url']) {
    responder = () => response({ approval_url: url });
    const action = client.beginSandbox(item_id,request_key,signal);
    if (url === valid) assert.equal(await action, valid);
    else await assert.rejects(action, apiError());
    const req = calls.pop();
    assert.equal(req.url, '/api/v1/billing/paypal/checkout');
    assert.equal(req.options.method, 'POST');
    assert.equal(req.options.headers.get('X-CSRF-Token'), 'csrf-fixture-'.repeat(4));
    assert.deepEqual(JSON.parse(req.options.body), {item_id,request_key});
  }
});

test('Billing 只列已成交记录，付款、未完成订单、余额和目录在二级页，返回后重新读账单', async () => {
  const wallet = sandboxData();
  wallet.orders[0].status = 'pending';
  wallet.orders[0].name = 'Pending order';
  wallet.receipts.push({ ...wallet.receipts[0], id: 'SECOND123', name: '500 credits', status: 'refunded', amount_minor: 700, expires_at: null });
  setup(catalog(), overview({ account: account(), paypal_sandbox: wallet }));
  const b = await reactRoot(billing.default, { userId: UID, active: true, busy: false, navigate() {} });
  try {
    await b.settle();
    assert.match(b.text(), /Purchase history/); assert.match(b.text(), /Paid\$29.00/); assert.match(b.text(), /Refunded\$7.00/);
    assert.doesNotMatch(b.text(), /Pending order|Resume PayPal|Subscribe to|Buy for|Test allowance|Simulated AI credits/);
    assert.equal(requests('catalog').length,0);
    await b.setProps({plans:true}); await b.settle();
    assert.match(b.text(), /Back to billing/); assert.match(b.text(), /Resume PayPal/); assert.match(b.text(), /Buy for/);
    assert.doesNotMatch(b.text(), /Purchase history/); assert.equal(requests('catalog').length,1);
    wallet.receipts[0].status = 'review';
    await b.setProps({plans:false}); await b.settle();
    assert.match(b.text(), /Under review/); assert.equal(requests('overview').length,3);
    await React.act(async () => { transport.notifySessionExpired(); });
    assert.doesNotMatch(b.text(), /Under review|Refunded|Build|\$7.00/);
  } finally { await b.unmount(); }
});
test('付款二级页可直接访问并沿用受保护的 billing 路由，移除 PayPal 令牌', () => {
  const routing = load('routing.ts');
  window.location.pathname = '/account/billing/plans';
  assert.equal(routing.readRoute().page,'billing');
  window.location.pathname = '/account/billing';
  const order = sandboxData().orders[0].id;
  window.location.search = '?checkout=' + order + '&result=return&token=secret&PayerID=private';
  let path;
  window.history = { replaceState(_state, _title, url) { path = url; } };
  routing.readRoute();
  assert.equal(path, '/account/billing?checkout=' + order + '&result=return');
});
