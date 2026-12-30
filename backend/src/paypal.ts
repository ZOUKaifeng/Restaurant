import { randomUUID } from 'node:crypto';
import type { FastifyInstance,FastifyRequest } from 'fastify';
import type { Pool,PoolClient } from 'pg';
import { ensureBillingAccount } from './ai-metering.js';
import { readCatalog } from './billing.js';
import type { Config } from './config.js';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { approvalLink, record, remoteId, SandboxClient, unavailable, usd } from './paypal-client.js';
import { reconcile, type Checkout, type VerifiedEvent } from './paypal-settlement.js';
import { lockAuthenticated, requireWrite } from './security.js';

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const prefix='/api/v1/billing/paypal';
const openStates=['creating','pending','approved','active','suspended','past_due','review'];
const limit={config:{rateLimit:{max:20,timeWindow:'1 minute'}}};

function input(req:FastifyRequest,keys:string[]) {
  const body=req.body as Record<string,string>;
  if(req.url.includes('?') || !body || typeof body!=='object' || Array.isArray(body) ||
     Object.keys(body).length!==keys.length || !keys.every(k=>typeof body[k]==='string')) throw new ApiError(400);
  return body;
}
async function asTester<T>(pool:Pool,config:Config,req:FastifyRequest,run:(db:PoolClient,account:string)=>Promise<T>) {
  const session=await requireWrite(pool,config,req);
  if(!session) throw new ApiError(401);
  return transaction(pool,async db=>{
    const {user}=await lockAuthenticated(db,config,session);
    if(!(await db.query("SELECT 1 FROM users WHERE id=$1 AND platform_role='admin'",[user.id])).rowCount) throw new ApiError(403);
    const account=await ensureBillingAccount(db,user.id);
    if(account.status!=='active') throw new ApiError(403);
    return run(db,account.id);
  });
}

async function quote(db:PoolClient,config:Config,item:string) {
  const catalog=await readCatalog(db,config);
  const plan=catalog.plans.find(p=>p.prices.some(v=>v.id===item));
  const price=plan?.prices.find(v=>v.id===item);
  if(plan && price && plan.version===2 && price.amount_minor===(plan.code==='build'?2900:990) &&
     plan.ai.monthly_credits===(plan.code==='build'?2000:0))
    return {kind:'subscription',name:plan.name,amount:price.amount_minor,credits:plan.ai.monthly_credits};
  const pack=catalog.credit_packs.find(p=>p.id===item);
  if(pack && pack.validity_policy==='never_expires' && [500,1000,2000,5000].includes(pack.credits)
     && pack.amount_minor*5===pack.credits*7)
    return {kind:'pack',name:pack.name,amount:pack.amount_minor,credits:pack.credits};
  throw new ApiError(422);
}

