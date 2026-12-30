import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { migrate } from '../scripts/migrate.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/app.js';
import { csrf, digest, secret, SESSION_COOKIE } from '../src/security.js';
import { id } from '../src/db.js';
import { businessTables } from './business-tables.js';
import { createTestDatabasePools, readTestDatabaseScope } from './database-scope.js';
import { sandboxBalance } from '../src/paypal-wallet.js';
import { approvalLink } from '../src/paypal-client.js';
import { adminReport } from '../src/admin-reports.js';

const scope=readTestDatabaseScope();
const env={NODE_ENV:'test',DATABASE_URL:scope.databaseUrl,APP_ORIGIN:'https://localhost:5173',
  TOKEN_PEPPER:'test-paypal-pepper-'.repeat(3),CURSOR_SECRET:'test-paypal-cursor-'.repeat(3),OUTBOX_ENCRYPTION_KEY:'cd'.repeat(32),
  PAYPAL_CLIENT_ID:'test-app',PAYPAL_CLIENT_SECRET:'test-secret',PAYPAL_ENVIRONMENT:'sandbox',PAYPAL_WEBHOOK_ID:'test-hook',PAYPAL_ENABLED:'true'};
const config=loadConfig(env);
let app:FastifyInstance, pool:Pool, owner:Pool;
const prefix='/api/v1/billing/paypal';
const pack='bcp_000000000000000000000001',build='bpr_000000000000000000000009',maintain='bpr_000000000000000000000008';
const approve='https://www.sandbox.paypal.com/checkoutnow?token=test';
const json=(value:object)=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
const money=(value:string)=>({currency_code:'USD',value});
let calls:string[],status:string,paymentStatus:string,amount:string,local:string,verified:boolean,paid:string,subscriptionAmount:string;
let checkoutRequest:Record<string,unknown>,subscriptionRequest:Record<string,unknown>,transactions:object[];
const mock:typeof fetch=async(url,options)=>{
  const endpoint=new URL(String(url));
  assert.equal(endpoint.origin,'https://api-m.sandbox.paypal.com');
  const path=endpoint.pathname;
  calls.push(path);
  if(path==='/v1/oauth2/token') return json({access_token:'mock-token',expires_in:3600});
  assert.equal(new Headers(options?.headers).get('Authorization'),'Bearer mock-token');
  const payload=JSON.parse(String(options?.body??'{}'));
  const links=[{rel:'approve',href:approve}];
  if(path==='/v1/notifications/verify-webhook-signature'){
    assert.equal(payload.webhook_id,'test-hook');assert.equal(payload.transmission_sig,'signature');
    return json({verification_status:verified?'SUCCESS':'FAILURE'});
  }
  if(path==='/v2/checkout/orders'){
    checkoutRequest=payload;local=payload.purchase_units[0].custom_id;
    return json({id:'ORDER123',links});
  }
  if(path==='/v2/checkout/orders/ORDER123/capture'){
    assert.ok(new Headers(options?.headers).get('PayPal-Request-Id'));
    status='COMPLETED';
    throw new Error('lost capture response');
  }
  if(path==='/v2/checkout/orders/ORDER123') return json({id:'ORDER123',intent:'CAPTURE',status,links,
    purchase_units:[{custom_id:local,reference_id:local,amount:money(amount),payments:{
      captures:[{id:'CAPTURE123',status:paymentStatus,amount:money(amount),create_time:paid}]}}]});
  if(path==='/v2/payments/captures/CAPTURE123') return json({
    id:'CAPTURE123',status:paymentStatus,amount:money(amount),create_time:paid});
  if(path==='/v1/catalogs/products') return json({id:'PROD-TEST'});
  if(path==='/v1/billing/plans'){
    subscriptionAmount=payload.billing_cycles[0].pricing_scheme.fixed_price.value;
    return json({id:'P-TEST'});
  }
  if(path==='/v1/billing/plans/P-TEST') return json({id:'P-TEST',status:'ACTIVE',payment_preferences:{},
    billing_cycles:[{sequence:1,frequency:{interval_unit:'MONTH',interval_count:1},tenure_type:'REGULAR',total_cycles:0,
      pricing_scheme:{fixed_price:money(subscriptionAmount)}}]});
  if(path==='/v1/billing/subscriptions'){
    subscriptionRequest=payload;local=payload.custom_id;
    return json({id:'I-TEST',links});
  }
  if(path==='/v1/billing/subscriptions/I-TEST/cancel'){status='CANCELLED';return new Response(null,{status:204});}
  if(path==='/v1/billing/subscriptions/I-TEST') return json({id:'I-TEST',plan_id:'P-TEST',custom_id:local,status,links});
  if(path==='/v1/billing/subscriptions/I-TEST/transactions') return json({transactions});
  throw new Error('Unexpected PayPal path '+path);
};
before(async()=>{
  ({owner,pool}=await createTestDatabasePools(scope));
  await migrate(owner,'restaurant_test_app');
  app=createApp({config,pool,paypalFetch:mock});await app.ready();
});
beforeEach(async()=>{
  await owner.query('TRUNCATE '+businessTables);
  status='CREATED';paymentStatus='COMPLETED';paid=new Date().toISOString();amount='7.00';calls=[];verified=true;transactions=[];
});
after(async()=>{
  await app?.close();await pool?.end();
  if(owner){try{await owner.query('TRUNCATE '+businessTables);}finally{await owner.end();}}
});
async function actor(role='admin'){
  const uid=id('usr'),token=secret(),hash=digest(config,token,'session'),expires=new Date(Date.now()+3600000);
  await owner.query(`INSERT INTO users(id,email,email_normalized,platform_role,locale,status,terms_version,terms_accepted_at,email_verified_at)
    VALUES($1,$2,$2,$3,'en','active','test',now(),now())`,[uid,uid+'@example.test',role]);
  await owner.query('INSERT INTO auth_sessions(id,user_id,session_secret_hash,expires_at) VALUES($1,$2,$3,$4)',[id('ses'),uid,hash,expires]);
  return {cookie:SESSION_COOKIE+'='+token,origin:env.APP_ORIGIN,'x-csrf-token':csrf(config,'session:'+hash,expires)};
}
type HeadersMap=Record<string,string>;
const send=(headers:HeadersMap,path:string,payload:object,api=app)=>api.inject({method:'POST',url:prefix+'/'+path,headers,payload});
const start=(headers:HeadersMap,item_id:string,request_key=randomUUID())=>send(headers,'checkout',{item_id,request_key});
const sync=(headers:HeadersMap,action='sync',checkout_id=local)=>send(headers,'manage',{action,checkout_id});
async function wallet(headers:HeadersMap){
  const res=await app.inject({url:'/api/v1/billing/overview',headers});
  assert.equal(res.statusCode,200,res.body);assert.equal(res.json().payment_enabled,false);
  assert.doesNotMatch(res.body,/mock-token|test-secret|test-hook|test-app/);
  return res.json().paypal_sandbox;
}
const signature={'paypal-auth-algo':'algo','paypal-transmission-id':'transmission','paypal-transmission-sig':'signature',
  'paypal-transmission-time':'time','paypal-cert-url':'https://api.sandbox.paypal.com/cert'};
