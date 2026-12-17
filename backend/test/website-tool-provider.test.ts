import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { Config } from '../src/config.js';
import type { WebsiteToolDefinition } from '../src/website-agent-types.js';
import { ApiError } from '../src/errors.js';
import { callWebsiteTools } from '../src/deepseek.js';
import { websiteAgentContract, websiteAgentTools } from '../src/website-agent-capabilities.js';
const config = { website: { apiKey: 'fixture-not-a-real-key', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' } } as Config;
const usage = { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 };
const privateText = 'fixture-private-stream-provider-text';
const encoder = new TextEncoder();
const done = 'data: [DONE]\n\n';
const finishTools: WebsiteToolDefinition[] = [{ type: 'function', function: { name: 'finish', description: '结束回复',
  parameters: { type: 'object', properties: { reply: { type: 'string', maxLength: 8000 } }, required: ['reply'], additionalProperties: false } } }];
function frame(value: unknown): string { return `data: ${JSON.stringify(value)}\n\n`; }
function chunk(args: string, initial = false): string {
  return frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0,
    ...(initial ? { id: 'call_finish', type: 'function' } : {}),
    function: { ...(initial ? { name: 'finish' } : {}), arguments: args } }] }, finish_reason: null }] });
}
function terminal(finish = 'tool_calls'): string {
  return frame({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { ...usage, private: privateText } });
}
function streamResponse(parts: string[], mime = 'text/event-stream; charset=utf-8'): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { for (const part of parts) controller.enqueue(encoder.encode(part)); controller.close(); },
  }), { headers: { 'Content-Type': mime } });
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(accept => { resolve = accept; });
  return { promise, resolve };
}
function providerFailure(error: unknown, code: string, known = true): boolean {
  assert.ok(error instanceof ApiError); assert.equal(error.code, code);
  assert.equal((error as ApiError & { model: string }).model, 'deepseek-flash');
  if (known) assert.deepEqual((error as ApiError & { usage: unknown }).usage, usage);
  else assert.equal(Object.hasOwn(error, 'usage'), false);
  for (const secret of [privateText, config.website!.apiKey!]) {
    assert.ok(!JSON.stringify(error).includes(secret)); assert.ok(!String(error.stack).includes(secret));
  }
  return true;
}
test('原生函数工具接口：响应只返回调用和真实用量，不包含reasoning或密钥', async t => {
  t.mock.method(globalThis, 'fetch', async (_url: unknown, request: RequestInit) => {
    const sent = JSON.parse(request.body as string);
    assert.equal(sent.model, 'deepseek-flash'); assert.equal(sent.thinking.type, 'disabled');
    assert.equal(sent.stream, false); assert.equal(Object.hasOwn(sent, 'stream_options'), false);
    assert.equal(sent.response_format, undefined); assert.equal(sent.tools.length, 5); assert.equal(sent.max_tokens, 1000);
    assert.ok(!JSON.stringify(sent).includes('fixture-not-a-real-key'));
    assert.equal(request.redirect, 'error');
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'tool_calls', message: { reasoning_content: 'hidden internal trace', content: 'Not returned', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_context', arguments: '{}' } }] } }], usage }), { status: 200 });
  });
  const result = await callWebsiteTools(config, [{ role: 'user', content: '生成页面' }], websiteAgentTools, { maxTokens: 1000, timeoutMs: 5000 });
  assert.equal(result.message.content, null); assert.deepEqual(result.usage, usage); assert.equal(result.message.tool_calls[0]!.function.name, 'read_context');
  assert.ok(!JSON.stringify(result).includes('hidden internal trace'));
});
test('缺少用量、截断工具JSON和402必须停止，不用0用量或自动重试', async t => {
  let calls = 0, mode = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    if (mode === 2) return new Response('private provider text', { status: 402 });
    return new Response(JSON.stringify({ choices: [{ finish_reason: mode === 1 ? 'length' : 'tool_calls', message: { tool_calls: [] } }] }), { status: 200 });
  });
  await assert.rejects(callWebsiteTools(config, [{ role: 'user', content: '页面' }], websiteAgentTools), { code: 'AI_USAGE_UNAVAILABLE' });
  mode = 1; await assert.rejects(callWebsiteTools(config, [{ role: 'user', content: '页面' }], websiteAgentTools), { code: 'AI_OUTPUT_TRUNCATED' });
  mode = 2; await assert.rejects(callWebsiteTools(config, [{ role: 'user', content: '页面' }], websiteAgentTools), { code: 'AI_BALANCE_INSUFFICIENT' });
  assert.equal(calls, 3);
});
test('callWebsiteTools原生流请求仅回调启用，真实前缀在DONE前写入并等待回调', { timeout: 2500 }, async t => {
  const first = deferred(), release = deferred(), previews: Array<string | null> = [];
  let controller!: ReadableStreamDefaultController<Uint8Array>, completed = false, calls = 0;
  const prefix = '真实提供方回复'.repeat(6), full = prefix + '补充🙂';
  const body = new ReadableStream<Uint8Array>({ start(current) { controller = current; } });
  t.mock.method(globalThis, 'fetch', async (_url: unknown, request: RequestInit) => {
    calls++;
    const sent = JSON.parse(request.body as string);
    assert.equal(sent.stream, true); assert.deepEqual(sent.stream_options, { include_usage: true });
    assert.deepEqual(sent.thinking, { type: 'disabled' }); assert.equal(sent.parallel_tool_calls, false);
    assert.equal(sent.tool_choice, 'auto'); assert.deepEqual(sent.tools, finishTools);
    assert.equal(request.method, 'POST'); assert.equal(request.redirect, 'error');
    assert.equal(sent.response_format, undefined); assert.ok(!JSON.stringify(sent).includes(config.website!.apiKey!));
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } });
  });
  const reading = callWebsiteTools(config, [{ role: 'user', content: '生成页面' }], finishTools, {
    maxTokens: 1000, timeoutMs: 5000, onReplyPreview: async text => {
      previews.push(text); if (previews.length === 1) { first.resolve(); await release.promise; }
    },
  }).then(result => { completed = true; return result; });
  controller.enqueue(encoder.encode(chunk(`{"reply":"${prefix}`, true)));
  await first.promise; assert.equal(completed, false); assert.deepEqual(previews, [prefix]);
  controller.enqueue(encoder.encode(chunk('补充🙂"}') + terminal()));
  await nextTurn(); assert.equal(completed, false); assert.deepEqual(previews, [prefix]);
  release.resolve(); await nextTurn(); assert.equal(completed, false, '收到finish和usage仍须等待DONE');
  controller.enqueue(encoder.encode(done)); controller.close();
  const result = await reading;
  assert.deepEqual(result, { message: { role: 'assistant', content: null, tool_calls: [
    { id: 'call_finish', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ reply: full }) } },
  ] }, usage });
  assert.deepEqual(previews, [prefix, full]); assert.equal(calls, 1);
  assert.ok(!JSON.stringify({ result, previews }).includes(privateText));
});

