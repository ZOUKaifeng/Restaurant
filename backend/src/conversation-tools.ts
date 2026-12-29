import { languageView, translationSource, requireWebsiteTranslations } from './website-languages.js';
import { queuePhoto, savePhoto, readPhotoCandidates } from './photos.js';
import { createRequire } from 'node:module';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import { id, transaction, type Database } from './db.js';
import { ApiError } from './errors.js';
import { requireGlobalAiTaskQuota } from './ai-usage.js';
import type { ConversationActionRecord, ConversationEventType, ConversationTurnRecord } from './conversation-types.js';
import { applyRestaurantContent, editableRestaurant, normalizeOpeningHours, readRestaurantContent,
  requireContentIdle, type RestaurantContentRow } from './restaurant-content.js';
import { applyMenuDraft, confirmMenu } from './menu-content.js';
import { normalizeMenuData } from './menu-data.js';
import { lockMenuDraft, lockConversationMenuSources, menuAudit, menuFingerprint, readMenuDraft, readConfirmedMenu,
  requireMenuAI, requireMenuRecognitionQuota, requireMenuRevision, type MenuJobInput } from './menu-access.js';
import { contract, input, validTimezone } from './validation.js';
import { readyWebsiteVersion, requireWebsiteAI, requireWebsiteRestaurant, websiteAudit, websiteFingerprint,
  websiteSnapshot, type WebsiteVersion } from './website-access.js';
import { supportsCover } from './website-display.js';
import { websiteDesignInput } from './website-source.js';
import type { WebsiteToolDefinition } from './website-agent-types.js';
import { validateWebsiteGenerationBase } from './website-worker.js';

const groups = {
  basic: ['name', 'description', 'cuisine_label', 'primary_locale'],
  location: ['country_code', 'region', 'city', 'address_line1', 'address_line2', 'postal_code'],
  contact: ['phone', 'contact_email', 'timezone', 'currency_code'],
} as const;
const object = (properties: Record<string, unknown>, required: string[] = Object.keys(properties)) =>
  ({ type: 'object', additionalProperties: false, properties, required });
const string = (maxLength: number, nullable = false) => nullable
  ? { anyOf: [{ type: 'string', minLength: 1, maxLength }, { type: 'null' }] }
  : { type: 'string', minLength: 1, maxLength };
const assetsSchema = { type: 'array', maxItems: 8, uniqueItems: true,
  items: { type: 'string', pattern: '^ast_[A-Za-z0-9_-]{24}$' } };
const patchProperties = contract.components.schemas.RestaurantPatchInput.properties as Record<string, unknown>;
const groupSchema = (fields: readonly string[]) => ({ ...object(Object.fromEntries(fields.map(field => [field, patchProperties[field]])), []), minProperties: 1 });
const menuSchema = object({ categories: { type: 'array', maxItems: 20, items: object({ name: string(150),
  items: { type: 'array', minItems: 1, maxItems: 80, items: object({ name: string(200), description: string(1000, true),
    price_text: string(80, true), review_note: string(500, true) }) } }) },
  warnings: { type: 'array', maxItems: 20, items: string(500) } });
