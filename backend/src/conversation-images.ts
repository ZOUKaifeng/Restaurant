import { createHash } from 'node:crypto';
import sharp from 'sharp';
import type { Pool, PoolClient } from 'pg';
import type { Config } from './config.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { createAssetStore, type AssetStore, type StorageBackend } from './asset-storage.js';
import type { AssetKind } from './asset-validation.js';
import type { ConversationTurnRecord } from './conversation-types.js';
import type { WebsiteUserContentPart } from './website-agent-types.js';
import { validateWebsiteVisionParts, websiteVisionLimits } from './website-vision.js';
import { liveConversationTurn } from './conversation-tools.js';

interface SnapshotAsset {
  id: string; kind: AssetKind; mime_type: string; checksum: string;
  width_px: number | null; height_px: number | null; revision: number;
}
export interface ConversationImageSource extends SnapshotAsset {
  restaurant_id: string; size_bytes: number; status: string; safety_status: string; origin: string;
  rights_confirmed_at: Date | null; storage_backend: StorageBackend; storage_key: string;
}
const metadataFields = ['id', 'kind', 'mime_type', 'checksum', 'width_px', 'height_px', 'revision'] as const;
const privateFields = ['restaurant_id', 'size_bytes', 'status', 'safety_status', 'origin', 'storage_backend', 'storage_key'] as const;
function unavailable(): never { throw new ApiError(503, 'CONVERSATION_IMAGE_SOURCE_UNAVAILABLE'); }
function overLimit(): never { throw new ApiError(503, 'CONVERSATION_VISION_LIMIT'); }
function manifest(turn: ConversationTurnRecord): SnapshotAsset[] {
  const assets = turn.input_snapshot.assets;
  if (!Array.isArray(assets) || !Array.isArray(turn.asset_ids) || new Set(turn.asset_ids).size !== turn.asset_ids.length) unavailable();
  if (turn.asset_ids.length > websiteVisionLimits.maxImages) overLimit();
  return turn.asset_ids.map(aid => {
    if (!/^ast_[A-Za-z0-9_-]{24}$/.test(aid)) unavailable();
    const matches = assets.filter(asset => asset && typeof asset === 'object' && asset.id === aid);
    if (matches.length !== 1) unavailable();
    return matches[0] as SnapshotAsset;
  });
}

