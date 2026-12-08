import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { File } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 沿用 verification-flow/operations 的内存转译，只替换 fetch 和计时器。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'package.json'));
const ts = require('typescript');
const extensions = Object.fromEntries(['.ts', '.tsx', '.css'].map(name => [name, Module._extensions[name]]));
const globals = Object.fromEntries(['window', 'fetch'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const initialCache = new Set(Object.keys(require.cache));
const RID = 'restaurant_fixture_000001';
const AID = `ast_${'a'.repeat(24)}`;
const KEY = '12345678-1234-4234-8234-123456789abc';
const CSRF = 'resource-etag-csrf-fixture-'.repeat(3);
const REFRESHED_CSRF = 'resource-etag-refreshed-fixture-'.repeat(3);
const NOW = '2026-03-01T10:00:00.000Z';
const BASE = `/api/v1/restaurants/${RID}`;
const ASSETS = `${BASE}/assets`;
const CSRF_PATH = '/api/v1/auth/csrf';
const CREATE = { name: 'TOME Fixture', primary_locale: 'en', timezone: 'UTC' };
let transport, assetApi, calls, timers, nextTimer, responder, csrfResponder, unexpected, unsubscribes;
const turn = () => new Promise(done => setImmediate(done));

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
function response(data, status = 200, entries = []) {
  const headers = new Headers(entries);
  headers.set('Content-Type', 'application/json');
  return new Response(status === 204 ? null : JSON.stringify(data), { status, headers });
}
function tag(resource, id, revision = 7) { return `"${resource}-${id}-v${revision}"`; }
function sourceHeaders(resource, id, revision = 7) {
  const strong = tag(resource, id, revision);
  return [['X-Resource-ETag', strong], ['ETag', `W/${strong}`]];
}
function restaurant(overrides = {}) {
  return {
    id: RID, slug: 'tome-fixture', ...CREATE, status: 'draft', role: 'owner', revision: 7,
    reservation_enabled: false, created_at: NOW, updated_at: NOW,
    description: null, cuisine_label: null, country_code: null, region: null, city: null,
    address_line1: null, address_line2: null, postal_code: null, contact_email: null, phone: null,
    currency_code: null, readiness: { ready_for_publication: false, missing_fields: ['phone'] }, ...overrides,
  };
}
function hours(revision = 7, intervals = []) {
  return { restaurant_id: RID, restaurant_revision: revision, timezone: 'UTC', intervals };
}
function asset(overrides = {}) {
  return {
    id: AID, restaurant_id: RID, kind: 'restaurant_photo', origin: 'upload',
    original_filename: 'fixture-photo.jpg', mime_type: 'image/jpeg', size_bytes: 4,
    checksum: 'resource-etag-fixture-checksum', width_px: 2048, height_px: 1024, alt_text: null,
    rights_confirmed_at: NOW, safety_status: 'approved', status: 'ready', revision: 7,
    created_at: NOW, updated_at: NOW, can_delete: true, content_url: `${ASSETS}/${AID}/content`, ...overrides,
  };
}
function apiError(status, code) {
  return error => {
    assert.ok(error instanceof transport.ApiError);
    assert.equal(error.status, status); assert.equal(error.code, code); return true;
  };
}
function writes(method = 'POST') { return calls.filter(call => call.options.method === method); }
function sequence() { return calls.map(call => [call.url, call.options.method]); }
function checkTransport(call, method, { body, key = null, etag = null, csrf = CSRF, file = false } = {}) {
  const options = call.options;
  assert.equal(options.method, method);
  assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store');
  assert.equal(options.redirect, 'error'); assert.equal(options.referrerPolicy, 'same-origin');
  assert.ok(options.headers instanceof Headers); assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.headers.get('Accept'), 'application/json');
  assert.equal(options.headers.get('If-Match'), etag);
  assert.equal(options.headers.get('Idempotency-Key'), key);
  assert.equal(options.headers.get('X-CSRF-Token'), method === 'GET' ? null : csrf);
  assert.equal(options.body, body === undefined || file ? body : JSON.stringify(body));
  assert.equal(options.headers.get('Content-Type'), body === undefined ? null : file ? body.type : 'application/json');
  if (etag) assert.ok(!etag.startsWith('W/'), 'If-Match 必须原样保留服务端强令牌');
}
function headerCases(resource, id) {
  const strong = tag(resource, id), weak = `W/${strong}`;
  const wrongId = tag(resource, resource === 'restaurant' ? 'restaurant_fixture_000002' : `ast_${'b'.repeat(24)}`);
  const otherScope = tag(resource === 'restaurant' ? 'asset' : 'restaurant', id);
  return {
    valid: [
      ['强自定义与弱 HTTP', [['X-Resource-ETag', strong], ['ETag', weak]]],
      ['强自定义与强 HTTP', [['X-Resource-ETag', strong], ['ETag', strong]]],
      ['仅强自定义', [['X-Resource-ETag', strong]]],
      ['旧版仅强 HTTP', [['ETag', strong]]],
    ],
    invalid: [
      ['弱自定义不得回退强 HTTP', [['X-Resource-ETag', weak], ['ETag', strong]]],
      ['空自定义不得回退强 HTTP', [['X-Resource-ETag', ''], ['ETag', strong]]],
      ['自定义 ID 不匹配', [['X-Resource-ETag', wrongId], ['ETag', strong]]],
      ['自定义 revision 不匹配', [['X-Resource-ETag', tag(resource, id, 8)], ['ETag', strong]]],
      ['自定义资源作用域不匹配', [['X-Resource-ETag', otherScope], ['ETag', strong]]],
      ['自定义缺少引号', [['X-Resource-ETag', strong.slice(1, -1)], ['ETag', strong]]],
      ['强 HTTP 冲突', [['X-Resource-ETag', strong], ['ETag', wrongId]]],
      ['弱 HTTP 冲突', [['X-Resource-ETag', strong], ['ETag', `W/${tag(resource, id, 8)}`]]],
      ['空 HTTP 不是缺失 HTTP', [['X-Resource-ETag', strong], ['ETag', '']]],
      ['重复强 HTTP', [['X-Resource-ETag', strong], ['ETag', strong], ['ETag', strong]]],
      ['重复弱 HTTP', [['X-Resource-ETag', strong], ['ETag', weak], ['ETag', weak]]],
      ['重复自定义', [['X-Resource-ETag', strong], ['X-Resource-ETag', strong], ['ETag', weak]]],
      ['全部缺失', []],
      ['仅弱 HTTP', [['ETag', weak]]],
      ['旧强 HTTP ID 不匹配', [['ETag', wrongId]]],
      ['旧强 HTTP revision 不匹配', [['ETag', tag(resource, id, 8)]]],
      ['旧强 HTTP 作用域不匹配', [['ETag', otherScope]]],
      ['旧 HTTP 缺少引号', [['ETag', strong.slice(1, -1)]]],
      ['仅重复强 HTTP', [['ETag', strong], ['ETag', strong]]],
    ],
  };
}

before(() => {
  const compile = (module, filename) => module._compile(compiledSource(filename), filename);
  Module._extensions['.ts'] = compile; Module._extensions['.tsx'] = compile; Module._extensions['.css'] = () => {};
  transport = require(resolve(root, 'src/api.ts'));
  ({ assetApi } = require(resolve(root, 'src/asset-api.ts')));
});
beforeEach(() => {
  calls = []; timers = new Map(); nextTimer = 0; unexpected = []; unsubscribes = [];
  responder = () => { throw new Error('没有配置测试回包'); };
  csrfResponder = () => response({ csrf_token: CSRF });
  transport.clearCsrf();
  globalThis.window = {
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
  };
  globalThis.fetch = async (url, options) => {
    const call = { url: String(url), options }; calls.push(call);
    try { return call.url === CSRF_PATH ? csrfResponder(call) : responder(call); }
    catch (error) { unexpected.push(call.url); throw error; }
  };
});
afterEach(async () => {
  await turn();
  for (const unsubscribe of unsubscribes) unsubscribe();
  transport.clearCsrf();
  for (const [name, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete globalThis[name];
  }
  assert.equal(timers.size, 0, '所有请求都必须清理计时器');
  assert.deepEqual(unexpected, [], '不得访问网络或未配置接口');
});
after(() => {
  for (const [name, handler] of Object.entries(extensions)) {
    if (handler) Module._extensions[name] = handler;
    else delete Module._extensions[name];
  }
  for (const filename of Object.keys(require.cache)) if (!initialCache.has(filename)) delete require.cache[filename];
});

for (const [resource, id] of [['restaurant', RID], ['asset', AID]]) {
  const cases = headerCases(resource, id);
  for (const [label, entries] of cases.valid) test(`readResourceEtag ${resource}：${label} 返回带引号的强令牌`, () => {
    const headers = new Headers(entries), before = [...headers];
    assert.equal(transport.readResourceEtag(headers, resource, id, 7), tag(resource, id));
    assert.deepEqual([...headers], before, '不得修改响应头或将弱令牌写回响应');
    assert.equal(calls.length, 0);
  });
  for (const [label, entries] of cases.invalid) test(`readResourceEtag ${resource}：拒绝${label}`, () => {
    assert.throws(() => transport.readResourceEtag(new Headers(entries), resource, id, 7), apiError(502, 'ETAG_INVALID'));
    assert.equal(calls.length, 0);
  });
  for (const [label, revision] of [
    ['字符串', '7'], ['字符串零', '0'], ['零', 0], ['负数', -1], ['NaN', NaN],
    ['不安全整数', Number.MAX_SAFE_INTEGER + 1], ['小数', 1.5], ['Infinity', Infinity], ['null', null], ['缺失', undefined],
  ]) test(`readResourceEtag ${resource}：运行时 revision ${label} 为 RESPONSE_INVALID`, () => {
    assert.throws(() => transport.readResourceEtag(new Headers(sourceHeaders(resource, id)), resource, id, revision), apiError(502, 'RESPONSE_INVALID'));
  });
  for (const [label, runtimeId] of [
    ['数字', 123], ['null', null], ['缺失', undefined], ['短 ID', 'x'.repeat(15)],
    ['长 ID', 'x'.repeat(65)], ['斜线', 'invalid/id/fixture'], ['引号', 'invalid"id_fixture'],
  ]) test(`readResourceEtag ${resource}：运行时 ID ${label} 为 RESPONSE_INVALID`, () => {
    assert.throws(() => transport.readResourceEtag(new Headers(sourceHeaders(resource, id)), resource, runtimeId, 7), apiError(502, 'RESPONSE_INVALID'));
  });
  for (const length of [16, 64]) test(`readResourceEtag ${resource}：接受 ID 长度 ${length} 与最大安全 revision`, () => {
    const boundaryId = 'x'.repeat(length), revision = Number.MAX_SAFE_INTEGER;
    assert.equal(transport.readResourceEtag(new Headers(sourceHeaders(resource, boundaryId, revision)), resource, boundaryId, revision), tag(resource, boundaryId, revision));
  });
}

test('真实 API：创建→读取餐厅/营业时间→PUT→PATCH，弱 HTTP 不进入 If-Match', async () => {
  let revision = 7, intervals = [], name = CREATE.name;
  responder = call => {
    if (call.url === '/api/v1/restaurants' && call.options.method === 'POST') return response(restaurant(), 201, sourceHeaders('restaurant', RID));
    if (call.url === `${BASE}/opening-hours`) {
      if (call.options.method === 'PUT') { revision += 1; intervals = JSON.parse(call.options.body).intervals; }
      else assert.equal(call.options.method, 'GET');
      return response(hours(revision, intervals), 200, sourceHeaders('restaurant', RID, revision));
    }
    if (call.url === BASE) {
      if (call.options.method === 'PATCH') { revision += 1; name = JSON.parse(call.options.body).name; }
      else assert.equal(call.options.method, 'GET');
      return response(restaurant({ name, revision }), 200, sourceHeaders('restaurant', RID, revision));
    }
    throw new Error(`未预期接口 ${call.url}`);
  };
  const created = await transport.api.createRestaurant(CREATE, KEY);
  assert.deepEqual(created, { data: restaurant(), etag: tag('restaurant', RID) });
  const current = await transport.api.restaurant(RID), currentHours = await transport.api.hours(RID);
  assert.deepEqual(current, created); assert.deepEqual(currentHours, { data: hours(), etag: created.etag });
  const body = { intervals: [{ weekday: 1, opens_at_local: '10:00', closes_at_local: '18:00', closes_day_offset: 0, accepts_requests: false, sort_order: 0 }] };
  const savedHours = await transport.api.updateHours(RID, body, currentHours.etag);
  assert.deepEqual(savedHours, { data: hours(8, body.intervals), etag: tag('restaurant', RID, 8) });
  const refreshed = await transport.api.restaurant(RID);
  assert.equal(refreshed.etag, savedHours.etag);
  const patch = { name: 'TOME Updated Fixture' };
  const saved = await transport.api.updateRestaurant(RID, patch, refreshed.etag);
  assert.deepEqual(saved, { data: restaurant({ name: patch.name, revision: 9 }), etag: tag('restaurant', RID, 9) });
  assert.equal((await transport.api.hours(RID)).etag, saved.etag);
  assert.deepEqual(sequence(), [
    [CSRF_PATH, 'GET'], ['/api/v1/restaurants', 'POST'], [BASE, 'GET'], [`${BASE}/opening-hours`, 'GET'],
    [CSRF_PATH, 'GET'], [`${BASE}/opening-hours`, 'PUT'], [BASE, 'GET'], [CSRF_PATH, 'GET'], [BASE, 'PATCH'], [`${BASE}/opening-hours`, 'GET'],
  ]);
  calls.filter(call => call.options.method === 'GET').forEach(call => checkTransport(call, 'GET'));
  checkTransport(writes()[0], 'POST', { body: CREATE, key: KEY });
  checkTransport(writes('PUT')[0], 'PUT', { body, etag: currentHours.etag });
  checkTransport(writes('PATCH')[0], 'PATCH', { body: patch, etag: refreshed.etag });
  await turn(); assert.equal(writes().length, 1); assert.equal(writes('PUT').length, 1); assert.equal(writes('PATCH').length, 1);
});

for (const [label, entries] of headerCases('restaurant', RID).invalid) test(`真实创建 API：${label} 保留错误和原 key，不自动重新创建`, async () => {
  responder = call => {
    assert.equal(call.url, '/api/v1/restaurants');
    return response(restaurant(), 201, entries);
  };
  await assert.rejects(transport.api.createRestaurant(CREATE, KEY), apiError(502, 'ETAG_INVALID'));
  await turn();
  assert.deepEqual(sequence(), [[CSRF_PATH, 'GET'], ['/api/v1/restaurants', 'POST']]);
  assert.equal(writes().length, 1); checkTransport(writes()[0], 'POST', { body: CREATE, key: KEY });
});

for (const method of ['restaurant', 'hours']) {
  for (const revision of ['7', '0', 0, -1, null, Number.MAX_SAFE_INTEGER + 1]) test(`真实 ${method} GET：非法运行时 revision ${String(revision)} 不可作为写令牌`, async () => {
    responder = () => response(method === 'restaurant' ? restaurant({ revision }) : hours(revision), 200, sourceHeaders('restaurant', RID));
    await assert.rejects(transport.api[method](RID), apiError(502, 'RESPONSE_INVALID'));
    assert.deepEqual(sequence(), [[method === 'restaurant' ? BASE : `${BASE}/opening-hours`, 'GET']]);
    checkTransport(calls[0], 'GET');
  });
}
test('真实创建 API：返回非字符串 ID 为 RESPONSE_INVALID，无 POST 重放', async () => {
  responder = () => response(restaurant({ id: 123 }), 201, sourceHeaders('restaurant', RID));
  await assert.rejects(transport.api.createRestaurant(CREATE, KEY), apiError(502, 'RESPONSE_INVALID'));
  await turn(); assert.equal(writes().length, 1); checkTransport(writes()[0], 'POST', { body: CREATE, key: KEY });
});

for (const [label, status, code] of [
  ['CSRF', 403, 'CSRF_INVALID'], ['Session', 401, 'UNAUTHENTICATED'], ['服务错误', 503, 'SERVICE_UNAVAILABLE'],
  ['网络错误', 0, 'NETWORK_ERROR'], ['超时', 0, 'REQUEST_TIMEOUT'],
]) test(`真实创建 API：${label} 仍只发一次原 key POST`, async () => {
  let csrfGets = 0, expired = 0;
  csrfResponder = () => response({ csrf_token: ++csrfGets === 1 ? CSRF : REFRESHED_CSRF });
  unsubscribes.push(transport.onSessionExpired(() => {
    expired += 1; assert.throws(() => transport.getCsrfToken(), apiError(403, 'CSRF_REQUIRED'));
  }));
  responder = call => {
    assert.equal(call.url, '/api/v1/restaurants');
    if (code === 'NETWORK_ERROR') return Promise.reject(new TypeError('夹具网络错误'));
    if (code === 'REQUEST_TIMEOUT') return new Promise((resolve, reject) => {
      call.options.signal.addEventListener('abort', () => reject(new DOMException('夹具超时', 'AbortError')), { once: true });
      const timer = [...timers.values()].at(-1); assert.equal(timer.ms, 20000); timer.fn();
    });
    return response({ code, details: [] }, status, [
      ...sourceHeaders('restaurant', RID), ...(status === 401 ? [['WWW-Authenticate', 'Session realm="merchant"']] : []),
    ]);
  };
  await assert.rejects(transport.api.createRestaurant(CREATE, KEY), apiError(status, code));
  await turn();
  assert.equal(writes().length, 1); checkTransport(writes()[0], 'POST', { body: CREATE, key: KEY });
  const refresh = status === 401 || status === 403;
  assert.deepEqual(sequence(), [[CSRF_PATH, 'GET'], ['/api/v1/restaurants', 'POST'], ...(refresh ? [[CSRF_PATH, 'GET']] : [])]);
  assert.equal(expired, status === 401 ? 1 : 0);
  assert.equal(transport.getCsrfToken(), refresh ? REFRESHED_CSRF : CSRF);
});

for (const [label, entries] of headerCases('asset', AID).valid) test(`真实素材详情：${label} 经 readAsset 返回强令牌，不读取文件`, async () => {
  const data = asset();
  responder = call => {
    assert.equal(call.url, `${ASSETS}/${AID}`);
    return response({ ...data, private_storage_key: '仅夹具内部字段' }, 200, entries);
  };
  assert.deepEqual(await assetApi.get(RID, AID), { data, etag: tag('asset', AID) });
  assert.deepEqual(sequence(), [[`${ASSETS}/${AID}`, 'GET']]); checkTransport(calls[0], 'GET');
});
for (const [label, entries] of headerCases('asset', AID).invalid) test(`真实素材详情：${label} 被共享 helper 拒绝，无文件请求或写入`, async () => {
  responder = call => { assert.equal(call.url, `${ASSETS}/${AID}`); return response(asset(), 200, entries); };
  await assert.rejects(assetApi.get(RID, AID), apiError(502, 'ETAG_INVALID'));
  assert.deepEqual(sequence(), [[`${ASSETS}/${AID}`, 'GET']]); checkTransport(calls[0], 'GET');
});
test('真实素材详情：readAsset 先拒绝错误餐厅归属，即使 ETag 自身有效', async () => {
  responder = () => response(asset({ restaurant_id: 'restaurant_fixture_000002' }), 200, sourceHeaders('asset', AID));
  await assert.rejects(assetApi.get(RID, AID), apiError(502, 'RESPONSE_INVALID'));
  assert.deepEqual(sequence(), [[`${ASSETS}/${AID}`, 'GET']]);
});
for (const invalidCustom of [false, true]) test(`真实素材上传：Node File + 弱 HTTP，${invalidCustom ? '非法自定义不重放' : '有效自定义返回强令牌'}`, async () => {
  const file = new File([Uint8Array.of(0xff, 0xd8, 0xff, 0xd9)], 'fixture-photo.jpg', { type: 'image/jpeg' });
  const attempt = { file, kind: 'restaurant_photo', rights: true, key: KEY };
  const entries = sourceHeaders('asset', AID);
  if (invalidCustom) entries[0][1] = `W/${tag('asset', AID)}`;
  responder = call => {
    const url = new URL(call.url, 'https://localhost:5173');
    assert.equal(url.pathname, ASSETS);
    assert.deepEqual(Object.fromEntries(url.searchParams), { kind: attempt.kind, original_filename: file.name, rights_confirmed: 'true' });
    return response(asset(), 201, entries);
  };
  if (invalidCustom) await assert.rejects(assetApi.upload(RID, attempt), apiError(502, 'ETAG_INVALID'));
  else assert.deepEqual(await assetApi.upload(RID, attempt), { data: asset(), etag: tag('asset', AID) });
  await turn(); assert.equal(writes().length, 1);
  assert.equal(calls.length, 2); assert.equal(calls[0].url, CSRF_PATH);
  checkTransport(calls[0], 'GET'); checkTransport(writes()[0], 'POST', { body: file, file: true, key: KEY });
  assert.equal(calls.some(call => call.url.endsWith('/content')), false, '上传或详情不能偷偷读取素材内容');
});

for (const [label, status, code] of [
  ['204 无响应版本', 204, null], ['403 CSRF', 403, 'CSRF_INVALID'],
  ['412 版本冲突', 412, 'REVISION_CONFLICT'], ['超时', 0, 'REQUEST_TIMEOUT'],
]) test(`真实素材 GET→delete：${label} 使用已保存强 If-Match，且不自动重试`, async () => {
  const path = `${ASSETS}/${AID}`;
  const detailResponse = response(asset(), 200, sourceHeaders('asset', AID));
  const strong = detailResponse.headers.get('X-Resource-ETag');
  assert.equal(detailResponse.headers.get('ETag'), `W/${strong}`);
  responder = call => {
    assert.equal(call.url, path);
    if (call.options.method === 'GET') return detailResponse;
    assert.equal(call.options.method, 'DELETE');
    checkTransport(call, 'DELETE', { etag: strong });
    assert.notEqual(call.options.headers.get('If-Match'), detailResponse.headers.get('ETag'));
    if (code === 'REQUEST_TIMEOUT') return new Promise((resolve, reject) => {
      call.options.signal.addEventListener('abort', () => reject(new DOMException('夹具删除超时', 'AbortError')), { once: true });
      const timer = [...timers.values()].at(-1);
      assert.equal(timer.ms, 20000); timer.fn();
    });
    if (status === 204) {
      const deleted = new Response(null, { status: 204 });
      assert.equal(deleted.body, null);
      assert.equal(deleted.headers.get('ETag'), null);
      assert.equal(deleted.headers.get('X-Resource-ETag'), null);
      return deleted;
    }
    return response({ code, details: [] }, status);
  };
  const stored = await assetApi.get(RID, AID);
  assert.deepEqual(stored, { data: asset(), etag: strong });
  const beforeDelete = structuredClone(stored);
  if (status === 204) assert.equal(await assetApi.delete(RID, stored), undefined);
  else await assert.rejects(assetApi.delete(RID, stored), apiError(status, code));
  await turn(); await turn();
  assert.deepEqual(stored, beforeDelete, '删除成功或失败都不能改写已读取的强令牌');
  assert.deepEqual(sequence(), [[path, 'GET'], [CSRF_PATH, 'GET'], [path, 'DELETE']]);
  assert.equal(writes('DELETE').length, 1, '403、412 和超时均不得自动重放删除');
  assert.equal(writes().length, 0);
  checkTransport(calls[0], 'GET'); checkTransport(calls[1], 'GET');
  checkTransport(writes('DELETE')[0], 'DELETE', { etag: stored.etag });
});
