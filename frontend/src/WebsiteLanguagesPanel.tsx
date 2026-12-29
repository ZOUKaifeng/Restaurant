import { useEffect, useRef, useState } from 'react';
import { ApiError, merchantRequest } from './api';
const languages = [{id:'en',name:'English'},{id:'zh-CN',name:'中文'},{id:'es',name:'Español'}];
type Texts = {name:string;description:string|null;cuisine_type:string|null;categories:Array<{name:string;items:Array<{name:string;description:string|null}>}>};
type Translation = {source_hash:string;content:Texts;confirmed:boolean};
type Settings = {primary_locale:string;source_locale:string;locales:string[];source:Texts;source_hash:string;translations:Record<string,Translation>;status:Record<string,string>};
export default function WebsiteLanguagesPanel({restaurantId,active,busy,onSaved,onDirtyChange}:{restaurantId:string;active:boolean;busy:boolean;onSaved:()=>Promise<void>;onDirtyChange:(value:boolean)=>void}){
  const [saved,setSaved]=useState<Settings|null>(null),[draft,setDraft]=useState<Settings|null>(null),[etag,setEtag]=useState('');
  const [error,setError]=useState(''),[pending,setPending]=useState(false),[reload,setReload]=useState(0),[notice,setNotice]=useState('');
  const flight=useRef<AbortController|null>(null),callbacks=useRef({onSaved,onDirtyChange});callbacks.current={onSaved,onDirtyChange};
  const dirty=!!saved&&JSON.stringify(saved)!==JSON.stringify(draft);
  useEffect(()=>{callbacks.current.onDirtyChange(dirty);},[dirty]);
  useEffect(()=>{
    const controller=new AbortController();
    void merchantRequest<Settings>(`/restaurants/${restaurantId}/website-languages`,{signal:controller.signal}).then(({data,headers})=>{
      if(controller.signal.aborted)return;
      if(!Array.isArray(data.locales)||!data.source||!data.translations||!data.status)throw new Error();
      const version=headers.get('X-Resource-ETag')??headers.get('ETag');if(!version)throw new Error();
      setSaved(data);setDraft(structuredClone(data));setEtag(version);setError('');
    }).catch(()=>{if(!controller.signal.aborted)setError('Could not load website languages. Reload to check saved data.');});
    return()=>{controller.abort();flight.current?.abort();flight.current=null;};
  },[restaurantId,reload]);
  useEffect(()=>()=>callbacks.current.onDirtyChange(false),[]);
  useEffect(()=>{if(!active&&flight.current){flight.current.abort();flight.current=null;setPending(false);setError('Save was interrupted. Reload to check the saved result.');}},[active]);
  const locked=!active||busy||pending;
  function change(fn:(next:Settings)=>void){if(!draft||locked)return;const next=structuredClone(draft);fn(next);setDraft(next);setNotice('');}
  function edit(locale:string,fn:(text:Texts)=>void){change(next=>{const t=next.translations[locale];fn(t.content);t.confirmed=false;});}
  async function save(){
    if(!draft||locked||flight.current)return;
    const controller=new AbortController();flight.current=controller;setPending(true);setError('');
    try{
      const {data,headers}=await merchantRequest<Settings>(`/restaurants/${restaurantId}/website-languages`,{method:'PUT',csrf:true,signal:controller.signal,headers:{'If-Match':etag},body:{primary_locale:draft.primary_locale,locales:draft.locales,source_hash:draft.source_hash,translations:draft.translations}});
      if(controller.signal.aborted)return;
      setSaved(data);setDraft(structuredClone(data));setEtag(headers.get('X-Resource-ETag')??headers.get('ETag')??'');callbacks.current.onDirtyChange(false);
      setNotice('Languages saved. Generate a new preview and review it before publishing.');await callbacks.current.onSaved();
    }catch(e){if(!controller.signal.aborted)setError(e instanceof ApiError&&[409,412].includes(e.status)?'Source data changed. Reload and review translations against the current source.':'Save was not confirmed. Reload to check the result before saving again.');}
    finally{if(flight.current===controller){flight.current=null;if(!controller.signal.aborted)setPending(false);}}
  }
  return <section aria-label="Website languages" className="agent-language-settings">
    <p>Choose the languages visitors can use. Chat language is independent. Adding a language does not call AI or publish a website.</p>
    {error&&<p role="alert">{error}</p>}{notice&&<p role="status">{notice}</p>}
    {draft&&<fieldset disabled={locked}>
      <label>Default website language<select value={draft.primary_locale} onChange={e=>change(next=>{next.primary_locale=e.target.value;if(!next.locales.includes(e.target.value))next.locales.push(e.target.value);})}>{languages.map(l=><option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
      <p>Original content language: {languages.find(l=>l.id===draft.source_locale)?.name??draft.source_locale}. Original text stays in Info and Menu.</p>
      {languages.map(l=><label key={l.id} className="agent-check"><input type="checkbox" checked={draft.locales.includes(l.id)} disabled={locked||l.id===draft.primary_locale} onChange={e=>change(next=>{next.locales=e.target.checked?[...next.locales,l.id]:next.locales.filter(v=>v!==l.id);})}/>{l.name}</label>)}
      {draft.locales.filter(locale=>locale!==draft.source_locale).map(locale=>{
        const t=draft.translations[locale],stale=t&&t.source_hash!==draft.source_hash;
        return <details key={locale} open><summary>{languages.find(l=>l.id===locale)?.name} · {stale?'Needs review':t?.confirmed?'Reviewed':t?'Draft':'Translation needed'}</summary>
          <p>Prices, contact details and opening hours remain shared. Translate the text below, then confirm it against the original.</p>
          {(!t||stale)&&<button type="button" onClick={()=>change(next=>{next.translations[locale]={content:structuredClone(next.source),source_hash:next.source_hash,confirmed:false};})}>{stale?'Restart from current original':'Add translation draft'}</button>}
          {t&&!stale&&<>
            {(['name','description','cuisine_type'] as const).map(key=><label key={key}>{key==='name'?'Restaurant name':key==='description'?'Description':'Cuisine'}<small>Original: {draft.source[key]??'—'}</small><textarea value={t.content[key]??''} maxLength={key==='description'?2000:key==='name'?150:100} onChange={e=>edit(locale,text=>{if(key==='name')text.name=e.target.value;else text[key]=e.target.value||null;})}/></label>)}
            {t.content.categories.map((c,ci)=><div key={ci}><label>Category · {draft.source.categories[ci]?.name}<input maxLength={150} value={c.name} onChange={e=>edit(locale,text=>{text.categories[ci].name=e.target.value;})}/></label>{c.items.map((item,ii)=><div key={ii}><label>Dish · {draft.source.categories[ci]?.items[ii]?.name}<input maxLength={200} value={item.name} onChange={e=>edit(locale,text=>{text.categories[ci].items[ii].name=e.target.value;})}/></label><label>Description · {draft.source.categories[ci]?.items[ii]?.description??'—'}<textarea maxLength={1000} value={item.description??''} onChange={e=>edit(locale,text=>{text.categories[ci].items[ii].description=e.target.value||null;})}/></label></div>)}</div>)}
            <label className="agent-check"><input type="checkbox" checked={t.confirmed} onChange={e=>change(next=>{next.translations[locale].confirmed=e.target.checked;})}/>I reviewed this translation against the original, including dish names and descriptions.</label>
          </>}
        </details>;
      })}
      <button type="button" disabled={locked||!dirty||!!error} onClick={()=>void save()}>{pending?'Saving…':'Save website languages'}</button>
    </fieldset>}
    <button type="button" disabled={locked} onClick={()=>{setPending(false);setReload(v=>v+1);setNotice('');}}>Discard edits and reload languages</button>
  </section>;
}
