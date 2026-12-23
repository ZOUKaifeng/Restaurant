import { useEffect, useRef, useState } from 'react';
import { photoClient, type PhotoCandidate } from './photo-client';
import { ApiError, onSessionExpired } from './api';
import './photo-candidates.css';

export default function PhotoCandidateCard({ restaurantId, candidateId, active, busy, onSaved, onAdjust }: {
  restaurantId: string; candidateId: string; active: boolean; busy: boolean;
  onSaved: () => void; onAdjust: (photo: PhotoCandidate) => void;
}) {
  const [photo,setPhoto] = useState<PhotoCandidate|null>(null), [error,setError] = useState(''), [saving,setSaving] = useState(false);
  const [reload,setReload] = useState(0), [expired,setExpired] = useState(false), [imageError,setImageError] = useState(false);
  const flight = useRef<AbortController|null>(null);
  const notified = useRef<string|null>(null);
  const savedCallback = useRef(onSaved); savedCallback.current = onSaved;
  useEffect(() => onSessionExpired(() => { setExpired(true); setPhoto(null); flight.current?.abort(); }), []);
  useEffect(() => {
    setPhoto(null); setError(''); setImageError(false); setSaving(false); notified.current=null;
    return () => { flight.current?.abort(); flight.current=null; };
  },[restaurantId,candidateId,active]);
  useEffect(() => {
    if (!active || expired) return;
    const controller = new AbortController(); let timer: ReturnType<typeof setTimeout> | undefined;
    async function load() {
      try {
        const value = await photoClient.get(restaurantId,candidateId,controller.signal);
        if (controller.signal.aborted) return;
        setPhoto(value); setError('');
        if(value.status==='saved' && notified.current!==value.id){notified.current=value.id;savedCallback.current();}
        if (['queued','running'].includes(value.status)) timer=setTimeout(() => void load(),3000);
      } catch { if (!controller.signal.aborted) setError('Could not read the photo result. Check again.'); }
    }
    void load();
    return () => { controller.abort(); if(timer)clearTimeout(timer); };
  },[restaurantId,candidateId,active,expired,reload]);
  async function save() {
    if (!active || expired || busy || flight.current || photo?.status !== 'ready') return;
    const controller=new AbortController(); flight.current=controller; setSaving(true); setError('');
    try {
      const result=await photoClient.save(restaurantId,candidateId,controller.signal);
      if(controller.signal.aborted)return;
      setPhoto(result); notified.current=result.id; savedCallback.current();
    } catch(e) {
      if(!controller.signal.aborted) setError(e instanceof ApiError && e.code === 'ASSET_QUOTA_EXCEEDED'
        ? 'Your asset library is full. Free some space before saving.'
        : 'Save was not confirmed. Check result; saving this same candidate again will not create a duplicate.');
    } finally { if(flight.current===controller){flight.current=null;if(!controller.signal.aborted)setSaving(false);} }
  }
  if (!active || expired) return null;
  const usable=!!photo && ['ready','saved'].includes(photo.status);
  return <section className="photo-candidate" aria-label="AI photo result">
    <header><strong>Photo enhancement</strong><span>AI optimized · review against the original</span></header>
    {photo && <p className="photo-request">{photo.prompt}</p>}
    {usable && <div className="photo-comparison"><figure><img src={photo.original_url} alt="Original restaurant photo" loading="lazy" onError={()=>setImageError(true)} /><figcaption>Original</figcaption></figure>
      <figure><img src={photo.preview_url!} alt="AI optimized candidate" loading="lazy" onError={()=>setImageError(true)} /><figcaption>Optimized candidate</figcaption></figure></div>}
    {!photo && !error && <p role="status">Reading photo result…</p>}
    {photo && ['queued','running'].includes(photo.status) && <p role="status">Improving your photo… You can return to this conversation to check the result.</p>}
    {photo?.status==='failed' && <p role="alert">The photo could not be completed. No automatic retry.{photo.error_code && ` (${photo.error_code})`}</p>}
    {photo?.status==='expired' && <p>This unsaved candidate has expired. Your original photo is still in the library.</p>}
    {photo?.status==='ready' && <p>Check the food, portions, text and space before saving. Not in your library yet. Available until {new Date(photo.expires_at).toLocaleDateString()}.</p>}
    {photo?.status==='saved' && <p role="status">Saved to assets · your website has not changed.</p>}
    {imageError && <p role="alert">A photo could not be displayed. Reload the page before reviewing.</p>}
    {error && <p role="alert">{error}</p>}
    <div className="photo-actions">{photo?.status==='ready' && <button type="button" disabled={busy||saving||imageError} onClick={()=>void save()}>{saving?'Saving…':'Save to assets'}</button>}
      {usable && <button type="button" disabled={busy||saving} onClick={()=>onAdjust(photo)}>Continue adjusting</button>}
      {(error || photo?.status==='failed') && <button type="button" disabled={saving} onClick={()=>setReload(v=>v+1)}>Check result</button>}</div>
  </section>;
}
