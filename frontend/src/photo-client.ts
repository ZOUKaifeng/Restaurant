import { ApiError, merchantRequest } from './api';
export interface PhotoCandidate {
  id: string; restaurant_id: string; source_asset_id: string | null; parent_candidate_id: string | null;
  status: 'queued' | 'running' | 'ready' | 'saved' | 'failed' | 'expired'; prompt: string; error_code: string | null;
  saved_asset_id: string | null; expires_at: string; original_url: string | null; preview_url: string | null;
}
export function readPhoto(value: unknown, rid: string): PhotoCandidate {
  const p = value as PhotoCandidate;
  if (!p || p.restaurant_id !== rid || !/^phc_[A-Za-z0-9_-]{24}$/.test(p.id) || (p.source_asset_id === null ? p.parent_candidate_id !== null : !/^ast_[A-Za-z0-9_-]{24}$/.test(p.source_asset_id)) ||
    !['queued','running','ready','saved','failed','expired'].includes(p.status) || typeof p.prompt !== 'string' || p.prompt.length > 2000 ||
    !Number.isFinite(Date.parse(p.expires_at)) || (p.error_code !== null && (typeof p.error_code !== 'string' || !/^[A-Z_]+$/.test(p.error_code))) ||
    (p.saved_asset_id !== null && !/^ast_[A-Za-z0-9_-]{24}$/.test(p.saved_asset_id)) ||
    (p.parent_candidate_id !== null && !/^phc_[A-Za-z0-9_-]{24}$/.test(p.parent_candidate_id)) ||
    p.original_url !== (p.source_asset_id === null ? null : `/api/v1/restaurants/${rid}/assets/${p.source_asset_id}/content`) ||
    p.preview_url !== (['ready','saved'].includes(p.status) ? `/api/v1/restaurants/${rid}/photo-candidates/${p.id}/content` : null)) throw new ApiError(502, 'RESPONSE_INVALID');
  return { id:p.id,restaurant_id:rid,source_asset_id:p.source_asset_id,parent_candidate_id:p.parent_candidate_id,status:p.status,
    prompt:p.prompt,error_code:p.error_code,saved_asset_id:p.saved_asset_id,expires_at:p.expires_at,original_url:p.original_url,preview_url:p.preview_url };
}
const base = (rid: string) => {
  if (!/^rst_[A-Za-z0-9_-]{24}$/.test(rid)) throw new ApiError(400,'REQUEST_INVALID');
  return `/restaurants/${rid}/photo-candidates`;
};
export const photoClient = {
  async get(rid: string, cid: string, signal?: AbortSignal): Promise<PhotoCandidate> {
    if (!/^phc_[A-Za-z0-9_-]{24}$/.test(cid)) throw new ApiError(400,'REQUEST_INVALID');
    const { data } = await merchantRequest(`${base(rid)}/${cid}`, { signal });
    const photo = readPhoto(data,rid);
    if (photo.id !== cid) throw new ApiError(502,'RESPONSE_INVALID');
    return photo;
  },
  async list(rid: string, signal?: AbortSignal): Promise<PhotoCandidate[]> {
    const { data } = await merchantRequest<{ items: unknown[] }>(base(rid), { signal });
    if (!Array.isArray(data?.items) || data.items.length > 50) throw new ApiError(502,'RESPONSE_INVALID');
    return data.items.map(item => readPhoto(item,rid));
  },
  async save(rid: string, cid: string, signal?: AbortSignal): Promise<PhotoCandidate> {
    if (!/^phc_[A-Za-z0-9_-]{24}$/.test(cid)) throw new ApiError(400,'REQUEST_INVALID');
    const { data } = await merchantRequest(`${base(rid)}/${cid}/save`, { method:'POST', body:{}, csrf:true, signal });
    const photo = readPhoto(data,rid);
    if (photo.id !== cid || photo.status !== 'saved') throw new ApiError(502,'RESPONSE_INVALID');
    return photo;
  },
};
