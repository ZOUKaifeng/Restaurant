import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { parseAiTokenUsage } from '../src/deepseek.js';
import { ApiError } from '../src/errors.js';
import { readWebsiteToolStream } from '../src/website-tool-stream.js';

const usage = { prompt_tokens: 60, completion_tokens: 10, total_tokens: 70 };
const encoder = new TextEncoder();
const done = 'data: [DONE]\n\n';
const privateText = 'fixture-private-vendor-secret';
function frame(value: unknown, eol = '\n'): string { return `data: ${JSON.stringify(value)}${eol}${eol}`; }
function delta(tools: unknown[] | undefined, fields: Record<string, unknown> = {}, finish: unknown = null): string {
  return frame({ choices: [{ index: 0, delta: { ...fields, ...(tools === undefined ? {} : { tool_calls: tools }) }, finish_reason: finish }] });
}
function tool(index: number, name: string, args: string, id = `call_${index}`): unknown {
  return { index, id, type: 'function', function: { name, arguments: args } };
}
function more(index: number, args: string): unknown { return { index, function: { arguments: args } }; }
function tail(rawUsage: unknown = usage, finish = 'tool_calls'): string {
  return delta(undefined, {}, finish) + frame({ choices: [], usage: rawUsage }) + done;
}
function response(parts: Array<string | Uint8Array>, step?: number): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) {
        const bytes = typeof part === 'string' ? encoder.encode(part) : part;
        if (step) for (let index = 0; index < bytes.length; index += step) controller.enqueue(bytes.slice(index, index + step));
        else controller.enqueue(bytes);
      }
      controller.close();
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } });
}
function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(accept => { resolve = accept; });
  return { promise, resolve };
}
function staged() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let cancelled = false;
  const value = new Response(new ReadableStream<Uint8Array>({
    start(current) { controller = current; },
    cancel() { cancelled = true; },
  }));
  return {
    response: value,
    push: (part: string | Uint8Array) => controller.enqueue(typeof part === 'string' ? encoder.encode(part) : part),
    end: () => controller.close(),
    fail: (error: unknown) => controller.error(error),
    cancelled: () => cancelled,
  };
}
function safeFailure(error: unknown, code = 'AI_RESPONSE_INVALID', known?: typeof usage): boolean {
  assert.ok(error instanceof ApiError);
  assert.equal(error.status, 503);
  assert.equal(error.code, code);
  assert.equal(error.message, '必要服务不可用，不返回假成功');
  assert.ok(!JSON.stringify(error).includes(privateText));
  assert.ok(!String(error.stack).includes(privateText));
  if (known) assert.deepEqual((error as ApiError & { usage: unknown }).usage, known);
  else assert.equal(Object.hasOwn(error, 'usage'), false);
  return true;
}
function validScalars(text: string): void {
  for (const char of text) {
    const code = char.codePointAt(0)!;
    assert.ok(code < 0xd800 || code > 0xdfff, '预览不能包含孤立代理项');
  }
}

test('真实早期预览在 DONE 前发出，并等待异步写入且不并发', { timeout: 2500 }, async () => {
  const stream = staged(), first = deferred<void>(), release = deferred<void>();
  const previews: Array<string | null> = [];
  const prefix = '已收到的真实回复'.repeat(5), full = prefix + '最终补充';
  let completed = false, active = 0, maxActive = 0;
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async text => {
    active++; maxActive = Math.max(maxActive, active); previews.push(text);
    if (previews.length === 1) { first.resolve(); await release.promise; }
    active--;
  }).then(result => { completed = true; return result; });
  stream.push(delta([tool(0, 'finish', `{"reply":"${prefix}`)]));
  await first.promise;
  assert.equal(completed, false); assert.deepEqual(previews, [prefix]);
  stream.push(delta([more(0, '最终补充"}')]) + tail()); stream.end();
  await nextTurn();
  assert.equal(completed, false, '回调写入未完成时不能继续处理终态');
  release.resolve();
  const result = await reading;
  assert.deepEqual(previews, [prefix, full]); assert.equal(maxActive, 1);
  assert.deepEqual(result.usage, usage);
  assert.deepEqual(result.calls, [{ id: 'call_0', type: 'function', function: { name: 'finish', arguments: JSON.stringify({ reply: full }) } }]);
});

