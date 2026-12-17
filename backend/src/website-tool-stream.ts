import type { WebsiteToolCall } from './website-agent-types.js';
import type { AiTokenUsage } from './ai-usage-types.js';
import { ApiError } from './errors.js';

const responseLimit = 512 * 1024;
const argumentLimit = 180 * 1024;
const previewInterval = 100;
const forbiddenMarkers = ['data:image', 'base64'];

function invalid(code = 'AI_RESPONSE_INVALID'): never { throw new ApiError(503, code); }
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}
function keys(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) invalid();
}
function whitespace(char: string): boolean { return char === ' ' || char === '\t' || char === '\r' || char === '\n'; }

// 只识别 {"reply":"…"} 的词法状态；从不搜索或解码其他字段的值。
class ReplyDecoder {
  private state: 'object' | 'key' | 'keyString' | 'colon' | 'value' | 'replyString' | 'close' | 'end' = 'object';
  private escape: 'none' | 'slash' | 'unicode' = 'none';
  private digits = '';
  private high = '';
  private key = '';
  private characters = 0;
  text = '';

  private scalar(char: string): void {
    if (this.state === 'keyString') {
      this.key += char;
      if (!'reply'.startsWith(this.key)) invalid();
      return;
    }
    this.characters += 1;
    if (char === '\0' || this.characters > 8000) invalid();
    this.text += char;
    const tail = this.text.slice(-12).toLowerCase();
    if (forbiddenMarkers.some(marker => tail.includes(marker))) invalid();
  }
  private unit(char: string): void {
    const code = char.charCodeAt(0);
    if (this.high) {
      if (code < 0xdc00 || code > 0xdfff) invalid();
      const pair = this.high + char; this.high = ''; this.scalar(pair);
    } else if (code >= 0xd800 && code <= 0xdbff) {
      this.high = char;
    } else {
      if (code >= 0xdc00 && code <= 0xdfff) invalid();
      this.scalar(char);
    }
  }
  feed(fragment: string): void {
    for (let index = 0; index < fragment.length; index++) {
      const char = fragment[index]!;
      if (this.state === 'keyString' || this.state === 'replyString') {
        if (this.escape === 'unicode') {
          if (!'0123456789abcdefABCDEF'.includes(char)) invalid();
          this.digits += char;
          if (this.digits.length === 4) {
            this.unit(String.fromCharCode(Number.parseInt(this.digits, 16)));
            this.digits = ''; this.escape = 'none';
          }
        } else if (this.escape === 'slash') {
          if (char === 'u') { this.escape = 'unicode'; continue; }
          const escapes: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
          if (!Object.hasOwn(escapes, char)) invalid();
          this.unit(escapes[char]!); this.escape = 'none';
        } else if (char === '\\') {
          this.escape = 'slash';
        } else if (char === '"') {
          if (this.high) invalid();
          if (this.state === 'keyString') {
            if (this.key !== 'reply') invalid();
            this.state = 'colon';
          } else this.state = 'close';
        } else {
          if (char.charCodeAt(0) < 0x20) invalid();
          this.unit(char);
        }
        continue;
      }
      if (whitespace(char)) continue;
      if (this.state === 'object' && char === '{') this.state = 'key';
      else if (this.state === 'key' && char === '"') this.state = 'keyString';
      else if (this.state === 'colon' && char === ':') this.state = 'value';
      else if (this.state === 'value' && char === '"') this.state = 'replyString';
      else if (this.state === 'close' && char === '}') this.state = 'end';
      else invalid();
    }
  }
  preview(): string {
    // 保留可能形成禁止标记的尾部，避免分片把标记的一部分写入预览。
    const lower = this.text.toLowerCase();
    let held = 0;
    for (const marker of forbiddenMarkers) {
      for (let length = 1; length < marker.length; length++) {
        if (lower.endsWith(marker.slice(0, length))) held = Math.max(held, length);
      }
    }
    return held ? this.text.slice(0, -held) : this.text;
  }
  complete(): string {
    if (this.state !== 'end' || this.high || this.escape !== 'none') invalid();
    return this.text;
  }
}

type PendingCall = WebsiteToolCall & { argumentBytes: number; typeSeen: boolean; decoder?: ReplyDecoder };

