import type { Pool } from 'pg';
import { transaction } from './db.js';
import { ApiError } from './errors.js';
import { checkAmount, record, remoteId, single, unavailable, type SandboxClient } from './paypal-client.js';

export type Checkout = {
  id:string; scope:string; kind:'subscription'|'pack'; name:string; account_id:string; item_id:string;
  remote_id:string|null; plan_id:string|null; amount_minor:number; credits:number; status:string;
  revision:number; created_at:Date; request_key:string;
};
export type VerifiedEvent = { id:string; type:string; expectedPayment?:string; reversal?:string };
type Receipt = { id:string; paid:Date; end:Date|null; state:'completed'|'refunded'|'review' };
type Snapshot = { status:string; receipts:Receipt[] };
const minute = 60000;

function timestamp(value:unknown) {
  if (typeof value!=='string' || !Number.isFinite(Date.parse(value))) unavailable();
  return new Date(value);
}
function serviceMonth(start:Date) {
  const end = new Date(start);
  end.setUTCMonth(end.getUTCMonth()+1);
  if (end.getUTCDate()!==start.getUTCDate()) end.setUTCDate(0);
  return end;
}
function paymentState(status:unknown):Receipt['state'] {
  if (status==='REFUNDED' || status==='REVERSED') return 'refunded';
  if (status==='PARTIALLY_REFUNDED') return 'review';
  if (status!=='COMPLETED') unavailable();
  return 'completed';
}

async function order(pool:Pool, client:SandboxClient, row:Checkout, capture:boolean):Promise<Snapshot> {
  const path='/v2/checkout/orders/'+remoteId(row.remote_id);
  const result=await client.api(path);
  const unit=single(result.purchase_units);
  if (result.id!==row.remote_id || result.intent!=='CAPTURE' || unit.custom_id!==row.id || unit.reference_id!==row.id) unavailable();
  checkAmount(unit.amount,row.amount_minor);
  if (result.status==='APPROVED' && capture) {
    // Close the discard window before issuing a capture, even if another tab
    // is managing the same checkout. Concurrent retries use one provider key.
    if (row.status==='pending') {
      const claimed=await pool.query(`UPDATE paypal_checkouts SET status='approved',revision=revision+1
        WHERE id=$1 AND revision=$2 AND status='pending' RETURNING revision`,[row.id,row.revision]);
      if(!claimed.rowCount) throw new ApiError(503,'PAYPAL_RETRY');
      row.revision=claimed.rows[0].revision;
      row.status='approved';
    }
    // The capture may already have succeeded if the original response was lost.
    // Always consult the merchant's order again, even after an ambiguous failure.
    await client.api(path+'/capture',{},'capture:'+row.id).catch(()=>undefined);
    const fresh=await order(pool,client,row,false);
    if (fresh.status==='approved' || fresh.status==='pending') unavailable();
    return fresh;
  }
  if (result.status==='VOIDED') return {status:'cancelled',receipts:[]};
  if (result.status==='APPROVED') return {status:'approved',receipts:[]};
  if (['CREATED','SAVED','PAYER_ACTION_REQUIRED'].includes(String(result.status))) return {status:'pending',receipts:[]};
  if (result.status!=='COMPLETED') unavailable();
  const summary=single(record(unit.payments).captures);
  const payment=await client.api('/v2/payments/captures/'+remoteId(summary.id));
  if (payment.id!==summary.id || payment.final_capture===false) unavailable();
  checkAmount(payment.amount,row.amount_minor);
  if (payment.status==='PENDING') return {status:'approved',receipts:[]};
  if (['DECLINED','DENIED','FAILED'].includes(String(payment.status))) return {status:'failed',receipts:[]};
  const state=paymentState(payment.status);
  return {status:state,receipts:[{id:remoteId(payment.id),paid:timestamp(payment.create_time),end:null,state}]};
}