test('少于32字的已收前缀在网络暂停时按约100ms刷新，不等待终态', { timeout: 2500 }, async () => {
  const stream = staged(), seen = deferred<void>(), previews: Array<string | null> = [];
  let completed = false;
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async text => {
    previews.push(text); seen.resolve();
  }).then(result => { completed = true; return result; });
  stream.push(delta([tool(0, 'finish', '{"reply":"短句')]));
  await seen.promise;
  assert.equal(completed, false); assert.deepEqual(previews, ['短句']);
  stream.push(delta([more(0, '结束"}')]) + tail()); stream.end();
  await reading; assert.deepEqual(previews, ['短句', '短句结束']);
});

test('快速小delta按累计32字节流，最终不足阈值也完整刷新', async t => {
  t.mock.method(performance, 'now', () => 0);
  const previews: Array<string | null> = [], full = '甲'.repeat(100);
  const parts = [delta([tool(0, 'finish', '{"reply":"')])];
  for (const char of full) parts.push(delta([more(0, char)]));
  parts.push(delta([more(0, '"}')]), tail());
  await readWebsiteToolStream(response(parts), parseAiTokenUsage, async text => { previews.push(text); });
  assert.deepEqual(previews, [32, 64, 96, 100].map(length => full.slice(0, length)));
});

test('逐字节UTF8、CRLF跨片、注释、event字段和多行data正确组帧', async () => {
  const args = ' { "reply" : "你好，网页已完成🙂" } \t';
  const initial = { id: 'vendor', model: privateText, choices: [{ index: 0, delta: { tool_calls: [tool(0, 'finish', args)] }, finish_reason: null }] };
  const json = JSON.stringify(initial);
  const split = json.indexOf(',"choices"') + 1;
  const parts = [
    `: 心跳\r\nevent: message\r\nid: 1\r\nretry: 1000\r\ndata: ${json.slice(0, split)}\r\ndata:${json.slice(split)}\r\n\r\n`,
    delta(undefined, {}, 'stop').replaceAll('\n', '\r\n'),
    frame({ choices: [], usage: { ...usage, private: privateText } }, '\r\n'),
    'data: [DONE]\r\n\r\n',
  ];
  const previews: Array<string | null> = [];
  const result = await readWebsiteToolStream(response(parts, 1), parseAiTokenUsage, async text => { previews.push(text); });
  assert.equal(result.calls[0]!.function.arguments, args);
  assert.deepEqual(result.usage, usage);
  assert.equal(previews.at(-1), '你好，网页已完成🙂');
  assert.ok(!JSON.stringify({ result, previews }).includes(privateText));
  previews.forEach(text => { if (text !== null) validScalars(text); });
});

test('JSON Unicode转义和代理对可跨delta，所有普通转义按词法还原', async () => {
  const fragments = [String.raw` { "re\u0070ly" : "开\u4`, String.raw`F60\u597d\uD8`, String.raw`3D\uDE`, String.raw`00🙂\\\/\"\n\t\b\f\r结束" } `];
  const previews: Array<string | null> = [];
  const parts = fragments.map((part, index) => delta([index === 0 ? tool(0, 'finish', part) : more(0, part)]));
  parts.push(tail());
  const result = await readWebsiteToolStream(response(parts, 1), parseAiTokenUsage, async text => { previews.push(text); });
  const expected = '开你好😀🙂\\/"\n\t\b\f\r结束';
  assert.equal(previews.at(-1), expected);
  assert.equal(result.calls[0]!.function.arguments, fragments.join(''));
  for (const text of previews) if (text !== null) { validScalars(text); assert.ok(expected.startsWith(text)); }
});

test('高代理项和未完成转义不能提前写入，补齐后才发出真实码点', { timeout: 2500 }, async () => {
  const stream = staged(), first = deferred<void>(), second = deferred<void>();
  const previews: Array<string | null> = [], prefix = '甲'.repeat(32);
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async text => {
    previews.push(text);
    if (previews.length === 1) first.resolve();
    if (previews.length === 2) second.resolve();
  });
  stream.push(delta([tool(0, 'finish', `{"reply":"${prefix}\\uD83D`)]));
  await first.promise;
  stream.push(delta([more(0, String.raw`\uDE`)]));
  await nextTurn(); assert.deepEqual(previews, [prefix]);
  stream.push(delta([more(0, String.raw`00尾`)]));
  await second.promise;
  assert.equal(previews[1], prefix + '😀尾');
  stream.push(delta([more(0, '"}')]) + tail()); stream.end();
  await reading;
  previews.forEach(text => { if (text !== null) validScalars(text); });
});

