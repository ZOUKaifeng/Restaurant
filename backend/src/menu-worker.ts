import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { recognizeMenuImages, parseAiTokenUsage } from './deepseek.js';
import { startAiCall, finishAiCall } from './ai-metering.js';
import { createAssetStore } from './asset-storage.js';
import { checksum, MAX_IMAGE_BYTES, MAX_UPLOAD_BYTES } from './asset-validation.js';
import { normalizeMenuData, type MenuData, type MenuImageInput, type MenuRecognitionOutput } from './menu-data.js';
import { menuAudit, menuDraftColumns, requireMenuAI, validConversationMenuOrigin, verifiedConversationMenuTurn,
  type MenuDraftRecord, type MenuJob, type MenuSource } from './menu-access.js';

export type MenuRecognizer = (config: Config, images: MenuImageInput[], beforeSend?: () => Promise<void>) => Promise<MenuRecognitionOutput>;
const safeErrors = new Set(['AI_NOT_CONFIGURED', 'AI_CONFIGURATION_INVALID', 'AI_BALANCE_INSUFFICIENT', 'AI_RATE_LIMITED', 'AI_AUTH_FAILED',
  'AI_PROVIDER_UNAVAILABLE', 'AI_REQUEST_REJECTED', 'AI_TIMEOUT', 'AI_RESPONSE_INVALID', 'AI_OUTPUT_INVALID', 'MENU_SOURCE_UNAVAILABLE']);
function errorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const value = error as { code?: unknown; status?: unknown; statusCode?: unknown };
    if (typeof value.code === 'string' && safeErrors.has(value.code)) return value.code;
    const status = value.status ?? value.statusCode;
    if (status === 402) return 'AI_BALANCE_INSUFFICIENT';
    if (status === 429) return 'AI_RATE_LIMITED';
    if (status === 401 || status === 403) return 'AI_AUTH_FAILED';
    if (status === 408 || status === 504) return 'AI_TIMEOUT';
  }
  // 错误码不保存异常 message、供应商正文、模型输入或 base64。
  return 'AI_PROVIDER_UNAVAILABLE';
}
async function lockWorkerContext(db: PoolClient, job: Pick<MenuJob, 'requesting_user_id' | 'restaurant_id'>): Promise<boolean> {
  const user = (await db.query('SELECT id,status,email_verified_at FROM users WHERE id=$1 FOR NO KEY UPDATE', [job.requesting_user_id])).rows[0];
  const restaurant = (await db.query('SELECT id,status FROM restaurants WHERE id=$1 FOR UPDATE', [job.restaurant_id])).rows[0];
  const member = (await db.query(`SELECT id FROM restaurant_members WHERE restaurant_id=$1 AND user_id=$2
    AND role='owner' AND status='active' FOR UPDATE`, [job.restaurant_id, job.requesting_user_id])).rows[0];
  return Boolean(user?.status === 'active' && user.email_verified_at && restaurant && ['draft', 'active'].includes(restaurant.status) && member);
}
function validSources(job: MenuJob): boolean {
  return Array.isArray(job.sources) && job.sources.length >= 1 && job.sources.length <= 4 &&
    job.input?.consent_to_ai_processing === true && job.input.expected_revision === job.expected_revision &&
    (!Object.hasOwn(job.input, 'conversation_source') || validConversationMenuOrigin(job.input.conversation_source)) &&
    JSON.stringify(job.input.asset_ids) === JSON.stringify(job.sources.map(source => source?.id)) &&
    new Set(job.sources.map(source => source?.id)).size === job.sources.length &&
    job.sources.every(source => source && /^ast_[A-Za-z0-9_-]{24}$/.test(source.id) &&
      (Object.hasOwn(job.input, 'conversation_source') ?
        ['menu_source', 'restaurant_photo', 'dish_photo', 'logo'].includes(source.source_kind ?? '') :
        !Object.hasOwn(source, 'source_kind') || source.source_kind === 'menu_source') &&
      ['image/jpeg', 'image/png'].includes(source.mime_type) && /^[a-f0-9]{64}$/.test(source.checksum) &&
      Number.isSafeInteger(source.size_bytes) && source.size_bytes >= 1 && source.size_bytes <= MAX_IMAGE_BYTES &&
      ['local', 's3'].includes(source.storage_backend) && source.storage_key === `${job.restaurant_id}/${source.id}.${source.mime_type === 'image/png' ? 'png' : 'jpg'}`) &&
    job.sources.reduce((total, source) => total + source.size_bytes, 0) <= MAX_UPLOAD_BYTES;
}
async function sourcesCurrent(db: PoolClient, job: MenuJob): Promise<boolean> {
  if (!validSources(job)) return false;
  const conversation = Object.hasOwn(job.input, 'conversation_source');
  if (conversation && !await verifiedConversationMenuTurn(db, job.restaurant_id, job.requesting_user_id,
    job.input.asset_ids, job.input.conversation_source, job.id)) return false;
  const assets = (await db.query<MenuSource & { status: string; kind: string; safety_status: string; origin: string;
    rights_confirmed_at: Date | null }>(`SELECT id,mime_type,checksum,size_bytes,storage_key,storage_backend,status,kind,
      safety_status,origin,rights_confirmed_at FROM assets WHERE restaurant_id=$1 AND id=ANY($2::text[])
      ORDER BY id FOR UPDATE`, [job.restaurant_id, job.input.asset_ids])).rows;
  if (assets.length !== job.sources.length || assets.some(asset => {
    const source = job.sources.find(saved => saved.id === asset.id);
    return !source || asset.status !== 'ready' || (conversation ? asset.kind !== source.source_kind ||
      asset.safety_status !== 'approved' || asset.origin !== 'upload' ||
      !(asset.rights_confirmed_at instanceof Date) || !Number.isFinite(asset.rights_confirmed_at.getTime()) : asset.kind !== 'menu_source') ||
      asset.mime_type !== source.mime_type || asset.checksum !== source.checksum || asset.size_bytes !== source.size_bytes ||
      asset.storage_key !== source.storage_key || asset.storage_backend !== source.storage_backend;
  })) return false;
  const refs = (await db.query(`SELECT asset_id FROM asset_references WHERE restaurant_id=$1 AND purpose='menu_job' AND resource_id=$2 ORDER BY asset_id`, [job.restaurant_id, job.id])).rows;
  return refs.length === job.sources.length && refs.every(ref => job.sources.some(source => source.id === ref.asset_id));
}
async function failJob(db: PoolClient, job: MenuJob, code: string): Promise<void> {
  await db.query(`UPDATE menu_jobs SET status='failed',error_code=$2,lease_token=NULL,lease_expires_at=NULL,
    updated_at=clock_timestamp() WHERE id=$1`, [job.id, code]);
  await db.query("DELETE FROM asset_references WHERE restaurant_id=$1 AND purpose='menu_job' AND resource_id=$2", [job.restaurant_id, job.id]);
  await menuAudit(db, job.requesting_user_id, job.restaurant_id, job.id, 'menu_job_failed', job.id);
}
async function draftForJob(db: PoolClient, job: MenuJob): Promise<MenuDraftRecord | undefined> {
  return (await db.query<MenuDraftRecord>(`SELECT ${menuDraftColumns} FROM menu_drafts WHERE restaurant_id=$1 FOR UPDATE`, [job.restaurant_id])).rows[0];
}
type ConversationMenuTarget = { id: string; restaurant_id: string; requesting_user_id: string; turn_id: string };
const claimableMenuJob = "(status='queued' OR (status='running' AND lease_expires_at<=clock_timestamp()))";
const exactConversationMenuJob = "id=$1 AND restaurant_id=$2 AND requesting_user_id=$3 AND input->'conversation_source'->>'turn_id'=$4";