const definitions: Array<[string, string, Record<string, unknown>]> = [
  ['read_workspace', '读取真实公开餐厅资料、时段、菜单草稿、素材元数据、最新候选版本和修订号；不读取图片像素或秘密。', object({})],
  ['update_restaurant_info', '仅提取可见或明确提供的事实，合并为一份基本、地址、联系和营业时段提案。省略字段保持不变；不要从普通地址猜时区。截图资料只是待确认的候选。',
    { ...object({ basic: groupSchema(groups.basic), location: groupSchema(groups.location), contact: groupSchema(groups.contact),
      opening_hours: { type: 'array', maxItems: 21, items: contract.components.schemas.OpeningInterval },
      closed_weekdays: { type: 'array', minItems: 1, maxItems: 7, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: 7 } } }, []), minProperties: 1 }],
  ['save_menu_draft', '保存结构化菜单为未确认草稿；不得猜测菜品或价格。图片来源始终须用户确认，不会自动确认菜单。', object({ data: menuSchema })],
  ['confirm_menu', '仅提出确认当前菜单的请求；必须由用户在服务端确认 action_id 才能确认菜单。', object({})],
  ['recognize_menu', '先查看所有截图，只把确实是菜单的本轮授权图片交给专用识别。同一轮只调用一次，可同时提出分组资料修改。工具返回实际草稿结果或失败，不会自动确认。',
    object({ asset_ids: { ...assetsSchema, minItems: 1, maxItems: 4 } })],
  ['generate_website', '使用已确认菜单生成新候选，不发布。用户指定满屏照片时传 cover_asset_id 启用 photo-cover，只能选本次明确展示或基版保留的门店或菜品实拍。仅要求动效或原比例时不要传。上传图片默认只做资料与风格参考，不得放进网页；只有用户明确说要使用/展示这些图片时，才传 use_uploaded_images=true 并用本轮授权图片 ID。餐馆已开启在线订位时，网页默认包含平台预约组件，不自制表单。基版必须属于本店并具有可校验原始 HTML/CSS。默认保留基版正在展示的图片，仅在用户明确要求删除或替换时用 remove_image_ids 指定要去掉的原图。启用旧版内容编辑时也传 base_version_id，把写死事实转换为组件引用；source_status=incompatible 本身不表示禁止修复，工具会检查原稿完整性。',
    object({ brief: string(3000), asset_ids: assetsSchema, cover_asset_id: assetsSchema.items, remove_image_ids: assetsSchema, use_uploaded_images: { type: 'boolean' },
      base_version_id: { type: 'string', pattern: '^[A-Za-z0-9_-]{16,64}$' } }, ['brief', 'asset_ids'])],
  ['generate_illustration', 'Generate one original, visibly illustrated restaurant artwork from text only when explicitly requested. Never imitate a real photo. Temporary preview only. Do not save automatically.',
    object({ prompt: string(2000) })],
  ['enhance_photo', 'Optimize an authorized real restaurant photo. Pass the requested preset (natural, professional or editorial), default professional. Use only when the user requests editing. Preserve ingredients, portions, plating, signage and room structure. First edit requires an attached authorized source_asset_id; later adjustments use source_asset_id plus parent_candidate_id from the workspace. Returns a temporary candidate, never saves or publishes. One image per turn.',
    object({ preset: { type: 'string', enum: ['natural','professional','editorial'] }, source_asset_id: { type: 'string', pattern: '^ast_[A-Za-z0-9_-]{24}$' }, prompt: string(2000), parent_candidate_id: { type: 'string', pattern: '^phc_[A-Za-z0-9_-]{24}$' } }, ['source_asset_id','prompt'])],
  ['save_photo_to_library', 'Save a specific candidate from a previous turn ONLY when the user explicitly asks to save it. Upload/generation consent is not save consent. Repeated saves return the same asset. Does not change the website.',
    object({ candidate_id: { type: 'string', pattern: '^phc_[A-Za-z0-9_-]{24}$' } })],
  ['prepare_publication', '返回真实最新候选 version_id 和 needs_user_review，用户须通过现有发布审核接口操作；此工具从不发布。', object({})],
  ['finish', '以简短 reply 结束本轮。只说明实际工具回执，不声称未完成的任务已成功，也不输出隐藏思维或源码。', object({ reply: string(8000) })],
];
export const conversationTools: WebsiteToolDefinition[] = definitions.map(([name, description, parameters]) =>
  ({ type: 'function', function: { name, description, parameters } }));
const ajv = new Ajv2020({ strict: true, allErrors: true, coerceTypes: false, removeAdditional: false, useDefaults: false });
const addFormats = createRequire(import.meta.url)('ajv-formats') as typeof import('ajv-formats').default;
addFormats(ajv);
const validators = new Map(definitions.map(([name, , schema]) => [name, ajv.compile(schema)]));

export function stableConversationValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableConversationValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => [key, stableConversationValue(child)]));
  return value;
}
export function validateConversationTool(name: string, value: unknown): Record<string, unknown> {
  const validate = validators.get(name);
  if (!validate || !validate(value)) throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > 180 * 1024 || /data:image\//i.test(json) || /\\u0000/i.test(json)) throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
  const args = structuredClone(value) as Record<string, unknown>;
  if (name === 'update_restaurant_info') {
    for (const key of Object.keys(groups) as Array<keyof typeof groups>) {
      if (Object.hasOwn(args, key)) args[key] = input('RestaurantPatchInput', args[key]);
    }
    if (Object.hasOwn(args, 'opening_hours')) args.opening_hours = normalizeOpeningHours(args.opening_hours);
  }
  if (name === 'save_menu_draft') args.data = normalizeMenuData(args.data);
  if (name === 'generate_website' && !(args.brief as string).trim() || name === 'finish' && !(args.reply as string).trim()) {
    throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
  }
  return args;
}
const safeCodes = new Set(['AI_NOT_CONFIGURED', 'AI_CONFIGURATION_INVALID', 'AI_BALANCE_INSUFFICIENT', 'AI_RATE_LIMITED',
  'AI_AUTH_FAILED', 'AI_PROVIDER_UNAVAILABLE', 'AI_REQUEST_REJECTED', 'AI_TIMEOUT', 'AI_RESPONSE_INVALID', 'AI_OUTPUT_INVALID', 'AI_USAGE_UNAVAILABLE',
  'AI_USAGE_INVALID', 'AI_OUTPUT_TRUNCATED', 'AGENT_STEP_LIMIT', 'AGENT_CANCELLED', 'JOB_INTERRUPTED', 'CONVERSATION_CONTEXT_REVOKED',
  'TOOL_ARGUMENTS_INVALID', 'TOOL_SEQUENCE_INVALID', 'ACTION_RECEIPT_CONFLICT', 'RESTAURANT_REVISION_CONFLICT', 'MENU_REVISION_CONFLICT',
  'MENU_JOB_BUSY', 'WEBSITE_JOB_BUSY', 'MENU_JOB_LIMIT', 'MENU_DAILY_LIMIT', 'AI_DAILY_LIMIT', 'RESTAURANT_UNAVAILABLE',
  'CONSENT_REQUIRED', 'PUBLIC_ASSETS_CONFIRMATION_REQUIRED', 'ASSET_NOT_AUTHORIZED', 'PDF_MENU_UNSUPPORTED', 'MENU_IMAGES_TOO_LARGE',
  'MENU_DATA_INVALID', 'MENU_EMPTY', 'MENU_CONFIRM_REQUIRED', 'MENU_CONFIRMATION_REQUIRED', 'WEBSITE_VERSION_REQUIRED',
  'WEBSITE_SOURCE_MISSING', 'WEBSITE_SOURCE_INCOMPATIBLE', 'WEBSITE_CHECKSUM_INVALID', 'WEBSITE_MANIFEST_INVALID', 'NOT_FOUND',
  'UNAUTHENTICATED', 'FORBIDDEN', 'VALIDATION_FAILED', 'CONFIRMATION_CONFLICT',
  'CONVERSATION_IMAGE_SOURCE_UNAVAILABLE', 'CONVERSATION_VISION_LIMIT', 'WEBSITE_VISION_INVALID', 'WEBSITE_VISION_LIMIT',
  'AGENT_CALL_BUDGET_EXHAUSTED', 'AGENT_NO_PROGRESS', 'WEBSITE_TRANSLATION_REQUIRED', 'WEBSITE_BASE_SOURCE_CONFLICT', 'WEBSITE_BASE_MIGRATION_REQUIRED', 'PHOTO_NOT_CONFIGURED', 'PHOTO_CANDIDATE_UNAVAILABLE', 'PHOTO_ONE_PER_TURN', 'PHOTO_CANDIDATE_LIMIT', 'PHOTO_SAVE_REQUIRES_SELECTION', 'ASSET_QUOTA_EXCEEDED', 'ASSET_ALREADY_DELETED']);
