import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { migrate } from '../scripts/migrate.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { ADMIN_COOKIE } from '../src/admin.js';
import { digest, hashPassword, SESSION_COOKIE } from '../src/security.js';
import { id } from '../src/db.js';
import { createTestDatabasePools, readTestDatabaseScope } from './database-scope.js';
import { insertGeneratedWebsiteFixture } from './website-fixtures.js';
import { grantCurrentCalendarCredits } from '../src/calendar-credits.js';

const env = { NODE_ENV:'test', APP_ORIGIN:'https://tablefolk.work', ADMIN_ORIGIN:'https://admin.tablefolk.work',
  TOKEN_PEPPER:'test-admin-pepper-'.repeat(3), CURSOR_SECRET:'test-admin-cursor-'.repeat(3), OUTBOX_ENCRYPTION_KEY:'cd'.repeat(32) };
const scope = readTestDatabaseScope();
const config = loadConfig({ ...env, DATABASE_URL:scope.databaseUrl });
const headers = { host:'admin.tablefolk.work', origin:env.ADMIN_ORIGIN };
const password = 'Synthetic-admin-login-test-only';
const uid = id('usr');
let api: FastifyInstance, pool: Pool, owner: Pool;
const prefix = '/api/v1/admin';
const emails = ['admin','support','none'].map(role => role+'@example.test');
const tables = 'website_domains,photo_candidates,conversation_events,conversation_calls,conversation_actions,conversation_turns,ai_calendar_credit_grants,website_content_actions,website_version_sources,billing_subscriptions,billing_offer_grants,ai_quota_ledger,ai_quota_periods,ai_model_calls,billing_accounts,analytics_events,analytics_daily,website_model_calls,menu_jobs,menu_drafts,website_publish_actions,website_publications,website_jobs,website_versions,website_agents,asset_references,asset_upload_intents,assets,reservations,reservation_events,reservation_access_tokens,audit_logs,email_outbox,opening_hours,restaurant_members,auth_tokens,auth_sessions,auth_identities,restaurants,users';
before(async () => {
  ({ pool, owner } = await createTestDatabasePools(scope));
  await migrate(owner, 'restaurant_test_app');
  await owner.query('TRUNCATE '+tables);
  const hash = await hashPassword(password);
  for (const [i, role] of ['admin','support','none'].entries()) {
    const userId = i ? id('usr') : uid;
    await owner.query(`INSERT INTO users(id,email,email_normalized,platform_role,locale,status,terms_version,terms_accepted_at,email_verified_at)
      VALUES($1,$2,$2,$3,'en','active','test',now(),now())`, [userId,emails[i],role]);
    await owner.query("INSERT INTO auth_identities(id,user_id,provider,password_hash) VALUES($1,$2,'password',$3)",[id('ident'),userId,hash]);
  }
  api = createApp({ pool,config });
  await api.ready();
});
after(async () => {
  await api?.close();
  await pool?.end();
  if (owner) { try { await owner.query('TRUNCATE '+tables); } finally { await owner.end(); } }
});
async function login(email = emails[0]) {
  const session = await api.inject({ url:prefix+'/session', headers });
  assert.equal(session.statusCode,200);
  const flow = session.cookies[0];
  return api.inject({ method:'POST',url:prefix+'/login',
    headers:{...headers,cookie:flow.name+'='+flow.value,'x-csrf-token':session.json().csrf_token},payload:{email,password} });
}
async function signedIn() {
  const res = await login();
  assert.equal(res.statusCode,200,res.body);
  const cookie = res.cookies.find(c => c.name===ADMIN_COOKIE)!;
  assert.ok(cookie.httpOnly && cookie.secure && !cookie.domain && cookie.sameSite==='Strict');
  return {...headers,cookie:ADMIN_COOKIE+'='+cookie.value,'x-csrf-token':res.json().csrf_token};
}
const report = (auth: Record<string,string>, section:string, payload:object={}) =>
  api.inject({method:'POST',url:prefix+'/reports/'+section,headers:auth,payload});

