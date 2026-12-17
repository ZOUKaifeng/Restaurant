import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import type { Config } from '../src/config.js';
import { recognizeMenuImages, generateWebsite, callWebsiteTools, prepareWebsiteToolRequest } from '../src/deepseek.js';
import { websiteAgentTools } from '../src/website-agent-capabilities.js';
import type { WebsiteToolMessage } from '../src/website-agent-types.js';
import { ApiError } from '../src/errors.js';
import { renderWebsite, type WebsiteSnapshot } from '../src/website-html.js';
const config = { website: { apiKey: 'fixture-not-real-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' } } as Config;
const data = { categories: [{ name: '主食', items: [{ name: 'Pizza <b>Test</b>', description: '原文描述', price_text: 'Small $12.50 / Large $18.00', review_note: '内部核对备注' }] }], warnings: ['内部不确定提示'] };
test('真实编码图片通过dataURI发模型，无独立OCR及公共文件URL，返回原文价格', async t => {
  const image = await sharp({ create: { width: 10, height: 6, channels: 3, background: '#ffffff' } }).png().toBuffer();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url: unknown, options: RequestInit) => {
    calls++;
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal((options.headers as Record<string, string>).Authorization, 'Bearer fixture-not-real-key');
    const body = JSON.parse(options.body as string);
    assert.equal(body.model, 'deepseek-flash'); assert.equal(body.thinking.type, 'disabled');
    assert.equal(body.response_format.type, 'json_object'); assert.equal(body.stream, false);
    const parts = body.messages[1].content;
    assert.equal(parts.length, 2); assert.equal(parts[1].type, 'image_url'); assert.equal(parts[1].image_url.detail, 'original');
    assert.match(parts[1].image_url.url, /^data:image\/png;base64,/);
    const bytes = Buffer.from(parts[1].image_url.url.split(',')[1], 'base64');
    assert.equal((await sharp(bytes).metadata()).width, 10);
    assert.ok(!JSON.stringify(body.messages).includes('fixture-not-real-key'));
    return new Response(JSON.stringify({ model: 'deepseek-flash', choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }], usage: { prompt_tokens: 25, completion_tokens: 20, total_tokens: 45 } }), { status: 200 });
  });
  const result = await recognizeMenuImages(config, [{ bytes: image, mime_type: 'image/png' }]);
  assert.equal(calls, 1); assert.equal(result.data.categories[0]!.items[0]!.price_text, 'Small $12.50 / Large $18.00');
  assert.deepEqual(result.usage, { prompt_tokens: 25, completion_tokens: 20, total_tokens: 45 });
});
test('视觉调用不盲重试、错误不暴露上游密钥正文', async t => {
  const image = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#ffffff' } }).png().toBuffer();
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response('provider response must not leak fixture-not-real-key', { status: 402 }); });
  await assert.rejects(recognizeMenuImages(config, [{ bytes: image, mime_type: 'image/png' }]), { code: 'AI_BALANCE_INSUFFICIENT' });
  assert.equal(calls, 1);
  await assert.rejects(recognizeMenuImages({ website: { ...config.website!, baseUrl: 'https://untrusted.example' } } as Config, [{ bytes: image, mime_type: 'image/png' }]), { code: 'AI_CONFIGURATION_INVALID' });
  assert.equal(calls, 1);
});
test('确认菜单由后端转义并保原价格；内部warning/note不公开', () => {
  const snapshot: WebsiteSnapshot = { restaurant: { id: 'example', name: '餐厅', description: null, cuisine_type: null, address_line1: null, address_line2: null, city: null, region: null, postal_code: null, country_code: null, contact_email: null, contact_phone: null, timezone: null, currency: null, primary_locale: 'zh-CN' }, opening_hours: [], assets: [], menu: { revision: 3, data } };
  const page = renderWebsite({ html_body: '<restaurant-menu></restaurant-menu>', css: '', summary: 'Test' }, snapshot).html;
  assert.ok(page.includes('Pizza &lt;b&gt;Test&lt;/b&gt;') && page.includes('Small $12.50 / Large $18.00'));
  assert.ok(!page.includes('内部核对备注') && !page.includes('内部不确定提示'));
  assert.ok(page.includes('data-menu-revision="3"'));
});
test('图片准备之后付费之前执行授权核验，撤销时不向模型发送', async t => {
  const image = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#fff' } }).png().toBuffer();
  let calls = 0, checks = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('Must not send'); });
  await assert.rejects(recognizeMenuImages(config, [{ bytes: image, mime_type: 'image/png' }], async () => { checks++; throw new ApiError(503, 'MENU_SEND_CANCELLED'); }), { code: 'MENU_SEND_CANCELLED' });
  assert.equal(checks, 1); assert.equal(calls, 0);
});
test('网页模型只收到菜单公开字段，不发内部备注和不确定警告', async t => {
  const snapshot: WebsiteSnapshot = { restaurant: { id: 'example', name: '餐厅', description: null, cuisine_type: null, address_line1: null, address_line2: null, city: null, region: null, postal_code: null, country_code: null, contact_email: null, contact_phone: null, timezone: null, currency: null, primary_locale: 'zh-CN' }, opening_hours: [], assets: [], menu: { revision: 3, data } };
  t.mock.method(globalThis, 'fetch', async (_: unknown, options: RequestInit) => {
    const body = JSON.parse(options.body as string);
    const transmitted = JSON.stringify(body.messages);
    assert.ok(transmitted.includes('Small $12.50 / Large $18.00'));
    assert.ok(!transmitted.includes('内部核对备注') && !transmitted.includes('内部不确定提示'));
    const user = JSON.parse(body.messages[1].content);
    assert.deepEqual(Object.keys(user.snapshot.menu.data.categories[0].items[0]).sort(), ['description', 'name', 'price_text']);
    assert.equal(user.snapshot.menu.data.warnings, undefined);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ html_body: '<restaurant-menu></restaurant-menu>', css: '', summary: '布局' }) } }] }), { status: 200 });
  });
  await generateWebsite(config, '真实菜单', snapshot);
  assert.equal(snapshot.menu!.data.categories[0]!.items[0]!.review_note, '内部核对备注');
});