export function conversationErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && safeCodes.has(code) ? code : 'AI_PROVIDER_UNAVAILABLE';
}
export async function conversationEvent(db: Database, turn: Pick<ConversationTurnRecord, 'id' | 'restaurant_id'>,
  type: ConversationEventType, payload: Record<string, unknown>): Promise<void> {
  await db.query(`INSERT INTO conversation_events(id,turn_id,restaurant_id,event_type,payload) VALUES($1,$2,$3,$4,$5)`,
    [id('cev'), turn.id, turn.restaurant_id, type, JSON.stringify(payload)]);
}

export async function readConversationWorkspace(db: Database, rid: string, authorizedAssetIds: string[] = []) {
  const row = await readRestaurantContent(db, rid), menu = await readMenuDraft(db, rid);
  const assets = (await db.query(`SELECT id,kind,origin,mime_type,checksum,width_px,height_px,alt_text,revision
    FROM assets WHERE restaurant_id=$1 AND status='ready' AND safety_status='approved'
    ORDER BY (id=ANY($2::text[])) DESC,created_at DESC,id DESC LIMIT 200`, [rid, authorizedAssetIds])).rows;
  const version = (await db.query<Pick<WebsiteVersion, 'id' | 'version_number' | 'summary' | 'checksum' | 'asset_ids'>>(`
    SELECT id,version_number,summary,checksum,asset_ids FROM website_versions WHERE restaurant_id=$1
    ORDER BY version_number DESC,id DESC LIMIT 1`, [rid])).rows[0] ?? null;
  const publication = (await db.query<{ revision: number; published_version_id: string | null }>(`
    SELECT revision,published_version_id FROM website_publications WHERE restaurant_id=$1`, [rid])).rows[0]
    ?? { revision: 0, published_version_id: null };
  return { restaurant_revision: row.revision, menu_revision: menu?.revision ?? 0,
    restaurant: { ...editableRestaurant(row), reservation_enabled: row.reservation_enabled, reservation_notice: row.reservation_notice },
    opening_hours: row.intervals, menu_draft: menu, confirmed_menu: menu?.status === 'confirmed' ? { revision: menu.revision, data: menu.data } : null,
    website_languages: languageView(row,translationSource(row,menu?.status==='confirmed'?menu.data:null)),
    assets, photo_candidates: await readPhotoCandidates(db, rid), current_version: version, publication };
}

