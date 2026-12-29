import { useEffect, useRef, useState } from 'react';
import { ApiError, merchantRequest } from './api';
import './website-domain.css';

type Domain = { id: string; hostname: string; status: 'pending'|'active'|'error'|'deleting';
  hostname_status: string; ssl_status: string; ownership_verified: boolean; dns_verified: boolean;
  checked_at: string|null; last_error: string|null; url: string|null;
  records: Array<{type:string;name:string;value:string}> };
type State = { available: boolean; domain: Domain|null };
const messages: Record<string,string> = {
  DOMAIN_INVALID: 'Enter a hostname such as www.restaurant.com, without https:// or a path.',
  DOMAIN_RESERVED: 'Use your restaurant’s own domain, not a platform address.',
  DOMAIN_ALREADY_BOUND: 'This domain or restaurant already has a binding. Disconnect the current binding first.',
  DOMAIN_BUSY: 'A check is already running. Please try again shortly.',
  DOMAIN_CHANGED: 'The binding changed. Reload to see its current state.',
  DOMAINS_UNCONFIGURED: 'Custom domains are not available yet.',
};
export default function WebsiteDomainPanel({ restaurantId, active }: {restaurantId:string;active:boolean}) {
  const [state,setState] = useState<State|null>(null), [hostname,setHostname] = useState('');
  const [error,setError] = useState(''), [notice,setNotice] = useState(''), [busy,setBusy] = useState(false);
  const [confirm,setConfirm] = useState(false), [reload,setReload] = useState(0), [open,setOpen] = useState(false);
  const flight = useRef<AbortController|null>(null);
  const mutation = useRef(0);
  const path = `/restaurants/${restaurantId}/website-domain`;
  useEffect(() => {
    if (!active || !open) return;
    const controller = new AbortController();
    let reading = false;
    async function read() {
      if (reading || flight.current) return;
      reading = true;
      const epoch = mutation.current;
      try {
        const {data} = await merchantRequest<State>(path, {signal:controller.signal,session:true});
        if (!controller.signal.aborted && epoch === mutation.current && !flight.current) { setState(data); setError(''); }
      } catch { if (!controller.signal.aborted) setError('Could not load domain settings. Reload to try again.'); }
      finally { reading = false; }
    }
    void read();
    const timer = window.setInterval(() => { if (!flight.current) void read(); }, 30000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [path,active,open,reload]);
  useEffect(() => () => { flight.current?.abort(); flight.current=null; }, [restaurantId,active]);
  useEffect(() => { setState(null);setHostname('');setConfirm(false);setBusy(false);setNotice(''); }, [restaurantId,active]);
  async function action(kind:'bind'|'check'|'disconnect') {
    if (!active || flight.current || !state?.available) return;
    mutation.current++;
    const controller = new AbortController();flight.current=controller;setBusy(true);setError('');setNotice('');
    try {
      const {data} = await merchantRequest<State>(`${path}/${kind}`, {method:'POST',csrf:true,session:true,signal:controller.signal,
        body:kind==='bind'?{hostname:hostname.trim()}:{id:state.domain?.id}});
      if (!controller.signal.aborted) {setState(data);setConfirm(false);if(kind==='disconnect')setNotice('Domain disconnected. Remove its DNS records at your domain provider. Your platform website is unchanged.');}
    } catch(e) {
      if (!controller.signal.aborted) setError(e instanceof ApiError&&messages[e.code] ? messages[e.code] : 'The operation was not confirmed. Reload to check the saved state; DNS and certificate changes may take time.');
    } finally {if(flight.current===controller){flight.current=null;setBusy(false);}}
  }
  const d=state?.domain;
  async function copy(value:string) {try{await navigator.clipboard.writeText(value);setNotice('Copied.');}catch{setNotice('Select and copy the value manually.');}}
  return <details className="website-domain" onToggle={event => setOpen(event.currentTarget.open)}><summary>Custom domain</summary>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    <button type="button" disabled={busy||!active} onClick={()=>setReload(n=>n+1)}>Reload status</button>
    {!state&&!error&&<p>Loading domain settings…</p>}
    {state&&!state.available&&<p>Custom domains are not available yet. Your platform website link remains available.</p>}
    {state?.available&&!d&&<form onSubmit={e=>{e.preventDefault();void action('bind');}}>
      <label>Restaurant domain<input required type="text" placeholder="www.restaurant.com" maxLength={253} value={hostname} disabled={busy||!active} onChange={e=>setHostname(e.target.value)}/></label>
      <p>Use a www or other subdomain you own. You will need access to its DNS settings. Publish your website before testing the connected domain.</p>
      <button type="submit" disabled={busy||!active||!hostname.trim()}>{busy?'Saving…':'Connect domain'}</button>
    </form>}
    {d&&<>
      <p><strong>{d.hostname}</strong> · {d.status==='active'?'Connected':d.status==='deleting'?'Disconnecting':d.status==='error'?'Check needs attention':'Connection pending'}</p>
      {d.url&&d.url===`https://${d.hostname}/`&&<a href={d.url} target="_blank" rel="noopener noreferrer">Open website</a>}
      <ul><li>Ownership: {d.ownership_verified?'Verified':'Add the ownership TXT record'}</li><li>DNS routing: {d.dns_verified?'Verified':'Point your CNAME to the target below (DNS only)'}</li><li>Hostname: {d.hostname_status}</li><li>Certificate: {d.ssl_status}</li></ul>
      <p>Add these records at your domain provider. Copy each full name and value. Providers that append your domain automatically need only the relative name.</p>
      <p>First add the _tablefolk TXT and check the connection to obtain certificate records. For an existing website, wait for certificate and hostname activation before switching its CNAME. Keep verification records for ongoing checks and renewals.</p>
      <div className="website-domain-records">{d.records.map((r,i)=><div key={`${r.name}-${i}`}><strong>{r.type}</strong><label>Name<code>{r.name}</code><button type="button" onClick={()=>void copy(r.name)}>Copy name</button></label><label>Value<code>{r.value}</code><button type="button" onClick={()=>void copy(r.value)}>Copy value</button></label></div>)}</div>
      {!d.records.some(r=>r.name!==`_tablefolk.${d.hostname}`&&r.type==='TXT')&&d.ownership_verified&&<p>Certificate records may still be preparing. Check again shortly.</p>}
      {d.checked_at&&<p>Last checked: {new Date(d.checked_at).toLocaleString()}. Pending connections are checked automatically.</p>}
      <button type="button" disabled={busy||!active} onClick={()=>void action('check')}>{busy?'Working…':'Check connection'}</button>
      {!confirm?<button type="button" disabled={busy||!active} onClick={()=>setConfirm(true)}>Disconnect domain</button>:<div><p>Disconnect {d.hostname}? Visitors will no longer be able to use this address.</p><button type="button" disabled={busy||!active} onClick={()=>void action('disconnect')}>Confirm disconnect</button><button type="button" disabled={busy} onClick={()=>setConfirm(false)}>Keep domain</button></div>}
    </>}
  </details>;
}