// 仅查询本轮明确授权的 ID；私有存储描述符仅存在内存，不进入模型、事件、快照或回执。
export async function currentConversationImages(db: PoolClient, original: ConversationTurnRecord,
  previous?: readonly ConversationImageSource[]): Promise<ConversationImageSource[]> {
  if (original.image_consent !== true || original.asset_ids.length === 0) return [];
  const current = await liveConversationTurn(db, original);
  if (current.image_consent !== true || JSON.stringify(current.asset_ids) !== JSON.stringify(original.asset_ids)) unavailable();
  const frozen = manifest(original), currentManifest = manifest(current);
  if (currentManifest.some((asset, index) => metadataFields.some(field => asset[field] !== frozen[index]![field]))) unavailable();
  const rows = (await db.query<ConversationImageSource>(`SELECT a.id,a.restaurant_id,a.kind,a.mime_type,a.checksum,
    a.width_px,a.height_px,a.revision,a.size_bytes,a.status,a.safety_status,a.origin,a.rights_confirmed_at,
    a.storage_backend,a.storage_key FROM assets a WHERE a.restaurant_id=$1 AND a.id=ANY($2::text[])
    AND EXISTS (SELECT 1 FROM restaurant_members m WHERE m.restaurant_id=a.restaurant_id AND m.user_id=$3
      AND m.role='owner' AND m.status='active') ORDER BY a.id FOR UPDATE OF a`,
  [original.restaurant_id, [...original.asset_ids].sort(), original.requesting_user_id])).rows;
  if (rows.length !== frozen.length) unavailable();
  const selected = frozen.map(asset => {
    const row = rows.find(candidate => candidate.id === asset.id);
    if (!row || metadataFields.some(field => row[field] !== asset[field]) || row.restaurant_id !== original.restaurant_id ||
        row.status !== 'ready' || row.safety_status !== 'approved' || !['upload', 'ai_enhanced', 'ai_illustration'].includes(row.origin) ||
        !(row.rights_confirmed_at instanceof Date) || !Number.isFinite(row.rights_confirmed_at.getTime()) ||
        !['logo', 'restaurant_photo', 'dish_photo', 'menu_source'].includes(row.kind) ||
        !['image/jpeg', 'image/png', 'application/pdf'].includes(row.mime_type) || !/^[a-f0-9]{64}$/.test(row.checksum) ||
        !Number.isSafeInteger(row.revision) || row.revision < 1 || !['local', 's3'].includes(row.storage_backend) ||
        row.storage_key !== `${original.restaurant_id}/${row.id}.${row.mime_type === 'image/jpeg' ? 'jpg' : row.mime_type === 'image/png' ? 'png' : 'pdf'}`) unavailable();
    if (previous) {
      const saved = previous.find(candidate => candidate.id === row.id);
      if (!saved || privateFields.some(field => row[field] !== saved[field]) ||
          row.rights_confirmed_at.getTime() !== saved.rights_confirmed_at?.getTime()) unavailable();
    }
    if (row.mime_type === 'application/pdf') {
      if (row.kind !== 'menu_source') unavailable();
      return row;
    }
    if (!Number.isSafeInteger(row.size_bytes) || row.size_bytes < 1 ||
        ![row.width_px, row.height_px].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)) unavailable();
    if (row.size_bytes > websiteVisionLimits.originalImageBytes || row.width_px! * row.height_px! > websiteVisionLimits.originalImagePixels) overLimit();
    return row;
  });
  await liveConversationTurn(db, original);
  return selected;
}
async function bounded<T>(promise: Promise<T>, milliseconds: number, code: string, stop = () => {}): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { stop(); reject(new ApiError(503, code)); }, Math.max(0, milliseconds));
    })]);
  } finally { if (timer) clearTimeout(timer); }
}
function validateContainer(bytes: Buffer, mime: string): void {
  if (mime === 'image/jpeg') {
    if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
        bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) unavailable();
    return;
  }
  if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) unavailable();
  let offset = 8;
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset + length + 12 > bytes.length || (offset === 8 && (type !== 'IHDR' || length !== 13)) ||
        ['acTL', 'fcTL', 'fdAT'].includes(type)) unavailable();
    offset += length + 12;
    if (type === 'IEND') { if (length !== 0 || offset !== bytes.length) unavailable(); return; }
  }
  unavailable();
}
async function encodeImage(bytes: Buffer, source: ConversationImageSource) {
  const deadline = Date.now() + 5000;
  let codec = sharp(bytes, { limitInputPixels: websiteVisionLimits.originalImagePixels, animated: false, failOn: 'warning' }).timeout({ seconds: 5 });
  try {
    return await bounded((async () => {
      const metadata = await codec.metadata();
      if ((metadata.pages ?? 1) !== 1 || metadata.format !== (source.mime_type === 'image/png' ? 'png' : 'jpeg') ||
          metadata.width !== source.width_px || metadata.height !== source.height_px) unavailable();
      for (const [dimension, quality] of [[websiteVisionLimits.maxDimension, 75], [1280, 55], [1280, 40], [1024, 40], [768, 40]]) {
        if (Date.now() >= deadline) overLimit();
        codec.destroy();
        // 重编码移除 EXIF/GPS，透明像素铺白；不把原图或元数据送给模型。
        codec = sharp(bytes, { limitInputPixels: websiteVisionLimits.originalImagePixels, animated: false, failOn: 'warning' })
          .timeout({ seconds: Math.max(1, Math.floor((deadline - Date.now()) / 1000)) }).rotate()
          .resize({ width: dimension, height: dimension, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' }).jpeg({ quality });
        const output = await codec.toBuffer({ resolveWithObject: true });
        if (Date.now() >= deadline) overLimit();
        if (output.data.length <= websiteVisionLimits.perImageBytes) return {
          bytes: output.data, width_px: output.info.width, height_px: output.info.height,
        };
      }
      overLimit();
    })(), 5000, 'CONVERSATION_VISION_LIMIT', () => codec.destroy());
  } catch (error) {
    if (error instanceof ApiError) throw error;
    unavailable();
  } finally { codec.destroy(); }
}

export async function prepareConversationImages(pool: Pool, config: Config, original: ConversationTurnRecord,
  createStore: (config: Config) => Pick<AssetStore, 'read' | 'close'> = createAssetStore): Promise<WebsiteUserContentPart[]> {
  // 无本轮许可时不创建存储客户端，不读取像素，也不选用历史素材。
  if (original.image_consent !== true || original.asset_ids.length === 0) return [];
  const sources = await transaction(pool, db => currentConversationImages(db, original));
  if (!sources.some(source => source.mime_type !== 'application/pdf')) return [];
  let store: Pick<AssetStore, 'read' | 'close'> | undefined;
  try {
    store = createStore(config);
    const parts: WebsiteUserContentPart[] = [];
    let total = 0;
    for (const source of sources) {
      if (source.mime_type === 'application/pdf') continue;
      await transaction(pool, db => currentConversationImages(db, original, sources));
      let bytes: Buffer;
      try { bytes = await bounded(store.read(source.storage_backend, source.storage_key, source.size_bytes, source.checksum),
        15000, 'CONVERSATION_IMAGE_SOURCE_UNAVAILABLE'); }
      finally { await transaction(pool, db => currentConversationImages(db, original, sources)); }
      if (!Buffer.isBuffer(bytes) || bytes.length !== source.size_bytes || createHash('sha256').update(bytes).digest('hex') !== source.checksum) unavailable();
      validateContainer(bytes, source.mime_type);
      const image = await encodeImage(bytes, source);
      await transaction(pool, db => currentConversationImages(db, original, sources));
      total += image.bytes.length;
      if (total > websiteVisionLimits.totalImageBytes) overLimit();
      parts.push({ type: 'text', text: JSON.stringify({ asset_id: source.id, kind: source.kind, checksum: source.checksum,
        mime_type: 'image/jpeg', width_px: image.width_px, height_px: image.height_px, candidate_only: true }) },
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image.bytes.toString('base64')}`, detail: 'original' } });
    }
    validateWebsiteVisionParts([{ role: 'user', content: parts }]);
    await transaction(pool, db => currentConversationImages(db, original, sources));
    return parts;
  } catch (error) {
    if (error instanceof ApiError && ['CONVERSATION_IMAGE_SOURCE_UNAVAILABLE', 'CONVERSATION_VISION_LIMIT',
      'WEBSITE_VISION_LIMIT', 'WEBSITE_VISION_INVALID', 'CONVERSATION_CONTEXT_REVOKED', 'JOB_INTERRUPTED'].includes(error.code)) throw error;
    return unavailable();
  } finally { store?.close(); }
}