async function claimJob(pool: Pool, exact?: [string, string, string, string]): Promise<{ job?: MenuJob; consumed: boolean }> {
  return transaction(pool, async db => {
    const candidate = (await db.query<MenuJob>(`SELECT id,restaurant_id,requesting_user_id FROM menu_jobs
      WHERE ${claimableMenuJob}${exact ? ` AND ${exactConversationMenuJob}` : ''}
      ORDER BY CASE WHEN status='running' THEN 0 ELSE 1 END,created_at,id LIMIT 1`, exact)).rows[0];
    if (!candidate) return { consumed: false };
    const valid = await lockWorkerContext(db, candidate);
    const job = (await db.query<MenuJob>(`SELECT * FROM menu_jobs WHERE ${exact ? exactConversationMenuJob : 'id=$1'} AND
      ${claimableMenuJob} FOR UPDATE SKIP LOCKED`, exact ?? [candidate.id])).rows[0];
    if (!job) return { consumed: false };
    const draft = await draftForJob(db, job);
    let failure: string | undefined;
    if (job.status === 'running') failure = 'JOB_INTERRUPTED';
    else if (!valid) failure = 'MENU_CONTEXT_REVOKED';
    else if (!draft || draft.revision !== job.expected_revision) failure = 'MENU_CONTEXT_CHANGED';
    else if (!await sourcesCurrent(db, job)) failure = 'MENU_SOURCE_UNAVAILABLE';
    else failure = await conversationContinuationFailure(db, job);
    if (failure) { await failJob(db, job, failure); return { consumed: true }; }
    const running = (await db.query<MenuJob>(`UPDATE menu_jobs SET status='running',lease_token=$2,
      lease_expires_at=clock_timestamp()+interval '3 minutes',updated_at=clock_timestamp() WHERE id=$1 RETURNING *`, [job.id, randomUUID()])).rows[0]!;
    return { job: running, consumed: true };
  });
}
async function readImages(config: Config, job: MenuJob): Promise<MenuImageInput[]> {
  try {
    if (!validSources(job)) throw new ApiError(503);
    const store = createAssetStore(config);
    try {
      const images: MenuImageInput[] = [];
      let total = 0;
      for (const source of job.sources) {
        const bytes = await store.read(source.storage_backend, source.storage_key, source.size_bytes, source.checksum);
        total += bytes.length;
        if (!Buffer.isBuffer(bytes) || bytes.length !== source.size_bytes || bytes.length > MAX_IMAGE_BYTES ||
          total > MAX_UPLOAD_BYTES || checksum(bytes) !== source.checksum) throw new ApiError(503);
        images.push({ bytes, mime_type: source.mime_type });
      }
      return images;
    } finally { store.close(); }
  } catch { throw new ApiError(503, 'MENU_SOURCE_UNAVAILABLE'); }
}
// 文件全部读取后、付费调用前，再按同一锁序核验授权、租约、菜单 revision 和服务器来源快照。
async function conversationContinuationFailure(db: PoolClient, job: MenuJob, token?: string): Promise<string | undefined> {
  const origin = job.input.conversation_source;
  if (!origin) return;
  const row = (await db.query<{ required: boolean; running: boolean; session_valid: boolean }>(`SELECT
    COALESCE(a.result->'await_menu_result'='true'::jsonb,false) AS required,
    t.status='running' AND t.lease_token IS NOT NULL AND ($5::uuid IS NULL OR t.lease_token=$5::uuid)
      AND t.lease_expires_at>clock_timestamp() AS running,
    s.id IS NOT NULL AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AS session_valid
    FROM conversation_turns t JOIN conversation_actions a ON a.turn_id=t.id AND a.restaurant_id=t.restaurant_id
    LEFT JOIN auth_sessions s ON s.id=t.session_id AND s.user_id=t.requesting_user_id
    WHERE t.id=$1 AND t.restaurant_id=$2 AND t.requesting_user_id=$3 AND a.id=$4`,
  [origin.turn_id, job.restaurant_id, job.requesting_user_id, origin.action_id, token ?? null])).rows[0];
  if (!row) return 'MENU_SOURCE_UNAVAILABLE';
  if (!row.required && token === undefined) return;
  return !row.running ? 'JOB_INTERRUPTED' : !row.session_valid ? 'MENU_CONTEXT_REVOKED' : undefined;
}