test('原始代理项跨delta与ID/name分片聚合，保留原始参数字符串', async () => {
  const args = ' \n{"reply":"😀完成"}\t';
  const parts = [
    delta([{ index: 0, id: 'call_', type: 'function', function: { name: 'fi', arguments: ' \n{"reply":"\ud83d' } }]),
    delta([{ index: 0, id: '0', function: { name: 'nish', arguments: '\ude00完成"}\t' } }]), tail(),
  ];
  const previews: Array<string | null> = [];
  const result = await readWebsiteToolStream(response(parts), parseAiTokenUsage, async text => { previews.push(text); });
  assert.equal(result.calls[0]!.function.arguments, args);
  assert.equal(result.calls[0]!.id, 'call_0');
  assert.equal(result.calls[0]!.function.name, 'finish');
  assert.deepEqual(previews, ['😀完成']);
});

test('finish先到、usage晚到：DONE前不能结束读取或丢失账单', { timeout: 2500 }, async () => {
  const stream = staged(), seen = deferred<void>();
  let completed = false;
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async () => { seen.resolve(); })
    .then(result => { completed = true; return result; });
  stream.push(delta([tool(0, 'finish', JSON.stringify({ reply: '甲'.repeat(32) }))], {}, 'tool_calls'));
  await seen.promise; await nextTurn();
  assert.equal(completed, false);
  stream.push(frame({ choices: [], usage: { ...usage, private: privateText } }));
  await nextTurn(); assert.equal(completed, false);
  stream.push(done); stream.end();
  assert.deepEqual((await reading).usage, usage);
});

test('官方最后chunk同时携带finish_reason与usage，无独立usage帧也完成', async () => {
  for (const finish of ['stop', 'tool_calls']) {
    const args = ' {"reply":"官方尾帧完成🙂"} ', previews: Array<string | null> = [];
    const result = await readWebsiteToolStream(response([
      delta([tool(0, 'finish', args)]),
      frame({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { ...usage, private: privateText } }), done,
    ], 1), parseAiTokenUsage, async text => { previews.push(text); });
    assert.deepEqual(result, { calls: [{ id: 'call_0', type: 'function', function: { name: 'finish', arguments: args } }], usage });
    assert.equal(previews.at(-1), '官方尾帧完成🙂');
    assert.ok(!JSON.stringify({ result, previews }).includes(privateText));
  }
});

test('终态后可选晚到单choice空delta同finish尾帧，必须等DONE', { timeout: 2500 }, async () => {
  for (const finish of ['stop', 'tool_calls']) {
    const stream = staged(), seen = deferred<void>(), prefix = '甲'.repeat(32);
    let completed = false;
    const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async () => { seen.resolve(); })
      .then(result => { completed = true; return result; });
    stream.push(delta([tool(0, 'finish', JSON.stringify({ reply: prefix }))], {}, finish));
    await seen.promise;
    stream.push(frame({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { ...usage, private: privateText } }));
    await nextTurn(); assert.equal(completed, false);
    stream.push(done); stream.end();
    assert.deepEqual((await reading).usage, usage);
  }
});

