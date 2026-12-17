import { ApiError, getCsrfToken, notifySessionExpired, refreshCsrf } from './api';
import type { ConversationAccepted, ConversationActionStatus, ConversationEventType, ConversationEventView, ConversationState, ConversationTurnInput, ConversationTurnStatus } from './conversation-types';

const ID = /^[A-Za-z0-9_-]{16,64}$/;
const SEQUENCE = /^(0|[1-9][0-9]{0,18})$/;
const turnStatuses: ConversationTurnStatus[] = ['queued', 'running', 'waiting_confirmation', 'succeeded', 'failed', 'cancelled'];
const actionStatuses: ConversationActionStatus[] = ['pending', 'succeeded', 'failed'];
const eventTypes: ConversationEventType[] = ['turn_started', 'tool_started', 'tool_succeeded', 'confirmation_required', 'turn_succeeded', 'turn_failed', 'turn_cancelled'];
const invalid = () => new ApiError(502, 'RESPONSE_INVALID');
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}
function text(value: unknown, max = 8000): string {
  if (typeof value !== 'string' || Array.from(value).length > max || value.includes('\0')) throw invalid();
  return value;
}
function identifier(value: unknown, prefix?: 'ctn' | 'cac' | 'ast'): string {
  const id = text(value, 64);
  if (!ID.test(id) || (prefix && !new RegExp(`^${prefix}_[A-Za-z0-9_-]{24}$`).test(id))) throw invalid();
  return id;
}
function integer(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) throw invalid(); return value;
}
function boolean(value: unknown): boolean { if (typeof value !== 'boolean') throw invalid(); return value; }
function nullableText(value: unknown, max = 8000): string | null { return value === null ? null : text(value, max); }
function date(value: unknown): string { const result = text(value, 100); if (!Number.isFinite(Date.parse(result))) throw invalid(); return result; }
function enumeration<T extends string>(value: unknown, values: readonly T[]): T {
  const match = values.find(item => item === value); if (!match) throw invalid(); return match;
}
function array(value: unknown, max: number): unknown[] { if (!Array.isArray(value) || value.length > max) throw invalid(); return value; }
function sequence(value: unknown): string {
  const result = text(value, 19); if (!SEQUENCE.test(result) || BigInt(result) > 9223372036854775807n) throw invalid(); return result;
}
function unique(values: string[]) { if (new Set(values).size !== values.length) throw invalid(); }
function json(value: unknown, depth = 0): unknown {
  if (depth > 16) throw invalid();
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') return text(value, 180000);
  if (Array.isArray(value)) return array(value, 1000).map(child => json(child, depth + 1));
  const source = object(value), entries = Object.entries(source);
  if (entries.length > 200) throw invalid();
  return Object.fromEntries(entries.map(([key, child]) => [text(key, 150), json(child, depth + 1)]));
}
export function readConversationState(value: unknown, restaurantId: string, after = '0'): ConversationState {
  const d = object(value);
  const turns = array(d.turns, 50).map(value => {
    const turn = object(value), assetIds = array(turn.asset_ids, 8).map(value => identifier(value, 'ast')); unique(assetIds);
    if (turn.restaurant_id !== restaurantId) throw invalid();
    const actions = array(turn.actions, 100).map(value => {
      const action = object(value);
      return { id: identifier(action.id, 'cac'), action_index: integer(action.action_index, 1), tool_name: text(action.tool_name, 100),
        arguments: json(action.arguments), status: enumeration(action.status, actionStatuses), result: json(action.result) };
    });
    unique(actions.map(action => action.id)); unique(actions.map(action => String(action.action_index)));
    return { id: identifier(turn.id, 'ctn'), restaurant_id: restaurantId, requesting_user_id: identifier(turn.requesting_user_id),
      message: text(turn.message, 8000), asset_ids: assetIds, image_consent: boolean(turn.image_consent), public_assets_confirmed: boolean(turn.public_assets_confirmed),
      status: enumeration(turn.status, turnStatuses), error_code: nullableText(turn.error_code, 150), reply: nullableText(turn.reply),
      created_at: date(turn.created_at), updated_at: date(turn.updated_at), actions };
  });
  unique(turns.map(turn => turn.id));
  let previous = BigInt(sequence(after));
  const events = array(d.events, 200).map(value => {
    const event = object(value), current = sequence(event.sequence);
    if (BigInt(current) <= previous) throw invalid(); previous = BigInt(current);
    return { sequence: current, type: enumeration(event.type, eventTypes), payload: json(event.payload), turn_id: identifier(event.turn_id, 'ctn') };
  });
  const next = d.next_cursor === null ? null : sequence(d.next_cursor);
  if (next !== (events.at(-1)?.sequence ?? null)) throw invalid();
  const usage = object(d.usage), calls = integer(usage.calls), known = integer(usage.known_calls), unknown = integer(usage.unknown_calls);
  if (known + unknown > calls || (known === 0 && usage.total_tokens !== null)) throw invalid();
  return { turns, events, next_cursor: next, model_configured: boolean(d.model_configured), usage: { calls, known_calls: known,
    unknown_calls: unknown, total_tokens: usage.total_tokens === null ? null : integer(usage.total_tokens) } };
}
function accepted(value: unknown, expectedTurnId?: string): ConversationAccepted {
  const d = object(value), turnId = identifier(d.turn_id, 'ctn');
  if (expectedTurnId && turnId !== expectedTurnId) throw invalid();
  return { turn_id: turnId, status: enumeration(d.status, turnStatuses) };
}
export function validateConversationInput(value: unknown): ConversationTurnInput {
  try {
    const d = object(value), keys = ['message', 'asset_ids', 'image_consent', 'public_assets_confirmed', 'expected_restaurant_revision', 'expected_menu_revision'];
    if (Object.keys(d).length !== keys.length || Object.keys(d).some(key => !keys.includes(key))) throw invalid();
    const message = text(d.message, 8000), assetIds = array(d.asset_ids, 8).map(value => identifier(value, 'ast')); unique(assetIds);
    if (!message.trim() || Number(d.expected_restaurant_revision) > 2147483646 || Number(d.expected_menu_revision) > 2147483646) throw invalid();
    return { message, asset_ids: assetIds, image_consent: boolean(d.image_consent), public_assets_confirmed: boolean(d.public_assets_confirmed),
      expected_restaurant_revision: integer(d.expected_restaurant_revision, 1), expected_menu_revision: integer(d.expected_menu_revision) };
  } catch { throw new ApiError(422, 'REQUEST_INVALID'); }
}
function path(rid: string, tid?: string) {
  if (!ID.test(rid) || (tid !== undefined && !/^ctn_[A-Za-z0-9_-]{24}$/.test(tid))) throw new ApiError(400, 'REQUEST_INVALID');
  return `/api/v1/restaurants/${rid}/conversation${tid ? `/turns/${tid}` : ''}`;
}
async function request<T>(url: string, read: (value: unknown) => T, status: number, options: { body?: unknown; key?: string; signal?: AbortSignal } = {}): Promise<T> {
  const controller = new AbortController(), abort = () => controller.abort();
  options.signal?.addEventListener('abort', abort, { once: true }); if (options.signal?.aborted) abort();
  const timer = window.setTimeout(abort, 20000);
  try {
    const headers = new Headers({ Accept: 'application/json' });
    if (options.body !== undefined) {
      await refreshCsrf(); headers.set('X-CSRF-Token', getCsrfToken()); headers.set('Content-Type', 'application/json');
    }
    if (options.key) { if (!/^[A-Za-z0-9_.:-]{16,128}$/.test(options.key)) throw new ApiError(400, 'REQUEST_INVALID'); headers.set('Idempotency-Key', options.key); }
    if (controller.signal.aborted) throw new DOMException('请求已取消', 'AbortError');
    const response = await fetch(url, { method: options.body === undefined ? 'GET' : 'POST', headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body), credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin', signal: controller.signal });
    const value: unknown = response.status === 204 ? undefined : await response.json().catch(() => undefined);
    if (!response.ok) {
      if (response.status === 401) notifySessionExpired();
      const d = value && typeof value === 'object' && !Array.isArray(value) ? object(value) : {};
      throw new ApiError(response.status, typeof d.code === 'string' && /^[A-Z0-9_]{1,150}$/.test(d.code) ? d.code : 'REQUEST_FAILED');
    }
    if (response.status !== status) throw invalid();
    const result = read(value); if (controller.signal.aborted) throw new DOMException('请求已取消', 'AbortError'); return result;
  } catch (error) {
    if (options.signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, controller.signal.aborted ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR');
  } finally { window.clearTimeout(timer); options.signal?.removeEventListener('abort', abort); }
}
export interface ConversationStreamUpdate {
  turn_id: string;
  status: ConversationTurnStatus;
  preview: string | null;
  reply: string | null;
}
function streamUpdate(value: unknown, turnId: string, terminal: boolean): ConversationStreamUpdate {
  const d = object(value), keys = ['turn_id', 'status', 'preview', 'reply'];
  if (Object.keys(d).length !== keys.length || Object.keys(d).some(key => !keys.includes(key)) || d.turn_id !== turnId) throw invalid();
  const status = enumeration(d.status, turnStatuses), preview = nullableText(d.preview), reply = nullableText(d.reply);
  if ((status !== 'running' && preview !== null) || (terminal && isConversationActive(status))) throw invalid();
  return { turn_id: turnId, status, preview, reply };
}
async function stream(rid: string, tid: string, onUpdate: (update: ConversationStreamUpdate) => void, signal?: AbortSignal): Promise<void> {
  const url = `${path(rid, tid)}/stream`;
  if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const abort = () => { void reader?.cancel().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const response = await fetch(url, { method: 'GET', headers: new Headers({ Accept: 'text/event-stream' }),
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin', signal });
    if (!response.ok) {
      if (response.status === 401) notifySessionExpired();
      const value: unknown = await response.json().catch(() => undefined), d = value && typeof value === 'object' && !Array.isArray(value) ? object(value) : {};
      throw new ApiError(response.status, typeof d.code === 'string' && /^[A-Z0-9_]{1,150}$/.test(d.code) ? d.code : 'REQUEST_FAILED');
    }
    if (response.body) reader = response.body.getReader();
    if (response.status !== 200 || response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'text/event-stream' || !reader) throw invalid();
    if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const limit = 128000;
    let buffer = '', event = '', data: string[] = [], size = 0;
    function dispatch() {
      if (!data.length) { event = ''; return false; }
      let value: unknown;
      try { value = JSON.parse(data.join('\n')); } catch { throw invalid(); }
      if (event === 'error') {
        const d = object(value);
        if (Object.keys(d).length !== 1 || typeof d.code !== 'string' || !/^[A-Z0-9_]{1,150}$/.test(d.code)) throw invalid();
        throw new ApiError(502, d.code);
      }
      if (event !== 'reply' && event !== 'terminal') throw invalid();
      const update = streamUpdate(value, tid, event === 'terminal');
      onUpdate(update);
      if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
      const terminal = event === 'terminal';
      event = ''; data = []; size = 0;
      return terminal;
    }
    while (true) {
      const chunk = await reader.read();
      if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
      try { buffer += decoder.decode(chunk.value, { stream: !chunk.done }); } catch { throw invalid(); }
      let position: number;
      while ((position = buffer.search(/[\r\n]/)) !== -1) {
        if (!chunk.done && buffer[position] === '\r' && position === buffer.length - 1) break;
        const line = buffer.slice(0, position);
        buffer = buffer.slice(position + (buffer[position] === '\r' && buffer[position + 1] === '\n' ? 2 : 1));
        if (line.length > limit) throw invalid();
        if (!line) { if (dispatch()) return; continue; }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':'), field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') { size += value.length + 1; if (size > limit) throw invalid(); data.push(value); }
      }
      if (buffer.length > limit) throw invalid();
      if (chunk.done) return;
    }
  } catch (error) {
    if (signal?.aborted) throw new DOMException('请求已取消', 'AbortError');
    if (error instanceof ApiError) throw error;
    throw new ApiError(0, 'NETWORK_ERROR');
  } finally {
    signal?.removeEventListener('abort', abort);
    if (reader) { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
  }
}
export const conversationClient = {
  stream,
  get: (rid: string, after = '0', signal?: AbortSignal) => { sequence(after); return request(`${path(rid)}?after=${after}`, value => readConversationState(value, rid, after), 200, { signal }); },
  turn: (rid: string, body: ConversationTurnInput, key: string, signal?: AbortSignal) => request(`${path(rid)}/turns`, value => accepted(value), 202, { body: validateConversationInput(body), key, signal }),
  confirm: (rid: string, tid: string, body: { action_id: string }, signal?: AbortSignal) => {
    if (Object.keys(body).length !== 1 || !/^cac_[A-Za-z0-9_-]{24}$/.test(body.action_id)) throw new ApiError(422, 'REQUEST_INVALID');
    return request(`${path(rid, tid)}/confirm`, value => accepted(value, tid), 202, { body: { action_id: body.action_id }, signal });
  },
  cancel: (rid: string, tid: string, signal?: AbortSignal) => request(`${path(rid, tid)}/cancel`, () => undefined, 204, { body: {}, signal }),
};
export function isConversationActive(status: ConversationTurnStatus) { return status === 'queued' || status === 'running'; }
export function conversationWriteUncertain(error: unknown) { return !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || /^IDEMPOTENCY/.test(error.code); }
export function eventBlocks(event: ConversationEventView): string[] {
  if (event.type !== 'tool_succeeded' || !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) return [];
  const blocks = object(event.payload).changed_blocks;
  return Array.isArray(blocks) ? blocks.filter((block): block is string => typeof block === 'string' && ['restaurant', 'hours', 'menu', 'assets', 'website'].includes(block)) : [];
}