const notify=(event_type:string,resource:object,id:string=randomUUID())=>send(signature,'webhook',{id,event_type,resource});

test('沙箱只对已验证管理员本人开放，禁止自定金额、跨域、跨账号或 Live 误开启',async()=>{
  const user=await actor('none'),admin=await actor();
  assert.equal(await wallet(user),undefined);
  assert.equal((await start(user,pack)).statusCode,403);
  assert.equal((await start({...admin,origin:'https://example.com'},pack)).statusCode,403);
  assert.equal((await start({...admin,'x-csrf-token':'bad'},pack)).statusCode,403);
  assert.equal((await send(admin,'checkout',{item_id:pack,amount_minor:1,request_key:randomUUID()})).statusCode,400);
  assert.equal((await start(admin,'bcp_000000000000000000000999')).statusCode,422);
  assert.equal((await send({},'webhook',{id:'event'})).statusCode,400);
  assert.equal(calls.length,0);
  assert.equal(loadConfig({...env,PAYPAL_ENVIRONMENT:'live'}).payments?.sandbox,undefined);
  assert.throws(()=>approvalLink([{rel:'approve',href:'https://www.sandbox.paypal.com.example.org/checkoutnow'}]));
  assert.equal((await start(admin,pack)).statusCode,200);
  assert.equal((await sync(await actor())).statusCode,404);
  assert.equal((await pool.query('SELECT 1 FROM paypal_receipts')).rowCount,0);
  await assert.rejects(pool.query('UPDATE paypal_checkouts SET amount_minor=1'),{code:'42501'});
});
test('一次性订单核对金额，重复回调与超时不重复发放，退款撤销模拟余额',async()=>{
  const admin=await actor(),key=randomUUID();
  const first=await start(admin,pack,key);
  assert.equal(first.statusCode,200,first.body);
  assert.deepEqual(first.json(),{approval_url:approve});
  assert.equal((checkoutRequest.purchase_units as {amount:{value:string}}[])[0].amount.value,'7.00');
  assert.equal((await start(admin,pack,key)).statusCode,200);
  assert.equal((await start(admin,pack)).statusCode,409);
  assert.equal(calls.filter(x=>x==='/v2/checkout/orders').length,1);
  assert.equal((await wallet(admin)).pack,0);
  status='APPROVED';amount='0.01';assert.equal((await sync(admin)).statusCode,503);
  amount='7.00';verified=false;
  assert.equal((await notify('CHECKOUT.ORDER.APPROVED',{id:'ORDER123'})).statusCode,403);
  assert.equal((await wallet(admin)).pack,0);
  verified=true;
  assert.equal((await sync(admin)).statusCode,204);
  assert.equal((await wallet(admin)).pack,500);
  for(const key of ['EVENT-A','EVENT-A','EVENT-B']){
    const res=await notify('PAYMENT.CAPTURE.COMPLETED',{id:'CAPTURE123',supplementary_data:{related_ids:{order_id:'ORDER123'}}},key);
    assert.equal(res.statusCode,204,res.body);
  }
  assert.equal((await pool.query('SELECT 1 FROM paypal_events')).rowCount,2);
  assert.equal((await pool.query('SELECT 1 FROM paypal_receipts')).rowCount,1);
  assert.equal(calls.filter(x=>x.endsWith('/capture')).length,1);
  paymentStatus='REFUNDED';
  assert.equal((await notify('PAYMENT.CAPTURE.REFUNDED',{id:'REFUND123',links:[{rel:'up',href:'https://api.sandbox.paypal.com/v2/payments/captures/CAPTURE123'}]})).statusCode,204);
  assert.equal((await wallet(admin)).pack,0);
  paymentStatus='COMPLETED';await sync(admin);
  assert.equal((await wallet(admin)).pack,0);
});
for(const item of [build,maintain]) test('月付只按已结清交易发放，取消保留已付周期 '+item,async()=>{
  const admin=await actor(), expected=item===build?2000:0;
  const res=await start(admin,item);
  assert.equal(res.statusCode,200,res.body);assert.equal(subscriptionAmount,item===build?'29.00':'9.90');
  assert.equal(subscriptionRequest.plan_id,'P-TEST');
  assert.equal((await start(admin,item)).statusCode,409);
  status='ACTIVE';
  assert.equal((await sync(admin)).statusCode,204);assert.equal((await wallet(admin)).plan,0);
  const sale={id:'SALE123',status:'COMPLETED',time:paid,amount_with_breakdown:{gross_amount:money(subscriptionAmount)}};
  transactions=[sale];
  assert.equal((await notify('PAYMENT.SALE.COMPLETED',{id:sale.id,billing_agreement_id:'I-TEST'})).statusCode,204);
  const balance=await wallet(admin);
  assert.equal(balance.plan,expected);assert.equal(balance.orders[0].status,'active');
  assert.equal((await sync(admin,'cancel')).statusCode,204);
  const last=await wallet(admin);assert.equal(last.orders[0].status,'cancelled');assert.equal(last.plan,expected);
  assert.equal((await pool.query('SELECT 1 FROM billing_subscriptions')).rowCount,0);
  assert.equal((await pool.query('SELECT 1 FROM ai_quota_ledger')).rowCount,0);
  const db=await pool.connect();
  try{
    const list=await adminReport(db,config,'payments',{});
    assert.ok('rows' in list);assert.equal(list.rows.length,1);assert.equal(list.rows[0].checkout_status,'cancelled');
  }finally{db.release();}
});
test('先用月度积分，到期不结转，加购永久保留，旧调用不追扣',()=>{
  const now=Date.now(),at=(n:number)=>new Date(now+n*1000);
  const grant={id:'one',name:'Build',amount_minor:2900,credits:2000,paid_at:at(0),expires_at:at(10),status:'completed'};
  const extra={...grant,id:'two',paid_at:at(1),credits:500,expires_at:null};
  const calls=[{at:at(-1),tokens:'99999'},{at:at(2),tokens:'200050'}];
  assert.deepEqual(sandboxBalance([grant,extra],calls,at(3)),{plan:0,pack:499.5,used:2000.5});
  const refunded={...grant,status:'refunded',removed_at:at(3)};
  assert.deepEqual(sandboxBalance([refunded,extra],[{at:at(2),tokens:'200'},{at:at(4),tokens:'150'}],at(5)),
    {plan:0,pack:498.5,used:3.5});
  assert.deepEqual(sandboxBalance([grant,extra],[{at:at(4),tokens:'200'}],at(11)),{plan:0,pack:500,used:2});
});