test('终态后尾帧finish_reason改变必须拒绝并重置，仍保留尾帧usage', async () => {
  const prefix = '甲'.repeat(32);
  for (const [first, last] of [['stop', 'tool_calls'], ['tool_calls', 'stop']]) {
    const previews: Array<string | null> = [];
    await assert.rejects(readWebsiteToolStream(response([
      delta([tool(0, 'finish', JSON.stringify({ reply: prefix }))], {}, first),
      frame({ choices: [{ index: 0, delta: {}, finish_reason: last }], usage }), done,
    ]), parseAiTokenUsage, async text => { previews.push(text); }), error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
    assert.deepEqual(previews, [prefix, null]);
  }
});

test('晚到usage尾帧包含额外业务或正文delta仍拒绝并清除预览', async () => {
  const prefix = '甲'.repeat(32);
  for (const extra of [{ content: privateText }, { tool_calls: [more(0, privateText)] }, { unknown: privateText }]) {
    const previews: Array<string | null> = [];
    await assert.rejects(readWebsiteToolStream(response([
      delta([tool(0, 'finish', JSON.stringify({ reply: prefix }))], {}, 'tool_calls'),
      frame({ choices: [{ index: 0, delta: extra, finish_reason: 'tool_calls' }], usage }), done,
    ]), parseAiTokenUsage, async text => { previews.push(text); }), error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
    assert.deepEqual(previews, [prefix, null]);
  }
});

test('finish_reason之后的独立usage必须消费，零用量也有效且不泄露额外字段', async () => {
  const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const result = await readWebsiteToolStream(response([delta([tool(0, 'read_context', '{}')]), tail({ ...zero, private: privateText })]), parseAiTokenUsage);
  assert.deepEqual(result.usage, zero);
  assert.deepEqual(Object.keys(result), ['calls', 'usage']);
  assert.ok(!JSON.stringify(result).includes(privateText));
});

test('content、think及reasoning完全忽略，不能提取其中伪造reply', async () => {
  const previews: Array<string | null> = [];
  const result = await readWebsiteToolStream(response([
    delta(undefined, { role: 'assistant', content: `{"reply":"${privateText}"}`, reasoning_content: privateText, reasoning: privateText, think: privateText, thinking: privateText, reasoning_details: [{ text: privateText }] }),
    delta([tool(0, 'read_context', '{"reply":"仅是业务参数"}')]), tail(),
  ]), parseAiTokenUsage, async text => { previews.push(text); });
  assert.deepEqual(previews, []); assert.equal(result.calls.length, 1);
  assert.ok(!JSON.stringify(result).includes(privateText));
});

test('同帧混合business+finish与finish在index1均不预览', async () => {
  for (const tools of [
    [tool(0, 'finish', '{"reply":"不应预览"}'), tool(1, 'read_context', '{}')],
    [tool(0, 'read_context', '{}'), tool(1, 'finish', '{"reply":"不应预览"}')],
  ]) {
    const previews: Array<string | null> = [];
    const result = await readWebsiteToolStream(response([delta(tools), tail()]), parseAiTokenUsage, async text => { previews.push(text); });
    assert.equal(result.calls.length, 2); assert.deepEqual(previews, []);
  }
});

test('早期finish后出现第二工具立即重置且不恢复预览', { timeout: 2500 }, async () => {
  const stream = staged(), seen = deferred<void>(), reset = deferred<void>();
  const prefix = '甲'.repeat(32), previews: Array<string | null> = [];
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async text => {
    previews.push(text); if (text === null) reset.resolve(); else seen.resolve();
  });
  stream.push(delta([tool(0, 'finish', `{"reply":"${prefix}`)])); await seen.promise;
  stream.push(delta([tool(1, 'read_context', '{}')])); await reset.promise;
  assert.deepEqual(previews, [prefix, null]);
  stream.push(delta([more(0, '尾声"}')]) + tail()); stream.end();
  assert.equal((await reading).calls.length, 2);
  assert.deepEqual(previews, [prefix, null]);
});

test('未知字段、重复键、非对象或非字符串reply、非法转义和孤立代理项全部安全拒绝', async () => {
  const args = [
    '{"secret":"' + privateText + '","reply":"不能泄露"}',
    '{"reply":"允许前缀","secret":"' + privateText + '"}',
    '{"reply":"一","reply":"二"}', '{"reply":null}', '{"reply":1}', '{"reply":{}}', '[]', 'null', '{}',
    String.raw`{"reply":"\x41"}`, String.raw`{"reply":"\uZZZZ"}`, String.raw`{"reply":"\ud83d"}`,
    String.raw`{"reply":"\ude00"}`, String.raw`{"reply":"\ud83dA"}`, String.raw`{"reply":"\u0000"}`,
    '{"reply":"原始\n换行"}', '{"reply":"完成"} trailing',
  ];
  for (const value of args) {
    const previews: Array<string | null> = [];
    await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage }), delta([tool(0, 'finish', value)]), tail()]), parseAiTokenUsage,
      async text => { previews.push(text); }), error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
    assert.ok(!JSON.stringify(previews).includes(privateText));
  }
});