async function begin(pool:Pool,config:Config,client:SandboxClient,req:FastifyRequest) {
  const {scope,allowCheckout}=client.settings;
  if(!allowCheckout) throw new ApiError(409,'CHECKOUT_DISABLED');
  const {item_id:item,request_key:key}=input(req,['item_id','request_key']);
  if(!uuid.test(key)||!/^b(pr|cp)_[A-Za-z0-9_-]{24}$/.test(item)) throw new ApiError(400);
  const purchase=await asTester(pool,config,req,async(db,account)=>{
    const product=await quote(db,config,item);
    return {...product,account};
  });
  let planId:string|null=null;
  if(purchase.kind==='subscription') {
    const lookup=async()=> (await pool.query('SELECT plan_id FROM paypal_plans WHERE scope=$1 AND price_id=$2',[scope,item])).rows[0]?.plan_id;
    const known=await lookup();
    if(!known){
      const created=await client.createPlan(item,purchase.name,purchase.amount);
      await client.validatePlan(created,purchase.amount);
      await pool.query('INSERT INTO paypal_plans(scope,price_id,plan_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[scope,item,created]);
      planId=remoteId(await lookup());
    }else{
      planId=remoteId(known);
      await client.validatePlan(planId,purchase.amount);
    }
  }
  // Serialize reservations with the merchant session lock, but never hold it across a PayPal request.
  const row=await asTester(pool,config,req,async(db,account)=>{
    if(account!==purchase.account) throw new ApiError(403);
    const prior=(await db.query<Checkout>('SELECT * FROM paypal_checkouts WHERE scope=$1 AND account_id=$2 AND request_key=$3',
      [scope,account,key])).rows[0];
    if(prior) {
      if(prior.item_id!==item || !['creating','pending'].includes(prior.status)) throw new ApiError(409);
      return prior;
    }
    const conflict=await db.query(`SELECT 1 FROM paypal_checkouts WHERE scope=$1 AND account_id=$2
      AND ((kind='subscription' AND $3='subscription' AND status=ANY($4))
        OR (kind='pack' AND $3='pack' AND status IN ('creating','approved','pending')))`,
      [scope,account,purchase.kind,openStates]);
    if(conflict.rowCount) throw new ApiError(409,'CHECKOUT_PENDING');
    const result=await db.query<Checkout>(`INSERT INTO paypal_checkouts(id,scope,account_id,request_key,item_id,kind,name,amount_minor,credits,plan_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [randomUUID(),scope,account,key,item,purchase.kind,purchase.name,purchase.amount,purchase.credits,planId]);
    return result.rows[0];
  });
  const path=row.kind==='pack'?'/v2/checkout/orders':'/v1/billing/subscriptions';
  if(row.remote_id){
    const remote=await client.api(path+'/'+remoteId(row.remote_id));
    if(remote.id!==row.remote_id) unavailable();
    return {approval_url:approvalLink(remote.links)};
  }
  const returnPath=config.appOrigin+'/account/billing?checkout='+row.id;
  const context={brand_name:'Table Folk',shipping_preference:'NO_SHIPPING',return_url:returnPath+'&result=return',cancel_url:returnPath+'&result=cancel'};
  const body=row.kind==='subscription'
    ? {plan_id:row.plan_id,custom_id:row.id,application_context:{...context,user_action:'SUBSCRIBE_NOW'}}
    : {intent:'CAPTURE',purchase_units:[{reference_id:row.id,custom_id:row.id,description:'Table Folk '+row.name,
        amount:usd(row.amount_minor)}],payment_source:{paypal:{experience_context:{...context,user_action:'PAY_NOW'}}}};
  const response=await client.api(path,body,'create:'+row.id);
  const remote=remoteId(response.id);
  if(row.kind==='subscription'&&!remote.startsWith('I-')) unavailable();
  const url=approvalLink(response.links);
  const saved=await pool.query(`UPDATE paypal_checkouts SET remote_id=$2,status='pending',revision=revision+1
    WHERE id=$1 AND (remote_id IS NULL OR remote_id=$2) AND status IN ('creating','pending')`,[row.id,remote]);
  if(!saved.rowCount) throw new ApiError(409);
  return {approval_url:url};
}

async function manage(pool:Pool,config:Config,client:SandboxClient,req:FastifyRequest) {
  const {checkout_id:id,action}=input(req,['checkout_id','action']);
  if(!uuid.test(id)||!['sync','cancel','discard'].includes(action)) throw new ApiError(400);
  const row=await asTester(pool,config,req,async(db,account)=>{
    const current=(await db.query<Checkout>('SELECT * FROM paypal_checkouts WHERE id=$1 AND scope=$2 AND account_id=$3',
      [id,client.settings.scope,account])).rows[0];
    if(!current) throw new ApiError(404);
    return current;
  });
  if(action==='discard') {
    // Compare the revision after checking the remote agreement. A pack must
    // still be pending when the discard is committed.
    if(row.status!=='creating' && row.status!=='pending') throw new ApiError(409);
    if(row.remote_id && row.kind==='subscription') {
      const remote=await client.api('/v1/billing/subscriptions/'+remoteId(row.remote_id));
      if(remote.status!=='APPROVAL_PENDING' || remote.plan_id!==row.plan_id || remote.custom_id!==row.id || remote.id!==row.remote_id) throw new ApiError(409);
    }
    const saved=await pool.query(`UPDATE paypal_checkouts SET status='cancelled',revision=revision+1
      WHERE id=$1 AND revision=$2 AND status IN ('creating','pending')`,[row.id,row.revision]);
    if(!saved.rowCount) throw new ApiError(409);
    return;
  }
  if(!row.remote_id) throw new ApiError(409);
  if(action==='cancel'){
    if(row.kind!=='subscription'||!['approved','active','suspended','past_due'].includes(row.status)) throw new ApiError(409);
    const path='/v1/billing/subscriptions/'+remoteId(row.remote_id);
    const remote=await client.api(path);
    if(remote.id!==row.remote_id || remote.custom_id!==row.id || remote.plan_id!==row.plan_id) unavailable();
    if(!['CANCELLED','EXPIRED'].includes(String(remote.status))){
      await client.api(path+'/cancel',{reason:'Cancelled by the subscriber'},'cancel:'+row.id);
    }
  }
  await reconcile(pool,client,row,{capture:action==='sync' && row.kind==='pack' &&
    ['pending','approved'].includes(row.status) && client.settings.allowCheckout});
}

async function webhook(pool:Pool,client:SandboxClient,req:FastifyRequest) {
  const scope=client.settings.scope;
  if(!req.body || typeof req.body!=='object' || Array.isArray(req.body)) throw new ApiError(400);
  const event=record(req.body);
  await client.verify(req.headers,event);
  const id=remoteId(event.id),type=event.event_type;
  if(typeof type!=='string' || type.length>128) throw new ApiError(400);
  if((await pool.query('SELECT 1 FROM paypal_events WHERE scope=$1 AND event_id=$2',[scope,id])).rowCount) return;
  const data=record(event.resource);
  const verified:VerifiedEvent={id,type};
  let reference:unknown, payment:unknown;
  if(type.startsWith('BILLING.SUBSCRIPTION.')) reference=data.id;
  else if(type.startsWith('PAYMENT.SALE.')){
    reference=data.billing_agreement_id;
    payment=data.sale_id??data.id;
  }else if(type.startsWith('PAYMENT.CAPTURE.')){
    const ids=record(record(data.supplementary_data??{}).related_ids??{});
    reference=ids.order_id;
    const links=Array.isArray(data.links)?data.links:[];
    const parent=links.find(link=>link?.rel==='up')?.href;
    payment=ids.capture_id??(typeof parent==='string' && parent.match(/\/captures\/([A-Za-z0-9_-]+)$/)?.[1] || data.id);
  }else if(type==='CHECKOUT.ORDER.APPROVED' || type==='CHECKOUT.ORDER.COMPLETED') reference=data.id;
  else return;
  if(type.endsWith('.COMPLETED') && payment) verified.expectedPayment=remoteId(payment);
  if(type.endsWith('.REFUNDED')||type.endsWith('.REVERSED')) verified.reversal=remoteId(payment);
  const row=(await pool.query<Checkout>(`SELECT c.* FROM paypal_checkouts c WHERE c.scope=$1
    AND (c.remote_id=$2 OR EXISTS(SELECT 1 FROM paypal_receipts r WHERE r.checkout_id=c.id AND r.transaction_id=$3))`,
    [scope,reference?remoteId(reference):null,payment?remoteId(payment):null])).rows[0];
  if(!row) {
    if(verified.reversal || verified.expectedPayment || type==='CHECKOUT.ORDER.APPROVED') unavailable();
    return;
  }
  await reconcile(pool,client,row,{event:verified,capture:type==='CHECKOUT.ORDER.APPROVED' &&
    row.kind==='pack' && ['pending','approved'].includes(row.status) && client.settings.allowCheckout});
}

export function registerPayPal(app:FastifyInstance,pool:Pool,config:Config,client:SandboxClient) {
  app.post(prefix+'/checkout',limit,req=>begin(pool,config,client,req));
  app.post(prefix+'/manage',limit,async(req,reply)=>{
    await manage(pool,config,client,req);
    return reply.code(204).send();
  });
  app.post(prefix+'/webhook',{bodyLimit:262144},async(req,reply)=>{
    await webhook(pool,client,req);
    return reply.code(204).send();
  });
}
