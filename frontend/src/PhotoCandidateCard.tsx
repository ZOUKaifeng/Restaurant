import PhotoLayoutSelect from './PhotoLayoutSelect';
import { defaultLayout, type PhotoLayout } from './photo-placement';
import type { Asset } from './assets-types';
import SavedAssetImage from './SavedAssetImage';
import { useEffect, useRef, useState } from 'react';
import { photoClient, type PhotoCandidate } from './photo-client';
import { ApiError, onSessionExpired } from './api';
import './photo-candidates.css';

export default function PhotoCandidateCard({ restaurantId, candidateId, assets, filesLoading, active, busy, onSaved, onAdjust, onSavingChange, onUse }: {
  assets?: Asset[];
  filesLoading?: boolean;
  restaurantId: string; candidateId: string; active: boolean; busy: boolean;
  onSaved: () => void; onAdjust: (photo: PhotoCandidate, preset: string) => void;
  onSavingChange?: (saving:boolean) => void;
  onUse?: (id: string, original: string | null, layout?: PhotoLayout) => Promise<void>;
}) {
  const [layouts, setLayouts] = useState<Record<string, PhotoLayout>>({});
  const [preset,setPreset] = useState('Professional');
  const [photo,setPhoto] = useState<PhotoCandidate|null>(null), [error,setError] = useState(''), [saving,setSaving] = useState(false);
  const [reload,setReload] = useState(0), [expired,setExpired] = useState(false), [imageError,setImageError] = useState(false);
  const flight = useRef<AbortController|null>(null);
  const card = useRef<HTMLElement>(null);
  const notified = useRef<string|null>(null);
  const observedStatus = useRef<PhotoCandidate['status'] | null>(null), saveUnconfirmed = useRef(false);
  const savedCallback = useRef(onSaved); savedCallback.current = onSaved;
  useEffect(() => onSessionExpired(() => { setExpired(true); setPhoto(null); flight.current?.abort(); }), []);
  useEffect(() => {
    setPhoto(null); setError(''); setImageError(false); setSaving(false); notified.current=null;
    observedStatus.current = null; saveUnconfirmed.current = false;
    return () => { if (flight.current) onSavingChange?.(false); flight.current?.abort(); flight.current=null; };
  },[restaurantId,candidateId]);
  useEffect(() => {
    if (!active && flight.current) { flight.current.abort(); flight.current = null; setSaving(false); onSavingChange?.(false); }
  }, [active]);
  useEffect(() => {
    if (!active || expired) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const value = await photoClient.get(restaurantId,candidateId,controller.signal);
        if (controller.signal.aborted) return;
        setPhoto(value); setError('');
        const newlySaved = saveUnconfirmed.current || observedStatus.current !== null && observedStatus.current !== 'saved';
        observedStatus.current = value.status;
        if (value.status === 'saved') {
          saveUnconfirmed.current = false;
          if (newlySaved && notified.current !== value.id) { notified.current = value.id; savedCallback.current(); }
        }
        if (['queued','running'].includes(value.status)) timer=setTimeout(() => void load(),3000);
      } catch { if (!controller.signal.aborted) setError('Could not read the photo result. Check again.'); }
    }
    // History can contain many saved images. Start reads as each card approaches the viewport.
    const observer = card.current && typeof IntersectionObserver !== 'undefined' ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting) && !controller.signal.aborted) {
        observer?.disconnect(); void load();
      }
    }, { rootMargin: '240px' }) : null;
    if (observer && card.current) observer.observe(card.current);
    else void load();
    return () => { observer?.disconnect(); controller.abort(); if(timer)clearTimeout(timer); };
  },[restaurantId,candidateId,active,expired,reload]);
  async function save(apply = false) {
    if (!active || expired || busy || flight.current || !photo || (photo.status !== 'ready' && !(apply && photo.status === 'saved'))) return;
    const controller=new AbortController(); flight.current=controller; setSaving(true); onSavingChange?.(true); setError('');
    try {
      if (photo.status !== 'saved') saveUnconfirmed.current = true;
      const result=photo.status === 'saved' ? photo : await photoClient.save(restaurantId,candidateId,controller.signal);
      if(controller.signal.aborted)return;
      setPhoto(result); notified.current=result.id; observedStatus.current=result.status; saveUnconfirmed.current=false;
      if (apply && result.saved_asset_id && onUse) {
        if (layout) await onUse(result.saved_asset_id, result.source_asset_id, layout);
        else await onUse(result.saved_asset_id, result.source_asset_id);
      }
      else savedCallback.current();
    } catch(e) {
      if(!controller.signal.aborted) setError(e instanceof ApiError && e.code === 'ASSET_QUOTA_EXCEEDED'
        ? 'Your asset library is full. Free some space before saving.'
        : 'Save was not confirmed. Check result; saving this same candidate again will not create a duplicate.');
    } finally { if(flight.current===controller){flight.current=null;onSavingChange?.(false);if(!controller.signal.aborted)setSaving(false);} }
  }
  if (!active || expired) return null;
  const original = assets?.find(asset => asset.id === photo?.source_asset_id);
  const saved = assets?.find(asset => asset.id === photo?.saved_asset_id && asset.status === 'ready');
  const layout = photo && (layouts[photo.id] ?? defaultLayout(original ?? saved));
  const illustration = photo?.source_asset_id === null;
  const usable=!!photo && ['ready','saved'].includes(photo.status);
  const waitingForSource = filesLoading && !illustration && !original;
  const previewLabel = illustration ? 'AI illustration preview' : 'AI optimized candidate';
  return <section ref={card} className="photo-candidate" aria-label="AI photo result">
    {photo && <header>{illustration ? <><strong>AI illustration</strong><span>Artwork for your website · not a real photo</span></> : <><strong>Photo enhancement</strong><span>AI optimized · review against the original</span></>}</header>}
    {usable && <div key={reload} className="photo-comparison">{photo.original_url && <figure>{original ? <SavedAssetImage asset={original} alt="Original restaurant photo" onError={()=>setImageError(true)} /> : filesLoading ? <span>Loading photo…</span> : <img src={photo.original_url} alt="Original restaurant photo" loading="lazy" onError={()=>setImageError(true)} />}<figcaption>Original</figcaption></figure>}
      <figure>{saved ? <SavedAssetImage asset={saved} alt={previewLabel} onError={()=>setImageError(true)} />
        : filesLoading && photo.status === 'saved' ? <span>Loading photo…</span>
        : <img src={photo.preview_url!} alt={previewLabel} loading="lazy" onError={()=>setImageError(true)} />}
        <figcaption>{illustration ? 'Illustration preview' : 'Optimized candidate'}</figcaption></figure></div>}
    {!photo && !error && <p role="status">Reading photo result…</p>}
    {photo && ['queued','running'].includes(photo.status) && <p role="status">{illustration ? 'Drawing your illustration…' : 'Improving your photo…'} You can return to this conversation to check the result.</p>}
    {photo?.status==='failed' && <p role="alert">The photo could not be completed. No automatic retry.{photo.error_code && ` (${photo.error_code})`}</p>}
    {photo?.status==='expired' && <p>This unsaved candidate has expired.{!illustration && ' Your original photo is still in the library.'}</p>}
    {photo?.status==='ready' && <p>{illustration ? 'Review the artwork before saving.' : 'Check the food, portions, text and space before saving.'} Not in your library yet. Available until {new Date(photo.expires_at).toLocaleDateString()}.</p>}
    {photo?.status==='saved' && <p role="status">Saved to assets.</p>}
    {imageError && <p role="alert">A photo could not be displayed. <button type="button" onClick={()=>{ setImageError(false); setReload(v=>v+1); }}>Reload images</button></p>}
    {error && <p role="alert">{error}</p>}
    {usable && onUse && <p>{photo.status === 'saved' ? 'Use on website creates an unpublished draft from the latest design.' : 'Use on website saves this image and creates an unpublished draft.'}</p>}
    {usable && onUse && layout && <PhotoLayoutSelect layout={layout} disabled={busy || saving || imageError}
      onChange={next => setLayouts(old => ({ ...old, [photo.id]: next }))} />}
    <div className="photo-actions">
      {usable && onUse && <button className="agent-send" type="button" disabled={busy||saving||imageError||waitingForSource} onClick={()=>void save(true)}>Use on website</button>}
      {photo?.status==='ready' && <button type="button" disabled={busy||saving||imageError||waitingForSource} onClick={()=>void save()}>{saving?'Saving…':'Save to assets'}</button>}
      {usable && !illustration && <div className="photo-adjust">
        <select aria-label="Enhancement style" disabled={busy||saving} value={preset} onChange={e=>setPreset(e.target.value)}>
          <option>Natural</option><option>Professional</option><option>Editorial</option>
        </select>
        <button type="button" disabled={busy||saving} onClick={()=>onAdjust(photo,preset)}>Continue adjusting</button>
      </div>}
      {(error || photo?.status==='failed') && <button type="button" disabled={saving} onClick={()=>setReload(v=>v+1)}>Check result</button>}</div>
  </section>;
}