test('已预览后新增未知键、null参数或禁止标记，先重置再抛安全错误', async () => {
  const prefix = '甲'.repeat(32);
  const endings: unknown[] = [
    more(0, '","secret":"' + privateText + '"}'),
    { index: 0, function: { arguments: null } },
    more(0, 'DATA:IMAGE/png;BASE64,' + privateText + '"}'),
    more(0, String.raw`\u0062ase64,` + privateText + '"}'),
    { index: 0, function: { private_field: privateText } },
  ];
  for (const ending of endings) {
    const previews: Array<string | null> = [];
    await assert.rejects(readWebsiteToolStream(response([
      frame({ choices: [], usage }), delta([tool(0, 'finish', `{"reply":"${prefix}`)]), delta([ending]), tail(),
    ]), parseAiTokenUsage, async text => { previews.push(text); }), error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
    assert.deepEqual(previews, [prefix, null]);
  }
});

test('禁止标记跨delta和Unicode转义仍拦截，标记前缀不写入预览', async () => {
  const prefix = '甲'.repeat(32);
  for (const fragments of [[String.raw`da\u0074a:im`, 'age/png'], ['ba', 'se64,']]) {
    const previews: Array<string | null> = [];
    await assert.rejects(readWebsiteToolStream(response([
      delta([tool(0, 'finish', `{"reply":"${prefix}`)]),
      ...fragments.map(part => delta([more(0, part)])), tail(),
    ]), parseAiTokenUsage, async text => { previews.push(text); }), error => safeFailure(error));
    assert.deepEqual(previews, [prefix, null]);
  }
});

test('最终完整reply允许普通标记前缀字样，最终刷新不丢字符', async () => {
  const previews: Array<string | null> = [];
  await readWebsiteToolStream(response([delta([tool(0, 'finish', '{"reply":"这只是data:im"}')]), tail()]), parseAiTokenUsage,
    async text => { previews.push(text); });
  assert.equal(previews.at(-1), '这只是data:im');
});

test('最终JSON未闭合、无DONE、无finish和length截断均重置，保留已测用量', async () => {
  const prefix = '甲'.repeat(32);
  const cases = [
    { content: delta([tool(0, 'finish', `{"reply":"${prefix}`)]) + tail(), code: 'AI_RESPONSE_INVALID' },
    { content: delta([tool(0, 'finish', `{"reply":"${prefix}"}`)]) + delta(undefined, {}, 'tool_calls'), code: 'AI_RESPONSE_INVALID' },
    { content: delta([tool(0, 'finish', `{"reply":"${prefix}"}`)]) + done, code: 'AI_RESPONSE_INVALID' },
    { content: delta([tool(0, 'finish', `{"reply":"${prefix}`)]) + delta(undefined, {}, 'length') + done, code: 'AI_OUTPUT_TRUNCATED' },
  ];
  for (const value of cases) {
    const previews: Array<string | null> = [];
    await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage }), value.content]), parseAiTokenUsage,
      async text => { previews.push(text); }), error => safeFailure(error, value.code, usage));
    assert.deepEqual(previews, [prefix, null]);
  }
});

test('缺失和非法usage保持unknown并失败，不使用假0且重置已发预览', async () => {
  for (const rawUsage of [undefined, null, {}, { ...usage, total_tokens: 69 }, { ...usage, prompt_tokens: '60' }]) {
    const previews: Array<string | null> = [], prefix = '甲'.repeat(32);
    await assert.rejects(readWebsiteToolStream(response([
      delta([tool(0, 'finish', `{"reply":"${prefix}"}`)]), delta(undefined, {}, 'tool_calls'), frame({ choices: [], usage: rawUsage }), done,
    ]), parseAiTokenUsage, async text => { previews.push(text); }), error => safeFailure(error, 'AI_USAGE_UNAVAILABLE'));
    assert.deepEqual(previews, [prefix, null]);
  }
});

test('先测usage再检查同帧错误，无供应商正文、私密usage或伪usage泄露', async () => {
  for (const value of [
    { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage, code: 'AI_OUTPUT_TRUNCATED' },
    { choices: [{ index: 1, delta: {} }], usage, code: 'AI_RESPONSE_INVALID' },
    { error: { message: privateText }, usage, code: 'AI_RESPONSE_INVALID' },
  ]) {
    const { code, ...payload } = value;
    await assert.rejects(readWebsiteToolStream(response([frame(payload)]), parseAiTokenUsage), error => safeFailure(error, code, usage));
  }
  await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage: privateText })]), () => {
    throw Object.assign(new Error(privateText), { usage });
  }), error => safeFailure(error));
});