async function subscription(client:SandboxClient,row:Checkout,event?:VerifiedEvent):Promise<Snapshot> {
  const path='/v1/billing/subscriptions/'+remoteId(row.remote_id);
  const result=await client.api(path);
  if (result.id!==row.remote_id || result.custom_id!==row.id || result.plan_id!==row.plan_id ||
      result.plan_overridden===true || (result.quantity!==undefined && result.quantity!=='1')) unavailable();
  const states = new Map([['APPROVAL_PENDING','pending'],['APPROVED','approved'],['ACTIVE','active'],
    ['SUSPENDED','suspended'],['CANCELLED','cancelled'],['EXPIRED','expired']]);
  let status=states.get(String(result.status));
  if (!status) unavailable();
  if (status==='pending') return {status,receipts:[]};
  // PayPal may still accept an old approval link after a tester discards a
  // pending sandbox subscription. Honour the explicit cancellation request.
  if (row.status==='cancelled' && status!=='cancelled' && status!=='expired') {
    await client.api(path+'/cancel',{reason:'Sandbox checkout was discarded'},'cancel:'+row.id);
    status='cancelled';
  }
  const info=record(result.billing_info??{});
  if (status==='active' && Number(info.failed_payments_count)>0) status='past_due';
  // Monthly agreement. Re-read PayPal's transactions rather than inferring payment from ACTIVE.
  const query=new URLSearchParams({start_time:new Date(row.created_at.getTime()-5*minute).toISOString(),
    end_time:new Date().toISOString()});
  const history=await client.api(path+'/transactions?'+query);
  if (Number(history.total_pages)>1 || !Array.isArray(history.transactions??[])) unavailable();
  const receipts:Receipt[]=[];
  for (const entry of history.transactions as unknown[] ?? []) {
    const tx=record(entry);
    if (['PENDING','FAILED','DECLINED'].includes(String(tx.status))) continue;
    checkAmount(record(tx.amount_with_breakdown).gross_amount,row.amount_minor);
    const paid=timestamp(tx.time);
    receipts.push({id:remoteId(tx.id),paid,end:serviceMonth(paid),state:paymentState(tx.status)});
  }
  receipts.sort((a,b)=>a.paid.getTime()-b.paid.getTime());
  const latest=receipts.at(-1);
  if (latest && info.next_billing_time && status==='active') {
    const next=timestamp(info.next_billing_time);
    if (next>latest.paid && next.getTime()-latest.paid.getTime()<=33*86400000) latest.end=next;
  }
  for(let i=0;i<receipts.length-1;i++) {
    const current=receipts[i], next=receipts[i+1];
    if (next.paid<=current.paid) unavailable();
    if (current.end && current.end>next.paid) current.end=next.paid;
  }
  if (status==='active' && !latest) status='approved';
  if (event?.type==='BILLING.SUBSCRIPTION.PAYMENT.FAILED' && status==='active' && latest?.end && latest.end<=new Date()) status='past_due';
  return {status,receipts};
}

