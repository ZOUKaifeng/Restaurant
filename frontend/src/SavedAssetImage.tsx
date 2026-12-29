import { useEffect, useRef, useState } from 'react';
import type { Asset } from './assets-types';
import { assetApi } from './asset-api';
import { ApiError } from './api';
import { thumbnailBlob } from './WebsiteAssetThumbnail';

// Read only visible thumbnails, using the same bounded download queue as the website preview.
export default function SavedAssetImage({ asset, alt, className, onError }: {
  asset: Asset; alt: string; className?: string; onError?: () => void;
}) {
  const target = useRef<HTMLSpanElement>(null);
  const [src, setSrc] = useState('');
  const [failed, setFailed] = useState(false);
  const latest = useRef({ asset, onError });
  latest.current = { asset, onError };
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const current = latest.current.asset;
    let url = '';
    setSrc(''); setFailed(false);
    async function load() {
      try {
        let thumb: Blob;
        try { thumb = await assetApi.content(current.restaurant_id, current, signal, 'thumbnail'); }
        catch (error) {
          // A previous API deployment rejects the new query parameter.
          if (!(error instanceof ApiError && error.status === 400 && error.code === 'REQUEST_INVALID') || signal.aborted) throw error;
          thumb = await thumbnailBlob(await assetApi.content(current.restaurant_id, current, signal), signal);
        }
        if (!signal.aborted) { url = URL.createObjectURL(thumb); setSrc(url); }
      } catch {
        if (!signal.aborted) { setFailed(true); latest.current.onError?.(); }
      }
    }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void load(); }
    }, { rootMargin: '200px' });
    if (observer && target.current) observer.observe(target.current);
    else void load();
    return () => {
      controller.abort(); observer?.disconnect();
      if (url) URL.revokeObjectURL(url);
    };
  }, [asset.id, asset.restaurant_id, asset.revision, asset.checksum, asset.status]);
  return src && !failed
    ? <img className={className} src={src} alt={alt} onError={() => { setFailed(true); onError?.(); }} />
    : <span className={className ?? 'asset-loading'} ref={target}>{failed ? 'Image unavailable' : '…'}</span>;
}