test('callWebsiteTools支持官方单帧finish+usage及可选同finish空delta尾帧', async t => {
  let parts: string[] = [], calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return streamResponse(parts); });
  for (const late of [false, true]) {
    const previews: Array<string | null> = [];
    parts = [chunk('{"reply":"真实最终回复"}', true),
      ...(late ? [frame({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })] : []), terminal(), done];
    const result = await callWebsiteTools(config, [], finishTools, { maxTokens: 1000, timeoutMs: 5000,
      onReplyPreview: async text => { previews.push(text); } });
    assert.deepEqual(result.usage, usage); assert.equal(result.message.tool_calls[0]!.function.arguments, '{"reply":"真实最终回复"}');
    assert.equal(previews.at(-1), '真实最终回复');
  }
  assert.equal(calls, 2);
});

test('callWebsiteTools截断或缺DONE仍携带解析器usage与配置model，重置预览且不重试', async t => {
  let parts: string[] = [], calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return streamResponse(parts); });
  const prefix = '甲'.repeat(32);
  for (const mode of ['no_done', 'length', 'malformed_final']) {
    const previews: Array<string | null> = [];
    parts = mode === 'malformed_final' ? [chunk(`{"reply":"${prefix}`, true), terminal(), done] :
      [chunk(JSON.stringify({ reply: prefix }), true), terminal(mode === 'length' ? 'length' : 'tool_calls'), ...(mode === 'length' ? [done] : [])];
    await assert.rejects(callWebsiteTools(config, [], finishTools, { maxTokens: 1000, timeoutMs: 5000,
      onReplyPreview: async text => { previews.push(text); } }),
    error => providerFailure(error, mode === 'length' ? 'AI_OUTPUT_TRUNCATED' : 'AI_RESPONSE_INVALID'));
    assert.deepEqual(previews, [prefix, null]);
  }
  assert.equal(calls, 3);
});