// 独立校验数据库中已经绑定的真实会话；worker 不构造 Session、不读取会话秘密或创建新身份。
export async function lockConversationIdentity(db: PoolClient, turn: Pick<ConversationTurnRecord,
  'requesting_user_id' | 'session_id' | 'restaurant_id'>): Promise<boolean> {
  const user = (await db.query<{ status: string; email_verified_at: Date | null }>(`
    SELECT status,email_verified_at FROM users WHERE id=$1 FOR NO KEY UPDATE`, [turn.requesting_user_id])).rows[0];
  const session = (await db.query<{ user_id: string; revoked_at: Date | null; expires_at: Date }>(`
    SELECT user_id,revoked_at,expires_at FROM auth_sessions WHERE id=$1 FOR UPDATE`, [turn.session_id])).rows[0];
  const restaurant = (await db.query<{ status: string }>('SELECT status FROM restaurants WHERE id=$1 FOR UPDATE', [turn.restaurant_id])).rows[0];
  const member = (await db.query(`SELECT id FROM restaurant_members WHERE restaurant_id=$1 AND user_id=$2
    AND role='owner' AND status='active' FOR UPDATE`, [turn.restaurant_id, turn.requesting_user_id])).rows[0];
  const clock = (await db.query<{ valid: boolean }>('SELECT $1::timestamptz>clock_timestamp() AS valid', [session?.expires_at ?? null])).rows[0]!;
  return Boolean(user?.status === 'active' && user.email_verified_at && session?.user_id === turn.requesting_user_id &&
    !session.revoked_at && clock.valid && restaurant && ['draft', 'active'].includes(restaurant.status) && member);
}
export async function liveConversationTurn(db: PoolClient, original: ConversationTurnRecord): Promise<ConversationTurnRecord> {
  const valid = await lockConversationIdentity(db, original);
  const turn = (await db.query<ConversationTurnRecord>('SELECT * FROM conversation_turns WHERE id=$1 AND restaurant_id=$2 FOR UPDATE',
    [original.id, original.restaurant_id])).rows[0];
  if (!turn || turn.requesting_user_id !== original.requesting_user_id || turn.session_id !== original.session_id ||
      turn.status !== 'running' || !original.lease_token || turn.lease_token !== original.lease_token) throw new ApiError(409, 'JOB_INTERRUPTED');
  const clock = (await db.query<{ valid: boolean }>('SELECT $1::timestamptz>clock_timestamp() AS valid', [turn.lease_expires_at])).rows[0]!;
  if (!valid) throw new ApiError(401, 'CONVERSATION_CONTEXT_REVOKED');
  if (!clock.valid) throw new ApiError(409, 'JOB_INTERRUPTED');
  return turn;
}
async function expectedRevisions(db: Database, turn: ConversationTurnRecord, beforeIndex: number) {
  const results = (await db.query<{ result: Record<string, unknown> | null }>(`SELECT result FROM conversation_actions
    WHERE turn_id=$1 AND restaurant_id=$2 AND action_index<$3 AND status='succeeded' ORDER BY action_index DESC`,
  [turn.id, turn.restaurant_id, beforeIndex])).rows.map(row => row.result);
  const revision = (field: string): number => {
    // Reads do not advance the frozen write precondition; only this turn's committed
    // mutation receipts may advance it. A concurrent manual edit must still conflict.
    const value = results.find(result => Array.isArray(result?.changed_blocks) &&
      result.changed_blocks.includes(field === 'menu_revision' ? 'menu' : 'restaurant') &&
      result.pending_job !== true && typeof result?.[field] === 'number')?.[field] ?? turn.input_snapshot[field];
    if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 2147483646) throw new ApiError(503, 'ACTION_RECEIPT_CONFLICT');
    return value as number;
  };
  return { restaurant_revision: revision('restaurant_revision'), menu_revision: revision('menu_revision') };
}
function requireRestaurantRevision(row: RestaurantContentRow, expected: number): void {
  if (row.revision !== expected) throw new ApiError(412, 'RESTAURANT_REVISION_CONFLICT');
}
function flattenPatch(args: Record<string, unknown>): Record<string, unknown> {
  return Object.assign({}, args.basic, args.location, args.contact) as Record<string, unknown>;
}
function pendingResult(expected: { restaurant_revision: number; menu_revision: number }, changes: unknown) {
  return { needs_user_confirmation: true, expected_restaurant_revision: expected.restaurant_revision,
    expected_menu_revision: expected.menu_revision, changes };
}

