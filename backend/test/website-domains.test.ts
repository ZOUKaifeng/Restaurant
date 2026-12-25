import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import type { Pool } from 'pg';
import { loadConfig, type Config } from '../src/config.js';
import { loadDomainConfig, normalizeDomain } from '../src/domain-config.js';
import { cloudflareProvider, dnsMatches, type CloudflareHostname, type DomainProvider, type DomainDns } from '../src/cloudflare-domains.js';
import { registerWebsiteDomains } from '../src/website-domains.js';
import { createSiteApp } from '../src/sites.js';
import { ApiError } from '../src/errors.js';
import { digest, csrf, SESSION_COOKIE } from '../src/security.js';
import { id } from '../src/db.js';
import { migrate } from '../scripts/migrate.js';
import { readTestDatabaseScope, createTestDatabasePools } from './database-scope.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';
import { PLATFORM_RESERVATION_PRIVACY_VERSION } from '../src/reservation-privacy.js';

let pool: Pool, owner: Pool, config: Config;
const api = Fastify();
let site: ReturnType<typeof createSiteApp>;
let remote: CloudflareHostname|null = null, providerCalls = 0, failDelete = false, failGet = false;
const txt = new Map<string,string[]>(), cnames = new Map<string,string[]>();
const provider: DomainProvider = {
  async find(host) {providerCalls++;return remote?.hostname===host?remote:null;},
  async create(host) {providerCalls++;remote={id:'a'.repeat(32),hostname:host,status:'pending',ssl:{status:'pending_validation',validation_records:[{txt_name:`_acme-challenge.${host}`,txt_value:'certificate-proof'}]}};return remote;},
  async get() {if(failGet)throw new Error('unavailable');return remote;},
  async remove() {if(failDelete)throw new Error('unavailable');remote=null;},
};
const dns: DomainDns = {async txt(name){return txt.get(name)??[];},async cname(name){return cnames.get(name)??[];}};
const tables = 'website_domains,photo_candidates,conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,reservations,reservation_events,reservation_access_tokens,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_upload_intents,asset_references,assets,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';
let ready=false;
before(async()=>{
  const scope=readTestDatabaseScope();({pool,owner}=await createTestDatabasePools(scope));await migrate(owner,'restaurant_test_app');
  await owner.query(`TRUNCATE ${tables}`);ready=true;
  config=loadConfig({NODE_ENV:'test',DATABASE_URL:scope.databaseUrl,APP_ORIGIN:'https://app.tablefolk.work',EMAIL_MODE:'disabled',STORAGE_MODE:'local',STORAGE_LOCAL_ROOT:'/tmp/tablefolk-domain-test-assets',TOKEN_PEPPER:'domain-test-pepper-'.repeat(4),CURSOR_SECRET:'domain-test-cursor-'.repeat(4),OUTBOX_ENCRYPTION_KEY:'a1'.repeat(32),SITE_HOSTED_ENABLED:'true',SITE_PUBLIC_ORIGIN:'https://sites.tablefolk.work',SITE_PORT:'4174',CUSTOM_DOMAINS_ENABLED:'true',CLOUDFLARE_ZONE_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'fixture-token',SITE_PROXY_SECRET:'b'.repeat(64),CUSTOM_DOMAIN_PLATFORM_DOMAIN:'tablefolk.work',CUSTOM_DOMAIN_CNAME_TARGET:'customers.tablefolk.work'});
  await api.register(cookie);
  api.setErrorHandler((e,_,reply)=>reply.code(e instanceof ApiError?e.status:503).send({code:e instanceof ApiError?e.code:'UNAVAILABLE'}));
  registerWebsiteDomains(api,pool,config,{provider,dns});await api.ready();site=createSiteApp({pool,config});await site.ready();
});
after(async()=>{await api.close();if(site)await site.close();if(ready)await owner.query(`TRUNCATE ${tables}`);if(pool)await pool.end();if(owner)await owner.end();});
async function fixture(name:string){
  const uid=id('usr'),rid=id('rst'),secret=randomBytes(32).toString('base64url'),hash=digest(config,secret,'session'),expires=new Date(Date.now()+3600000);
  await owner.query(`INSERT INTO users(id,email,email_normalized,email_verified_at,locale,status,terms_version,terms_accepted_at) VALUES($1,$2,$2,now(),'en','active','test',now())`,[uid,`${uid}@example.com`]);
  await owner.query(`INSERT INTO auth_sessions(id,user_id,session_secret_hash,expires_at) VALUES($1,$2,$3,$4)`,[id('ses'),uid,hash,expires]);
  await owner.query(`INSERT INTO restaurants(id,created_by_user_id,create_idempotency_key,create_request_fingerprint,slug,name,primary_locale,timezone,currency_code,reservation_enabled,privacy_notice_version) VALUES($1,$2,$3,'test',$4,$4,'en','UTC','USD',true,$5)`,[rid,uid,id('create'),name,PLATFORM_RESERVATION_PRIVACY_VERSION]);
  await owner.query(`INSERT INTO restaurant_members(id,restaurant_id,user_id,role) VALUES($1,$2,$3,'owner')`,[id('mem'),rid,uid]);
  for(let d=1;d<=7;d++)await owner.query(`INSERT INTO opening_hours(id,restaurant_id,weekday,opens_at_local,closes_at_local,closes_day_offset,accepts_requests,sort_order) VALUES($1,$2,$3,'00:00','23:59',0,true,0)`,[id('hrs'),rid,d]);
  const version=await insertGeneratedWebsiteFixture(owner,rid,1);
  await owner.query(`INSERT INTO website_publications(restaurant_id,published_version_id,slug,deployment_mode,revision) VALUES($1,$2,$3,'hosted',1)`,[rid,version.id,name]);
  return {rid,name,headers:{cookie:`${SESSION_COOKIE}=${secret}`,origin:config.appOrigin,'x-csrf-token':csrf(config,`session:${hash}`,expires)}};
}
test('normalization rejects URL injection, private hosts and wildcard domains',()=>{
  assert.equal(normalizeDomain('WWW.Restaurant.COM'),'www.restaurant.com');assert.equal(normalizeDomain('餐厅.com'),'xn--imr513n.com');
  for(const host of ['https://a.com','foo.com/path','a.com:443','*.a.com','127.0.0.1','a.local','a.com.','a..com','a.com@b.com','a.com%2f',' a.com'])assert.throws(()=>normalizeDomain(host));
  assert.equal(loadDomainConfig({},false),undefined);assert.throws(()=>loadDomainConfig({CUSTOM_DOMAINS_ENABLED:'true'},false));
});
test('CNAME chains are bounded and require the exact target',async()=>{
  assert.equal(await dnsMatches({txt:dns.txt,async cname(){return ['unrelated.com'];}},'a.com','customers.tablefolk.work'),false);
  assert.equal(await dnsMatches({txt:dns.txt,async cname(host){return [host==='a.com'?'alias.com':'customers.tablefolk.work'];}},'a.com','customers.tablefolk.work'),true);
});
test('real database binding lifecycle, authorization, tenant routing, reservations and failure recovery',async()=>{
  const a=await fixture('domain-one'),b=await fixture('domain-two');const path=`/api/v1/restaurants/${a.rid}/website-domain`;
  const post=(action:string,payload:Record<string,unknown>,headers=a.headers)=>api.inject({method:'POST',url:`${path}/${action}`,headers,payload});
  assert.equal((await api.inject({url:path})).statusCode,401);
  assert.equal((await api.inject({url:path,headers:b.headers})).statusCode,404);
  assert.equal((await post('bind',{hostname:'www.restaurant.com'},{...a.headers,origin:'https://evil.com'})).statusCode,403);
  assert.equal((await post('bind',{hostname:'sites.tablefolk.work'})).statusCode,422);
  const bound=await post('bind',{hostname:'www.restaurant.com'});assert.equal(bound.statusCode,200,bound.body);
  const binding=bound.json().domain;assert.equal(binding.status,'pending');assert.equal(providerCalls,0);
  assert.equal((await post('bind',{hostname:'www.restaurant.com'})).json().domain.id,binding.id);
  const conflict=await api.inject({method:'POST',url:`/api/v1/restaurants/${b.rid}/website-domain/bind`,headers:b.headers,payload:{hostname:'www.restaurant.com'}});assert.equal(conflict.statusCode,409);
  await post('check',{id:binding.id});assert.equal(providerCalls,0,'no cloud resources before ownership proof');
  txt.set(binding.records[0].name,[binding.records[0].value]);
  const pending=await post('check',{id:binding.id});assert.equal(pending.statusCode,200,pending.body);assert.equal(pending.json().domain.records.length,3);
  remote!.status='active';remote!.ssl!.status='active';
  const noDns=await post('check',{id:binding.id});assert.equal(noDns.json().domain.status,'pending');
  cnames.set(binding.hostname,['customers.tablefolk.work']);
  const connected=await post('check',{id:binding.id});assert.equal(connected.json().domain.status,'active');
  const gateway={'x-analytics-test':'1',host:'sites.tablefolk.work','x-tablefolk-host':binding.hostname,'x-tablefolk-proxy-key':config.domains!.proxySecret};
  assert.equal((await site.inject({url:'/',headers:{...gateway,'x-tablefolk-proxy-key':'bad'}})).statusCode,403);
  const home=await site.inject({url:'/',headers:gateway});assert.equal(home.statusCode,200,home.body);assert.match(home.body,/rel="canonical" href="https:\/\/www.restaurant.com\/"/);
  assert.equal((await site.inject({url:`/s/${b.name}`,headers:gateway})).statusCode,404);
  assert.equal((await site.inject({url:`/s/${b.name}/reserve`,headers:gateway})).statusCode,404);
  assert.equal((await site.inject({url:`/s/${a.name}/go/reserve`,headers:gateway})).statusCode,303);
  assert.equal((await site.inject({url:`/s/${a.name}/reserve`,headers:gateway})).statusCode,200);
  const date=new Date(Date.now()+86400000).toISOString().slice(0,10);
  const form=new URLSearchParams({guest_name:'Test guest',guest_email:'guest@example.com',guest_phone:'',local_date:date,local_time:'18:00',party_size:'2',privacy_consent:'true',privacy_notice_version:PLATFORM_RESERVATION_PRIVACY_VERSION,idempotency_key:id('request')}).toString();
  const submit=(origin:string)=>site.inject({method:'POST',url:`/s/${a.name}/reserve`,headers:{...gateway,origin,'content-type':'application/x-www-form-urlencoded'},payload:form});
  assert.equal((await submit('https://evil.com')).statusCode,403);
  const reserved=await submit('https://www.restaurant.com');assert.equal(reserved.statusCode,201,reserved.body);
  const token=/href="(\/r\/[A-Za-z0-9_-]{43})"/.exec(reserved.body)![1]!;
  assert.equal((await site.inject({url:token,headers:gateway})).statusCode,200);
  // A token from another restaurant must not be viewable or cancellable on this hostname.
  await owner.query('UPDATE website_domains SET restaurant_id=$2 WHERE id=$1',[binding.id,b.rid]);
  assert.equal((await site.inject({url:token,headers:gateway})).statusCode,404);
  assert.equal((await site.inject({method:'POST',url:`${token}/cancel`,headers:{...gateway,origin:'https://www.restaurant.com','content-type':'application/x-www-form-urlencoded'},payload:'expected_revision=1'})).statusCode,404);
  await owner.query('UPDATE website_domains SET restaurant_id=$2 WHERE id=$1',[binding.id,a.rid]);
  failGet=true;assert.equal((await post('check',{id:binding.id})).statusCode,503);failGet=false;
  assert.equal((await site.inject({url:'/',headers:gateway})).statusCode,404);
  await post('check',{id:binding.id});
  await owner.query("UPDATE website_domains SET checked_at=now()-interval '25 hours' WHERE id=$1",[binding.id]);
  assert.equal((await site.inject({url:'/',headers:gateway})).statusCode,404);
  await post('check',{id:binding.id});
  failDelete=true;assert.equal((await post('disconnect',{id:binding.id})).statusCode,503);
  assert.equal((await site.inject({url:'/',headers:gateway})).statusCode,404,'revoked locally even when provider fails');
  failDelete=false;assert.equal((await post('disconnect',{id:binding.id})).json().domain,null);
  const rebound=(await post('bind',{hostname:binding.hostname})).json().domain;
  assert.notEqual(rebound.records[0].value,binding.records[0].value);
  assert.equal((await post('check',{id:binding.id})).statusCode,409,'old UI cannot mutate a new binding');
});
test('Cloudflare client treats application-level errors and malformed success as failures',async()=>{
  const saved=globalThis.fetch;try{
    globalThis.fetch=async()=>new Response(JSON.stringify({success:false,errors:[{message:'private provider detail'}]}),{status:200});
    await assert.rejects(cloudflareProvider(config.domains!).create('www.restaurant.com'),{code:'DOMAIN_PROVIDER_UNAVAILABLE'});
    globalThis.fetch=async()=>new Response(JSON.stringify({success:true,result:{}}),{status:200});
    await assert.rejects(cloudflareProvider(config.domains!).create('www.restaurant.com'),{code:'DOMAIN_PROVIDER_INVALID'});
  }finally{globalThis.fetch=saved;}
});
