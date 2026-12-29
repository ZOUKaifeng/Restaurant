import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Config } from './config.js';
import { audit, transaction } from './db.js';
import { ApiError } from './errors.js';
import { requireSession, requireWrite, lockAuthenticated } from './security.js';
import { ownedWebsiteRestaurant } from './website-access.js';
import { readMenuDraft } from './menu-access.js';
import { requireContentIdle } from './restaurant-content.js';

export const siteLocales = ['en','zh-CN','es'] as const;
export type SiteLocale = typeof siteLocales[number];
export const languageNames: Record<SiteLocale,string> = {en:'English','zh-CN':'中文',es:'Español'};
export interface TranslationText {
  name: string; description: string | null; cuisine_type: string | null;
  categories: Array<{name:string;items:Array<{name:string;description:string|null}>}>;
}
export interface LanguageSettings {
  source_locale?: string; locales: SiteLocale[];
  translations: Partial<Record<SiteLocale,{source_hash:string;content:TranslationText;confirmed:boolean}>>;
}
export function translationSource(r: {name:string;description:string|null;cuisine_label?:string|null;cuisine_type?:string|null}, menu: any): TranslationText {
  return {name:r.name,description:r.description,cuisine_type:r.cuisine_label ?? r.cuisine_type ?? null,
    categories: (menu?.categories ?? []).map((c:any)=>({name:c.name,items:c.items.map((i:any)=>({name:i.name,description:i.description}))}))};
}
export function translationHash(source: TranslationText) {return createHash('sha256').update(JSON.stringify(source)).digest('hex');}
export function validateTranslation(value: unknown, source: TranslationText): TranslationText {
  const obj=(v:unknown,keys:string[])=>{
    if(!v || typeof v!=='object' || Array.isArray(v) || Object.keys(v).length!==keys.length || keys.some(k=>!Object.hasOwn(v,k))) throw new ApiError(422,'TRANSLATION_INVALID');
    return v as Record<string,any>;
  };
  const text=(v:unknown,max:number,nullable=false):string|null=>{
    if(nullable && v===null)return null;
    if(typeof v!=='string'||!v.trim()||v.length>max||/[\u0000-\u0008]/.test(v))throw new ApiError(422,'TRANSLATION_INVALID');return v.trim();
  };
  const v=obj(value,['name','description','cuisine_type','categories']);
  if(!Array.isArray(v.categories)||v.categories.length!==source.categories.length)throw new ApiError(422,'TRANSLATION_MENU_MISMATCH');
  return {name:text(v.name,150)!,description:text(v.description,2000,true),cuisine_type:text(v.cuisine_type,100,true),
    categories:v.categories.map((raw:any,ci:number)=>{const c=obj(raw,['name','items']);
      if(!Array.isArray(c.items)||c.items.length!==source.categories[ci]!.items.length)throw new ApiError(422,'TRANSLATION_MENU_MISMATCH');
      return {name:text(c.name,150)!,items:c.items.map((raw:any)=>{const i=obj(raw,['name','description']);return {name:text(i.name,200)!,description:text(i.description,1000,true)};})};})};
}
export function languageView(r:{primary_locale:string;website_languages?:LanguageSettings},source:TranslationText){
  const settings=r.website_languages ?? {locales:[],translations:{}};
  const locales=[...new Set([r.primary_locale,...settings.locales])].filter(v=>siteLocales.includes(v as SiteLocale)) as SiteLocale[];
  const hash=translationHash(source);
  const sourceLocale=settings.source_locale??r.primary_locale;
  return {primary_locale:r.primary_locale,source_locale:sourceLocale,locales,source,source_hash:hash,translations:settings.translations,
    status:Object.fromEntries(locales.map(locale=>[locale,locale===sourceLocale?'source':!settings.translations[locale]?'missing':settings.translations[locale]!.source_hash!==hash?'stale':settings.translations[locale]!.confirmed?'confirmed':'draft']))};
}
export function requireWebsiteTranslations(r:{primary_locale:string;website_languages?:LanguageSettings},source:TranslationText){
  if(!r.website_languages?.locales.length)return;
  const view=languageView(r,source);
  if(view.locales.some(locale=>!['source','confirmed'].includes(view.status[locale]!)))throw new ApiError(409,'WEBSITE_TRANSLATION_REQUIRED');
}
export function registerWebsiteLanguages(app:FastifyInstance,pool:Pool,config:Config){
  const url='/api/v1/restaurants/:restaurantId/website-languages';
  for(const method of ['GET','PUT'] as const)app.route({method,url,bodyLimit:250000,handler:async(request,reply)=>{
    const session=method==='PUT'?(await requireWrite(pool,config,request))!:await requireSession(pool,config,request);
    const rid=(request.params as {restaurantId:string}).restaurantId;
    if(!/^rst_[A-Za-z0-9_-]{24}$/.test(rid)||Object.keys(request.query as object).length)throw new ApiError(400);
    return transaction(pool,async db=>{
      await lockAuthenticated(db,config,session);
      const r=await ownedWebsiteRestaurant(db,session.user.id,rid,true);
      if(!['active','draft'].includes(r.status))throw new ApiError(409,'RESTAURANT_UNAVAILABLE');
      const menu=await readMenuDraft(db,rid),source=translationSource(r,menu?.status==='confirmed'?menu.data:null);
      if(method==='PUT'){
        if(request.headers['if-match']!==`"restaurant-${rid}-v${r.revision}"`)throw new ApiError(request.headers['if-match']?412:428,'RESTAURANT_REVISION_CONFLICT');
        const body=request.body as any;
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).sort().join(',')!=='locales,primary_locale,source_hash,translations'||!siteLocales.includes(body.primary_locale)||!Array.isArray(body.locales)||body.locales.length<1||body.locales.length>3||new Set(body.locales).size!==body.locales.length||body.locales.some((v:any)=>!siteLocales.includes(v))||!body.locales.includes(body.primary_locale))throw new ApiError(422,'LANGUAGES_INVALID');
        if(body.source_hash!==translationHash(source))throw new ApiError(409,'TRANSLATION_SOURCE_CHANGED');
        if(!body.translations||typeof body.translations!=='object'||Array.isArray(body.translations)||Object.keys(body.translations).some(k=>!siteLocales.includes(k as SiteLocale)))throw new ApiError(422,'TRANSLATION_INVALID');
        const translations:LanguageSettings['translations']={};
        for(const locale of siteLocales){const t=body.translations[locale];if(!t)continue;
          if(typeof t!=='object'||Array.isArray(t)||Object.keys(t).sort().join(',')!=='confirmed,content,source_hash'||typeof t.confirmed!=='boolean'||typeof t.source_hash!=='string'||!/^[a-f0-9]{64}$/.test(t.source_hash))throw new ApiError(422,'TRANSLATION_INVALID');
          if(t.source_hash!==translationHash(source)){ // retain historical drafts, never bless stale content
            if(!isDeepStrictEqual(t,r.website_languages?.translations[locale]))throw new ApiError(409,'TRANSLATION_SOURCE_CHANGED');
            translations[locale]=t;continue;
          }
          translations[locale]={content:validateTranslation(t.content,source),source_hash:t.source_hash,confirmed:t.confirmed};
        }
        if(r.revision>=2147483646)throw new ApiError(412,'RESTAURANT_REVISION_CONFLICT');
        await requireContentIdle(db,rid);
        const settings={source_locale:r.website_languages?.source_locale??r.primary_locale,locales:body.locales,translations};
        await db.query('UPDATE restaurants SET primary_locale=$2,website_languages=$3,revision=revision+1,updated_at=now() WHERE id=$1',[rid,body.primary_locale,settings]);
        await audit(db,session.user.id,'update_restaurant',rid,request.id,['primary_locale','website_languages'],rid);
        r.primary_locale=body.primary_locale;r.website_languages=settings;r.revision++;
      }
      reply.header('ETag',`"restaurant-${rid}-v${r.revision}"`);
      return languageView(r,source);
    });
  }});
}
