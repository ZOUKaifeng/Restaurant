import { after, afterEach, before, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 与 website-images 一样只在内存编译真实模块，不生成源码或构建文件。
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(resolve(root, 'package.json'));
const ts = require('typescript');
const { parse } = require('parse5');
const extensions = Object.fromEntries(['.ts', '.tsx'].map(name => [name, Module._extensions[name]]));
const globals = Object.fromEntries(['window', 'fetch'].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const initialCache = new Set(Object.keys(require.cache));
const AID = `ast_${'a'.repeat(24)}`;
const BID = `ast_${'b'.repeat(24)}`;
const PUBLISHED_ID = `wsv_${'p'.repeat(24)}`;
const SLUG = 'fixture-dining';
const APP_ORIGIN = 'https://app.fixture.invalid';
const HOSTED_URL = `https://sites.fixture.invalid/s/${SLUG}`;
const LOCAL_URL = `http://localhost:4000/s/${SLUG}`;
const TOKEN = '__SITE_RESERVE__';
const ACTIVE_TITLE = 'Opens reservations for the currently published website';
const DISABLED_TITLE = 'Publish the website before taking reservation requests';
const ACTIVE_NOTE = 'Preview only. Request a table opens reservations for the currently published website, not this draft.';
const DISABLED_NOTE = 'Preview only. Publish the website before taking reservation requests.';
const CSP = "default-src 'none'; img-src blob: data:; style-src 'unsafe-inline'; frame-src 'none'; connect-src 'none'; form-action 'none'; base-uri 'none'; object-src 'none'; script-src 'none'";
let preview, ApiError, networkCalls;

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
function publication(overrides = {}) {
  return Object.freeze({ revision: 4, published_version_id: PUBLISHED_ID, slug: SLUG,
    url: HOSTED_URL, deployment_mode: 'hosted', ...overrides });
}
function page(body = `<a id="booking" href="${TOKEN}">Request a table</a>`, head = '') {
  return `<!doctype html><html><head><meta charset="utf-8"><title>保存的草稿</title>${head}</head><body>${body}</body></html>`;
}
function nodes(node, predicate) {
  const result = [];
  function walk(item) {
    if (predicate(item)) result.push(item);
    for (const child of item.childNodes ?? []) walk(child);
    if (item.content) walk(item.content);
  }
  walk(node); return result;
}
function attr(node, name) { return (node.attrs ?? []).find(item => item.name === name)?.value; }
function text(node) { return node.nodeName === '#text' ? node.value : (node.childNodes ?? []).map(text).join(''); }
function byId(doc, id) {
  const matches = nodes(doc, node => attr(node, 'id') === id);
  assert.equal(matches.length, 1, `必须存在唯一节点 ${id}`); return matches[0];
}
function openingTag(html, id) {
  const tags = html.match(/<[a-z][a-z0-9:-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi) ?? [];
  const matches = tags.filter(tag => new RegExp(`\\sid=["']${id}["']`).test(tag));
  assert.equal(matches.length, 1); return matches[0];
}
function countAttribute(tag, name) {
  // parse5 会丢弃重复属性，另查原始开始标签，包含未赋值的布尔属性。
  return (tag.match(new RegExp(`\\s${name}(?=\\s|=|/?>)`, 'gi')) ?? []).length;
}
function assertBooking(html, target) {
  const doc = parse(html), anchor = byId(doc, 'booking'), tag = openingTag(html, 'booking');
  assert.equal(anchor.tagName, 'a');
  assert.equal(text(anchor), 'Request a table');
  assert.equal(countAttribute(tag, 'href'), target ? 1 : 0, '预约 href 不得重复或伪造 #');
  assert.equal(countAttribute(tag, 'target'), target ? 1 : 0, '只能保留安全 target');
  assert.equal(countAttribute(tag, 'rel'), target ? 1 : 0, '只能保留安全 rel');
  assert.equal(countAttribute(tag, 'download'), 0);
  assert.equal(countAttribute(tag, 'title'), 1);
  assert.equal(attr(anchor, 'href'), target ?? undefined);
  assert.notEqual(attr(anchor, 'href'), '#');
  assert.equal(attr(anchor, 'target'), target ? '_blank' : undefined);
  assert.equal(attr(anchor, 'rel'), target ? 'noopener noreferrer' : undefined);
  assert.equal(attr(anchor, 'title'), target ? ACTIVE_TITLE : DISABLED_TITLE);
  assert.equal(attr(anchor, 'role'), target ? undefined : 'link');
  assert.equal(attr(anchor, 'aria-disabled'), target ? undefined : 'true');
  assert.equal(tag.includes(TOKEN), false);
  const notes = nodes(doc, node => node.tagName === 'aside' && attr(node, 'class') === 'site-preview-reservation-note');
  assert.equal(notes.length, 1, '实际预约控件应有且仅有一个可见预览说明');
  assert.equal(text(notes[0]), target ? ACTIVE_NOTE : DISABLED_NOTE);
  assert.equal(attr(notes[0], 'hidden'), undefined);
  assert.equal(attr(notes[0], 'aria-hidden'), undefined);
  assert.doesNotMatch(attr(notes[0], 'style') ?? '', /display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*0(?:\D|$)/i);
  const body = nodes(doc, node => node.tagName === 'body')[0];
  assert.equal(body.childNodes.at(-1), notes[0], '说明必须插在 body 结束前而非文档外');
  return doc;
}
function assertIsolation(html) {
  const doc = parse(html), head = nodes(doc, node => node.tagName === 'head')[0];
  const policies = nodes(head, node => node.tagName === 'meta' && attr(node, 'http-equiv')?.toLowerCase() === 'content-security-policy');
  assert.ok(policies.length >= 1);
  assert.equal(attr(head.childNodes[0], 'content'), CSP, '隔离策略必须位于 head 首部，不能为预约放宽');
  assert.equal(attr(policies[0], 'content'), CSP);
  const referrer = nodes(head, node => node.tagName === 'meta' && attr(node, 'name') === 'referrer');
  assert.equal(attr(referrer[0], 'content'), 'no-referrer');
  for (const directive of ["script-src 'none'", "form-action 'none'", "connect-src 'none'", "frame-src 'none'", "base-uri 'none'", "object-src 'none'"]) {
    assert.ok(attr(policies[0], 'content').includes(directive), directive);
  }
  return doc;
}
function invalid(action) {
  assert.throws(action, error => {
    assert.ok(error instanceof ApiError); assert.equal(error.status, 502); assert.equal(error.code, 'RESPONSE_INVALID'); return true;
  });
}
function decodeDocument(url) {
  assert.ok(url.startsWith('data:text/html;charset=utf-8,'));
  return decodeURIComponent(url.slice('data:text/html;charset=utf-8,'.length));
}

before(() => {
  const compile = (module, filename) => module._compile(compiledSource(filename), filename);
  Module._extensions['.ts'] = compile; Module._extensions['.tsx'] = compile;
  preview = require(resolve(root, 'src/website-preview.ts'));
  ({ ApiError } = require(resolve(root, 'src/api.ts')));
});
beforeEach(() => {
  networkCalls = [];
  globalThis.window = { location: { origin: APP_ORIGIN } };
  globalThis.fetch = (...args) => { networkCalls.push(args); throw new Error('单元测试禁止真实网络'); };
});
afterEach(() => { assert.deepEqual(networkCalls, [], '预览改写不得读取网络'); });
after(() => {
  for (const [name, handler] of Object.entries(extensions)) {
    if (handler) Module._extensions[name] = handler; else delete Module._extensions[name];
    assert.equal(Module._extensions[name], handler);
  }
  for (const [name, descriptor] of Object.entries(globals)) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor); else delete globalThis[name];
    assert.deepEqual(Object.getOwnPropertyDescriptor(globalThis, name), descriptor);
  }
  for (const filename of Object.keys(require.cache)) {
    if (!initialCache.has(filename) && filename.startsWith(resolve(root, 'src') + '/')) delete require.cache[filename];
  }
});

for (const [label, url, mode, expected] of [
  ['本地 HTTP', LOCAL_URL, 'local', `${LOCAL_URL}/go/reserve`],
  ['本地 HTTPS', `https://localhost:4000/s/${SLUG}`, 'local', `https://localhost:4000/s/${SLUG}/go/reserve`],
  ['本地 IPv4', `http://127.0.0.1:4000/s/${SLUG}`, 'local', `http://127.0.0.1:4000/s/${SLUG}/go/reserve`],
  ['本地 IPv6', `http://[::1]:4000/s/${SLUG}`, 'local', `http://[::1]:4000/s/${SLUG}/go/reserve`],
  ['托管 HTTPS', HOSTED_URL, 'hosted', `${HOSTED_URL}/go/reserve`],
  ['托管显式 443', `https://sites.fixture.invalid:443/s/${SLUG}`, 'hosted', `${HOSTED_URL}/go/reserve`],
]) test(`rewriteWebsitePreview：${label} 的预约只指向当前发布网站的绝对 /go/reserve`, () => {
  const pub = publication({ url, deployment_mode: mode }), original = page(), snapshot = structuredClone(pub);
  const urls = new Map([[AID, preview.PREVIEW_PLACEHOLDER_IMAGE]]), entries = [...urls];
  const html = preview.rewriteWebsitePreview(original, urls, pub);
  assertBooking(html, expected); assertIsolation(html);
  assert.equal(original, page()); assert.deepEqual(pub, snapshot); assert.deepEqual([...urls], entries);
});

for (const [label, pub] of [
  ['缺省 publication', undefined], ['null publication', null],
  ['未配置', publication({ published_version_id: null, slug: null, url: null, deployment_mode: 'unconfigured' })],
  ['本地未发布', publication({ published_version_id: null, url: null, deployment_mode: 'local' })],
  ['托管未发布', publication({ published_version_id: null, url: null })],
  ['没有发布 URL', publication({ url: null })],
]) test(`rewriteWebsitePreview：${label} 移除 href，不伪造可用预约`, () => {
  const html = preview.rewriteWebsitePreview(page(), new Map(), pub);
  assertBooking(html, null); assertIsolation(html);
  assert.equal(html.includes('href="#"'), false);
  assert.equal(html.includes('/go/reserve'), false);
});

for (const [label, url, overrides = {}] of [
  ['javascript', 'javascript:alert(1)'], ['data', 'data:text/html;base64,QQ=='], ['blob', `blob:${APP_ORIGIN}/fixture`],
  ['协议相对', `//sites.fixture.invalid/s/${SLUG}`], ['相对路径', `/s/${SLUG}`],
  ['托管 HTTP', `http://sites.fixture.invalid/s/${SLUG}`], ['托管非标准端口', `https://sites.fixture.invalid:8443/s/${SLUG}`],
  ['query', `${HOSTED_URL}?next=/go/reserve`], ['fragment', `${HOSTED_URL}#menu`],
  ['错误 slug', 'https://sites.fixture.invalid/s/other-dining'], ['缺失 slug', HOSTED_URL, { slug: null }],
  ['保留 slug', 'https://sites.fixture.invalid/s/admin', { slug: 'admin' }],
  ['错误路径', `https://sites.fixture.invalid/reserve/${SLUG}`], ['末尾斜线', `${HOSTED_URL}/`],
  ['同源托管', `${APP_ORIGIN}/s/${SLUG}`],
  ['用户名', `https://user@sites.fixture.invalid/s/${SLUG}`], ['密码', `https://user:secret@sites.fixture.invalid/s/${SLUG}`],
  ['本地模式外站', HOSTED_URL, { deployment_mode: 'local' }],
  ['本地 query', `${LOCAL_URL}?next=1`, { deployment_mode: 'local' }],
  ['本地错误 slug', 'http://localhost:4000/s/other-dining', { deployment_mode: 'local' }],
  ['本地凭据', `http://user:secret@localhost:4000/s/${SLUG}`, { deployment_mode: 'local' }],
  ['托管 localhost', `https://localhost/s/${SLUG}`], ['托管 IPv4', `https://127.0.0.1/s/${SLUG}`],
  ['内部域名', `https://sites.internal/s/${SLUG}`], ['未配置却有 URL', HOSTED_URL, { deployment_mode: 'unconfigured' }],
]) test(`rewriteWebsitePreview：拒绝${label}，不输出可导航地址`, () => {
  const pub = publication({ url, ...overrides }), snapshot = structuredClone(pub), original = page(), urls = new Map();
  invalid(() => preview.rewriteWebsitePreview(original, urls, pub));
  invalid(() => preview.buildPreviewDocument(original, urls, [], pub));
  assert.deepEqual(pub, snapshot); assert.equal(original, page()); assert.equal(urls.size, 0);
});

test('rewriteWebsitePreview：仅 a 的完整 href token 可预约，片段导航与非预约属性逐字保留', () => {
  const untouched = `<nav><a id="menu-link" href="#menu" target="_self" rel="author">Menu</a><a href="#">Top</a>` +
    `<a href="/s/other-dining/go/reserve">Existing</a><a href="https://external.fixture.invalid/menu">External</a></nav>` +
    `<a id="partial" href="${TOKEN}?draft=1" title="original">Partial</a>` +
    `<a id="text-only" title="${TOKEN}">${TOKEN}</a>` +
    `<img src="${TOKEN}" alt="${TOKEN}"><div data-href="${TOKEN}"></div>` +
    `<form action="${TOKEN}"><button type="submit">Original form</button></form><h2 id="menu">Menu</h2>`;
  const html = preview.rewriteWebsitePreview(page(untouched + `<a id="booking" href="${TOKEN}">Request a table</a>`), new Map(), publication());
  assert.ok(html.includes(untouched), '其他导航、属性、表单和文本不得被全局替换');
  assertBooking(html, `${HOSTED_URL}/go/reserve`); assertIsolation(html);
});

for (const href of [`href="${TOKEN}"`, `href='${TOKEN}'`, `href=${TOKEN}`, `HREF = "${TOKEN}"`]) {
  test(`rewriteWebsitePreview：识别完整预约属性 ${href}`, () => {
    const html = preview.rewriteWebsitePreview(page(`<a id="booking" class="cta" data-original="yes" ${href}>Request a table</a>`), new Map(), publication());
    const doc = assertBooking(html, `${HOSTED_URL}/go/reserve`);
    assert.equal(attr(byId(doc, 'booking'), 'class'), 'cta'); assert.equal(attr(byId(doc, 'booking'), 'data-original'), 'yes');
  });
}

for (const enabled of [true, false]) for (const [label, attrs] of [
  ['重复赋值属性', 'target="_self" TARGET=parent rel="opener" REL=unsafe href="https://attacker.fixture.invalid" download="original" title="old" role="button" aria-disabled="false"'],
  ['无值属性及重复属性', 'target rel download title role aria-disabled TARGET="_self" REL="opener"'],
]) test(`rewriteWebsitePreview：${enabled ? '已发布' : '禁用'}${label}不能覆盖安全预约属性`, () => {
  const html = preview.rewriteWebsitePreview(page(`<a id="booking" href="${TOKEN}" ${attrs}>Request a table</a>`), new Map(), enabled ? publication() : null);
  assertBooking(html, enabled ? `${HOSTED_URL}/go/reserve` : null); assertIsolation(html);
});

test('rewriteWebsitePreview：资产 src/href 字节一致，预约不改素材映射或已有链接', () => {
  const imageUrl = 'data:image/jpeg;base64,SlBFRw==', pdfUrl = 'blob:https://localhost:5173/original-menu';
  const body = `<img id="photo" src='__SITE_ASSET_${AID}__' alt="真实照片">` +
    `<a id="pdf" href=__SITE_ASSET_${BID}__ download="original.pdf" rel="noopener">Original menu</a>` +
    `<a id="booking" href="${TOKEN}">Request a table</a><a href="#menu">Menu</a>`;
  const original = page(body), pub = publication(), snapshot = structuredClone(pub);
  const urls = new Map([[AID, imageUrl], [BID, pdfUrl]]), entries = [...urls];
  const html = preview.rewriteWebsitePreview(original, urls, pub), doc = assertBooking(html, `${HOSTED_URL}/go/reserve`);
  assert.equal(attr(byId(doc, 'photo'), 'src'), imageUrl); assert.equal(attr(byId(doc, 'photo'), 'alt'), '真实照片');
  assert.equal(attr(byId(doc, 'pdf'), 'href'), pdfUrl); assert.equal(attr(byId(doc, 'pdf'), 'download'), 'original.pdf');
  assert.equal(attr(byId(doc, 'pdf'), 'rel'), 'noopener'); assert.ok(html.includes('<a href="#menu">Menu</a>'));
  assert.equal(original, page(body)); assert.deepEqual([...urls], entries); assert.deepEqual(pub, snapshot);
});

for (const [label, content] of [
  ['普通文本', `<p>${TOKEN} __SITE_ASSET_${AID}__</p>`],
  ['脚本中的普通 token', `<script>const reservation = '${TOKEN}'; const asset = '__SITE_ASSET_${AID}__';</script>`],
  ['脚本中的 HTML 字符串', `<script>const template = '<a href="${TOKEN}">Request a table</a><img src="__SITE_ASSET_${AID}__">';</script>`],
  ['HTML 注释', `<!-- <a href="${TOKEN}">Request a table</a><img src="__SITE_ASSET_${AID}__"> -->`],
  ['样式中的 HTML 字符串', `<style>.fixture::before { content: '<a href="${TOKEN}">Request a table</a>'; }</style>`],
]) test(`rewriteWebsitePreview：${label}从不改写，也不能触发虚假预约说明`, () => {
  const html = preview.rewriteWebsitePreview(page(content), new Map([[AID, preview.PREVIEW_PLACEHOLDER_IMAGE]]), publication());
  assert.ok(html.includes(content), '原始文本、脚本、样式或注释必须逐字保留');
  assert.equal(nodes(parse(html), node => node.tagName === 'aside').length, 0, '非真实预约锚点不能触发预览说明');
  assertIsolation(html);
});

test('rewriteWebsitePreview：可见说明插在真实 body 结束前，不得改写脚本中的 </body> 字符串', () => {
  const script = "<script>const closingTag = '</body>';</script>";
  const html = preview.rewriteWebsitePreview(page(`${script}<a id="booking" href="${TOKEN}">Request a table</a>`), new Map(), publication());
  assert.ok(html.includes(script), '脚本中的结束标签字符串必须原样保留');
  assertBooking(html, `${HOSTED_URL}/go/reserve`); assertIsolation(html);
});

test('rewriteWebsitePreview：多个真实预约锚点都使用发布目标，但只插入一个预览说明', () => {
  const html = preview.rewriteWebsitePreview(page(`<a id="booking" href="${TOKEN}">Request a table</a><a id="footer-booking" href='${TOKEN}'>Footer booking</a>`), new Map(), publication());
  const doc = assertBooking(html, `${HOSTED_URL}/go/reserve`), footer = byId(doc, 'footer-booking');
  assert.equal(attr(footer, 'href'), `${HOSTED_URL}/go/reserve`); assert.equal(attr(footer, 'target'), '_blank');
  assert.equal(attr(footer, 'rel'), 'noopener noreferrer'); assert.equal(text(footer), 'Footer booking');
});

test('rewriteWebsitePreview：没有预约 token 时不增加预约说明，不为预约添加脚本、表单或放宽旧 CSP', () => {
  const originalPolicy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'none\'">';
  const html = preview.rewriteWebsitePreview(page('<a href="#menu">Menu</a><h2 id="menu">Menu</h2>', originalPolicy), new Map(), publication());
  const doc = assertIsolation(html);
  assert.ok(html.includes(originalPolicy)); assert.equal(nodes(doc, node => node.tagName === 'aside').length, 0);
  assert.equal(nodes(doc, node => ['script', 'form', 'base'].includes(node.tagName)).length, 0);
});

for (const url of ['javascript:alert(1)', HOSTED_URL, 'data:image/svg+xml;base64,QQ==', 'blob:https://localhost:5173/unsafe"attribute']) {
  test(`rewriteWebsitePreview：预约有效也不能接受不安全资产 ${url}`, () => {
    invalid(() => preview.rewriteWebsitePreview(page(`<img src="__SITE_ASSET_${AID}__"><a href="${TOKEN}">Request a table</a>`), new Map([[AID, url]]), publication()));
  });
}
test('rewriteWebsitePreview：缺失资产或 head 仍返回 RESPONSE_INVALID', () => {
  invalid(() => preview.rewriteWebsitePreview(page(`<img src="__SITE_ASSET_${AID}__">`), new Map(), publication()));
  invalid(() => preview.rewriteWebsitePreview(`<body><a href="${TOKEN}">Request a table</a></body>`, new Map(), publication()));
});

for (const pub of [publication(), publication({ url: LOCAL_URL, deployment_mode: 'local' }), null]) {
  test(`buildPreviewDocument：第四个 publication 参数传入隔离 data 文档，${pub?.deployment_mode ?? '禁用'}预约与完整改写一致`, () => {
    const original = page(`<img id="photo" src="__SITE_ASSET_${AID}__"><a id="booking" href="${TOKEN}">Request a table</a>`);
    const urls = new Map([[AID, preview.PREVIEW_PLACEHOLDER_IMAGE]]), entries = [...urls];
    const images = Object.freeze([Object.freeze({ id: AID, length: preview.PREVIEW_PLACEHOLDER_IMAGE.length })]);
    const result = preview.buildPreviewDocument(original, urls, images, pub), decoded = decodeDocument(result.documentUrl);
    assert.equal(decoded, preview.rewriteWebsitePreview(original, urls, pub));
    assertBooking(decoded, pub ? `${pub.url}/go/reserve` : null); assertIsolation(decoded);
    assert.equal(result.reducedImages, 0); assert.ok(result.documentUrl.length <= preview.PREVIEW_DOCUMENT_LIMIT);
    assert.deepEqual([...urls], entries);
  });
}

test('buildPreviewDocument：超预算先降最大图片，预约、导航、PDF 和原始输入保持不变', () => {
  const large = `data:image/png;base64,${'A'.repeat(900_000)}`, small = `data:image/jpeg;base64,${'B'.repeat(200_000)}`;
  const PDF = `ast_${'c'.repeat(24)}`, pdfUrl = preview.textDataUrl('请下载原始菜单 PDF');
  const original = page(`<img id="large" src="__SITE_ASSET_${AID}__"><img id="small" src="__SITE_ASSET_${BID}__">` +
    `<a id="pdf" href="__SITE_ASSET_${PDF}__">Menu PDF</a><a href="#menu">Menu</a><a id="booking" href="${TOKEN}">Request a table</a>`);
  const urls = new Map([[AID, large], [BID, small], [PDF, pdfUrl]]), entries = [...urls];
  const images = Object.freeze([Object.freeze({ id: BID, length: small.length }), Object.freeze({ id: AID, length: large.length })]);
  const imageSnapshot = structuredClone(images), pub = publication(), pubSnapshot = structuredClone(pub);
  const result = preview.buildPreviewDocument(original, urls, images, pub), html = decodeDocument(result.documentUrl);
  const doc = assertBooking(html, `${HOSTED_URL}/go/reserve`);
  assert.equal(result.reducedImages, 1); assert.ok(result.documentUrl.length <= preview.PREVIEW_DOCUMENT_LIMIT);
  assert.equal(attr(byId(doc, 'large'), 'src'), preview.PREVIEW_PLACEHOLDER_IMAGE);
  assert.equal(attr(byId(doc, 'small'), 'src'), small); assert.equal(attr(byId(doc, 'pdf'), 'href'), pdfUrl);
  assert.ok(html.includes('<a href="#menu">Menu</a>')); assert.equal(original.includes(large), false);
  assert.deepEqual(images, imageSnapshot); assert.deepEqual(pub, pubSnapshot);
  assert.equal(urls.size, entries.length);
  for (const [id, value] of entries) assert.equal(urls.get(id) === value, true, `降级只能影响输出，不能覆盖调用方保存的原始素材值 ${id}`);
});

test('previewDocumentUrl：按编码后文档预算判断边界，不能以原始字符数绕过预算', () => {
  const prefix = 'data:text/html;charset=utf-8,';
  assert.equal(preview.previewDocumentUrl('a'.repeat(preview.PREVIEW_DOCUMENT_LIMIT - prefix.length)).length, preview.PREVIEW_DOCUMENT_LIMIT);
  for (const original of ['a'.repeat(preview.PREVIEW_DOCUMENT_LIMIT - prefix.length + 1), '餐'.repeat(120_000)]) {
    assert.throws(() => preview.previewDocumentUrl(original), error => {
      assert.ok(error instanceof ApiError); assert.equal(error.status, 413); assert.equal(error.code, 'PREVIEW_DOCUMENT_TOO_LARGE'); return true;
    });
  }
});

test('buildPreviewDocument：没有可降级图片的超大正文保留 413，不吞异常或伪造成功', () => {
  const urls = new Map(), original = page('x'.repeat(preview.PREVIEW_DOCUMENT_LIMIT));
  assert.throws(() => preview.buildPreviewDocument(original, urls, [], publication()), error => {
    assert.ok(error instanceof ApiError); assert.equal(error.status, 413); assert.equal(error.code, 'PREVIEW_DOCUMENT_TOO_LARGE'); return true;
  });
  assert.equal(urls.size, 0);
});

test('内存类型检查：rewrite 和 build 的 publication 都可省略/null，只接受 WebsitePublication', () => {
  const filename = resolve(root, 'test/__website_preview_type_fixture__.ts');
  const source = `
    import { buildPreviewDocument, rewriteWebsitePreview } from '../src/website-preview';
    import type { WebsitePublication } from '../src/website-types';
    const publication: WebsitePublication = { revision: 1, published_version_id: null, slug: null, url: null, deployment_mode: 'unconfigured' };
    const urls = new Map<string, string>();
    const readonlyUrls: ReadonlyMap<string, string> = urls;
    rewriteWebsitePreview('', readonlyUrls);
    rewriteWebsitePreview('', readonlyUrls, null);
    rewriteWebsitePreview('', readonlyUrls, publication);
    buildPreviewDocument('', urls, []);
    buildPreviewDocument('', urls, [], null);
    buildPreviewDocument('', urls, [], publication);
    // @ts-expect-error 字符串不能冒充发布状态。
    rewriteWebsitePreview('', urls, 'https://sites.fixture.invalid');
    // @ts-expect-error 第四参数不能为布尔值。
    buildPreviewDocument('', urls, [], true);
  `;
  const options = { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true, skipLibCheck: true, noEmit: true, typeRoots: [resolve(root, 'node_modules/@types')], types: ['node'] };
  const host = ts.createCompilerHost(options), getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (path, languageVersion, onError, shouldCreateNewSourceFile) => path === filename
    ? ts.createSourceFile(filename, source, languageVersion, true, ts.ScriptKind.TS)
    : getSourceFile(path, languageVersion, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram([filename], options, host);
  const diagnostics = ts.getPreEmitDiagnostics(program).filter(item => item.file?.fileName === filename);
  assert.deepEqual(diagnostics.map(item => ts.flattenDiagnosticMessageText(item.messageText, '\n')), []);
  assert.equal(existsSync(filename), false, '类型夹具不得写入磁盘');
});