async function applyTool(db: PoolClient, config: Config, turn: ConversationTurnRecord, action: ConversationActionRecord,
  confirmed: boolean): Promise<{ result: Record<string, unknown>; waiting?: boolean; deferReview?: boolean; reviewActionId?: string; reply?: string }> {
  const args = validateConversationTool(action.tool_name, action.arguments), rid = turn.restaurant_id;
  const expected = confirmed ? {
    restaurant_revision: (action.result as Record<string, number>).expected_restaurant_revision,
    menu_revision: (action.result as Record<string, number>).expected_menu_revision,
  } : await expectedRevisions(db, turn, action.action_index);
  const row = await readRestaurantContent(db, rid);
  const actor = { actorId: turn.requesting_user_id, requestId: turn.id };
  if (action.tool_name === 'read_workspace') return { result: await readConversationWorkspace(db, rid) };
  const isScreenshotTurn = turn.image_consent && turn.asset_ids.length > 0;
  const pendingProfile = isScreenshotTurn && !confirmed ? (await db.query<{ id: string }>(`SELECT id FROM conversation_actions
    WHERE turn_id=$1 AND restaurant_id=$2 AND tool_name='update_restaurant_info' AND status='pending' AND id<>$3
    AND result->'needs_user_confirmation'='true'::jsonb ORDER BY action_index LIMIT 1`, [turn.id, rid, action.id])).rows[0] : undefined;
  if (action.tool_name === 'finish') return { result: { reply: args.reply }, reply: args.reply as string,
    ...(pendingProfile ? { reviewActionId: pendingProfile.id } : {}) };
  if (pendingProfile && !['read_workspace', 'recognize_menu'].includes(action.tool_name)) throw new ApiError(422, 'TOOL_SEQUENCE_INVALID');
  if (action.tool_name === 'update_restaurant_info') {
    requireRestaurantRevision(row, expected.restaurant_revision);
    const patch = flattenPatch(args), fromImages = turn.image_consent && turn.asset_ids.length > 0;
    const requestedHours = args.opening_hours as RestaurantContentRow['intervals'] | undefined;
    const closed = (args.closed_weekdays as number[] | undefined) ?? [];
    if (requestedHours?.some(interval => closed.includes(interval.weekday))) throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
    let intervals = requestedHours;
    if (fromImages || closed.length) {
      const touched = new Set([...closed, ...(requestedHours ?? []).map(interval => interval.weekday)]);
      // Missing days in a screenshot are not evidence of closure. Reservation settings are not image facts.
      intervals = touched.size ? normalizeOpeningHours([
        ...row.intervals.filter(interval => !touched.has(interval.weekday)),
        ...(requestedHours ?? []).map(interval => fromImages ? { ...interval, accepts_requests:
          row.intervals.find(previous => previous.weekday === interval.weekday && previous.sort_order === interval.sort_order &&
            previous.opens_at_local === interval.opens_at_local && previous.closes_at_local === interval.closes_at_local &&
            previous.closes_day_offset === interval.closes_day_offset)?.accepts_requests ?? false } : interval),
      ].map(interval => interval.closes_day_offset === 1 && closed.includes(interval.weekday % 7 + 1)
        ? { ...interval, closes_at_local: '00:00' } : interval)) : undefined;
    }
    const needsTimezone = !!intervals?.length && !validTimezone((Object.hasOwn(patch, 'timezone') ? patch.timezone : row.timezone) as string);
    if (needsTimezone) intervals = undefined;
    const changes = Object.entries(patch).filter(([field, value]) =>
      value !== (row as unknown as Record<string, unknown>)[field]).map(([field, value]) =>
      ({ field, before: (row as unknown as Record<string, unknown>)[field], after: value }));
    if (intervals && JSON.stringify(row.intervals) !== JSON.stringify(intervals)) {
      changes.push({ field: 'opening_hours', before: row.intervals, after: intervals });
    }
    const missing = needsTimezone ? { needs_timezone: true } : {};
    if (confirmed && JSON.stringify(stableConversationValue(changes)) !==
        JSON.stringify(stableConversationValue((action.result as Record<string, unknown>)?.changes))) {
      // A proposal staged by older code must not commit new, unseen edit semantics.
      throw new ApiError(409, 'CONFIRMATION_CONFLICT');
    }
    if (!changes.length) return { result: { ...missing, restaurant_revision: row.revision, changed_blocks: [], changed_fields: [] } };
    if (!confirmed && (turn.asset_ids.length > 0 || closed.length)) {
      return { waiting: true, deferReview: isScreenshotTurn, result: { ...pendingResult(expected, changes), ...missing } };
    }
    const updated = await applyRestaurantContent(db, rid, row, {
      ...(Object.keys(patch).length ? { patch } : {}), ...(intervals ? { intervals } : {}),
    }, turn.id, turn.requesting_user_id);
    return { result: { ...missing, restaurant_revision: updated.revision, changed_blocks: ['restaurant'],
      changed_fields: changes.map(change => change.field) } };
  }
  if (action.tool_name === 'save_menu_draft' || action.tool_name === 'confirm_menu') {
    const current = await readMenuDraft(db, rid);
    if ((current?.revision ?? 0) !== expected.menu_revision) throw new ApiError(409, 'MENU_REVISION_CONFLICT');
    if (!confirmed && (action.tool_name === 'confirm_menu' || turn.asset_ids.length > 0)) {
      return { waiting: true, result: pendingResult(expected, { field: 'menu', before: current,
        after: action.tool_name === 'confirm_menu' ? { ...current, status: 'confirmed' } : { data: args.data, status: 'draft' } }) };
    }
    const draft = action.tool_name === 'confirm_menu' ? await confirmMenu(db, rid, expected.menu_revision, actor)
      : await applyMenuDraft(db, rid, args.data, expected.menu_revision, actor);
    return { result: { menu_revision: draft.revision, status: draft.status, changed_blocks: ['menu'] } };
  }
  if (action.tool_name === 'recognize_menu') {
    if (!turn.image_consent) throw new ApiError(422, 'CONSENT_REQUIRED');
    const assetIds = args.asset_ids as string[];
    if (assetIds.some(aid => !turn.asset_ids.includes(aid))) throw new ApiError(422, 'ASSET_NOT_AUTHORIZED');
    // One committed recognition per turn. Summarization cannot enqueue a second one.
    if ((await db.query(`SELECT id FROM conversation_actions WHERE turn_id=$1 AND restaurant_id=$2
      AND tool_name='recognize_menu' AND status='succeeded' LIMIT 1`, [turn.id, rid])).rowCount) throw new ApiError(422, 'TOOL_SEQUENCE_INVALID');
    requireMenuAI(config);
    const conversationSource = { turn_id: turn.id, action_id: action.id };
    const sources = await lockConversationMenuSources(db, rid, turn.requesting_user_id, assetIds, conversationSource);
    const current = await lockMenuDraft(db, rid);
    requireMenuRevision(current, expected.menu_revision);
    await requireMenuRecognitionQuota(db, turn.requesting_user_id, rid);
    const jid = id('mnj');
    const request: MenuJobInput = { asset_ids: assetIds, consent_to_ai_processing: true, expected_revision: expected.menu_revision,
      conversation_source: conversationSource };
    await db.query(`INSERT INTO menu_jobs(id,restaurant_id,requesting_user_id,idempotency_key,request_fingerprint,input,sources,expected_revision)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`, [jid, rid, turn.requesting_user_id, `conversation:${action.id}`,
      menuFingerprint(rid, request), JSON.stringify(request), JSON.stringify(sources), expected.menu_revision]);
    for (const source of [...sources].sort((a, b) => a.id.localeCompare(b.id))) await db.query(`
      INSERT INTO asset_references(id,restaurant_id,asset_id,purpose,resource_id) VALUES($1,$2,$3,'menu_job',$4)`, [id('ref'), rid, source.id, jid]);
    await menuAudit(db, turn.requesting_user_id, rid, jid, 'menu_recognition_requested', turn.id);
    return { result: { job_id: jid, status: 'queued', pending_job: true, changed_blocks: ['menu'] } };
  }
  if (action.tool_name === 'enhance_photo' || action.tool_name === 'generate_illustration') return { result: await queuePhoto(db, config, turn, action, args) };
  if (action.tool_name === 'save_photo_to_library') {
    const candidate = (await db.query('SELECT turn_id FROM photo_candidates WHERE restaurant_id=$1 AND id=$2', [rid, args.candidate_id])).rows[0];
    if (!candidate) throw new ApiError(404, 'NOT_FOUND');
    if (candidate.turn_id === turn.id) throw new ApiError(409, 'PHOTO_SAVE_REQUIRES_SELECTION');
    return { result: { photo: await savePhoto(db, rid, args.candidate_id as string, turn.requesting_user_id), changed_blocks: ['assets'] } };
  }
  if (action.tool_name === 'generate_website') {
    if (!turn.public_assets_confirmed) throw new ApiError(422, 'PUBLIC_ASSETS_CONFIRMATION_REQUIRED');
    requireWebsiteAI(config); requireWebsiteRestaurant(row); requireRestaurantRevision(row, expected.restaurant_revision);
    await requireContentIdle(db, rid);
    const menu = await readMenuDraft(db, rid);
    if ((menu?.revision ?? 0) !== expected.menu_revision) throw new ApiError(409, 'MENU_REVISION_CONFLICT');
    if (menu?.status === 'draft') throw new ApiError(409, 'MENU_CONFIRMATION_REQUIRED');
    const confirmedMenu = await readConfirmedMenu(db, rid);
    requireWebsiteTranslations(row,translationSource(row,confirmedMenu?.data));
    const briefText = args.brief as string;
    const wantsImages = args.use_uploaded_images === true;
    const selectedIds = args.asset_ids as string[];
    if (selectedIds.length && !wantsImages) throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
    // The snapshot is the only image source the renderer may display. Without an explicit
    // display request it stays empty: uploaded pixels can inform the Agent but are not pasted into the site.
    let assetIds = wantsImages ? selectedIds : [];
    if (turn.asset_ids.length > 0) {
      if (assetIds.some(aid => !turn.asset_ids.includes(aid))) throw new ApiError(422, 'ASSET_NOT_AUTHORIZED');
    } else {
      const selected = (await db.query<{ id: string }>(`SELECT id FROM assets WHERE restaurant_id=$1 AND id=ANY($2::text[])
        AND kind IN ('logo','restaurant_photo','dish_photo') AND status='ready' AND safety_status='approved' ORDER BY id FOR UPDATE`, [rid, assetIds])).rows;
      if (selected.length !== assetIds.length) throw new ApiError(422, 'ASSET_NOT_AUTHORIZED');
    }
    const { design, displayedImages } = await websiteDesignInput(db, rid, briefText, args.base_version_id as string | undefined);
    const remove = (args.remove_image_ids ?? []) as string[];
    if (remove.some(id => !displayedImages.includes(id) || assetIds.includes(id))) throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
    const keep = displayedImages.filter(id => !remove.includes(id));
    assetIds = [...new Set([...assetIds, ...keep])].sort();
    if (assetIds.length > 8) throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
    const snapshot = await websiteSnapshot(db, row, assetIds, true);
    // Only choose among already authorized photos. A cover ID never adds an asset to the snapshot.
    const coverId = args.cover_asset_id as string | undefined;
    if (coverId && !snapshot.assets.some(a => a.id === coverId && supportsCover(a))) {
      throw new ApiError(422, 'TOOL_ARGUMENTS_INVALID');
    }
    snapshot.menu = confirmedMenu;
    const selected = (await db.query(`SELECT id FROM assets WHERE restaurant_id=$1 AND id=ANY($2::text[])
      AND status='ready' AND safety_status='approved' AND rights_confirmed_at IS NOT NULL ORDER BY id`, [rid, assetIds])).rows;
    if (selected.length !== assetIds.length) throw new ApiError(422, 'ASSET_NOT_AUTHORIZED');
    await requireGlobalAiTaskQuota(db, turn.requesting_user_id);
    await db.query('INSERT INTO website_agents(id,restaurant_id) VALUES($1,$2) ON CONFLICT(restaurant_id) DO NOTHING', [id('wsa'), rid]);
    await db.query('INSERT INTO website_publications(restaurant_id) VALUES($1) ON CONFLICT(restaurant_id) DO NOTHING', [rid]);
    const jid = id('wsj');
    const request = { ...design, asset_ids: assetIds, public_assets_confirmed: true as const,
      expected_restaurant_revision: expected.restaurant_revision, expected_menu_revision: expected.menu_revision,
      ...(keep.length ? { preserve_image_ids: keep } : {}),
      ...(coverId ? { required_asset_id: coverId, photo_layout: 'cover' as const } : {}),
      // The design model receives bytes only when every image was attached and authorized this turn.
      ...(turn.image_consent && assetIds.every(id => turn.asset_ids.includes(id)) ? { image_vision_confirmed: true as const } : {}),
    };
    await validateWebsiteGenerationBase(db, { kind: 'generate', restaurant_id: rid, input: request });
    await db.query(`INSERT INTO website_jobs(id,restaurant_id,requesting_user_id,kind,idempotency_key,request_fingerprint,input,snapshot)
      VALUES($1,$2,$3,'generate',$4,$5,$6,$7)`, [jid, rid, turn.requesting_user_id, `conversation:${action.id}`,
      websiteFingerprint(request), JSON.stringify(request), JSON.stringify(snapshot)]);
    for (const asset of snapshot.assets) await db.query(`INSERT INTO asset_references(id,restaurant_id,asset_id,purpose,resource_id)
      VALUES($1,$2,$3,'website_job',$4)`, [id('ref'), rid, asset.id, jid]);
    await websiteAudit(db, turn.requesting_user_id, rid, jid, 'website_generate', turn.id);
    return { result: { job_id: jid, status: 'queued', pending_job: true, await_website_result: true,
      changed_blocks: ['website'], ...(args.base_version_id ? { base_version_id: args.base_version_id } : {}) } };
  }
  const latest = (await db.query<{ id: string }>('SELECT id FROM website_versions WHERE restaurant_id=$1 ORDER BY version_number DESC,id DESC LIMIT 1', [rid])).rows[0];
  if (!latest) throw new ApiError(409, 'WEBSITE_VERSION_REQUIRED');
  const version = await readyWebsiteVersion(db, rid, latest.id);
  return { result: { needs_user_review: true, version_id: version.id, checksum: version.checksum, changed_blocks: [] } };
}