test('callWebsiteTools最终完整业务参数须为一个JSON值，失败保留晚到usage', async t => {
  let args = '';
  t.mock.method(globalThis, 'fetch', async () => streamResponse([
    frame({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_business', type: 'function',
      function: { name: 'read_context', arguments: args } }] }, finish_reason: null }] }), terminal(), done,
  ]));
  for (args of ['{', '{} {}']) {
    const previews: Array<string | null> = [];
    await assert.rejects(callWebsiteTools(config, [], websiteAgentTools, { maxTokens: 1000, timeoutMs: 5000,
      onReplyPreview: async text => { previews.push(text); } }), error => providerFailure(error, 'AI_RESPONSE_INVALID'));
    assert.deepEqual(previews, []);
  }
});

test('callWebsiteTools预览回调失败保留解析器usage，租约错误代码不被包装丢失', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    calls++;
    return streamResponse([frame({ choices: [], usage: { ...usage, private: privateText } }), chunk(JSON.stringify({ reply: '甲'.repeat(32) }), true), terminal(), done]);
  });
  for (const leased of [false, true]) {
    const previews: Array<string | null> = [];
    await assert.rejects(callWebsiteTools(config, [], finishTools, { maxTokens: 1000, timeoutMs: 5000,
      onReplyPreview: async text => {
        previews.push(text);
        if (text !== null) throw leased ? new ApiError(409, 'JOB_INTERRUPTED', [{ field: privateText, code: privateText }]) : new Error(privateText);
      },
    }), error => providerFailure(error, leased ? 'JOB_INTERRUPTED' : 'AI_RESPONSE_INVALID'));
    assert.deepEqual(previews, ['甲'.repeat(32), null]);
  }
  assert.equal(calls, 2);
});

test('callWebsiteTools回调模式拒绝JSON、文本和缺失MIME，不回退非流接口', async t => {
  let mime: string | undefined, calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, request: RequestInit) => {
    calls++; assert.equal(JSON.parse(request.body as string).stream, true);
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(encoder.encode(chunk('{"reply":"不能回退"}', true) + terminal() + done)); controller.close();
    } }), { headers: mime === undefined ? {} : { 'Content-Type': mime } });
  });
  for (mime of [undefined, 'application/json', 'text/plain']) {
    const previews: Array<string | null> = [];
    await assert.rejects(callWebsiteTools(config, [], finishTools, { maxTokens: 1000, timeoutMs: 5000,
      onReplyPreview: async text => { previews.push(text); } }), error => providerFailure(error, 'AI_RESPONSE_INVALID', false));
    assert.deepEqual(previews, []);
  }
  assert.equal(calls, 3);
});

test('callWebsiteTools不能把text/event-stream非法MIME后缀视为SSE', async t => {
  t.mock.method(globalThis, 'fetch', async () => streamResponse([chunk('{"reply":"不能接受伪MIME"}', true), terminal(), done], 'text/event-stream-evil'));
  await assert.rejects(callWebsiteTools(config, [], finishTools, { maxTokens: 1000, timeoutMs: 5000, onReplyPreview: async () => undefined }),
    error => providerFailure(error, 'AI_RESPONSE_INVALID', false));
});

test('模型能力契约明示商家接口不是公开授权，顾客业务仍未实现', () => {
  const contract = websiteAgentContract as { available_model_tools: string[]; backend_status: { unavailable_features: string[] }; publish_authority: string; components: Record<string, string> };
  assert.deepEqual(contract.available_model_tools, websiteAgentTools.map(tool => tool.function.name));
  assert.ok(contract.backend_status.unavailable_features.some(feature => feature.startsWith('Customer reservation')));
  assert.ok(contract.publish_authority.includes('Only merchant'));
  // 订位入口必须由模型默认使用固定组件，而不是自由生成表单或接口调用。
  assert.match(contract.components['restaurant-reservation'] ?? '', /reservation_enabled/);
  assert.match(contract.components['restaurant-reservation'] ?? '', /<restaurant-reservation>/);
  for (const tool of websiteAgentTools) assert.equal(tool.function.parameters.additionalProperties, false);
});
