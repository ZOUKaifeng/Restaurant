import type { IncomingHttpHeaders } from 'node:http';
import { createHash } from 'node:crypto';
import type { SandboxSettings } from './payment-config.js';
import { ApiError } from './errors.js';

const origin = 'https://api-m.sandbox.paypal.com';
export const requestId = (key: string) => createHash('sha256').update(key).digest('hex').slice(0,36);
export function unavailable(): never { throw new ApiError(503, 'PAYPAL_UNAVAILABLE'); }
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) unavailable();
  return value as Record<string, unknown>;
}
export function remoteId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{3,100}$/.test(value)) unavailable();
  return value;
}
export function single(value: unknown) {
  if (!Array.isArray(value) || value.length !== 1) unavailable();
  return record(value[0]);
}
export function usd(minor: number) {
  return { currency_code: 'USD', value: (minor/100).toFixed(2) };
}
export function checkAmount(value: unknown, minor: number) {
  const money = record(value);
  if (money.currency_code !== 'USD' || typeof money.value !== 'string' ||
      !/^[0-9]{1,9}(\.[0-9]{1,2})?$/.test(money.value) || Math.round(Number(money.value)*100) !== minor) unavailable();
}
export function approvalLink(value: unknown) {
  if (!Array.isArray(value)) unavailable();
  const link = value.find(l => l?.rel === 'approve' || l?.rel === 'payer-action');
  if (typeof link?.href !== 'string') unavailable();
  const url = new URL(link.href);
  if (url.origin !== 'https://www.sandbox.paypal.com' || url.username || url.password ||
      !['/checkoutnow','/webapps/billing/subscriptions','/webapps/billing/subscriptions/'].includes(url.pathname)) unavailable();
  return url.href;
}

export class SandboxClient {
  private cached?: { token: string; until: number };
  private flight?: Promise<string>;
  constructor(readonly settings: SandboxSettings, private readonly send: typeof fetch = fetch) {}

  private async exchange() {
    const basic = Buffer.from(this.settings.clientId + ':' + this.settings.secret).toString('base64');
    const result = await this.send(origin + '/v1/oauth2/token', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(8000),
      headers:{Authorization:'Basic '+basic,'Content-Type':'application/x-www-form-urlencoded'},
      body:'grant_type=client_credentials',
    });
    if (!result.ok) unavailable();
    const data = record(await result.json());
    if (typeof data.access_token !== 'string' || !data.access_token || typeof data.expires_in !== 'number') unavailable();
    this.cached = {token:data.access_token, until:Date.now()+(data.expires_in-60)*1000};
    return data.access_token;
  }
  private async token() {
    if (this.cached && this.cached.until > Date.now()) return this.cached.token;
    this.flight ??= this.exchange().finally(()=>{this.flight=undefined;});
    return this.flight;
  }
  async api(path: string, body?: object, key?: string) {
    try {
      const headers: Record<string,string> = { Authorization:'Bearer '+await this.token(), 'Content-Type':'application/json' };
      if (key) { headers['PayPal-Request-Id']=requestId(this.settings.scope+':'+key); headers.Prefer='return=representation'; }
      const response = await this.send(origin + path, { method:body?'POST':'GET', headers, redirect:'error',
        body:body ? JSON.stringify(body) : undefined, signal:AbortSignal.timeout(10000) });
      if (response.status===401) this.cached=undefined;
      if (!response.ok) unavailable();
      return response.status===204 ? {} : record(await response.json());
    } catch { unavailable(); }
  }

  async verify(headers: IncomingHttpHeaders, event: object) {
    const field = (name:string) => {
      const value = headers['paypal-'+name];
      if (typeof value!=='string' || !value || value.length>2048) throw new ApiError(400);
      return value;
    };
    const result = await this.api('/v1/notifications/verify-webhook-signature',{
      auth_algo:field('auth-algo'),cert_url:field('cert-url'),transmission_id:field('transmission-id'),
      transmission_sig:field('transmission-sig'),transmission_time:field('transmission-time'),
      webhook_id:this.settings.webhook,webhook_event:event,
    });
    if (result.verification_status!=='SUCCESS') throw new ApiError(403);
  }

  async createPlan(price: string, name: string, minor: number) {
    const product = await this.api('/v1/catalogs/products',{name:'Table Folk website hosting',type:'SERVICE'},'product:hosting');
    const plan = await this.api('/v1/billing/plans',{
      product_id:remoteId(product.id),name:'Table Folk '+name, status:'ACTIVE',
      billing_cycles:[{frequency:{interval_unit:'MONTH',interval_count:1},tenure_type:'REGULAR',sequence:1,
        total_cycles:0,pricing_scheme:{fixed_price:usd(minor)}}],
      payment_preferences:{auto_bill_outstanding:false,payment_failure_threshold:2},
    },'plan:'+price);
    const planId = remoteId(plan.id);
    if (!/^P-[A-Z0-9]+$/.test(planId)) unavailable();
    return planId;
  }

  async validatePlan(planId:string,minor:number) {
    const plan = await this.api('/v1/billing/plans/'+remoteId(planId));
    const cycle = single(plan.billing_cycles), frequency = record(cycle.frequency);
    if (plan.id!==planId || plan.status!=='ACTIVE' || cycle.tenure_type!=='REGULAR' ||
        cycle.total_cycles!==0 || frequency.interval_unit!=='MONTH' || frequency.interval_count!==1 ||
        (plan.taxes && Number(record(plan.taxes).percentage)!==0)) unavailable();
    const fee = record(plan.payment_preferences).setup_fee;
    if (fee) checkAmount(fee,0);
    checkAmount(record(cycle.pricing_scheme).fixed_price,minor);
  }
}