async function beforePaidCall(pool: Pool, original: MenuJob, model?: string, turnLeaseToken?: string): Promise<boolean> {
  return transaction(pool, async db => {
    const valid = await lockWorkerContext(db, original);
    const job = (await db.query<MenuJob & { expired: boolean }>(`SELECT *,lease_expires_at<=clock_timestamp() AS expired FROM menu_jobs WHERE id=$1 FOR UPDATE`, [original.id])).rows[0];
    if (!job || job.restaurant_id !== original.restaurant_id || job.requesting_user_id !== original.requesting_user_id ||
        job.status !== 'running' || job.lease_token !== original.lease_token) return false;
    const draft = await draftForJob(db, job);
    const failure = !valid ? 'MENU_CONTEXT_REVOKED' : job.expired ? 'JOB_INTERRUPTED' :
      !draft || draft.revision !== job.expected_revision ? 'MENU_CONTEXT_CHANGED' :
      !await sourcesCurrent(db, job) ? 'MENU_SOURCE_UNAVAILABLE' : undefined;
    if (failure) { await failJob(db, job, failure); return false; }
    const lease = (await db.query("SELECT $1::timestamptz>clock_timestamp()+interval '80 seconds' AS valid", [job.lease_expires_at])).rows[0]!;
    if (!lease.valid) { await failJob(db, job, 'JOB_INTERRUPTED'); return false; }
    // Both worker entry points honor the persisted continuation guard. Source validation has locked the turn.
    const continuationFailure = await conversationContinuationFailure(db, job, turnLeaseToken);
    if (continuationFailure) { await failJob(db, job, continuationFailure); return false; }
    if (model !== undefined) await startAiCall(db, { requestingUserId: original.requesting_user_id, restaurantId: original.restaurant_id,
      menuJobId: original.id, runnerToken: original.lease_token!, callIndex: 1, model });
    return true;
  });
}
async function finishJob(pool: Pool, original: MenuJob, data?: MenuData, failure?: string): Promise<void> {
  await transaction(pool, async db => {
    const valid = await lockWorkerContext(db, original);
    const job = (await db.query<MenuJob & { expired: boolean }>(`SELECT *,lease_expires_at<=clock_timestamp() AS expired FROM menu_jobs WHERE id=$1 FOR UPDATE`, [original.id])).rows[0];
    if (!job || job.status !== 'running' || job.lease_token !== original.lease_token) return;
    const draft = await draftForJob(db, job);
    const code = !valid ? 'MENU_CONTEXT_REVOKED' : job.expired ? 'JOB_INTERRUPTED' :
      !draft || draft.revision !== job.expected_revision ? 'MENU_CONTEXT_CHANGED' : failure;
    if (code) { await failJob(db, job, code); return; }
    if (!await sourcesCurrent(db, job)) { await failJob(db, job, 'MENU_SOURCE_UNAVAILABLE'); return; }
    const continuationFailure = await conversationContinuationFailure(db, job);
    if (continuationFailure) { await failJob(db, job, continuationFailure); return; }
    if (!data) { await failJob(db, job, 'AI_OUTPUT_INVALID'); return; }
    const lease = (await db.query('SELECT $1::timestamptz>clock_timestamp() AS valid', [job.lease_expires_at])).rows[0]!;
    if (!lease.valid) { await failJob(db, job, 'JOB_INTERRUPTED'); return; }
    const normalized = normalizeMenuData(data, true), next = job.expected_revision + 1;
    if (!normalized.categories.length && job.input.conversation_source && (await db.query(`SELECT id FROM conversation_actions
      WHERE id=$1 AND turn_id=$2 AND restaurant_id=$3 AND result->'await_menu_result'='true'::jsonb`,
    [job.input.conversation_source.action_id, job.input.conversation_source.turn_id, job.restaurant_id])).rowCount) {
      await failJob(db, job, 'MENU_EMPTY');
      return;
    }
    await db.query(`UPDATE menu_drafts SET data=$2,revision=$3,status='draft',source_asset_ids=$4,
      confirmed_at=NULL,updated_at=clock_timestamp() WHERE restaurant_id=$1`, [job.restaurant_id, JSON.stringify(normalized), next, job.input.asset_ids]);
    await db.query(`UPDATE menu_jobs SET status='succeeded',result_revision=$2,lease_token=NULL,lease_expires_at=NULL,
      updated_at=clock_timestamp() WHERE id=$1`, [job.id, next]);
    // 成功来源引用永久保留；人工编辑和后续识别不删除历史 menu_job 引用。
    await menuAudit(db, job.requesting_user_id, job.restaurant_id, draft!.id, 'menu_updated', job.id);
  });
}