export async function reconcile(pool:Pool,client:SandboxClient,row:Checkout,options:{capture?:boolean;event?:VerifiedEvent}={}) {
  if (row.scope!==client.settings.scope || !row.remote_id) unavailable();
  const {event}=options;
  if (row.kind==='pack' && row.status==='cancelled') return;
  const snapshot=row.kind==='pack' ? await order(pool,client,row,!!options.capture) : await subscription(client,row,event);
  if (event?.expectedPayment && !snapshot.receipts.some(r=>r.id===event.expectedPayment)) unavailable();
  // A refund can arrive before its capture or before the provider's read model catches up.
  if (event?.reversal) {
    const affected=snapshot.receipts.find(r=>r.id===event.reversal);
    if (!affected) unavailable();
    if (event.type.endsWith('.REVERSED')) affected.state='refunded';
    else if (affected.state==='completed') unavailable();
    if (row.kind==='pack') snapshot.status=affected.state;
  }
  return transaction(pool,async db=>{
    const current=(await db.query<Checkout>('SELECT * FROM paypal_checkouts WHERE id=$1 FOR UPDATE',[row.id])).rows[0];
    if (!current) throw new ApiError(503,'PAYPAL_RETRY');
    if (current.revision!==row.revision) {
      if (event && (await db.query('SELECT 1 FROM paypal_events WHERE scope=$1 AND event_id=$2',[row.scope,event.id])).rowCount) return;
      if (!event && current.status===snapshot.status) return;
      throw new ApiError(503,'PAYPAL_RETRY');
    }
    if (event) {
      const saved=await db.query(`INSERT INTO paypal_events(scope,event_id,event_type,checkout_id)
        VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,[row.scope,event.id,event.type,row.id]);
      if (!saved.rowCount) return;
    }
    for(const r of snapshot.receipts){
      if (r.paid.getTime()<row.created_at.getTime()-5*minute || r.paid.getTime()>Date.now()+5*minute) unavailable();
      const saved=await db.query(`INSERT INTO paypal_receipts(scope,checkout_id,transaction_id,paid_at,expires_at,status,removed_at)
        VALUES($1,$2,$3,$4,$5,$6,CASE WHEN $6='completed' THEN NULL ELSE clock_timestamp() END) ON CONFLICT(scope,transaction_id) DO UPDATE SET
          status=CASE WHEN paypal_receipts.status='refunded' THEN 'refunded'
            WHEN paypal_receipts.status='review' AND excluded.status='completed' THEN 'review' ELSE excluded.status END,
          removed_at=coalesce(paypal_receipts.removed_at,excluded.removed_at),
          expires_at=CASE WHEN paypal_receipts.expires_at IS NULL THEN NULL
            ELSE least(paypal_receipts.expires_at,excluded.expires_at) END
        WHERE paypal_receipts.checkout_id=excluded.checkout_id
          AND date_trunc('second',paypal_receipts.paid_at)=date_trunc('second',excluded.paid_at)
        RETURNING status`,[row.scope,row.id,r.id,r.paid,r.end,r.state]);
      if (!saved.rowCount) unavailable();
      if (row.kind==='pack') snapshot.status=saved.rows[0].status;
    }
    if (row.status==='approved' && snapshot.status==='pending') throw new ApiError(503,'PAYPAL_RETRY');
    if (['cancelled','expired'].includes(row.status)) snapshot.status=row.status;
    if (row.kind==='pack' && ['completed','review','refunded'].includes(row.status) && !snapshot.receipts.length) unavailable();
    await db.query(`UPDATE paypal_checkouts SET status=$2,revision=revision+1,checked_at=clock_timestamp()
      WHERE id=$1`,[row.id,snapshot.status]);
  });
}

// Recheck active agreements even when checkout is disabled. Paid orders are also
// reconciled periodically in case PayPal missed a refund notification.
export async function reconcileBatch(pool:Pool,client:SandboxClient) {
  const due=await pool.query<Checkout>(`SELECT * FROM paypal_checkouts WHERE scope=$1 AND remote_id IS NOT NULL
    AND status NOT IN ('refunded','expired','failed')
    AND NOT (kind='pack' AND status='cancelled')
    AND (status NOT IN ('pending','cancelled','completed') OR created_at>now()-interval '180 days')
    AND coalesce(checked_at,created_at)<now()-CASE
      WHEN status='pending' AND created_at>now()-interval '1 day' THEN interval '5 minutes'
      WHEN status IN ('pending','completed','cancelled') THEN interval '1 day' ELSE interval '10 minutes' END
    ORDER BY coalesce(checked_at,created_at) LIMIT 8`,[client.settings.scope]);
  for(const row of due.rows){
    try {
      await reconcile(pool,client,row,{capture:client.settings.allowCheckout && row.kind==='pack'
        && ['pending','approved'].includes(row.status) && Date.now()-row.created_at.getTime()<3*60*minute});
    }
    catch {
      await pool.query('UPDATE paypal_checkouts SET checked_at=now() WHERE id=$1 AND revision=$2',[row.id,row.revision]);
      process.stderr.write('PayPal Sandbox reconciliation pending retry\n');
    }
  }
}