test('已知usage不被后续null覆盖，业务参数最终语法失败仍附晚到账单', async () => {
  const result = await readWebsiteToolStream(response([
    frame({ choices: [], usage }), delta([tool(0, 'read_context', '{}')]), tail(null),
  ]), parseAiTokenUsage);
  assert.deepEqual(result.usage, usage);
  await assert.rejects(readWebsiteToolStream(response([
    delta([tool(0, 'read_context', '{"unfinished":')]), tail(),
  ]), parseAiTokenUsage), error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
});

test('空调用可stop，但多choice、非零choice、终态后delta和非法finish不接受', async () => {
  assert.deepEqual(await readWebsiteToolStream(response([tail(usage, 'stop')]), parseAiTokenUsage), { calls: [], usage });
  const invalidFrames = [
    frame({ choices: [{ index: 0, delta: {} }, { index: 1, delta: {} }] }),
    frame({ choices: [{ index: 1, delta: {} }] }), frame({ choices: [{ delta: {} }] }),
    frame({ choices: [{ index: 0, delta: null }] }),
    delta(undefined, {}, 'content_filter'), delta(undefined, {}, 'stop') + delta(undefined),
    delta(undefined, { tool_calls: null }), delta(undefined, { unexpected: privateText }),
  ];
  for (const value of invalidFrames) {
    await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage }), value, done]), parseAiTokenUsage),
      error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
  }
});

test('工具数、索引、ID、名称、未知结构、重复ID和业务JSON语法受限', async () => {
  const cases: unknown[][] = [
    Array.from({ length: 5 }, (_, index) => tool(index, 'read_context', '{}')),
    [tool(-1, 'read_context', '{}')], [tool(0.5, 'read_context', '{}')], [tool(4, 'read_context', '{}')],
    [tool(1, 'read_context', '{}')], [tool(0, 'read_context', '{}', 'bad id')], [tool(0, 'read_context', '{}', '')],
    [tool(0, 'read_context', '{}', 'x'.repeat(129))], [tool(0, 'x'.repeat(81), '{}')], [tool(0, '', '{}')],
    [{ index: 0, id: 'call_0', type: 'other', function: { name: 'read_context', arguments: '{}' } }],
    [{ index: 0, id: 'call_0', function: { name: 'read_context', arguments: '{}' } }],
    [{ index: 0, id: null, function: { name: 'read_context', arguments: '{}' } }],
    [{ index: 0, id: 'call_0', function: null }], [{ index: 0, id: 'call_0', extra: privateText }],
    [tool(0, 'read_context', '{')], [tool(0, 'read_context', '{} {}')],
    [tool(0, 'read_context', '{}'), tool(1, 'read_context', '{}', 'call_0')],
  ];
  for (const value of cases) {
    await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage }), delta(value), tail()]), parseAiTokenUsage),
      error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
  }
  const result = await readWebsiteToolStream(response([
    delta([tool(3, 'read_context', '{}'), tool(1, 'read_context', '{}'), tool(0, 'read_context', '{}'), tool(2, 'read_context', '{}')]), tail(),
  ]), parseAiTokenUsage);
  assert.deepEqual(result.calls.map(call => call.id), ['call_0', 'call_1', 'call_2', 'call_3']);
});

