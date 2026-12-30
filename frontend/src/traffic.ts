import { useEffect, useRef } from 'react';
import { getCsrfToken, refreshCsrf } from './api';
import type { RouteState } from './routing';

export function referralChannel(referrer: string, origin: string) {
  if (!referrer) return 'direct';
  try {
    const ref = new URL(referrer);
    if (ref.origin === origin) return 'internal';
    if (/(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|baidu\.com|search\.yahoo\.com)$/.test(ref.hostname)) return 'search';
    if (/(^|\.)(facebook\.com|instagram\.com|tiktok\.com|reddit\.com|linkedin\.com|x\.com|t\.co|youtube\.com|twitter\.com)$/.test(ref.hostname)) return 'social';
    return 'referral';
  } catch { return 'direct'; }
}

export function useTraffic(route: RouteState, ready: boolean) {
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || last.current===route.path || route.page==='not-found' || navigator.doNotTrack==='1' ||
        (navigator as Navigator & {globalPrivacyControl?:boolean}).globalPrivacyControl) return;
    const channel=last.current ? 'internal' : referralChannel(document.referrer,window.location.origin);
    const page=['terms','privacy'].includes(route.page) ? 'legal' :
      ['verify','reset','resend','forgot'].includes(route.page) ? 'auth' : route.page;
    const send=async()=>{
      if (document.visibilityState!=='visible' || last.current===route.path) return;
      last.current=route.path;
      try {
        // Share the app's existing startup CSRF request without blocking navigation.
        let token:string;
        try { token=getCsrfToken(); } catch { await refreshCsrf(); token=getCsrfToken(); }
        await fetch('/api/v1/traffic/view',{method:'POST',credentials:'same-origin',redirect:'error',
          referrerPolicy:'no-referrer',keepalive:true,headers:{'Content-Type':'application/json','X-CSRF-Token':token},
          body:JSON.stringify({id:crypto.randomUUID(),page,channel})});
      } catch { /* Analytics must not interrupt any merchant flow. */ }
    };
    void send();
    document.addEventListener('visibilitychange',send);
    return ()=>document.removeEventListener('visibilitychange',send);
  },[route,ready]);
}