test('共享工具传输仅在实际 JSON 请求中移除历史纯文本 assistant 的空 tool_calls，不修改输入', async t => {
  const messages: WebsiteToolMessage[] = [
    { role: 'system', content: '受控工具对话' },
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: '第一轮已完成。', tool_calls: [] },
    { role: 'user', content: '第二轮问题' },
    { role: 'assistant', content: '第二轮已完成。' },
    { role: 'user', content: '请继续' },
  ];
  const tools = structuredClone(websiteAgentTools), before = structuredClone({ messages, tools });
  for (const message of messages) {
    if (message.role === 'assistant' && message.tool_calls) Object.freeze(message.tool_calls);
    Object.freeze(message);
  }
  Object.freeze(messages);
  const expected = structuredClone(before.messages);
  expected[2] = { role: 'assistant', content: '第一轮已完成。' };
  const usage = { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 };
  const call = { id: 'read_context_1', type: 'function', function: { name: 'read_context', arguments: '{}' } };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    calls++;
    const body = JSON.parse(options.body as string);
    assert.deepEqual(body.messages, expected);
    assert.deepEqual(body.tools, before.tools);
    for (const message of body.messages.filter((value: { role: string }) => value.role === 'assistant')) {
      assert.equal(Object.hasOwn(message, 'tool_calls'), false);
    }
    assert.equal(options.body, prepareWebsiteToolRequest(config, messages, tools).body);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [call] } }], usage }), { status: 200 });
  });
  const result = await callWebsiteTools(config, messages, tools);
  assert.equal(calls, 1);
  assert.deepEqual(result.message.tool_calls, [call]);
  assert.deepEqual(result.usage, usage);
  assert.deepEqual({ messages, tools }, before);
  assert.equal(Object.hasOwn(messages[2]!, 'tool_calls'), true);
  assert.deepEqual((messages[2] as Extract<WebsiteToolMessage, { role: 'assistant' }>).tool_calls, []);
});