test('reply字符、参数UTF8字节及总响应512KiB边界精确限制', async () => {
  const validReply = '🙂'.repeat(8000);
  const valid = await readWebsiteToolStream(response([delta([tool(0, 'finish', JSON.stringify({ reply: validReply }))]), tail()]), parseAiTokenUsage);
  assert.equal(JSON.parse(valid.calls[0]!.function.arguments).reply, validReply);
  await assert.rejects(readWebsiteToolStream(response([delta([tool(0, 'finish', JSON.stringify({ reply: '甲'.repeat(8001) }))]), tail()]), parseAiTokenUsage), error => safeFailure(error));
  const exactArgs = JSON.stringify({ body: 'x'.repeat(180 * 1024 - Buffer.byteLength('{"body":""}')) });
  assert.equal(Buffer.byteLength(exactArgs), 180 * 1024);
  assert.equal((await readWebsiteToolStream(response([delta([tool(0, 'write_file', exactArgs)]), tail()]), parseAiTokenUsage)).calls[0]!.function.arguments, exactArgs);
  for (const args of [exactArgs.replace('x', 'xx'), JSON.stringify({ body: '甲'.repeat(62 * 1024) })]) {
    await assert.rejects(readWebsiteToolStream(response([delta([tool(0, 'write_file', args)]), tail()]), parseAiTokenUsage), error => safeFailure(error));
  }
  const ending = tail(usage, 'stop');
  const padding = ':' + 'x'.repeat(512 * 1024 - Buffer.byteLength(ending) - 2) + '\n';
  assert.equal(Buffer.byteLength(padding + ending), 512 * 1024);
  await readWebsiteToolStream(response([padding, ending]), parseAiTokenUsage);
  await assert.rejects(readWebsiteToolStream(response([padding + 'x', ending]), parseAiTokenUsage), error => safeFailure(error));
});

test('错误UTF8、损坏SSE JSON和未成帧DONE都拒绝且取消读取', async () => {
  for (const parts of [
    [new Uint8Array([0xff])], ['data: {"vendor":"' + privateText + '"}\n\n'], ['data: {bad json}\n\n'],
    [tail(usage, 'stop').replace(done, 'data: [DONE]\n')],
  ]) {
    await assert.rejects(readWebsiteToolStream(response(parts), parseAiTokenUsage), error => safeFailure(error, 'AI_RESPONSE_INVALID', parts[0]?.toString().includes('finish_reason') ? usage : undefined));
  }
  const stream = staged();
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage);
  stream.push('data: {broken}\n\n');
  await assert.rejects(reading, error => safeFailure(error));
  assert.equal(stream.cancelled(), true);
});

test('缺少响应体和HTTP错误安全拒绝，不读取错误正文并取消流', async () => {
  await assert.rejects(readWebsiteToolStream(new Response(null), parseAiTokenUsage), error => safeFailure(error));
  let cancelled = false;
  const failure = new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(encoder.encode(privateText)); },
    cancel() { cancelled = true; },
  }), { status: 402 });
  await assert.rejects(readWebsiteToolStream(failure, parseAiTokenUsage), error => safeFailure(error));
  assert.equal(cancelled, true);
});

test('读取器和回调异常不会转发原始错误，已测usage仍用于记账', { timeout: 2500 }, async () => {
  const stream = staged(), first = deferred<void>(), previews: Array<string | null> = [];
  const prefix = '甲'.repeat(32);
  const reading = readWebsiteToolStream(stream.response, parseAiTokenUsage, async text => { previews.push(text); first.resolve(); });
  stream.push(frame({ choices: [], usage }) + delta([tool(0, 'finish', `{"reply":"${prefix}`)]));
  await first.promise;
  stream.fail(Object.assign(new Error(privateText), { usage: { ...usage, total_tokens: 999 } }));
  await assert.rejects(reading, error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
  assert.deepEqual(previews, [prefix, null]);
  const writes: Array<string | null> = [];
  await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage }), delta([tool(0, 'finish', `{"reply":"${prefix}"}`)]), tail()]), parseAiTokenUsage,
    async text => { writes.push(text); if (text !== null) throw new Error(privateText); }), error => safeFailure(error, 'AI_RESPONSE_INVALID', usage));
  assert.deepEqual(writes, [prefix, null]);
  await assert.rejects(readWebsiteToolStream(response([frame({ choices: [], usage }), delta([tool(0, 'finish', `{"reply":"${prefix}"}`)]), tail()]), parseAiTokenUsage,
    async text => { if (text !== null) throw new ApiError(409, 'JOB_INTERRUPTED', [{ field: privateText, code: privateText }]); }), error => {
    assert.ok(error instanceof ApiError); assert.equal(error.status, 409); assert.equal(error.code, 'JOB_INTERRUPTED');
    assert.deepEqual((error as ApiError & { usage: unknown }).usage, usage);
    assert.ok(!JSON.stringify(error).includes(privateText)); return true;
  });
});