test('已放弃的订阅若授权迟到，终止旧沙箱协议并保持取消状态',async()=>{
  const admin=await actor();
  assert.equal((await start(admin,build)).statusCode,200);
  status='APPROVAL_PENDING';
  assert.equal((await sync(admin,'discard')).statusCode,204);
  status='ACTIVE';
  assert.equal((await notify('BILLING.SUBSCRIPTION.ACTIVATED',{id:'I-TEST'})).statusCode,204);
  assert.equal(status,'CANCELLED');
  assert.equal((await wallet(admin)).orders[0].status,'cancelled');
});
test('续费刷新服务月，失败不发额度，关闭新购后仍接受退款',async()=>{
  const admin=await actor();
  await start(admin,build);
  await owner.query("UPDATE paypal_checkouts SET created_at=now()-interval '32 days' WHERE id=$1",[local]);
  const sale={id:'FIRST123',status:'COMPLETED',time:new Date(Date.now()-31*86400000).toISOString(),
    amount_with_breakdown:{gross_amount:money('29.00')}};
  transactions=[sale,{...sale,id:'FAIL123',status:'FAILED',time:paid}];status='SUSPENDED';
  assert.equal((await notify('BILLING.SUBSCRIPTION.PAYMENT.FAILED',{id:'I-TEST'})).statusCode,204);
  const previous=await wallet(admin);
  assert.equal(previous.orders[0].status,'suspended');assert.equal(previous.receipts.length,1);
  status='ACTIVE';
  const renewal={...sale,id:'SECOND123',time:paid};
  transactions=[renewal,sale];
  assert.equal((await notify('PAYMENT.SALE.COMPLETED',{id:renewal.id,billing_agreement_id:'I-TEST'})).statusCode,204);
  assert.equal((await wallet(admin)).plan,2000);
  const stopped=createApp({config:loadConfig({...env,PAYPAL_ENABLED:'false'}),pool,paypalFetch:mock});
  try{
    assert.equal((await send(admin,'checkout',{item_id:pack,request_key:randomUUID()},stopped)).statusCode,409);
    transactions=[sale,{...renewal,status:'REFUNDED'}];
    const res=await send(signature,'webhook',{id:'REFUND123',event_type:'PAYMENT.SALE.REFUNDED',
      resource:{sale_id:renewal.id,billing_agreement_id:'I-TEST'}},stopped);
    assert.equal(res.statusCode,204);
    assert.equal((await wallet(admin)).plan,0);
  }finally{await stopped.close();}
});
test('仅被 PayPal 确认的实收发积分，并发通知不重复入账，部分退款冻结',async()=>{
  const admin=await actor();
  await start(admin,pack);
  status='COMPLETED';paymentStatus='PENDING';
  assert.equal((await sync(admin)).statusCode,204);
  assert.equal((await wallet(admin)).pack,0);
  paymentStatus='COMPLETED';
  const event=()=>notify('PAYMENT.CAPTURE.COMPLETED',{id:'CAPTURE123',supplementary_data:{related_ids:{order_id:'ORDER123'}}},'parallel');
  const responses=await Promise.all([event(),event()]);
  assert.deepEqual(responses.map(r=>r.statusCode),[204,204]);
  assert.equal((await wallet(admin)).pack,500);
  paymentStatus='PARTIALLY_REFUNDED';
  assert.equal((await notify('PAYMENT.CAPTURE.REFUNDED',{id:'REFUND123',supplementary_data:{related_ids:{capture_id:'CAPTURE123'}}})).statusCode,204);
  const updated=await wallet(admin);assert.equal(updated.pack,0);assert.equal(updated.receipts[0].status,'review');
});