async function processClaimedMenuJob(pool: Pool, config: Config, recognizer: MenuRecognizer,
  claimed: Awaited<ReturnType<typeof claimJob>>, turnLeaseToken?: string): Promise<number> {
  if (!claimed.job) return claimed.consumed ? 1 : 0;
  const job = claimed.job;
  let data: MenuData | undefined, failure: string | undefined, callStarted: number | undefined;
  const beforeSend = async () => {
    if (callStarted !== undefined) return;
    if (!await beforePaidCall(pool, job, config.website?.model ?? 'deepseek-flash', turnLeaseToken)) throw new ApiError(503, 'MENU_SEND_CANCELLED');
    callStarted = Date.now();
  };
  const finishCall = async (status: 'completed' | 'failed', usage: unknown, code?: string) => {
    if (callStarted === undefined) return;
    await transaction(pool, db => finishAiCall(db, { requestingUserId: job.requesting_user_id, restaurantId: job.restaurant_id,
      menuJobId: job.id, runnerToken: job.lease_token!, callIndex: 1, status, usage: parseAiTokenUsage(usage),
      elapsedMs: Math.max(0, Date.now() - callStarted!), ...(code ? { errorCode: code } : {}) }));
  };
  try {
    requireMenuAI(config);
    const images = await readImages(config, job);
    if (!await beforePaidCall(pool, job, undefined, turnLeaseToken)) return 1;
    // 真实 provider 及显式第三参数的注入客户端使用发送 hook；旧 fixture 不实现 hook，单独兼容。
    if (recognizer !== recognizeMenuImages && recognizer.length < 3) await beforeSend();
    const output = await recognizer(config, images, beforeSend);
    await finishCall('completed', output?.usage);
    data = normalizeMenuData(output?.data, true);
  } catch (error) {
    failure = errorCode(error);
    await finishCall('failed', (error as { usage?: unknown } | null)?.usage, failure);
  }
  await finishJob(pool, job, data, failure);
  return 1;
}

// 调用者已持有会话的共享 AI 槽位；若其他 worker 先认领，不能再次发送同一任务。
// 仅仍需继续对话的内联任务传入 turnLeaseToken，已提交的独立后台任务不受轮次状态影响。
export async function runConversationMenuJob(pool: Pool, config: Config, target: ConversationMenuTarget,
  recognizer: MenuRecognizer = recognizeMenuImages, turnLeaseToken?: string): Promise<number> {
  const claimed = await claimJob(pool, [target.id, target.restaurant_id, target.requesting_user_id, target.turn_id]);
  return processClaimedMenuJob(pool, config, recognizer, claimed, turnLeaseToken);
}

// 与 website-worker 共用跨进程的两个会话 advisory 槽位，模型及存储 I/O 不持有数据库事务。
export async function runMenuJobs(pool: Pool, config: Config, recognizer: MenuRecognizer = recognizeMenuImages): Promise<number> {
  const guard = await pool.connect();
  let slot: number | undefined;
  try {
    for (const candidate of [0, 1]) {
      if ((await guard.query('SELECT pg_try_advisory_lock(771042,$1::integer) AS locked', [candidate])).rows[0].locked) { slot = candidate; break; }
    }
    if (slot === undefined) return 0;
    return await processClaimedMenuJob(pool, config, recognizer, await claimJob(pool));
  } finally {
    let broken = false;
    if (slot !== undefined) {
      try { await guard.query('SELECT pg_advisory_unlock(771042,$1::integer)', [slot]); }
      catch { broken = true; }
    }
    guard.release(broken);
  }
}