export async function readWebsiteToolStream(
  response: Response,
  parseUsage: (value: unknown) => AiTokenUsage | null,
  onPreview?: (text: string | null) => Promise<void>,
): Promise<{ calls: WebsiteToolCall[]; usage: AiTokenUsage }> {
  let usage: AiTokenUsage | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let emitted: string | null = null, pending: string | null = null;
  let lastWrite = performance.now();
  let finished = false, done = false, previewDisabled = false;
  let finishReason: string | undefined;
  const calls = new Map<number, PendingCall>();
  let callbackError: ApiError | undefined;

  async function notify(text: string | null): Promise<void> {
    try { await onPreview?.(text); }
    catch (error) {
      // 父调用方的租约或取消错误保留安全代码，流中的供应商错误不走此路径。
      callbackError = error instanceof ApiError ? new ApiError(error.status, error.code) : new ApiError(503, 'AI_RESPONSE_INVALID');
      throw callbackError;
    }
  }
  async function writePreview(text: string): Promise<void> {
    if (!onPreview || text === emitted) { pending = null; return; }
    emitted = text; pending = null;
    await notify(text);
    lastWrite = performance.now();
  }
  async function resetPreview(): Promise<void> {
    pending = null;
    if (onPreview && emitted !== null) {
      emitted = null;
      await notify(null);
    }
  }
  async function updatePreview(): Promise<void> {
    const call = calls.get(0);
    if (previewDisabled || calls.size !== 1 || call?.function.name !== 'finish' || !call.typeSeen || !call.decoder) {
      await resetPreview(); return;
    }
    const text = call.decoder.preview();
    if (!text || text === emitted) return;
    if (emitted !== null && !text.startsWith(emitted)) invalid();
    pending = text;
    if (Array.from(text).length - Array.from(emitted ?? '').length >= 32 || performance.now() - lastWrite >= previewInterval) {
      await writePreview(text);
    }
  }
  function append(call: PendingCall, target: 'id' | 'name' | 'arguments', fragment: unknown): void {
    if (typeof fragment !== 'string') invalid();
    if (target === 'id') {
      call.id += fragment;
      if (!/^[A-Za-z0-9_-]{0,128}$/.test(call.id)) invalid();
    } else if (target === 'name') {
      call.function.name += fragment;
      if (!/^[A-Za-z0-9_-]{0,80}$/.test(call.function.name)) invalid();
    } else {
      const previous = call.function.arguments;
      // JSON delta 可在代理项之间切开，拼接后 UTF-8 字节数需要扣除替代字符的差额。
      const paired = previous.length > 0 && fragment.length > 0 &&
        previous.charCodeAt(previous.length - 1) >= 0xd800 && previous.charCodeAt(previous.length - 1) <= 0xdbff &&
        fragment.charCodeAt(0) >= 0xdc00 && fragment.charCodeAt(0) <= 0xdfff;
      call.argumentBytes += Buffer.byteLength(fragment) - (paired ? 2 : 0);
      if (call.argumentBytes > argumentLimit) invalid();
      call.function.arguments += fragment;
      call.decoder?.feed(fragment);
    }
  }
  function toolDelta(value: unknown): void {
    const delta = object(value);
    keys(delta, ['index', 'id', 'type', 'function']);
    if (!Number.isInteger(delta.index) || (delta.index as number) < 0 || (delta.index as number) > 3) invalid();
    const index = delta.index as number;
    let call = calls.get(index);
    if (!call) {
      call = { id: '', type: 'function', function: { name: '', arguments: '' }, argumentBytes: 0, typeSeen: false };
      calls.set(index, call);
    }
    if (Object.hasOwn(delta, 'type')) {
      if (delta.type !== 'function') invalid();
      call.typeSeen = true;
    }
    if (Object.hasOwn(delta, 'id')) append(call, 'id', delta.id);
    if (Object.hasOwn(delta, 'function')) {
      const fn = object(delta.function);
      keys(fn, ['name', 'arguments']);
      if (Object.hasOwn(fn, 'name')) append(call, 'name', fn.name);
      if (call.function.name !== 'finish') call.decoder = undefined;
      if (Object.hasOwn(fn, 'arguments')) append(call, 'arguments', fn.arguments);
      if (index === 0 && call.function.name === 'finish' && !call.decoder && !previewDisabled) {
        call.decoder = new ReplyDecoder(); call.decoder.feed(call.function.arguments);
      }
    }
  }
  async function event(data: string): Promise<void> {
    if (data === '[DONE]') {
      if (!finished) invalid();
      done = true; return;
    }
    const value = object(JSON.parse(data));
    if (Object.hasOwn(value, 'usage')) {
      const measured = parseUsage(value.usage);
      if (measured) usage = { prompt_tokens: measured.prompt_tokens, completion_tokens: measured.completion_tokens, total_tokens: measured.total_tokens };
    }
    if (Object.hasOwn(value, 'error') || !Array.isArray(value.choices) || value.choices.length > 1) invalid();
    if (value.choices.length === 0) return;
    const choice = object(value.choices[0]);
    keys(choice, ['index', 'delta', 'finish_reason', 'logprobs']);
    if (choice.index !== 0) invalid();
    const delta = object(choice.delta);
    keys(delta, ['role', 'content', 'reasoning_content', 'reasoning', 'reasoning_details', 'thinking', 'think', 'tool_calls']);
    if (Object.hasOwn(delta, 'role') && delta.role !== 'assistant' && delta.role !== null) invalid();
    // DeepSeek may carry usage on a final empty-delta choice rather than an OpenAI
    // usage-only chunk. Accept that tail, never accept additional content after finish.
    if (finished) {
      if (!usage || choice.finish_reason !== finishReason ||
          Object.values(delta).some(value => value !== null && value !== '' && !(Array.isArray(value) && value.length === 0))) invalid();
      return;
    }
    if (Object.hasOwn(delta, 'tool_calls')) {
      if (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > 4) invalid();
      // 先检查整个事件的索引，混合工具不能在同一帧中短暂发出 finish 预览。
      if (delta.tool_calls.some(raw => object(raw).index !== 0)) {
        previewDisabled = true; await resetPreview();
      }
      for (const tool of delta.tool_calls) toolDelta(tool);
    }
    if (choice.finish_reason !== undefined && choice.finish_reason !== null) {
      if (choice.finish_reason === 'length') invalid('AI_OUTPUT_TRUNCATED');
      if (choice.finish_reason !== 'stop' && choice.finish_reason !== 'tool_calls') invalid();
      finished = true; finishReason = String(choice.finish_reason);
    }
    await updatePreview();
  }

  try {
    if (!response.body) invalid();
    reader = response.body.getReader();
    if (!response.ok) invalid();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let bytes = 0, line = '', afterCR = false;
    let data: string[] = [];
    async function endLine(): Promise<void> {
      const current = line; line = '';
      if (!current) {
        if (data.length) { const frame = data.join('\n'); data = []; await event(frame); }
      } else if (!current.startsWith(':')) {
        const colon = current.indexOf(':');
        const field = colon < 0 ? current : current.slice(0, colon);
        if (field === 'data') {
          let value = colon < 0 ? '' : current.slice(colon + 1);
          if (value.startsWith(' ')) value = value.slice(1);
          data.push(value);
        }
      }
    }
    async function consume(text: string): Promise<void> {
      let start = 0;
      for (let index = 0; index < text.length; index++) {
        const char = text[index]!;
        if (afterCR) {
          afterCR = false;
          if (char === '\n') { start = index + 1; continue; }
        }
        if (char === '\r' || char === '\n') {
          line += text.slice(start, index); start = index + 1;
          afterCR = char === '\r'; await endLine();
          if (done) return;
        }
      }
      line += text.slice(start);
    }
    let nextRead = reader.read();
    while (!done) {
      // 等待真实网络数据时也刷新已收到的短前缀；不制造字符或后台并发 DB 写入。
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = pending !== null && onPreview ? await Promise.race([
        nextRead,
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), Math.max(0, previewInterval - (performance.now() - lastWrite))); }),
      ]).finally(() => { if (timer !== undefined) clearTimeout(timer); }) : await nextRead;
      if (next === null) { if (pending !== null) await writePreview(pending); continue; }
      if (next.done) { await consume(decoder.decode()); break; }
      bytes += next.value.byteLength;
      if (bytes > responseLimit) invalid();
      await consume(decoder.decode(next.value, { stream: true }));
      if (!done) nextRead = reader.read();
    }
    if (!done || !finished) invalid();
    const result: WebsiteToolCall[] = [];
    const ids = new Set<string>();
    for (let index = 0; index < calls.size; index++) {
      const call = calls.get(index);
      if (!call || !call.typeSeen || !/^[A-Za-z0-9_-]{1,128}$/.test(call.id) || !call.function.name || ids.has(call.id)) invalid();
      ids.add(call.id);
      JSON.parse(call.function.arguments);
      if (call.function.name === 'finish') {
        const reply = call.decoder ?? new ReplyDecoder();
        if (!call.decoder) reply.feed(call.function.arguments);
        const full = reply.complete();
        if (index === 0 && !previewDisabled) {
          if (emitted !== null && !full.startsWith(emitted)) invalid();
          pending = full;
        }
      }
      result.push({ id: call.id, type: 'function', function: { ...call.function } });
    }
    if (!usage) invalid('AI_USAGE_UNAVAILABLE');
    if (pending !== null) await writePreview(pending);
    return { calls: result, usage };
  } catch (error) {
    const code = error instanceof ApiError && ['AI_RESPONSE_INVALID', 'AI_OUTPUT_TRUNCATED', 'AI_USAGE_UNAVAILABLE'].includes(error.code) ? error.code : 'AI_RESPONSE_INVALID';
    const failure = error === callbackError && callbackError ? callbackError : new ApiError(503, code);
    try { await resetPreview(); } catch { /* 重置写入失败不替换安全的解析错误或已测用量。 */ }
    throw Object.assign(failure, usage ? { usage } : {});
  } finally {
    if (reader) {
      try { await reader.cancel(); } catch { /* 不转发供应商流错误。 */ }
      reader.releaseLock();
    }
  }
}