test('管理域名独立且默认关闭，开发仅允许本机预览', async () => {
  const base = {...env, DATABASE_URL:scope.databaseUrl};
  for (const ADMIN_ORIGIN of [env.APP_ORIGIN,'http://admin.tablefolk.work','https://admin.tablefolk.work/','https://sites.tablefolk.work']) {
    assert.throws(() => loadConfig({...base,ADMIN_ORIGIN,SITE_HOSTED_ENABLED:'true',SITE_PUBLIC_ORIGIN:'https://sites.tablefolk.work'}),/ADMIN_ORIGIN/);
  }
  const production = { ...base, NODE_ENV:'production', STORAGE_MODE:'s3', S3_REGION:'auto', S3_BUCKET:'test-assets',
    EMAIL_MODE:'postmark', POSTMARK_SERVER_TOKEN:'fixture', SMTP_FROM:'mail@example.test' };
  assert.equal(loadConfig({...production,ADMIN_ORIGIN:''}).adminOrigin,undefined);
  assert.equal(loadConfig(production).adminOrigin,env.ADMIN_ORIGIN);
  const disabled = loadConfig({...base,ADMIN_ORIGIN:''});
  assert.equal(disabled.adminOrigin,undefined);
  const local = loadConfig({...base,NODE_ENV:'development',APP_ORIGIN:'https://localhost:5173',ADMIN_ORIGIN:''});
  assert.equal(local.adminOrigin,local.appOrigin);
  const app = createApp({pool,config:disabled});
  try { assert.equal((await app.inject({url:prefix+'/session',headers})).statusCode,404); }
  finally { await app.close(); }
});
test('商家、客服不能登录，管理台只接受独立会话和管理域名',async () => {
  for (const email of emails.slice(1)) assert.equal((await login(email)).statusCode,401);
  assert.equal((await report(headers,'users')).statusCode,401);
  assert.equal((await api.inject({url:prefix+'/session',headers:{...headers,host:'tablefolk.work'}})).statusCode,404);
  assert.equal((await api.inject({url:prefix+'/session',headers:{...headers,origin:env.APP_ORIGIN}})).statusCode,403);
  const session = await signedIn();
  const refresh = await api.inject({url:prefix+'/session',headers:{host:headers.host,cookie:session.cookie,
    'sec-fetch-site':'same-origin',referer:env.ADMIN_ORIGIN+'/'}});
  assert.equal(refresh.json().email,emails[0]);
  assert.equal((await report({...session,origin:env.APP_ORIGIN},'overview')).statusCode,403);
  assert.equal((await report({...session,host:'tablefolk.work'},'overview')).statusCode,404);
  assert.equal((await report({...session,'x-csrf-token':''},'users')).statusCode,403);
  assert.equal((await api.inject({url:'/api/v1/auth/me',headers:{cookie:session.cookie}})).statusCode,401);
  const token = 's'.repeat(43);
  await owner.query("INSERT INTO auth_sessions(id,user_id,session_secret_hash,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')",
    [id('ses'),uid,digest(config,token,'session')]);
  const merchant = {cookie:SESSION_COOKIE+'='+token,origin:env.APP_ORIGIN};
  assert.equal((await api.inject({url:'/api/v1/auth/me',headers:merchant})).statusCode,200);
  assert.equal((await report({...headers,cookie:merchant.cookie},'overview')).statusCode,401);
  assert.equal((await api.inject({method:'POST',url:prefix+'/logout',headers:session,payload:{}})).statusCode,204);
  assert.equal((await report(session,'overview')).statusCode,401);
  assert.equal((await api.inject({url:'/api/v1/auth/me',headers:merchant})).statusCode,200);
});
test('十个模块只返回指定字段，筛选、翻页、空结果和审计记录可用',async () => {
  const auth = await signedIn(), rid = id('rst');
  await owner.query(`INSERT INTO restaurants(id,created_by_user_id,create_idempotency_key,create_request_fingerprint,slug,name,primary_locale)
    VALUES($1,$2,$3,'test','test-place','春日餐厅','en')`,[rid,uid,id('create')]);
  await owner.query("INSERT INTO restaurant_members(id,restaurant_id,user_id,role) VALUES($1,$2,$3,'owner')",[id('mem'),rid,uid]);
  const v=await insertGeneratedWebsiteFixture(owner,rid,1);
  await owner.query(`INSERT INTO website_publications(restaurant_id,published_version_id,slug,deployment_mode,revision)
    VALUES($1,$2,'test-place','hosted',1)`,[rid,v.id]);
  await owner.query(`INSERT INTO website_domains(id,restaurant_id,hostname,verification_token)
    VALUES($1,$2,'www.example.com','private-proof')`,[id('dom'),rid]);
  await grantCurrentCalendarCredits(owner,uid,120,'admin-test-grant');
  for (let i=0;i<20;i++) {
    await owner.query("INSERT INTO users(id,email,email_normalized,locale,terms_version,terms_accepted_at) VALUES($1,$2,$2,'en','test',now())",
      [id('usr'),'new'+i+'@example.test']);
  }
  for (const section of ['overview','users','restaurants','websites','domains','usage','credits','subscriptions','system','audit']) {
    const res=await report(auth,section);
    assert.equal(res.statusCode,200,section+' '+res.body);
    assert.equal(res.headers['cache-control'],'no-store');
    assert.doesNotMatch(res.body,/password_hash|private-proof|verification_token|dns_records|asset_ids|request_id|provider_subscription_id|html_body|sensitive_payload/);
    const data=res.json();
    if(section==='overview') {
      assert.equal(data.days.length,30); assert.equal(data.metrics.users,23); assert.equal(data.metrics.published,1);
      assert.equal(data.metrics.pending_domains,1); assert.equal(data.latest.length,5);
    }
    if(section==='users') { assert.equal(data.rows.length,20); assert.equal(data.has_more,true); }
    if(section==='websites') assert.equal(data.rows[0].published_version,1);
    if(section==='domains') assert.equal(data.rows[0].hostname,'www.example.com');
    if(section==='credits') assert.equal(data.rows[0].available_tokens,'12000');
    if(section==='system') assert.equal(data.services.paypal,'disabled');
    if(section==='audit') assert.equal(data.rows[0].actor_type,'platform_admin');
  }
  assert.equal((await report(auth,'users',{page:2})).json().rows.length,3);
  assert.equal((await report(auth,'users',{status:'active',search:'ADMIN@'})).json().rows.length,1);
  assert.equal((await report(auth,'users',{search:'%'})).json().rows.length,0);
  assert.equal((await report(auth,'users',{page:-1})).statusCode,400);
  assert.equal((await report(auth,'unknown')).statusCode,404);
  assert.equal((await report(auth,'usage',{recent:true,status:'failed'})).statusCode,200);
  assert.equal((await owner.query('SELECT count(*)::int AS n FROM ai_quota_ledger')).rows[0].n,1);
  await assert.rejects(pool.query('SELECT changed_fields FROM audit_logs'),{code:'42501'});
  await assert.rejects(pool.query("UPDATE users SET platform_role='admin' WHERE id=$1",[uid]),{code:'42501'});
});
test('空闲、绝对超时和撤销管理员权限都会终止会话，重新授权不会复活旧会话',async () => {
  const stale = await signedIn();
  await owner.query("UPDATE auth_sessions SET last_seen_at=now()-interval '31 minutes' WHERE session_scope='admin'");
  assert.equal((await report(stale,'overview')).statusCode,401);
  const expired = await signedIn();
  await owner.query("UPDATE auth_sessions SET expires_at=now()-interval '1 minute' WHERE session_scope='admin'");
  assert.equal((await report(expired,'overview')).statusCode,401);
  const live = await signedIn();
  await owner.query("UPDATE users SET platform_role='support' WHERE id=$1",[uid]);
  assert.equal((await report(live,'users')).statusCode,401);
  await owner.query("UPDATE users SET platform_role='admin' WHERE id=$1",[uid]);
  assert.equal((await report(live,'users')).statusCode,401);
  const active = await signedIn();
  await owner.query("UPDATE users SET status='suspended' WHERE id=$1",[uid]);
  assert.equal((await report(active,'overview')).statusCode,401);
  assert.equal((await login()).statusCode,401);
});
