import { useEffect, useRef } from 'react';

export interface WebsiteSelection {
  version: string;
  label: string;
  path: string;
}

// A separate, non-interactive copy is mounted only during selection. The normal
// customer preview keeps its opaque data URL and its original sandbox.
export default function WebsitePicker({ documentUrl, version, onPick }: {
  documentUrl: string; version: string; onPick: (selection: WebsiteSelection) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  const callback = useRef(onPick); callback.current = onPick;
  useEffect(() => {
    const iframe = frame.current;
    if (!iframe || !documentUrl.startsWith('data:text/html;charset=utf-8,')) return;
    const html = decodeURIComponent(documentUrl.slice(documentUrl.indexOf(',') + 1));
    const copy = new DOMParser().parseFromString(html, 'text/html');
    copy.querySelectorAll('script,form,iframe,object,embed,base,meta[http-equiv="refresh" i],.site-preview-reservation-note').forEach(el => el.remove());
    copy.querySelectorAll('[href]').forEach(el => el.removeAttribute('href'));
    const style = copy.createElement('style');
    style.textContent = '*{cursor:crosshair!important}[data-target],:focus-visible{outline:3px solid #007458!important;outline-offset:-3px!important;box-shadow:inset 0 0 0 100vmax #35ac8a26!important}';
    copy.head.append(style);
    const controller = new AbortController();
    const options = { capture:true, signal:controller.signal };
    iframe.addEventListener('load', () => {
      const doc = iframe.contentDocument;
      if (!doc?.body) return;
      const selector = 'h1,h2,h3,h4,h5,h6,p,li,a,img,button,figcaption,address,header,footer,section,nav,main,div,span';
      const target = (event: Event) => (event.target as Element)?.closest?.(selector);
      let marked: Element | null = null;
      doc.querySelectorAll('h1,h2,h3,h4,h5,h6,p,li,a,img,button,figcaption,address').forEach(el => el.setAttribute('tabindex','0'));
      doc.addEventListener('pointerover', event => {
        marked?.removeAttribute('data-target'); marked = target(event); marked?.setAttribute('data-target','');
      }, options);
      const pick = (event: Event) => {
        event.preventDefault(); event.stopPropagation();
        const el = target(event);
        if (!el) return;
        const path: string[] = [];
        for (let node: Element | null = el; node?.parentElement && node !== doc.body && path.length < 6; node = node.parentElement) {
          const index = Array.from(node.parentElement.children).indexOf(node) + 1;
          path.unshift(node.localName + ':nth-child(' + index + ')');
        }
        const text = el.localName === 'img' ? 'Image · ' + (el.getAttribute('alt') ?? '') : el.textContent;
        const label = (text || el.localName).replace(/\s+/g,' ').trim().slice(0,100);
        callback.current({ version, label, path:path.join(' > ') });
      };
      doc.addEventListener('click',pick,options);
      doc.addEventListener('keydown',e => { if (e.key === 'Enter' || e.key === ' ') pick(e); },options);
    }, { once:true, signal:controller.signal });
    iframe.srcdoc = '<!doctype html>' + copy.documentElement.outerHTML;
    return () => controller.abort();
  }, [documentUrl, version]);
  return <iframe ref={frame} sandbox="allow-same-origin" referrerPolicy="no-referrer" title="Choose an element to edit" />;
}
