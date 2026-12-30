import type { PoolClient } from 'pg';
import type { SandboxSettings } from './payment-config.js';
import type { SandboxWallet } from './billing-types.js';

type Grant = { id:string; name:string; credits:number; amount_minor:number; paid_at:Date; expires_at:Date|null; status:string; removed_at?:Date|null };
type Usage = { at:Date; tokens:string };

// Simulate spending from the immutable call history. A refund removes its grant.
// Never write into the live AI quota ledger or charge calls made before payment.
export function sandboxBalance(payments:Grant[],usage:Usage[],now:Date) {
  const grants=payments.filter(r=>r.paid_at<=now)
    .map(r=>({...r,left:r.credits*100})).sort((a,b)=>a.paid_at.getTime()-b.paid_at.getTime());
  let used=0, i=0, packIndex=0;
  const packs:typeof grants=[];
  let period:typeof grants[number]|undefined;
  function advance(at:Date) {
    while(i<grants.length && grants[i].paid_at<=at){
      const grant=grants[i++];
      if (grant.expires_at) period=grant;
      else packs.push(grant);
    }
    if (period?.expires_at && period.expires_at<=at) period=undefined;
  }
  for(const call of usage){
    advance(call.at);
    let cost=Number(call.tokens);
    if(period && (!period.removed_at || period.removed_at>call.at)) {
      const debit=Math.min(period.left,cost);
      period.left-=debit;cost-=debit;used+=debit;
    }
    // Keep the original allocation of past usage after a reversal. Do not
    // move old debits onto another pack when a purchase is refunded.
    while (cost>0 && packIndex<packs.length) {
      const pack=packs[packIndex];
      if(pack.left===0 || (pack.removed_at && pack.removed_at<=call.at)) { packIndex++; continue; }
      const extra=Math.min(pack.left,cost);
      used+=extra; pack.left-=extra; cost-=extra;
    }
  }
  advance(now);
  const pack=packs.reduce((sum,p)=>sum+(p.status==='completed' ? p.left : 0),0);
  return {plan:period?.status==='completed'?period.left/100:0,pack:pack/100,used:used/100};
}

export async function sandboxWallet(db:PoolClient,settings:SandboxSettings,userId:string):Promise<SandboxWallet|undefined> {
  const actor=(await db.query(`SELECT a.id,a.status,now() AS at FROM users u LEFT JOIN billing_accounts a ON a.owner_user_id=u.id
    WHERE u.id=$1 AND u.platform_role='admin' AND u.status='active'`,[userId])).rows[0];
  if (!actor || (actor.status && actor.status!=='active')) return;
  const args=[settings.scope,actor.id];
  const orders=(await db.query(`SELECT id,name,kind,status,amount_minor,credits,created_at,item_id,request_key
    FROM paypal_checkouts WHERE scope=$1 AND account_id=$2
    ORDER BY (status IN ('creating','pending','approved','active','past_due','suspended')) DESC,created_at DESC LIMIT 25`,args)).rows;
  if (!settings.allowCheckout && !orders.length) return;
  const grants=(await db.query<Grant>(`SELECT r.transaction_id AS id,c.name,c.credits,c.amount_minor,r.paid_at,r.expires_at,r.status,r.removed_at
    FROM paypal_receipts r JOIN paypal_checkouts c ON r.checkout_id=c.id
    WHERE c.scope=$1 AND c.account_id=$2 ORDER BY r.paid_at,r.transaction_id`,args)).rows;
  const usage=grants.length ? (await db.query<Usage>(`SELECT created_at AS at,total_tokens::text AS tokens FROM ai_model_calls
    WHERE requesting_user_id=$1 AND origin='live' AND call_status='completed' AND usage_status='known' AND created_at>=$2
    UNION ALL SELECT c.created_at,c.total_tokens::text FROM conversation_calls c JOIN conversation_turns t ON t.id=c.turn_id
    WHERE t.requesting_user_id=$1 AND c.status='completed' AND c.usage_status='known' AND c.created_at>=$2 ORDER BY 1`,
    [userId,grants[0].paid_at])).rows : [];
  return {allow_checkout:settings.allowCheckout, ...sandboxBalance(grants,usage,actor.at),
    orders:orders.map(row=>({...row,created_at:row.created_at.toISOString()})),
    receipts:grants.slice(-20).reverse().map(r=>({
      id:r.id,name:r.name,credits:r.credits,amount_minor:r.amount_minor,status:r.status,
      paid_at:r.paid_at.toISOString(),expires_at:r.expires_at?.toISOString()??null}))};
}
