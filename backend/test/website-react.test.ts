import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { beforeEach, test, type TestContext } from 'node:test';
import type { Config } from '../src/config.js';
import { ApiError } from '../src/errors.js';
import { runWebsiteAgent } from '../src/website-react.js';
import { renderWebsite, type WebsiteSnapshot } from '../src/website-html.js';
import { readWebsiteSkill } from '../src/website-skills.js';
import { websiteAgentTools } from '../src/website-agent-capabilities.js';
import type { WebsiteAgentObservation, WebsiteToolCall, WebsiteToolExchange, WebsiteToolMessage } from '../src/website-agent-types.js';

const config = { website: { apiKey: 'never-send-fixture-key', model: 'deepseek-flash' } } as Config;
const snapshot: WebsiteSnapshot = {
  restaurant: { id: 'rst_fixture', name: '真实餐厅', description: '真实介绍', cuisine_type: null, address_line1: null,
    address_line2: null, city: null, region: null, postal_code: null, country_code: null, contact_email: null,
    contact_phone: null, timezone: null, currency: null, primary_locale: 'zh-CN' },
  opening_hours: [], assets: [],
};
const draft = {
  html_body: '<main><h1><restaurant-name></restaurant-name></h1><restaurant-description></restaurant-description><restaurant-address></restaurant-address><restaurant-contact></restaurant-contact><restaurant-hours></restaurant-hours><restaurant-menu></restaurant-menu></main>',
  css: 'main{padding:2rem;color:#234}', summary: '真实餐厅官网',
};
const badDraft = { ...draft, html_body: '<main>\n<script>不允许的内容</script>\n</main>' };
const plan = (status = 'pending') => ({ items: [{ id: 'layout', title: '布局与真实校验', status }] });
let sequence = 0;
function call(name: string, args: unknown = {}): WebsiteToolCall {
  return { id: `call_${++sequence}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}
function response(calls: WebsiteToolCall[], total = 3): WebsiteToolExchange {
  return { message: { role: 'assistant', content: '不得显示的模型正文', tool_calls: calls }, usage: { prompt_tokens: total - 2, completion_tokens: 2, total_tokens: total } };
}
function executionState(messages: WebsiteToolMessage[]) {
  assert.ok(messages.length >= 4);
  assert.equal(messages[2]!.role, 'user');
  assert.equal(typeof messages[2]!.content, 'string');
  const state = JSON.parse(messages[2]!.content as string);
  assert.ok(state.last_observations.every((item: Record<string, unknown>) =>
    Object.keys(item).every(key => ['tool_name', 'ok', 'code'].includes(key))));
  return state;
}
function toolResults(messages: WebsiteToolMessage[]): Array<{ id: string; name: string; value: Record<string, any> }> {
  const assistant = messages[3];
  assert.ok(assistant?.role === 'assistant');
  const toolCalls = assistant.tool_calls;
  assert.ok(Array.isArray(toolCalls));
  assert.equal(messages.length, 4 + toolCalls.length);
  assert.equal(messages.at(-1)!.role, 'tool');
  return messages.slice(4).map((message, index) => {
    assert.ok(message.role === 'tool');
    const call = toolCalls[index]!;
    assert.equal(message.tool_call_id, call.id);
    return { id: message.tool_call_id, name: call.function.name, value: JSON.parse(message.content) };
  });
}
function script(rounds: WebsiteToolCall[][], check?: (messages: WebsiteToolMessage[], index: number) => void): NonNullable<Parameters<typeof runWebsiteAgent>[4]> {
  let index = 0, roots: WebsiteToolMessage[] | undefined;
  return async (_config, messages, tools, options) => {
    roots ??= structuredClone(messages.slice(0, 2));
    assert.deepEqual(messages.slice(0, 2), roots);
    if (index > 0) {
      executionState(messages);
      const assistant = messages[3];
      assert.ok(assistant?.role === 'assistant');
      assert.deepEqual(assistant.tool_calls, rounds[index - 1]);
      assert.equal(assistant.content, null);
      toolResults(messages);
    }
    check?.(messages, index);
    assert.deepEqual(tools, websiteAgentTools);
    assert.equal(options?.maxTokens, 16000);
    assert.equal(options?.timeoutMs, 75000);
    assert.ok(Buffer.byteLength(JSON.stringify(messages), 'utf8') <= 1024 * 1024);
    assert.ok(index < rounds.length, '不应额外调用模型');
    return response(rounds[index++]!);
  };
}
const collect = (events: WebsiteAgentObservation[]) => async (event: WebsiteAgentObservation) => { events.push(structuredClone(event)); };

beforeEach(t => {
  (t as TestContext).mock.method(globalThis, 'fetch', async () => assert.fail('工具环路测试不能调用真实网络'));
});

test('native 工具自主计划、无效草稿、真实诊断、修复、全部完成与确定性 checksum', async () => {
  const rounds = [
    [call('update_plan', plan()), call('read_context'), call('write_draft', badDraft), call('validate_draft')],
    [call('read_context'), call('write_draft', draft), call('validate_draft'), call('update_plan', plan('completed'))],
    [call('finish')],
  ];
  const events: WebsiteAgentObservation[] = [];
  const source = structuredClone(snapshot);
  const result = await runWebsiteAgent(config, '真实需求', source, collect(events), script(rounds, (messages, index) => {
    assert.ok(!JSON.stringify(messages).includes(config.website!.apiKey!));
    assert.ok(!JSON.stringify(messages).includes('不得显示的模型正文'));
    if (index === 1) {
      const results = toolResults(messages);
      assert.deepEqual(results.map(item => item.id), rounds[0]!.map(item => item.id));
      const invalid = results.at(-1)!.value;
      assert.equal(executionState(messages).current_draft, undefined);
      assert.deepEqual(JSON.parse(rounds[0]![2]!.function.arguments), badDraft);
      assert.deepEqual(executionState(messages).current_validation, { draft_revision: 1, valid: false });
      assert.equal(executionState(messages).current_validation_passed, false);
      assert.equal(executionState(messages).facts, undefined);
      assert.equal(executionState(messages).capabilities, undefined);
      assert.equal(executionState(messages).context_loaded, true);
      assert.equal(results.find(item => item.name === 'read_context')!.value.facts.restaurant.name, '真实餐厅');
      assert.equal(invalid.ok, false); assert.ok(invalid.diagnostics.length > 0 && invalid.diagnostics.length <= 20);
      for (const diagnostic of invalid.diagnostics) {
        assert.ok(['index.html', 'styles.css', 'assets', 'agent'].includes(diagnostic.file));
        assert.ok(Number.isInteger(diagnostic.line) && diagnostic.line >= 1);
        assert.ok(Number.isInteger(diagnostic.column) && diagnostic.column >= 1);
        assert.equal(typeof diagnostic.code, 'string');
      }
      source.restaurant.name = '中途篡改不生效';
    }
    if (index === 2) {
      const results = toolResults(messages);
      assert.deepEqual(results.map(item => item.id), rounds[1]!.map(item => item.id));
      assert.equal(executionState(messages).facts, undefined);
      assert.equal(executionState(messages).capabilities, undefined);
      assert.equal(executionState(messages).context_loaded, true);
      assert.equal(results.find(item => item.name === 'read_context')!.value.facts.restaurant.name, '真实餐厅');
      assert.equal(results[2]!.value.ok, true);
      assert.equal(executionState(messages).current_validation_passed, true);
    }
  }));
  assert.deepEqual(result.usage, { prompt_tokens: 3, completion_tokens: 6, total_tokens: 9 });
  assert.equal(result.progress.phase, 'ready'); assert.equal(result.progress.round, 2); assert.equal(result.progress.model_calls, 3);
  assert.deepEqual({ html: result.html, checksum: result.checksum }, renderWebsite(draft, snapshot));
  assert.equal(createHash('sha256').update(result.html).digest('hex'), result.checksum);
  assert.ok(result.html.includes('真实餐厅') && !result.html.includes('中途篡改'));
  const phases = events.map(event => event.progress.phase);
  for (const phase of ['planning', 'writing', 'checking', 'repairing', 'ready']) assert.ok(phases.includes(phase as typeof phases[number]));
  assert.deepEqual(events[0]!.progress.plan, []);
  assert.equal(events.find(event => event.event.action === 'update_plan')!.progress.round, 0);
  assert.equal(events.find(event => event.draft)!.progress.round, 1);
  assert.ok(events.filter(event => event.draft).every(event => event.event.action === 'write_draft'));
  assert.ok(events.every(event => !JSON.stringify(event.progress).includes('html_body')));
  assert.ok(!JSON.stringify(events).includes('不得显示的模型正文'));
  assert.deepEqual(events.filter(event => event.event.action === 'model_call_started').map(event => event.progress.total_tokens), [0, 3, 6]);
});

test('未知工具、非法 JSON 和额外参数只返回绑定 id 的 toolerror，下一轮可以修正', async () => {
  const malformed = call('update_plan'); malformed.function.arguments = '{非法';
  const attempts = [call('browser'), malformed, call('read_context', { apiKey: '禁止读取' }), call('write_draft', draft)];
  const events: WebsiteAgentObservation[] = [];
  const result = await runWebsiteAgent(config, '需求', snapshot, collect(events), script([
    attempts,
    [call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft'), call('finish')],
  ], (messages, index) => {
    if (index === 1) {
      const results = toolResults(messages);
      assert.deepEqual(results.map(item => item.id), attempts.map(item => item.id));
      assert.deepEqual(results.map(item => item.name), attempts.map(item => item.function.name));
      assert.deepEqual(results.map(item => item.value.error.code), ['AGENT_TOOL_UNKNOWN', 'TOOL_ARGUMENTS_INVALID', 'TOOL_ARGUMENTS_INVALID', 'AGENT_PLAN_REQUIRED']);
      assert.equal(executionState(messages).context_required, true);
      assert.equal(executionState(messages).facts, undefined);
      assert.equal(executionState(messages).capabilities, undefined);
      assert.equal(executionState(messages).current_draft, null);
    }
  }));
  assert.equal(result.progress.phase, 'ready');
  assert.equal(events.filter(event => event.event.status === 'error').length, 4);
});

test('草稿必须先真实校验且 plan 完成；check 后更新 plan 不使已校验草稿失效', async () => {
  const result = await runWebsiteAgent(config, '需求', snapshot, async () => {}, script([
    [call('update_plan', plan()), call('write_draft', draft), call('finish'), call('validate_draft')],
    [call('finish')],
    [call('update_plan', plan('completed')), call('finish')],
  ], (messages, index) => {
    if (index === 1) assert.equal(toolResults(messages)[2]!.value.error.code, 'AGENT_VALIDATION_REQUIRED');
    if (index === 2) {
      assert.equal(toolResults(messages)[0]!.value.error.code, 'AGENT_PLAN_INCOMPLETE');
      assert.equal(executionState(messages).current_validation_passed, true);
      assert.equal(executionState(messages).execution_state.plan[0].status, 'pending');
    }
  }));
  assert.equal(result.progress.phase, 'ready');
});

test('新的 draft revision 不能复用旧校验', async () => {
  const result = await runWebsiteAgent(config, '需求', snapshot, async () => {}, script([
    [call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft')],
    [call('write_draft', draft), call('finish'), call('validate_draft'), call('finish')],
  ]));
  assert.equal(result.progress.round, 2);
});

test('连续三轮没有工具调用则停止，保留真实用量', async () => {
  const events: WebsiteAgentObservation[] = [];
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => response([])), { code: 'AGENT_NO_PROGRESS' });
  assert.equal(events.at(-1)?.progress.model_calls, 3);
  assert.equal(events.at(-1)?.progress.total_tokens, 9);
});

test('相同诊断即使行号变化也会停止修复', async () => {
  const events: WebsiteAgentObservation[] = [];
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), script([
    [call('update_plan', plan())],
    ...Array.from({ length: 3 }, (_, i) => [call('write_draft', { ...badDraft, html_body: '<main>' + '<br>'.repeat(i) + '<script>x</script></main>' }), call('validate_draft')]),
  ])), { code: 'AGENT_NO_PROGRESS' });
  assert.equal(events.at(-1)?.progress.model_calls, 4);
  assert.ok(events.at(-1)?.progress.diagnostics.length);
});

test('两次相同错误后允许成功，修复前保留最近真实诊断且不自动发布', async () => {
  const events: WebsiteAgentObservation[] = [];
  const result = await runWebsiteAgent(config, '需求', snapshot, collect(events), script([
    [call('update_plan', plan()), call('write_draft', badDraft), call('validate_draft')],
    [call('write_draft', badDraft), call('validate_draft')],
    [call('write_draft', draft), call('validate_draft'), call('update_plan', plan('completed')), call('finish')],
  ]));
  assert.equal(events.filter(event => event.draft).length, 3);
  const latestInvalid = events.filter(event => event.event.action === 'validate_draft' && event.event.status === 'error').at(-1)!;
  const lastWrite = events.filter(event => event.draft).at(-1)!;
  assert.deepEqual(lastWrite.progress.diagnostics, latestInvalid.progress.diagnostics);
  assert.ok(latestInvalid.progress.diagnostics.length > 0);
  assert.equal(result.progress.round, 3);
  assert.equal(result.progress.phase, 'ready');
  assert.deepEqual(result.progress.diagnostics, []);
  assert.ok(events.every(event => !event.event.action.includes('publish')));
});

test('每响应最多4工具仍是协议限制，拒绝前已提交真实用量', async () => {
  let calls = 0; const events: WebsiteAgentObservation[] = [];
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => {
    calls++; return response(Array.from({ length: 5 }, () => call('read_context')));
  }), { code: 'AGENT_STEP_LIMIT' });
  assert.equal(calls, 1);
  assert.equal(events.filter(event => event.event.action === 'read_context').length, 0);
  assert.deepEqual(events.map(event => event.event.action), ['model_call_started', 'model_call_completed', 'agent_failed']);
  assert.equal(events.at(-1)!.progress.total_tokens, 3);
});

test('建站最多调用16次，达到上限不再发起请求', async () => {
  const events: WebsiteAgentObservation[] = [];
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => response([call('read_context')])),
    { code: 'AGENT_CALL_BUDGET_EXHAUSTED' });
  assert.equal(events.filter(e => e.event.action === 'model_call_started').length, 16);
  assert.equal(events.at(-1)?.progress.total_tokens, 48);
});

test('32959实际token与5calls之后仍可继续，输入字节预留不误拦且输出不缩水', async () => {
  const events: WebsiteAgentObservation[] = [];
  const rounds = [[call('read_context')], [call('update_plan', plan())], [call('write_draft', draft)],
    [call('validate_draft')], [call('update_plan', plan('completed'))], [call('finish')]];
  let calls = 0;
  const next = script(rounds, (messages, index) => {
    const bytes = Buffer.byteLength(JSON.stringify({ messages, tools: websiteAgentTools }), 'utf8');
    assert.ok(bytes > 65000 && bytes < 1024 * 1024);
    if (index === 5) assert.equal(executionState(messages).execution_state.total_tokens, 32959);
  });
  const totals = [6592, 6592, 6592, 6592, 6591, 7000];
  const result = await runWebsiteAgent(config, '中'.repeat(22000), snapshot, collect(events), async (...args) => {
    const exchange = await next(...args);
    const total = totals[calls++]!;
    return { ...exchange, usage: { prompt_tokens: total - 1000, completion_tokens: 1000, total_tokens: total } };
  });
  assert.equal(calls, 6);
  assert.equal(result.progress.phase, 'ready');
  assert.deepEqual(result.usage, { prompt_tokens: 33959, completion_tokens: 6000, total_tokens: 39959 });
  assert.equal(events.filter(event => event.event.action === 'model_call_completed')[4]!.progress.total_tokens, 32959);
});

test('高prompt用量超过请求字节及旧60k限制仍正常累计，不实施input reserve', async () => {
  const events: WebsiteAgentObservation[] = []; let calls = 0;
  const next = script([[call('read_context')],
    [call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft'), call('finish')]]);
  const result = await runWebsiteAgent(config, '需求', snapshot, collect(events), async (...args) => {
    const [, messages, tools, options] = args;
    assert.equal(options?.maxTokens, 16000);
    assert.ok(Buffer.byteLength(JSON.stringify({ messages, tools }), 'utf8') < 70000);
    calls++;
    return { ...await next(...args), usage: { prompt_tokens: 70000, completion_tokens: 16000, total_tokens: 86000 } };
  });
  assert.equal(calls, 2);
  assert.deepEqual(result.usage, { prompt_tokens: 140000, completion_tokens: 32000, total_tokens: 172000 });
  assert.equal(events.filter(event => event.event.action === 'model_call_completed')[0]!.progress.total_tokens, 86000);
  assert.equal(result.progress.phase, 'ready');
});

test('model_call_completed 在工具和validator前已持久化，后续异常不丢账单及诊断', async () => {
  const events: WebsiteAgentObservation[] = []; let calls = 0;
  const rounds = [[call('update_plan', plan()), call('write_draft', badDraft), call('validate_draft')],
    [call('write_draft', draft), call('validate_draft')]];
  const next = script(rounds);
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, async event => {
    const completed = events.find(item => item.event.action === 'model_call_completed' && item.progress.model_calls === event.progress.model_calls);
    if (['update_plan', 'write_draft', 'validate_draft'].includes(event.event.action)) assert.ok(completed, '计费事件必须先于工具观察持久化');
    if (event.event.action === 'write_draft' && event.progress.round === 2) throw new Error('模拟校验前崩溃，敏感正文');
    events.push(structuredClone(event));
  }, async (...args) => { calls++; return { ...await next(...args), usage: { prompt_tokens: 50000, completion_tokens: 10000, total_tokens: 60000 } }; }), { code: 'AI_PROVIDER_UNAVAILABLE' });
  assert.equal(calls, 2);
  const completed = events.filter(event => event.event.action === 'model_call_completed');
  assert.equal(completed.length, 2);
  assert.equal(completed[1]!.progress.total_tokens, 120000);
  assert.equal(events.at(-1)!.progress.total_tokens, 120000);
  assert.equal(events.at(-1)!.progress.prompt_tokens, 100000);
  assert.equal(events.at(-1)!.progress.completion_tokens, 20000);
  assert.equal(events.at(-1)!.progress.phase, 'failed');
  const invalid = events.find(event => event.event.action === 'validate_draft')!;
  assert.deepEqual(events.at(-1)!.progress.diagnostics, invalid.progress.diagnostics);
  assert.ok(!JSON.stringify(events).includes('敏感正文'));
});

test('缺失、不完整、非法或矛盾 usage 都终止，不以零或推测 token 代替真实用量', async () => {
  for (const usage of [undefined, null, {}, { prompt_tokens: 1, completion_tokens: 2 },
    { prompt_tokens: -1, completion_tokens: 2, total_tokens: 1 },
    { prompt_tokens: 1.5, completion_tokens: 2, total_tokens: 3.5 },
    { prompt_tokens: '1', completion_tokens: 2, total_tokens: 3 },
    { prompt_tokens: NaN, completion_tokens: 2, total_tokens: 3 },
    { prompt_tokens: 1, completion_tokens: Infinity, total_tokens: 3 },
    { prompt_tokens: Number.MAX_SAFE_INTEGER + 1, completion_tokens: 0, total_tokens: Number.MAX_SAFE_INTEGER + 1 },
    { prompt_tokens: 1, completion_tokens: 2, total_tokens: 2 },
    { prompt_tokens: 1, completion_tokens: 2, total_tokens: 4 }]) {
    let calls = 0; const events: WebsiteAgentObservation[] = [];
    await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => {
      calls++; return { ...response([call('read_context')]), usage } as WebsiteToolExchange;
    }), { code: 'AI_USAGE_UNAVAILABLE' });
    assert.equal(calls, 1); assert.equal(events.at(-1)!.progress.total_tokens, 0);
    assert.equal(events.at(-1)!.event.message, 'AI_USAGE_UNAVAILABLE');
    assert.equal(events.some(event => event.event.action === 'read_context'), false);
    assert.equal(events.some(event => event.event.action === 'model_call_completed'), false);
    const failed = events.find(event => event.event.action === 'model_call_failed')!.event.model_call!;
    assert.deepEqual({ ...failed, elapsed_ms: 0 }, { index: 1, prompt_tokens: null, completion_tokens: null, total_tokens: null,
      elapsed_ms: 0, status: 'failed', error_code: 'AI_USAGE_UNAVAILABLE' });
  }
});

test('墙钟超过8分钟仍成功，每次固定75000ms并实测逐次与累计elapsed', async t => {
  let now = 0, calls = 0;
  t.mock.method(Date, 'now', () => now);
  const events: WebsiteAgentObservation[] = [];
  const next = script([[call('read_context')],
    [call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft'), call('finish')]]);
  const result = await runWebsiteAgent(config, '需求', snapshot, async event => {
    events.push(structuredClone(event));
    if (event.event.action === 'model_call_started') now += 9 * 60 * 1000;
  }, async (...args) => {
    calls++; now += 1234;
    assert.equal(args[3]?.timeoutMs, 75000);
    return next(...args);
  });
  assert.equal(calls, 2);
  assert.equal(result.progress.phase, 'ready');
  assert.equal(result.progress.elapsed_ms, 2 * (9 * 60 * 1000 + 1234));
  const completed = events.filter(event => event.event.action === 'model_call_completed');
  assert.deepEqual(completed.map(event => event.event.model_call!.elapsed_ms), [541234, 541234]);
  assert.deepEqual(completed.map(event => event.progress.elapsed_ms), [541234, 1082468]);
});

test('Number安全累加超界报AI_USAGE_INVALID而非业务token预算，原累计值不被污染', async () => {
  for (const measured of [
    { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 0, total_tokens: Number.MAX_SAFE_INTEGER },
    { prompt_tokens: 0, completion_tokens: Number.MAX_SAFE_INTEGER, total_tokens: Number.MAX_SAFE_INTEGER },
    { prompt_tokens: Number.MAX_SAFE_INTEGER - 1, completion_tokens: 1, total_tokens: Number.MAX_SAFE_INTEGER },
  ]) {
    let calls = 0; const events: WebsiteAgentObservation[] = [];
    await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => {
      calls++; assert.ok(calls <= 2);
      return { ...response([call('read_context')]), usage: calls === 1 ? measured : { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    }), { code: 'AI_USAGE_INVALID' });
    assert.equal(calls, 2);
    assert.equal(events.at(-1)!.progress.total_tokens, Number.MAX_SAFE_INTEGER);
    assert.equal(events.at(-1)!.progress.prompt_tokens, measured.prompt_tokens);
    assert.equal(events.at(-1)!.progress.completion_tokens, measured.completion_tokens);
    assert.equal(events.filter(event => event.event.action === 'model_call_completed').length, 1);
    assert.equal(events.filter(event => event.event.action === 'read_context').length, 1);
    assert.equal(events.find(event => event.event.action === 'model_call_failed')!.event.model_call!.total_tokens, 2);
  }
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, async () => {}, async () => ({ ...response([]),
    usage: { prompt_tokens: Number.MAX_SAFE_INTEGER, completion_tokens: 1, total_tokens: Number.MAX_SAFE_INTEGER } })), { code: 'AI_USAGE_INVALID' });
});

test('消息 UTF8 上限1MiB，超限不发任何外部请求', async () => {
  let calls = 0;
  await assert.rejects(runWebsiteAgent(config, '中'.repeat(400000), snapshot, async () => {}, async () => {
    calls++; return response([]);
  }), { code: 'AGENT_STEP_LIMIT' });
  assert.equal(calls, 0);
});

test('HTTP402/401/429/timeout/Node异常终止而不盲重试，异常原文不进入观察', async () => {
  for (const [error, code] of [
    [Object.assign(new Error('敏感正文'), { status: 402 }), 'AI_BALANCE_INSUFFICIENT'],
    [Object.assign(new Error('敏感正文'), { status: 401 }), 'AI_AUTH_FAILED'],
    [Object.assign(new Error('敏感正文'), { status: 429 }), 'AI_RATE_LIMITED'],
    [new ApiError(503, 'AI_TIMEOUT'), 'AI_TIMEOUT'],
    [new ApiError(503, 'AI_USAGE_UNAVAILABLE'), 'AI_USAGE_UNAVAILABLE'],
    [new ApiError(503, 'AI_OUTPUT_TRUNCATED'), 'AI_OUTPUT_TRUNCATED'],
    [new Error('敏感正文'), 'AI_PROVIDER_UNAVAILABLE'],
  ] as const) {
    let calls = 0; const events: WebsiteAgentObservation[] = [];
    await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => { calls++; throw error; }), { code });
    assert.equal(calls, 1); assert.equal(events.at(-1)!.progress.phase, 'failed');
    assert.ok(!JSON.stringify(events).includes('敏感正文'));
  }
});

test('model_call_started 观察拒绝授权时不发送外部请求', async () => {
  let calls = 0;
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, async () => { throw new ApiError(503, 'WEBSITE_CONTEXT_REVOKED'); }, async () => {
    calls++; return response([]);
  }), { code: 'WEBSITE_CONTEXT_REVOKED' });
  assert.equal(calls, 0);
});

test('工具 schema 禁止未知属性，plan 严格枚举、长度、id 与用户字符串规范化', async () => {
  for (const tool of websiteAgentTools) assert.equal(tool.function.parameters.additionalProperties, false);
  const invalid = [
    { items: [{ id: 'layout', title: '任务', status: 'done' }] },
    { items: [{ id: '../file', title: '任务', status: 'pending' }] },
    { items: [{ id: 'layout', title: '长'.repeat(151), status: 'pending' }] },
    { items: Array.from({ length: 13 }, (_, index) => ({ id: `item${index}`, title: '任务', status: 'pending' })) },
  ];
  const events: WebsiteAgentObservation[] = [];
  const result = await runWebsiteAgent(config, '需求', snapshot, collect(events), script([
    invalid.map(item => call('update_plan', item)),
    [call('update_plan', { items: [{ id: 'layout', title: ' 布局\n\u202e真实校验 ', status: 'completed' }] }), call('write_draft', draft), call('validate_draft'), call('finish')],
  ]));
  assert.equal(events.filter(event => event.event.status === 'error').length, 4);
  assert.equal(result.progress.plan[0]!.title, '布局 真实校验');
});

test('read_context 只暴露真实公开事实和能力，不含内部菜单 warnings/review_note 或配置密钥', async () => {
  const withMenu: WebsiteSnapshot = { ...snapshot, menu: { revision: 2, data: {
    warnings: ['内部警告不得发送给模型'], categories: [{ name: '真实菜单', items: [{ name: '真实菜品',
      description: '人工确认介绍', price_text: '€ 12,50', review_note: '内部复核备注不得发送给模型' }] }],
  } } };
  const result = await runWebsiteAgent(config, '需求', withMenu, async () => {}, script([
    [call('read_context')],
    [call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft'), call('finish')],
  ], (messages, index) => {
    if (index === 1) {
      const state = executionState(messages);
      assert.equal(state.context_loaded, true);
      assert.equal(state.facts, undefined); assert.equal(state.capabilities, undefined);
      const context = toolResults(messages)[0]!.value;
      assert.deepEqual(state.last_observations, [{ tool_name: 'read_context', ok: true }]);
      assert.ok(context.capabilities && typeof context.capabilities.contract_version === 'string');
      assert.equal(context.facts.menu.revision, 2);
      assert.equal(context.facts.menu.data.categories[0].items[0].price_text, '€ 12,50');
      const encoded = JSON.stringify(context.facts);
      for (const forbidden of ['warnings', 'review_note', '内部警告', '内部复核备注']) assert.ok(!encoded.includes(forbidden));
      assert.ok(!JSON.stringify(context).includes(config.website!.apiKey!));
    }
  }));
  assert.ok(result.html.includes('真实菜品') && result.html.includes('€ 12,50'));
});

test('草稿 HTML/CSS 采用 UTF8 字节上限，summary 800字且额外字段拒绝', async () => {
  for (const invalid of [{ ...draft, html_body: '中'.repeat(35000) }, { ...draft, css: '中'.repeat(14000) },
    { ...draft, summary: '长'.repeat(801) }, { ...draft, apiKey: '禁止' }]) {
    const events: WebsiteAgentObservation[] = [];
    await runWebsiteAgent(config, '需求', snapshot, collect(events), script([
      [call('update_plan', plan('completed'))],
      [call('write_draft', invalid), call('write_draft', draft), call('validate_draft'), call('finish')],
    ]));
    assert.equal(events.filter(event => event.draft).length, 1);
    assert.equal(events.filter(event => event.event.status === 'error')[0]!.event.message, 'TOOL_ARGUMENTS_INVALID');
  }
});

test('仅保留最近完整 native pair，状态去重当前稿和事实，不积累旧代码与旧 pairs', async () => {
  const revisions = ['a', 'b', 'c'].map((marker, index) => ({ ...draft,
    html_body: `${index === 0 ? badDraft.html_body : draft.html_body}<!--draft-version-${marker}--><!--${'padding'.repeat(700)}-->`,
  }));
  const events: WebsiteAgentObservation[] = [];
  const result = await runWebsiteAgent(config, '根需求固定', snapshot, collect(events), script([
    [call('read_context'), call('update_plan', plan()), call('write_draft', revisions[0]), call('validate_draft')],
    [call('write_draft', revisions[1]), call('validate_draft')],
    [call('write_draft', revisions[2])],
    [call('validate_draft'), call('update_plan', plan('completed')), call('finish')],
  ], (messages, index) => {
    assert.equal(messages[1]!.content, JSON.stringify({ design_brief: '根需求固定' }));
    if (index === 0) return;
    const state = executionState(messages);
    assert.equal(state.current_draft, undefined);
    const assistant = messages[3];
    assert.ok(assistant?.role === 'assistant');
    assert.ok(Array.isArray(assistant.tool_calls));
    const write = assistant.tool_calls.find(item => item.function.name === 'write_draft')!;
    assert.deepEqual(JSON.parse(write.function.arguments), revisions[index - 1]);
    assert.equal(state.draft_revision, index);
    assert.equal(state.execution_state.plan[0].status, 'pending');
    assert.equal(state.context_loaded, true);
    if (index === 1) {
      assert.equal(state.facts, undefined); assert.equal(state.capabilities, undefined);
      assert.equal(toolResults(messages)[0]!.value.facts.restaurant.name, snapshot.restaurant.name);
    } else assert.equal(state.facts.restaurant.name, snapshot.restaurant.name);
    const encoded = JSON.stringify(messages);
    assert.equal(encoded.split(`draft-version-${['a', 'b', 'c'][index - 1]}`).length - 1, 1);
    for (const old of ['a', 'b', 'c'].slice(0, index - 1)) assert.ok(!encoded.includes(`draft-version-${old}`));
    assert.equal(state.last_observations.length, index === 1 ? 4 : index === 2 ? 2 : 1);
    if (index === 1) {
      assert.equal(state.current_validation_passed, false);
      assert.equal(state.last_observations[3].ok, false);
      assert.equal(state.last_observations[3].code, 'HTML_TAG_FORBIDDEN');
      assert.ok(toolResults(messages)[3]!.value.diagnostics.some((diagnostic: { file: string; line: number; code: string }) =>
        diagnostic.file === 'index.html' && diagnostic.line === 2 && diagnostic.code === 'HTML_TAG_FORBIDDEN'));
    }
    if (index === 2) assert.equal(state.current_validation_passed, true);
    if (index === 3) {
      assert.deepEqual(state.current_validation, { draft_revision: null, valid: null });
      assert.equal(state.current_validation_passed, false);
      assert.deepEqual(state.last_observations, [{ tool_name: 'write_draft', ok: true }]);
      assert.equal(toolResults(messages)[0]!.value.validation_required, true);
    }
  }));
  assert.equal(result.progress.phase, 'ready'); assert.equal(result.progress.round, 3);
  assert.equal(events.filter(event => event.event.action === 'model_call_started').length, 4);
});

test('逐轮 read→plan→write→validate→complete→finish 保留最新真实反馈且只读一次上下文', async () => {
  const rounds = [[call('read_context')], [call('update_plan', plan())], [call('write_draft', draft)],
    [call('validate_draft')], [call('update_plan', plan('completed'))], [call('finish')]];
  const events: WebsiteAgentObservation[] = [];
  const source = structuredClone(snapshot);
  const result = await runWebsiteAgent(config, '固定商家需求', source, collect(events), script(rounds, (messages, index) => {
    if (index === 0) return;
    const state = executionState(messages), feedback = toolResults(messages);
    assert.equal(feedback.length, 1); assert.equal(feedback[0]!.name, rounds[index - 1]![0]!.function.name);
    assert.equal(state.context_loaded, true);
    if (index === 1) {
      assert.equal(state.facts, undefined); assert.equal(state.capabilities, undefined);
      assert.deepEqual(state.execution_state.plan, []);
      assert.equal(feedback[0]!.value.facts.restaurant.name, '真实餐厅');
      source.restaurant.id = 'rst_other'; source.restaurant.name = '不可覆盖的身份';
    } else {
      assert.equal(state.facts.restaurant.id, 'rst_fixture');
      assert.equal(state.facts.restaurant.name, '真实餐厅');
      assert.ok(state.capabilities);
      assert.deepEqual(state.current_draft, index === 3 ? undefined : index > 3 ? draft : null);
    }
    if (index >= 4) assert.equal(state.current_validation_passed, true);
    const encoded = JSON.stringify(messages);
    assert.equal(Number(Boolean(state.capabilities)) + feedback.filter(item => item.value.capabilities).length, 1);
    assert.equal(encoded.split(draft.summary).length - 1, index >= 3 ? 1 : 0);
  }));
  assert.equal(result.progress.model_calls, 6); assert.equal(result.progress.phase, 'ready');
  assert.equal(events.filter(event => event.event.action === 'read_context').length, 1);
  assert.ok(result.html.includes('真实餐厅') && !result.html.includes('不可覆盖的身份'));
});

test('最近 read/write 请求被拒绝时，摘要仍保留此前真实 facts 和有效草稿，不把失败参数当当前稿', async () => {
  const result = await runWebsiteAgent(config, '需求', snapshot, async () => {}, script([
    [call('read_context'), call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft')],
    [call('read_context', { secret: '禁止' }), call('write_draft', { ...badDraft, unknown: true })],
    [call('finish')],
  ], (messages, index) => {
    if (index !== 2) return;
    const state = executionState(messages), results = toolResults(messages);
    assert.equal(state.context_loaded, true);
    assert.equal(state.facts.restaurant.name, snapshot.restaurant.name);
    assert.ok(state.capabilities); assert.deepEqual(state.current_draft, draft);
    assert.equal(state.current_validation_passed, true); assert.equal(state.draft_revision, 1);
    assert.ok(results.every(item => item.value.error.code === 'TOOL_ARGUMENTS_INVALID'));
    assert.ok(state.last_observations.every((item: { ok: boolean; code: string }) => !item.ok && item.code === 'TOOL_ARGUMENTS_INVALID'));
  }));
  assert.equal(result.progress.round, 1); assert.equal(result.progress.phase, 'ready');
});

test('原生轮次后普通正文丢弃旧 pair，保留实际状态和明确继续提示，不伪造调用', async () => {
  let calls = 0;
  const result = await runWebsiteAgent(config, '需求', snapshot, async () => {}, async (_config, messages) => {
    calls++;
    if (calls === 1) return response([call('read_context'), call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft')]);
    if (calls === 2) {
      assert.equal(toolResults(messages).length, 4);
      return response([]);
    }
    assert.equal(calls, 3); assert.equal(messages.length, 4);
    assert.ok(messages.every(message => message.role === 'system' || message.role === 'user'));
    const state = executionState(messages);
    assert.equal(state.context_loaded, true); assert.deepEqual(state.current_draft, draft);
    assert.equal(state.facts.restaurant.name, snapshot.restaurant.name); assert.ok(state.capabilities);
    assert.equal(state.current_validation_passed, true);
    assert.deepEqual(state.last_observations, [{ tool_name: 'model_response', ok: false, code: 'AGENT_TOOL_REQUIRED' }]);
    assert.equal(messages.at(-1)!.content, '必须选择提供的原生函数工具。普通正文或 JSON 不能完成任务。请继续工具调用。');
    return response([call('finish')]);
  });
  assert.equal(result.progress.phase, 'ready'); assert.equal(calls, 3);
});

test('超过旧60k字节的最近完整native pair不预扣token，保留原参数与反馈后可完成', async () => {
  const events: WebsiteAgentObservation[] = [];
  const largeDraft = { ...draft, html_body: `${draft.html_body}<!--${'p'.repeat(65000)}-->` };
  const first = [call('read_context'), call('update_plan', plan()), call('write_draft', largeDraft)];
  const result = await runWebsiteAgent(config, '需求', snapshot, collect(events), script([first,
    [call('validate_draft'), call('update_plan', plan('completed')), call('finish')]], (messages, index) => {
    if (index !== 1) return;
    assert.ok(Buffer.byteLength(JSON.stringify({ messages, tools: websiteAgentTools }), 'utf8') > 65000);
    assert.deepEqual(toolResults(messages).map(item => item.id), first.map(item => item.id));
    const assistant = messages[3];
    assert.ok(assistant?.role === 'assistant');
    assert.ok(Array.isArray(assistant.tool_calls));
    assert.equal(assistant.tool_calls[2]!.function.arguments, first[2]!.function.arguments);
    assert.equal(executionState(messages).current_draft, undefined);
  }));
  assert.equal(result.progress.model_calls, 2);
  assert.equal(result.progress.phase, 'ready');
  assert.equal(result.usage.total_tokens, 6);
  assert.equal(events.filter(event => event.draft).length, 1);
});

test('单条参数超过180KiB给有限反馈，下一轮不复制超大JSON、不伪造pair且能修正', async () => {
  const huge = call('write_draft', { ...draft, html_body: 'p'.repeat(2 * 1024 * 1024) });
  let calls = 0; const events: WebsiteAgentObservation[] = [];
  const result = await runWebsiteAgent(config, '需求', snapshot, collect(events), async (_config, messages) => {
    calls++; assert.ok(calls <= 3);
    if (calls === 1) return response([call('read_context'), call('update_plan', plan())]);
    if (calls === 2) return response([huge]);
    const state = executionState(messages);
    assert.equal(messages.length, 4);
    assert.ok(messages.every(message => message.role === 'system' || message.role === 'user'));
    assert.equal(state.context_loaded, true);
    assert.equal(state.facts.restaurant.name, snapshot.restaurant.name);
    assert.deepEqual(state.last_observations, [{ tool_name: 'write_draft', ok: false, code: 'TOOL_ARGUMENTS_INVALID' }]);
    assert.ok(Buffer.byteLength(JSON.stringify(messages), 'utf8') < 20000);
    return response([call('write_draft', draft), call('validate_draft'), call('update_plan', plan('completed')), call('finish')]);
  });
  assert.equal(calls, 3);
  assert.equal(result.progress.phase, 'ready');
  assert.equal(result.progress.round, 1);
  assert.equal(events.filter(event => event.event.action === 'write_draft' && event.event.status === 'error').length, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(events), 'utf8') < 20000);
});

test('取消信号在while及观察前后生效，不继续模型或工具，旧exchange fixture仍兼容', async () => {
  for (const stage of ['before', 'started', 'completed', 'read_context', 'feedback', 'provider', 'provider_result']) {
    const controller = new AbortController();
    const events: WebsiteAgentObservation[] = []; let calls = 0;
    if (stage === 'before') controller.abort();
    await assert.rejects(runWebsiteAgent(config, '需求', snapshot, async event => {
      events.push(structuredClone(event));
      const cancelAction = stage === 'feedback' ? 'model_response' : ['started', 'completed'].includes(stage) ? `model_call_${stage}` : stage;
      if (event.event.action === cancelAction) controller.abort();
    }, async (_config, _messages, _tools, options) => {
      calls++;
      assert.equal(options?.signal, controller.signal);
      assert.equal(options?.maxTokens, 16000);
      assert.equal(options?.timeoutMs, 75000);
      if (stage === 'provider') { controller.abort(); throw Object.assign(new Error('不得记录的取消原因'), { name: 'AbortError' }); }
      if (stage === 'provider_result') controller.abort();
      assert.equal(calls, 1, '取消后不能再调用模型');
      return response(stage === 'feedback' ? [] : [call('read_context'), call('update_plan', plan('completed')), call('write_draft', draft), call('validate_draft')]);
    }, controller.signal), { code: 'AGENT_CANCELLED' });
    assert.equal(calls, ['before', 'started'].includes(stage) ? 0 : 1);
    assert.equal(events.some(event => event.event.action === 'write_draft'), false);
    assert.equal(events.at(-1)!.event.action, 'agent_failed');
    assert.equal(events.at(-1)!.event.message, 'AGENT_CANCELLED');
    if (['completed', 'provider_result'].includes(stage)) assert.equal(events.at(-1)!.progress.total_tokens, 3);
    if (['started', 'completed', 'provider', 'provider_result'].includes(stage)) {
      const failed = events.find(event => event.event.action === 'model_call_failed')!.event.model_call!;
      assert.equal(failed.index, 1);
      assert.equal(failed.error_code, 'AGENT_CANCELLED');
      assert.equal(failed.total_tokens, ['completed', 'provider_result'].includes(stage) ? 3 : null);
    }
    assert.ok(!JSON.stringify(events).includes('不得记录的取消原因'));
  }
});

test('provider异常附有效usage则累计并emit failed，缺失或矛盾usage保持null不伪造0', async () => {
  for (const attached of [undefined, {}, { prompt_tokens: 5, completion_tokens: 6, total_tokens: 10 },
    { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 }]) {
    let calls = 0; const events: WebsiteAgentObservation[] = [];
    const valid = attached?.total_tokens === 11;
    await assert.rejects(runWebsiteAgent(config, '需求', snapshot, collect(events), async () => {
      calls++; assert.ok(calls <= 2);
      if (calls === 1) return response([call('read_context')], 10);
      throw Object.assign(new ApiError(503, 'AI_OUTPUT_TRUNCATED'), { usage: attached, reasoning_content: '敏感推理不得存储', payload: config.website!.apiKey });
    }), { code: 'AI_OUTPUT_TRUNCATED' });
    assert.equal(calls, 2);
    const failure = events.find(event => event.event.action === 'model_call_failed')!;
    assert.equal(failure.event.model_call!.index, 2);
    assert.equal(failure.event.model_call!.status, 'failed');
    assert.equal(failure.event.model_call!.error_code, 'AI_OUTPUT_TRUNCATED');
    assert.equal(failure.event.model_call!.prompt_tokens, valid ? 5 : null);
    assert.equal(failure.event.model_call!.completion_tokens, valid ? 6 : null);
    assert.equal(failure.event.model_call!.total_tokens, valid ? 11 : null);
    assert.equal(failure.progress.total_tokens, valid ? 21 : 10);
    assert.equal(events.at(-1)!.progress.total_tokens, valid ? 21 : 10);
    assert.equal(events.at(-1)!.progress.prompt_tokens, valid ? 13 : 8);
    assert.equal(events.at(-1)!.progress.completion_tokens, valid ? 8 : 2);
    assert.equal(events.filter(event => event.event.action === 'read_context').length, 1);
    assert.ok(!JSON.stringify(events).includes('敏感推理不得存储'));
    assert.ok(!JSON.stringify(events).includes(config.website!.apiKey!));
  }
});

test('观察回调在completed撤权时尝试failed且不执行工具，写入再次失败不遮蔽原错误', async () => {
  let calls = 0; const attempted: WebsiteAgentObservation[] = [];
  await assert.rejects(runWebsiteAgent(config, '需求', snapshot, async event => {
    attempted.push(structuredClone(event));
    if (event.event.action !== 'model_call_started') throw new ApiError(503, 'WEBSITE_CONTEXT_REVOKED');
  }, async () => { calls++; return response([call('read_context')], 100); }), { code: 'WEBSITE_CONTEXT_REVOKED' });
  assert.equal(calls, 1);
  assert.deepEqual(attempted.map(event => event.event.action), ['model_call_started', 'model_call_completed', 'model_call_failed', 'agent_failed']);
  assert.equal(attempted.at(-1)!.progress.total_tokens, 100);
  assert.equal(attempted[2]!.event.model_call!.total_tokens, 100);
  assert.equal(attempted[2]!.event.model_call!.error_code, 'WEBSITE_CONTEXT_REVOKED');
});

test('写死事实即使 HTML 合法也不能完成；工具反馈驱动引用修复且重复店名同步更新', async () => {
  const facts = structuredClone(snapshot);
  facts.restaurant.contact_phone = '+123456789';
  facts.menu = { revision: 1, data: { categories: [{ name: '主菜', items: [
    { name: '招牌炖饭', description: null, price_text: '¥18', review_note: null },
  ] }], warnings: [] } };
  const literal = { ...draft, html_body: '<main>\n<h1>真实餐厅</h1>\n<p>招牌炖饭 ¥18</p>\n<a href="tel:+123456789">致电</a>\n</main>' };
  const bound = { ...draft, html_body: draft.html_body + '<footer><restaurant-name></restaurant-name></footer>' };
  const events: WebsiteAgentObservation[] = [];
  const result = await runWebsiteAgent(config, '允许之后编辑表单', facts, collect(events), script([
    [call('update_plan', plan('completed')), call('write_draft', literal), call('validate_draft'), call('finish')],
    [call('write_draft', bound), call('validate_draft'), call('finish')],
  ], (messages, index) => {
    if (index !== 1) return;
    const results = toolResults(messages);
    assert.equal(results[2]!.value.ok, false);
    const diagnostics = results[2]!.value.diagnostics;
    assert.ok(diagnostics.every((d: { code: string }) => d.code === 'FACT_BINDING_REQUIRED'));
    assert.ok(diagnostics.some((d: { message: string; line: number }) => d.message.includes('restaurant-name') && d.line === 2));
    assert.ok(diagnostics.some((d: { message: string }) => d.message.includes('restaurant-menu')));
    assert.ok(diagnostics.some((d: { message: string }) => d.message.includes('restaurant-contact')));
    assert.equal(results[3]!.value.error.code, 'AGENT_VALIDATION_REQUIRED');
  }));
  assert.equal(result.progress.round, 2);
  const updated = structuredClone(facts);
  updated.restaurant.name = '新店名';
  updated.menu!.data.categories[0]!.items[0]!.price_text = '¥28';
  const html = renderWebsite(bound, updated).html;
  assert.doesNotMatch(html, /真实餐厅|¥18/);
  assert.equal((html.match(/新店名/g) ?? []).length >= 2, true);
  assert.match(html, /¥28/);
});

test('design skills 按需读取且压缩后保留；未知路径不能读取文件', async()=>{
  const rounds=[[call('read_context'),call('read_design_skill',{id:'../../.env'})],
    [call('read_design_skill',{id:'editorial'}),call('read_design_skill',{id:'multilingual'})],
    [call('update_plan',plan('completed')),call('write_draft',draft),call('validate_draft')],[call('finish')]];
  await runWebsiteAgent(config,'Editorial bilingual style',snapshot,async()=>{},script(rounds,(messages,index)=>{
    if(index===1){const feedback=toolResults(messages);assert.equal(feedback[1]!.value.error.code,'DESIGN_SKILL_UNKNOWN');assert.ok(feedback[0]!.value.design_skills.some((s:{id:string})=>s.id==='photo-cover'));}
    if(index>=2){const loaded=executionState(messages).loaded_design_skills;assert.deepEqual(loaded.map((s:any)=>s.id),['editorial','multilingual']);assert.ok(loaded[0].instructions.includes('asymmetric'));}
  }));
});

test('Memphis 英文口语不与国家码和通用分类冲突，真实菜名、分类标题、地址仍需绑定', async () => {
  const { websiteBindingDiagnostics } = await import('../src/website-bindings.js');
  const fixture = structuredClone(snapshot);
  fixture.restaurant.country_code = 'US';
  fixture.menu = { revision: 1, data: { categories: [{ name: 'Plates', items: [
    { name: 'Baked Half Chicken', price_text: null, description: null, review_note: null }
  ] }], warnings: [] } };
  const check = (html_body: string) => websiteBindingDiagnostics({ ...draft, html_body }, fixture);
  assert.deepEqual(check('<h2>Visit Us</h2><p>Call us for Southern plates.</p>'), []);
  for (const text of ['Plates','Memphis, US','Try Baked Half Chicken']) assert.ok(check('<h2>'+text+'</h2>').length);
});

test('编辑时保留每张已展示图片，遗漏任何一张都要求模型修复', async () => {
  const facts = structuredClone(snapshot);
  const ids = ['a','b'].map(c => 'ast_'+c.repeat(24));
  facts.assets = ids.map(id => ({id,kind:'restaurant_photo',mime_type:'image/jpeg',checksum:'0'.repeat(64),width_px:640,height_px:480}));
  const design = (count: number) => ({...draft,html_body:draft.html_body.replace('</main>',
    ids.slice(0,count).map(id=>`<restaurant-image data-asset-id="${id}"></restaurant-image>`).join('')+'</main>')});
  const result = await runWebsiteAgent(config,'调整标题',facts,async()=>{},script([
    [call('read_context'),call('update_plan',plan('completed')),call('write_draft',design(1)),call('validate_draft')],
    [call('write_draft',design(2)),call('validate_draft'),call('finish')],
  ],(messages,index)=>{
    if(index!==1) return;
    const diagnostic = toolResults(messages).at(-1)!.value.diagnostics[0];
    assert.equal(diagnostic.code,'REQUIRED_IMAGE_MISSING');
    assert.ok(diagnostic.message.includes(ids[1]));
  }), undefined, [], ids);
  assert.equal(result.progress.round,2);
});

test('明确要求满屏时普通配图不能通过校验，Agent 收到结构提示后修正', async () => {
  const id = 'ast_'+'d'.repeat(24);
  const facts = { ...snapshot, assets:[{id,kind:'restaurant_photo',mime_type:'image/jpeg',checksum:'0'.repeat(64),width_px:640,height_px:960}] };
  const design = (layout:string) => ({...draft,html_body:`<section><restaurant-image data-asset-id="${id}" ${layout}></restaurant-image><div><h1><restaurant-name></restaurant-name></h1></div></section>`+draft.html_body});
  const result = await runWebsiteAgent(config,'门店照片满屏',facts,async()=>{},script([
    [call('read_context'),call('update_plan',plan('completed')),call('write_draft',design('')),call('validate_draft')],
    [call('write_draft',{...design('data-layout="cover"'),css:'section{--cover-focus:38%}'}),call('validate_draft')],
    [call('write_draft',design('data-layout="cover"')),call('validate_draft'),call('finish')],
  ],(messages,index)=>{
    const state = index ? executionState(messages) : JSON.parse(messages[2]!.content as string);
    assert.deepEqual(state.photo_placement, {id,layout:'cover'});
    assert.deepEqual(state.loaded_design_skills, [readWebsiteSkill('photo-cover')]);
    if(!index) return;
    const diagnostic = toolResults(messages).at(-1)!.value.diagnostics[0];
    if(index===2) return assert.equal(diagnostic.code,'COVER_FOCUS_INCOMPLETE');
    assert.equal(diagnostic.code,'REQUIRED_IMAGE_MISSING');
    assert.match(diagnostic.message,/data-layout="cover"/);
  }), undefined, [], [id], {id,layout:'cover'});
  assert.match(result.html,/data-site-cover/);
});

test('普通配图不自动加载 photo-cover，模型仍可按需选取品牌风格', async () => {
  const id = 'ast_'+'p'.repeat(24);
  const facts = {...snapshot,assets:[{id,kind:'restaurant_photo',mime_type:'image/jpeg',checksum:'0'.repeat(64),width_px:640,height_px:960}]};
  const inline = {...draft,html_body:`<restaurant-image data-asset-id="${id}"></restaurant-image>`+draft.html_body};
  const result = await runWebsiteAgent(config,'Keep proportions',facts,async()=>{},script([
    [call('read_context'),call('read_design_skill',{id:'garden'})],
    [call('update_plan',plan('completed')),call('write_draft',inline),call('validate_draft'),call('finish')],
  ],(messages,index)=>{
    if(index===1) assert.deepEqual(executionState(messages).loaded_design_skills,[readWebsiteSkill('garden')]);
  }),undefined,[],[id],{id,layout:'inline'});
  assert.doesNotMatch(result.html,/data-site-cover/);
});
