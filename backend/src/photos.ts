import type { Pool, PoolClient } from 'pg';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { id, transaction, type Database } from './db.js';
import type { Config } from './config.js';
import { ApiError } from './errors.js';
import { lockAuthenticated, requireSession, requireWrite } from './security.js';
import { createAssetStore, type StorageBackend } from './asset-storage.js';
import { checksum, validateUpload, type AssetKind } from './asset-validation.js';
import { liveConversationTurn, renewConversationLease } from './conversation-tools.js';
import type { ConversationTurnRecord, ConversationActionRecord } from './conversation-types.js';
import { googlePhotoProvider, type PhotoProvider } from './photo-provider.js';

export interface PhotoCandidate {
  id: string; restaurant_id: string; turn_id: string; action_id: string; source_asset_id: string | null; parent_candidate_id: string | null;
  prompt: string; model: string; project_id: string; location: string; status: 'queued' | 'running' | 'ready' | 'saved' | 'failed' | 'expired';
  asset_id: string; storage_backend: StorageBackend; storage_key: string; checksum: string | null;
  size_bytes: number | null; width_px: number | null; height_px: number | null; usage: unknown; error_code: string | null;
  expires_at: Date; started_at: Date | null; created_at: Date;
}
export function photoView(row: PhotoCandidate) {
  const status = row.status === 'ready' && row.expires_at.getTime() <= Date.now() ? 'expired' : row.status;
  return { id: row.id, restaurant_id: row.restaurant_id, source_asset_id: row.source_asset_id,
    parent_candidate_id: row.parent_candidate_id, status, prompt: row.prompt, error_code: row.error_code,
    saved_asset_id: status === 'saved' ? row.asset_id : null, expires_at: row.expires_at.toISOString(),
    original_url: row.source_asset_id === null ? null : `/api/v1/restaurants/${row.restaurant_id}/assets/${row.source_asset_id}/content`,
    preview_url: ['ready', 'saved'].includes(status) ? `/api/v1/restaurants/${row.restaurant_id}/photo-candidates/${row.id}/content` : null };
}
export async function readPhotoCandidates(db: Database, rid: string) {
  return (await db.query<PhotoCandidate>('SELECT * FROM photo_candidates WHERE restaurant_id=$1 ORDER BY created_at DESC,id DESC LIMIT 50', [rid])).rows.map(photoView);
}
export async function queuePhoto(db: PoolClient, config: Config, turn: ConversationTurnRecord, action: ConversationActionRecord,
  args: Record<string, unknown>) {
  if (!config.photo) throw new ApiError(422, 'PHOTO_NOT_CONFIGURED');
  const illustrate = action.tool_name === 'generate_illustration';
  const source = illustrate ? null : (await db.query(`SELECT * FROM assets WHERE restaurant_id=$1 AND id=$2 AND status='ready'
    AND origin <> 'ai_illustration' AND kind IN ('restaurant_photo','dish_photo','logo') AND mime_type IN ('image/jpeg','image/png')
    AND safety_status='approved' AND rights_confirmed_at IS NOT NULL FOR UPDATE`, [turn.restaurant_id, args.source_asset_id])).rows[0];
  if (!illustrate && !source) throw new ApiError(422, 'ASSET_NOT_AUTHORIZED');
  let parent: PhotoCandidate | undefined;
  if (args.parent_candidate_id) {
    parent = (await db.query<PhotoCandidate>(`SELECT * FROM photo_candidates WHERE restaurant_id=$1 AND id=$2
      AND source_asset_id=$3 AND (status='saved' OR (status='ready' AND expires_at>clock_timestamp())) FOR UPDATE`,
    [turn.restaurant_id, args.parent_candidate_id, source.id])).rows[0];
    if (!parent) throw new ApiError(409, 'PHOTO_CANDIDATE_UNAVAILABLE');
  }
  if (!illustrate && !parent && (!turn.image_consent || !turn.asset_ids.includes(source.id))) throw new ApiError(422, 'CONSENT_REQUIRED');
  if ((await db.query("SELECT id FROM photo_candidates WHERE turn_id=$1", [turn.id])).rowCount) throw new ApiError(409, 'PHOTO_ONE_PER_TURN');
  const count = (await db.query(`SELECT count(*)::int AS n FROM photo_candidates WHERE restaurant_id=$1
    AND status IN ('queued','running','ready') AND expires_at>clock_timestamp()`, [turn.restaurant_id])).rows[0].n;
  if (count >= 20) throw new ApiError(409, 'PHOTO_CANDIDATE_LIMIT');
  const cid = id('phc'), aid = id('ast');
  const row = (await db.query<PhotoCandidate>(`INSERT INTO photo_candidates(id,restaurant_id,turn_id,action_id,source_asset_id,parent_candidate_id,
    prompt,model,project_id,location,asset_id,storage_backend,storage_key) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
  [cid, turn.restaurant_id, turn.id, action.id, source?.id ?? null, parent?.id ?? null, args.prompt,
    config.photo.model, config.photo.project, config.photo.location, aid, config.storageMode, `${turn.restaurant_id}/${aid}.png`])).rows[0]!;
  if (source) await db.query(`INSERT INTO asset_references(id,restaurant_id,asset_id,purpose,resource_id) VALUES($1,$2,$3,'photo_source',$4)`,
    [id('ref'), turn.restaurant_id, source.id, cid]);
  if (parent?.status === 'saved') await db.query(`INSERT INTO asset_references(id,restaurant_id,asset_id,purpose,resource_id) VALUES($1,$2,$3,'photo_parent',$4)`, [id('ref'), turn.restaurant_id, parent.asset_id, cid]);
  return { candidate_id: cid, pending_photo: true, photo: photoView(row) };
}
export async function savePhoto(db: PoolClient, rid: string, cid: string, userId: string) {
  const row = (await db.query<PhotoCandidate>('SELECT * FROM photo_candidates WHERE restaurant_id=$1 AND id=$2 FOR UPDATE', [rid, cid])).rows[0];
  if (!row) throw new ApiError(404, 'NOT_FOUND');
  if (row.status === 'saved') {
    const asset = (await db.query("SELECT status FROM assets WHERE restaurant_id=$1 AND id=$2", [rid, row.asset_id])).rows[0];
    if (asset?.status !== 'ready') throw new ApiError(410, 'ASSET_ALREADY_DELETED');
    return photoView(row);
  }
  if (row.status !== 'ready' || !(await db.query('SELECT $1::timestamptz>clock_timestamp() AS valid', [row.expires_at])).rows[0].valid) throw new ApiError(409, 'PHOTO_CANDIDATE_UNAVAILABLE');
  const quota = (await db.query("SELECT count(*)::int AS n,COALESCE(sum(size_bytes),0)::bigint AS bytes FROM assets WHERE restaurant_id=$1 AND status='ready'", [rid])).rows[0];
  if (quota.n >= 100 || Number(quota.bytes) + row.size_bytes! > 200 * 1024 * 1024) throw new ApiError(409, 'ASSET_QUOTA_EXCEEDED');
  const illustration = row.source_asset_id === null;
  const source = illustration ? { kind: 'restaurant_photo', checksum: row.checksum } : (await db.query("SELECT kind,checksum FROM assets WHERE restaurant_id=$1 AND id=$2 AND status='ready' FOR UPDATE", [rid, row.source_asset_id])).rows[0];
  if (!source) throw new ApiError(409, 'PHOTO_CANDIDATE_UNAVAILABLE');
  await db.query(`INSERT INTO assets(id,restaurant_id,kind,origin,original_filename,mime_type,size_bytes,checksum,source_checksum,
    width_px,height_px,rights_confirmed_at,storage_backend,storage_key,upload_idempotency_key,initial_request_fingerprint)
    VALUES($1,$2,$3,$13,$4,'image/png',$5,$6,$7,$8,$9,clock_timestamp(),$10,$11,$12,$6)`,
  [row.asset_id, rid, source.kind, illustration ? `AI-illustration-${row.id}.png` : `AI-enhanced-${row.id}.png`, row.size_bytes, row.checksum, source.checksum,
    row.width_px, row.height_px, row.storage_backend, row.storage_key, `photo:${row.id}`, illustration ? 'ai_illustration' : 'ai_enhanced']);
  await db.query("UPDATE photo_candidates SET status='saved',updated_at=clock_timestamp() WHERE id=$1", [cid]);
  await db.query(`INSERT INTO audit_logs(id,restaurant_id,actor_type,actor_user_id,action,entity_type,entity_id,request_id,outcome,changed_fields)
    VALUES($1,$2,'merchant',$3,'upload_asset','asset',$4,$5,'success',$6)`, [id('aud'), rid, userId, row.asset_id, cid, ['origin','photo_candidate']]);
  return photoView({ ...row, status: 'saved' });
}

export async function processPhoto(pool: Pool, config: Config, turn: ConversationTurnRecord, cid: string,
  provider: PhotoProvider = googlePhotoProvider): Promise<Record<string, unknown>> {
  const store = createAssetStore(config);
  let candidate: PhotoCandidate | undefined;
  try {
    const input = await transaction(pool, async db => {
      await liveConversationTurn(db, turn);
      const row = (await db.query<PhotoCandidate>('SELECT * FROM photo_candidates WHERE id=$1 AND restaurant_id=$2 AND turn_id=$3 FOR UPDATE', [cid, turn.restaurant_id, turn.id])).rows[0];
      if (!row) throw new ApiError(409, 'PHOTO_CANDIDATE_UNAVAILABLE');
      if (row.status !== 'queued') return { row };
      const source = row.source_asset_id === null ? null : (await db.query("SELECT * FROM assets WHERE id=$1 AND restaurant_id=$2 AND status='ready' FOR UPDATE", [row.source_asset_id, row.restaurant_id])).rows[0];
      if (row.source_asset_id !== null && !source) throw new ApiError(409, 'ASSET_NOT_AUTHORIZED');
      const parent = row.parent_candidate_id ? (await db.query<PhotoCandidate>(`SELECT * FROM photo_candidates WHERE id=$1 AND restaurant_id=$2
        AND (status='saved' OR (status='ready' AND expires_at>clock_timestamp())) FOR UPDATE`, [row.parent_candidate_id, row.restaurant_id])).rows[0] : undefined;
      if (row.parent_candidate_id && !parent) throw new ApiError(409, 'PHOTO_CANDIDATE_UNAVAILABLE');
      await renewConversationLease(db, turn);
      await db.query("UPDATE photo_candidates SET status='running',started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1", [cid]);
      const preset = (await db.query(`SELECT arguments->>'preset' AS preset FROM conversation_actions WHERE id=$1 AND restaurant_id=$2`, [row.action_id, row.restaurant_id])).rows[0]?.preset;
      return { row, source, parent, preset };
    });
    candidate = input.row;
    if (!('source' in input)) return { photo: photoView(candidate), candidate_id: cid };
    const originals = input.source === null ? [] : [{ bytes: await store.read(input.source.storage_backend, input.source.storage_key, input.source.size_bytes, input.source.checksum), mime: input.source.mime_type }];
    if (input.parent) originals.push({ bytes: await store.read(input.parent.storage_backend, input.parent.storage_key, input.parent.size_bytes!, input.parent.checksum!), mime: 'image/png' });
    await transaction(pool, async db => { await liveConversationTurn(db, turn); await renewConversationLease(db, turn); });
    const result = await provider({ project: candidate.project_id, location: candidate.location, model: candidate.model }, candidate.prompt, originals, candidate.source_asset_id === null ? 'illustration' : 'enhance', input.preset);
    await pool.query('UPDATE photo_candidates SET usage=$2 WHERE id=$1', [cid, result.usage]);
    const checked = await validateUpload(result.bytes, result.mime, (input.source?.kind ?? 'restaurant_photo') as AssetKind);
    const bytes = await sharp(checked.bytes, { limitInputPixels: 20000000 }).png().toBuffer();
    if (bytes.length > 10 * 1024 * 1024) throw new ApiError(503, 'PHOTO_OUTPUT_INVALID');
    const hash = checksum(bytes);
    // Persist the exact object identity before PUT, so an interrupted write remains cleanable.
    await transaction(pool, async db => {
      await liveConversationTurn(db, turn);
      await db.query('UPDATE photo_candidates SET checksum=$2,size_bytes=$3,width_px=$4,height_px=$5 WHERE id=$1 AND status=\'running\'', [cid, hash, bytes.length, checked.width, checked.height]);
    });
    await store.put(candidate.storage_key, bytes, 'image/png');
    return await transaction(pool, async db => {
      await liveConversationTurn(db, turn);
      const row = (await db.query<PhotoCandidate>(`UPDATE photo_candidates SET status='ready',updated_at=clock_timestamp() WHERE id=$1 AND status='running' RETURNING *`, [cid])).rows[0];
      if (!row) throw new ApiError(409, 'PHOTO_CANDIDATE_UNAVAILABLE');
      const result = { candidate_id: cid, pending_photo: false, photo: photoView(row) };
      await db.query('UPDATE conversation_actions SET result=$2,updated_at=clock_timestamp() WHERE id=$1', [row.action_id, result]);
      await renewConversationLease(db, turn);
      return result;
    });
  } catch (error) {
    const code = error instanceof ApiError && /^(PHOTO_|ASSET_|CONVERSATION_|JOB_)/.test(error.code) ? error.code : 'PHOTO_PROVIDER_FAILED';
    if (candidate) {
      await pool.query("UPDATE photo_candidates SET status='failed',error_code=$2,updated_at=clock_timestamp() WHERE id=$1 AND status IN ('running','queued')", [cid, code]);
      const result = { candidate_id: cid, pending_photo: false, code };
      await pool.query('UPDATE conversation_actions SET result=$2,updated_at=clock_timestamp() WHERE id=$1', [candidate.action_id, result]);
      return result;
    }
    throw error;
  } finally { store.close(); }
}

export async function cleanupPhotos(pool: Pool, config: Config): Promise<void> {
  const store = createAssetStore(config);
  try {
    await pool.query(`UPDATE photo_candidates SET status='failed',error_code='PHOTO_RESULT_UNKNOWN',updated_at=clock_timestamp()
      WHERE status IN ('queued','running') AND created_at<clock_timestamp()-interval '10 minutes'`);
    const ids = (await pool.query(`SELECT id,restaurant_id FROM photo_candidates WHERE status NOT IN ('saved','expired') AND expires_at<=clock_timestamp()
      ORDER BY expires_at LIMIT 100`)).rows;
    for (const item of ids) {
      await transaction(pool, async db => {
        await db.query('SELECT id FROM restaurants WHERE id=$1 FOR UPDATE', [item.restaurant_id]);
        const row = (await db.query<PhotoCandidate>("SELECT * FROM photo_candidates WHERE id=$1 FOR UPDATE", [item.id])).rows[0]!;
        if (row.status === 'saved') return;
        if ((await db.query(`SELECT id FROM photo_candidates WHERE parent_candidate_id=$1 AND status IN ('queued','running')`, [row.id])).rowCount) return;
        if ((await db.query('SELECT id FROM assets WHERE id=$1', [row.asset_id])).rowCount) return;
        await store.remove(row.storage_backend, row.storage_key);
        await db.query("UPDATE photo_candidates SET status='expired',updated_at=clock_timestamp() WHERE id=$1", [row.id]);
        await db.query("DELETE FROM asset_references WHERE resource_id=$1 AND purpose IN ('photo_source','photo_parent')", [row.id]);
      });
    }
  } finally { store.close(); }
}

export function registerPhotos(app: FastifyInstance, pool: Pool, config: Config): void {
  const base = '/api/v1/restaurants/:restaurantId/photo-candidates';
  for (const route of ['list', 'detail', 'content', 'save'] as const) {
    app.route({ method: route === 'save' ? 'POST' : 'GET', url: route === 'list' ? base : route === 'detail' ? `${base}/:candidateId` : `${base}/:candidateId/${route}`,
      handler: async (request, reply) => {
        const session = route === 'save' ? (await requireWrite(pool, config, request))! : await requireSession(pool, config, request);
        const { restaurantId: rid, candidateId: cid } = request.params as { restaurantId: string; candidateId?: string };
        if (!/^rst_[A-Za-z0-9_-]{24}$/.test(rid) || (cid && !/^phc_[A-Za-z0-9_-]{24}$/.test(cid)) || Object.keys(request.query as object).length) throw new ApiError(400);
        if (route === 'save' && (!request.body || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length)) throw new ApiError(400);
        const locked = async <T>(fn: (db: PoolClient) => Promise<T>) => transaction(pool, async db => {
          await lockAuthenticated(db, config, session);
          const owned = await db.query(`SELECT r.id FROM restaurants r JOIN restaurant_members m ON m.restaurant_id=r.id
            WHERE r.id=$1 AND r.status IN ('draft','active') AND m.user_id=$2 AND m.status='active' AND m.role='owner' FOR UPDATE OF r,m`, [rid, session.user.id]);
          if (!owned.rowCount) throw new ApiError(404);
          return fn(db);
        });
        reply.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer').header('X-Content-Type-Options','nosniff');
        if (route === 'list') return locked(async db => ({ items: await readPhotoCandidates(db, rid), configured: Boolean(config.photo) }));
        if (route === 'detail') return locked(async db => {
          const row = (await db.query<PhotoCandidate>('SELECT * FROM photo_candidates WHERE restaurant_id=$1 AND id=$2', [rid, cid])).rows[0];
          if (!row) throw new ApiError(404);
          return photoView(row);
        });
        if (route === 'save') return locked(db => savePhoto(db, rid, cid!, session.user.id));
        const read = (db: Database) => db.query<PhotoCandidate>(`SELECT p.* FROM photo_candidates p WHERE p.restaurant_id=$1 AND p.id=$2
          AND ((p.status='ready' AND p.expires_at>clock_timestamp()) OR (p.status='saved' AND EXISTS(SELECT 1 FROM assets a WHERE a.id=p.asset_id AND a.status='ready')))`, [rid, cid]);
        const row = await locked(async db => { const row = (await read(db)).rows[0]; if (!row) throw new ApiError(404); return row; });
        const store = createAssetStore(config);
        try {
          const bytes = await store.read(row.storage_backend, row.storage_key, row.size_bytes!, row.checksum!);
          await locked(async db => { if (!(await read(db)).rowCount) throw new ApiError(404); });
          return reply.type('image/png').send(bytes);
        } finally { store.close(); }
      } });
  }
}
