import { createHash } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import { id, transaction } from './db.js';
import { ApiError, invalid } from './errors.js';
import { lockAuthenticated, requireSession, requireWrite, type Session } from './security.js';
import { requireWebsiteAI, requireWebsiteRestaurant } from './website-access.js';
import { readRestaurantContent } from './restaurant-content.js';
import { readMenuDraft } from './menu-access.js';
import { readConversationUsage, requireGlobalAiTaskQuota } from './ai-usage.js';
import { confirmConversationAction, conversationEvent, readConversationWorkspace, stableConversationValue } from './conversation-tools.js';
import type { ConversationActionRecord, ConversationEventRecord, ConversationState, ConversationTurnRecord,
  ConversationTurnView } from './conversation-types.js';

const base = '/api/v1/restaurants/:restaurantId/conversation';
const contractPath = new URL('../contracts/conversation.openapi.json', import.meta.url);
const contract = JSON.parse(readFileSync(existsSync(contractPath) ? contractPath : new URL('../../contracts/conversation.openapi.json', import.meta.url), 'utf8'));
const ajv = new Ajv2020({ strict: true, allErrors: true, removeAdditional: false, coerceTypes: false, useDefaults: false });
ajv.addKeyword({ keyword: 'components', valid: true });
ajv.addSchema({ $id: 'conversation', components: contract.components });
const validators = new Map(['ConversationTurnInput', 'ConversationConfirmInput', 'ConversationCancelInput'].map(name =>
  [name, ajv.compile({ $ref: `conversation#/components/schemas/${name}` })]));
function body(request: FastifyRequest, name: string): Record<string, unknown> {
  const validate = validators.get(name)!;
  if (!validate(request.body)) invalid('body', 'UNKNOWN_OR_INVALID_FIELDS');
  const value = request.body as Record<string, unknown>;
  if (typeof value.message === 'string' && value.message.includes('\0')) invalid('message');
  return value;
}
function privateHeaders(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer');
}
function params(request: FastifyRequest, read = false): { rid: string; tid?: string; after: string } {
  const { restaurantId: rid, turnId: tid } = request.params as { restaurantId: string; turnId?: string };
  if (typeof rid !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(rid) ||
      tid !== undefined && !/^ctn_[A-Za-z0-9_-]{24}$/.test(tid)) throw new ApiError(400);
  const query = new URLSearchParams(request.url.split('?')[1] ?? '');
  for (const key of query.keys()) if (!read || key !== 'after' || query.getAll(key).length !== 1) throw new ApiError(400);
  if (Object.keys(request.query as object).some(key => !read || key !== 'after')) throw new ApiError(400);
  const after = query.get('after') ?? '0';
  if (!/^(0|[1-9][0-9]{0,18})$/.test(after) || BigInt(after) > 9223372036854775807n) throw new ApiError(400);
  return { rid, tid, after };
}
async function locked<T>(pool: Pool, config: Config, session: Session, rid: string,
  run: (db: PoolClient) => Promise<T>): Promise<T> {
  return transaction(pool, async db => {
    await lockAuthenticated(db, config, session);
    const restaurant = (await db.query('SELECT id FROM restaurants WHERE id=$1 FOR UPDATE', [rid])).rows[0];
    const member = (await db.query(`SELECT id FROM restaurant_members WHERE restaurant_id=$1 AND user_id=$2
      AND role='owner' AND status='active' FOR UPDATE`, [rid, session.user.id])).rows[0];
    if (!restaurant || !member) throw new ApiError(404);
    // 用户、会话、餐厅、成员锁等待结束后再次校验期限。
    const clock = (await db.query<{ valid: boolean }>(`SELECT expires_at>clock_timestamp() AS valid FROM auth_sessions
      WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`, [session.sessionId, session.user.id])).rows[0];
    if (!clock?.valid) throw new ApiError(401);
    return run(db);
  });
}
function turnView(turn: ConversationTurnRecord, actions: ConversationActionRecord[]): ConversationTurnView {
  return { id: turn.id, restaurant_id: turn.restaurant_id, requesting_user_id: turn.requesting_user_id,
    message: turn.message, asset_ids: turn.asset_ids, image_consent: turn.image_consent,
    public_assets_confirmed: turn.public_assets_confirmed, status: turn.status, error_code: turn.error_code,
    reply: turn.reply, created_at: turn.created_at.toISOString(), updated_at: turn.updated_at.toISOString(),
    actions: actions.filter(action => action.turn_id === turn.id).map(action => ({ id: action.id, action_index: action.action_index,
      tool_name: action.tool_name, arguments: action.arguments, status: action.status, result: action.result })) };
}
async function readState(db: PoolClient, config: Config, rid: string, after: string): Promise<ConversationState> {
  const turns = (await db.query<ConversationTurnRecord>(`SELECT id,restaurant_id,requesting_user_id,message,asset_ids,
    image_consent,public_assets_confirmed,status,error_code,reply,created_at,updated_at FROM conversation_turns
    WHERE restaurant_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50`, [rid])).rows;
  const actions = (await db.query<ConversationActionRecord>(`SELECT id,turn_id,action_index,tool_name,arguments,status,result
    FROM conversation_actions WHERE restaurant_id=$1 AND turn_id=ANY($2::text[]) ORDER BY action_index`, [rid, turns.map(turn => turn.id)])).rows;
  // The wire cursor is text, but filtering and ordering must both use the underlying bigint.
  const events = (await db.query<ConversationEventRecord>(`SELECT e.turn_id,e.sequence::text AS sequence,e.event_type,e.payload
    FROM conversation_events e WHERE e.restaurant_id=$1 AND e.sequence>$2::bigint ORDER BY e.sequence LIMIT 200`, [rid, after])).rows;
  return { turns: turns.map(turn => turnView(turn, actions)),
    events: events.map(event => ({ sequence: event.sequence, type: event.event_type, payload: event.payload, turn_id: event.turn_id })),
    next_cursor: events.at(-1)?.sequence ?? null, model_configured: Boolean(config.website?.apiKey?.trim()),
    usage: await readConversationUsage(db, rid) };
}