test('共享工具传输保留非空调用数组、原始调用 ID、参数与逐条工具结果', async t => {
  const toolCalls = [
    { id: 'read_context_1', type: 'function' as const, function: { name: 'read_context', arguments: '{}' } },
    { id: 'read_context_2', type: 'function' as const, function: { name: 'read_context', arguments: '{"section":"menu"}' } },
  ];
  const messages: WebsiteToolMessage[] = [
    { role: 'user', content: '读取资料与菜单' },
    { role: 'assistant', content: null, tool_calls: toolCalls },
    { role: 'tool', tool_call_id: 'read_context_1', content: '{"name":"原始餐厅"}' },
    { role: 'tool', tool_call_id: 'read_context_2', content: '{"menu_revision":3}' },
    { role: 'assistant', content: '再次读取', tool_calls: [toolCalls[0]!] },
    { role: 'tool', tool_call_id: 'read_context_1', content: '{"name":"原始餐厅"}' },
  ];
  const before = structuredClone(messages), usage = { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
    calls++;
    const body = JSON.parse(options.body as string);
    assert.deepEqual(body.messages, before);
    assert.equal(Object.hasOwn(body.messages[1], 'tool_calls'), true);
    assert.deepEqual(body.messages[1].tool_calls, toolCalls);
    assert.equal(body.messages[1].content, null);
    assert.equal(Object.hasOwn(body.messages[4], 'tool_calls'), true);
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [toolCalls[0]] } }], usage }), { status: 200 });
  });
  await callWebsiteTools(config, messages, websiteAgentTools);
  assert.equal(calls, 1);
  assert.deepEqual(messages, before);
});

test('空调用且 content 为 null 的 assistant 不被伪造成历史文本回复', () => {
  const messages: WebsiteToolMessage[] = [{ role: 'assistant', content: null, tool_calls: [] }];
  const before = structuredClone(messages);
  const body = JSON.parse(prepareWebsiteToolRequest(config, messages, websiteAgentTools).body);
  assert.deepEqual(body.messages, before);
  assert.equal(body.messages[0].content, null);
  assert.equal(Object.hasOwn(body.messages[0], 'tool_calls'), true);
  assert.deepEqual(messages, before);
});

test('共享工具传输将上游 400 映射为 AI_REQUEST_REJECTED，不重试、不泄露正文或伪造 usage', async t => {
  let status = 400, calls = 0;
  const privateBody = `Invalid messages[1].tool_calls: empty array; ${config.website!.apiKey} 私密供应商正文`;
  const messages: WebsiteToolMessage[] = [{ role: 'user', content: '继续对话' }];
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return new Response(privateBody, { status });
  });
  for (const [incoming, code] of [[400, 'AI_REQUEST_REJECTED'], [401, 'AI_AUTH_FAILED'], [403, 'AI_AUTH_FAILED'],
    [402, 'AI_BALANCE_INSUFFICIENT'], [429, 'AI_RATE_LIMITED'], [500, 'AI_PROVIDER_UNAVAILABLE']] as const) {
    status = incoming;
    const before = calls;
    await assert.rejects(callWebsiteTools(config, messages, websiteAgentTools), error => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, code);
      assert.equal(error.status, 503);
      assert.equal((error as ApiError & { provider_http_status: number }).provider_http_status, incoming);
      assert.equal((error as ApiError & { model: string }).model, 'deepseek-flash');
      assert.equal(Object.hasOwn(error, 'usage'), false);
      const exposed = `${error.message}\n${error.stack}\n${JSON.stringify(error)}`;
      for (const secret of [config.website!.apiKey!, privateBody, 'messages[1].tool_calls', '私密供应商正文']) {
        assert.ok(!exposed.includes(secret));
      }
      return true;
    });
    assert.equal(calls, before + 1);
  }
});