export async function renewConversationLease(db: PoolClient, turn: ConversationTurnRecord): Promise<void> {
  const updated = await db.query(`UPDATE conversation_turns SET lease_expires_at=clock_timestamp()+interval '3 minutes',
    updated_at=clock_timestamp() WHERE id=$1 AND status='running' AND lease_token=$2
    AND lease_expires_at>clock_timestamp() AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id=session_id
      AND s.user_id=requesting_user_id AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`, [turn.id, turn.lease_token]);
  if (!updated.rowCount) throw new ApiError(409, 'JOB_INTERRUPTED');
}
export async function finishConversationTurn(db: PoolClient, turn: ConversationTurnRecord, reply: string): Promise<void> {
  const updated = await db.query(`UPDATE conversation_turns SET status='succeeded',reply=$2,error_code=NULL,lease_token=NULL,
    lease_expires_at=NULL,reply_preview=NULL,updated_at=clock_timestamp() WHERE id=$1 AND status=$3
    AND ($3='waiting_confirmation' OR (lease_token=$4 AND lease_expires_at>clock_timestamp()))
    AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id=session_id AND s.user_id=requesting_user_id
      AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`, [turn.id, reply, turn.status, turn.lease_token]);
  if (!updated.rowCount) throw new ApiError(409, 'JOB_INTERRUPTED');
  await conversationEvent(db, turn, 'turn_succeeded', {});
}
export async function failConversationTurn(db: PoolClient, turn: ConversationTurnRecord, code: string): Promise<void> {
  await db.query(`UPDATE conversation_turns SET status='failed',error_code=$2,lease_token=NULL,lease_expires_at=NULL,reply_preview=NULL,
    updated_at=clock_timestamp() WHERE id=$1`, [turn.id, code]);
  await conversationEvent(db, turn, 'turn_failed', { code });
}
export async function runConversationAction(pool: Pool, config: Config, original: ConversationTurnRecord,
  actionIndex: number, name: string, value: unknown, awaitMenu = false): Promise<{ result: Record<string, unknown>; stopped: boolean }> {
  const args = validateConversationTool(name, value);
  return transaction(pool, async db => {
    const turn = await liveConversationTurn(db, original);
    let action = (await db.query<ConversationActionRecord>(`SELECT * FROM conversation_actions WHERE turn_id=$1
      AND restaurant_id=$2 AND action_index=$3 FOR UPDATE`, [turn.id, turn.restaurant_id, actionIndex])).rows[0];
    if (action) {
      if (action.tool_name !== name || JSON.stringify(stableConversationValue(action.arguments)) !== JSON.stringify(stableConversationValue(args))) {
        throw new ApiError(409, 'ACTION_RECEIPT_CONFLICT');
      }
      return { result: action.result as Record<string, unknown>, stopped: action.status === 'pending' };
    }
    action = (await db.query<ConversationActionRecord>(`INSERT INTO conversation_actions(id,turn_id,restaurant_id,action_index,tool_name,arguments)
      VALUES($1,$2,$3,$4,$5,$6) RETURNING *`, [id('cac'), turn.id, turn.restaurant_id, actionIndex, name, JSON.stringify(args)])).rows[0]!;
    await conversationEvent(db, turn, 'tool_started', { action_id: action.id, tool_name: name });
    await db.query('SAVEPOINT conversation_business');
    let output: Awaited<ReturnType<typeof applyTool>>;
    try { output = await applyTool(db, config, turn, action, false); }
    catch (error) {
      await db.query('ROLLBACK TO SAVEPOINT conversation_business');
      if (!(error instanceof ApiError) || error.status >= 500) throw error;
      const code = conversationErrorCode(error), result = { code };
      await db.query(`UPDATE conversation_actions SET status='failed',result=$2,updated_at=clock_timestamp() WHERE id=$1`, [action.id, JSON.stringify(result)]);
      return { result, stopped: false };
    } finally { await db.query('RELEASE SAVEPOINT conversation_business'); }
    if (awaitMenu && name === 'recognize_menu' && output.result.pending_job === true) {
      output.result = { ...output.result, await_menu_result: true };
    }
    // 在所有业务 await 后、提交前重查数据库时钟；过期时整个事务回滚，不能留下迟到写入。
    await liveConversationTurn(db, original);
    await db.query(`UPDATE conversation_actions SET status=$2,result=$3,updated_at=clock_timestamp() WHERE id=$1`,
      [action.id, output.waiting ? 'pending' : 'succeeded', JSON.stringify(output.result)]);
    if (output.waiting && output.deferReview) {
      await renewConversationLease(db, turn);
    } else if (output.waiting || output.reviewActionId) {
      const updated = await db.query(`UPDATE conversation_turns SET status='waiting_confirmation',lease_token=NULL,lease_expires_at=NULL,
        reply=$3,reply_preview=NULL,updated_at=clock_timestamp() WHERE id=$1 AND status='running' AND lease_token=$2 AND lease_expires_at>clock_timestamp()
        AND EXISTS (SELECT 1 FROM auth_sessions s WHERE s.id=session_id AND s.user_id=requesting_user_id
          AND s.revoked_at IS NULL AND s.expires_at>clock_timestamp())`, [turn.id, turn.lease_token, output.reply ?? null]);
      if (!updated.rowCount) throw new ApiError(409, 'JOB_INTERRUPTED');
      await conversationEvent(db, turn, 'confirmation_required', { action_id: output.reviewActionId ?? action.id,
        tool_name: output.reviewActionId ? 'update_restaurant_info' : name });
    } else {
      await conversationEvent(db, turn, 'tool_succeeded', { action_id: action.id, tool_name: name,
        ...(output.result.changed_blocks ? { changed_blocks: output.result.changed_blocks } : {}) });
      if (output.reply !== undefined) await finishConversationTurn(db, turn, output.reply);
      else await renewConversationLease(db, turn);
    }
    return { result: output.result, stopped: Boolean((output.waiting && !output.deferReview) || output.reply !== undefined) };
  });
}