export function registerConversation(app: FastifyInstance, pool: Pool, config: Config): void {
  app.get(base, async (request, reply) => {
    privateHeaders(reply);
    const session = await requireSession(pool, config, request), { rid, after } = params(request, true);
    return locked(pool, config, session, rid, db => readState(db, config, rid, after));
  });
  app.post(`${base}/turns`, async (request, reply) => {
    privateHeaders(reply);
    const session = (await requireWrite(pool, config, request))!, { rid } = params(request);
    const value = body(request, 'ConversationTurnInput');
    const key = request.headers['idempotency-key'];
    if (typeof key !== 'string' || !/^[A-Za-z0-9_.:-]{16,128}$/.test(key)) throw new ApiError(400);
    const fingerprint = createHash('sha256').update(JSON.stringify(stableConversationValue(value))).digest('hex');
    try {
      const turn = await locked(pool, config, session, rid, async db => {
        const previous = (await db.query<ConversationTurnRecord>(`SELECT id,status,request_fingerprint FROM conversation_turns
          WHERE restaurant_id=$1 AND requesting_user_id=$2 AND idempotency_key=$3`, [rid, session.user.id, key])).rows[0];
        if (previous) {
          if (previous.request_fingerprint !== fingerprint) throw new ApiError(409, 'IDEMPOTENCY_CONFLICT');
          return previous;
        }
        requireWebsiteAI(config);
        const row = await readRestaurantContent(db, rid);
        requireWebsiteRestaurant(row);
        if (row.revision !== value.expected_restaurant_revision) throw new ApiError(412, 'RESTAURANT_REVISION_CONFLICT');
        const menu = await readMenuDraft(db, rid);
        if ((menu?.revision ?? 0) !== value.expected_menu_revision) throw new ApiError(409, 'MENU_REVISION_CONFLICT');
        if ((await db.query(`SELECT id FROM conversation_turns WHERE restaurant_id=$1
          AND status IN ('queued','running','waiting_confirmation') LIMIT 1`, [rid])).rowCount) throw new ApiError(409, 'CONVERSATION_BUSY');
        await requireGlobalAiTaskQuota(db, session.user.id);
        const assetIds = value.asset_ids as string[];
        const assets = (await db.query(`SELECT id FROM assets WHERE restaurant_id=$1 AND id=ANY($2::text[]) AND status='ready'
          AND safety_status='approved' AND rights_confirmed_at IS NOT NULL ORDER BY id FOR UPDATE`, [rid, [...assetIds].sort()])).rows;
        if (assets.length !== assetIds.length) invalid('asset_ids', 'ASSET_UNAVAILABLE');
        const snapshot = await readConversationWorkspace(db, rid, assetIds), tid = id('ctn');
        const inserted = (await db.query<ConversationTurnRecord>(`INSERT INTO conversation_turns(id,restaurant_id,requesting_user_id,
          session_id,idempotency_key,request_fingerprint,message,asset_ids,image_consent,public_assets_confirmed,input_snapshot)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id,status`, [tid, rid, session.user.id, session.sessionId,
          key, fingerprint, value.message, assetIds, value.image_consent, value.public_assets_confirmed, JSON.stringify(snapshot)])).rows[0]!;
        return inserted;
      });
      return reply.code(202).send({ turn_id: turn.id, status: turn.status });
    } catch (error) {
      if ((error as { code?: string; constraint?: string }).code === '23505' &&
          (error as { constraint?: string }).constraint === 'conversation_turns_one_active') throw new ApiError(409, 'CONVERSATION_BUSY');
      throw error;
    }
  });
  app.get(`${base}/turns/:turnId/stream`, async (request, reply) => {
    privateHeaders(reply);
    const { rid, tid } = params(request);
    const read = async () => {
      const session = await requireSession(pool, config, request);
      return locked(pool, config, session, rid, async db => {
        const turn = (await db.query<{ id: string; status: ConversationTurnRecord['status']; preview: string | null; reply: string | null }>(`
          SELECT t.id,t.status,CASE WHEN t.status='running' AND t.lease_expires_at>clock_timestamp()
            AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() THEN t.reply_preview ELSE NULL END AS preview,
            CASE WHEN t.status IN ('succeeded','waiting_confirmation') THEN t.reply ELSE NULL END AS reply
          FROM conversation_turns t JOIN auth_sessions s ON s.id=t.session_id AND s.user_id=t.requesting_user_id
          WHERE t.restaurant_id=$1 AND t.id=$2 AND t.requesting_user_id=$3`, [rid, tid, session.user.id])).rows[0];
        if (!turn) throw new ApiError(404);
        return { turn_id: turn.id, status: turn.status, preview: turn.preview, reply: turn.reply };
      });
    };
    let current = await read(); // Authenticate before switching to streaming headers.
    const raw = reply.raw, abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 16_000); // Includes blocked writes to slow readers.
    const close = () => abort.abort();
    raw.on('close', close);
    reply.hijack();
    raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Accel-Buffering': 'no' });
    raw.flushHeaders();
    const send = async (event: string, value: unknown) => {
      if (abort.signal.aborted || raw.destroyed) return;
      if (!raw.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`)) {
        await once(raw, 'drain', { signal: abort.signal });
      }
    };
    const deadline = Date.now() + 15_000;
    let previous = '', heartbeat = Date.now();
    try {
      while (!abort.signal.aborted) {
        const terminal = !['queued', 'running'].includes(current.status);
        const encoded = JSON.stringify(current);
        if (terminal || encoded !== previous) { await send(terminal ? 'terminal' : 'reply', current); previous = encoded; }
        if (terminal || Date.now() >= deadline) break;
        if (Date.now() - heartbeat >= 4000) { raw.write(': keepalive\n\n'); heartbeat = Date.now(); }
        await pause(250, undefined, { signal: abort.signal });
        current = await read(); // Recheck current membership/session; no transaction spans the network wait.
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        const code = error instanceof ApiError && typeof error.code === 'string' && /^[A-Z0-9_]{1,150}$/.test(error.code) ? error.code : 'STREAM_UNAVAILABLE';
        try { await send('error', { code }); } catch { /* Disconnected readers do not cancel the model task. */ }
      }
    } finally {
      clearTimeout(timeout); raw.off('close', close);
      if (!raw.destroyed) raw.end();
    }
  });
  app.post(`${base}/turns/:turnId/confirm`, async (request, reply) => {
    privateHeaders(reply);
    const session = (await requireWrite(pool, config, request))!, { rid, tid } = params(request);
    const value = body(request, 'ConversationConfirmInput');
    const result = await locked(pool, config, session, rid, async db => {
      const turn = (await db.query<ConversationTurnRecord>(`SELECT * FROM conversation_turns WHERE restaurant_id=$1 AND id=$2 FOR UPDATE`, [rid, tid])).rows[0];
      if (!turn || turn.requesting_user_id !== session.user.id) throw new ApiError(404);
      if (turn.session_id !== session.sessionId) throw new ApiError(401);
      await confirmConversationAction(db, config, turn, value.action_id as string);
      return { turn_id: turn.id, status: 'succeeded' };
    });
    return reply.code(202).send(result);
  });
  app.post(`${base}/turns/:turnId/cancel`, async (request, reply) => {
    privateHeaders(reply);
    const session = (await requireWrite(pool, config, request))!, { rid, tid } = params(request);
    body(request, 'ConversationCancelInput');
    await locked(pool, config, session, rid, async db => {
      const turn = (await db.query<ConversationTurnRecord>('SELECT * FROM conversation_turns WHERE restaurant_id=$1 AND id=$2 FOR UPDATE', [rid, tid])).rows[0];
      if (!turn || turn.requesting_user_id !== session.user.id) throw new ApiError(404);
      if (turn.status === 'cancelled') return;
      if (!['queued', 'running', 'waiting_confirmation'].includes(turn.status)) throw new ApiError(409, 'CONVERSATION_ALREADY_FINISHED');
      await db.query(`UPDATE conversation_turns SET status='cancelled',error_code=NULL,lease_token=NULL,lease_expires_at=NULL,reply_preview=NULL,
        updated_at=clock_timestamp() WHERE id=$1`, [turn.id]);
      await conversationEvent(db, turn, 'turn_cancelled', {});
    });
    return reply.code(204).send();
  });
}