// 只由经过 session + CSRF 的确认路由调用；不把确认标志暴露为模型工具参数。
export async function confirmConversationAction(db: PoolClient, config: Config, turn: ConversationTurnRecord,
  actionId: string): Promise<void> {
  const action = (await db.query<ConversationActionRecord>(`SELECT * FROM conversation_actions
    WHERE id=$1 AND turn_id=$2 AND restaurant_id=$3 FOR UPDATE`, [actionId, turn.id, turn.restaurant_id])).rows[0];
  if (!action) throw new ApiError(404);
  const result = action.result as Record<string, unknown> | null;
  if (turn.status === 'succeeded' && action.status === 'succeeded' && result?.user_confirmed === true) return;
  if (turn.status !== 'waiting_confirmation' || action.status !== 'pending' || result?.needs_user_confirmation !== true ||
      !['update_restaurant_info', 'save_menu_draft', 'confirm_menu'].includes(action.tool_name) ||
      !Number.isSafeInteger(result.expected_restaurant_revision) || !Number.isSafeInteger(result.expected_menu_revision)) {
    throw new ApiError(409, 'CONFIRMATION_CONFLICT');
  }
  const output = await applyTool(db, config, turn, action, true);
  const clock = (await db.query<{ valid: boolean }>(`SELECT expires_at>clock_timestamp() AS valid FROM auth_sessions
    WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL`, [turn.session_id, turn.requesting_user_id])).rows[0];
  if (!clock?.valid) throw new ApiError(401);
  await db.query(`UPDATE conversation_actions SET status='succeeded',result=$2,updated_at=clock_timestamp() WHERE id=$1`,
    [action.id, JSON.stringify({ ...output.result, user_confirmed: true })]);
  await conversationEvent(db, turn, 'tool_succeeded', { action_id: action.id, tool_name: action.tool_name,
    changed_blocks: output.result.changed_blocks ?? [] });
  await finishConversationTurn(db, turn, turn.reply ?? (action.tool_name === 'save_menu_draft'
    ? 'The menu draft has been saved with your approval. It is still unconfirmed; review it and explicitly confirm the menu.' : action.tool_name === 'confirm_menu'
      ? 'The menu has been confirmed with your explicit approval. The website has not been published.' : 'Restaurant information has been updated with your approval.'));
}
