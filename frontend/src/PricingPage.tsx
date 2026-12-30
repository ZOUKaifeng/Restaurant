import { useEffect, useState } from 'react';
import { billingErrorMessage, formatBillingAmount, formatBillingCredits, monthlySaving, readCatalog, type BillingCatalog, type BillingPlan } from './billing-client';
import { PageLink, type Navigate } from './ui';
import './billing-page.css';

export type PricingPageProps = { navigate: Navigate; busy: boolean; authenticated: boolean };

export function useCatalog() {
  const [attempt, setAttempt] = useState(0);
  const [selectedId, select] = useState<string>();
  const [state, setState] = useState<{ catalog: BillingCatalog | null; error: string | null }>({ catalog: null, error: null });
  useEffect(() => {
    const controller = new AbortController();
    void readCatalog(controller.signal).then(catalog => {
      if (!controller.signal.aborted) setState({ catalog, error: null });
    }).catch(error => {
      if (!controller.signal.aborted) setState({ catalog: null, error: billingErrorMessage(error) });
    });
    return () => controller.abort();
  }, [attempt]);
  return { ...state, selectedId, select, retry: () => { setState({ catalog: null, error: null }); setAttempt(n => n + 1); } };
}

function Lock() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6">
    <rect x="4" y="8" width="12" height="10" rx="2" /><path d="M6.5 8V6a3.5 3.5 0 0 1 7 0v2M10 12v2" />
  </svg>;
}

function PlanIllustration({ build }: { build: boolean }) {
  return <svg className="billing-illustration" aria-hidden="true" viewBox="0 0 108 80" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    {build ? <>
      <path d="M19 26Q35 16 53 24Q69 15 87 22L90 63Q73 57 54 67Q38 60 15 67Z" />
      <path d="M16 31L11 71Q35 65 54 71Q78 62 95 68L91 26M53 24L54 67M28 31Q36 28 45 30M27 49Q36 46 45 48M27 54Q34 51 39 53M62 50L71 47M62 55L79 51" />
      <path d="M29 43Q37 31 44 42ZM36 36v-1M27 44l19-2" />
      <g fill="var(--plan-paper)"><path d="M59 43L61 33L87 4Q90 1 94 5Q97 8 94 11L68 40Z" /><path d="M61 33L68 40M84 8L91 14M63 36L86 11M59 43L60 39L63 42Z" /></g>
      <path d="M36 5Q36 15 28 15Q36 15 36 23Q37 15 44 15Q36 15 36 5ZM54 3V13M49 8H59M16 14V21M12.5 17.5H19.5" />
    </> : <>
      <path d="M22 28V68H84V29M17 68H90M27 9H79L89 27H17ZM27 9V5H79V9M37 9L29 27M48 9L41 27M59 9L65 27M69 9L77 27M53 9V27" />
      {[17,29,41,53,65,77].map(x => <path key={x} d={`M${x} 27q0 12 12 0`} />)}
      <path d="M29 68V39H44V68M40 53V55M51 39H77V56H51ZM64 39V56M49 59H79M55 47L59 43M69 50L74 45M33 47L37 43M8 68H14M94 68H101M26 72H48M71 72H83" />
      <path fill="var(--plan-paper)" d="M13 55H25L23 68H15ZM80 56H94L92 68H82Z" />
      <path d="M19 55Q10 53 9 45Q16 45 19 55Q16 43 21 39Q26 47 19 55M87 56Q80 52 81 44Q87 46 87 56Q86 40 92 38Q95 49 87 56Q94 46 98 48Q95 55 87 56" />
    </>}
  </svg>;
}

type Checkout = (id: string, kind: 'subscription' | 'pack', title: string) => React.ReactNode;

function PlanCard({ plan, saving, checkout }: { checkout?: Checkout; plan: BillingPlan; saving: number | null }) {
  const build = plan.code === 'build';
  const price = plan.prices.find(price => price.status !== 'retired');
  const credits = formatBillingCredits(plan.ai.monthly_credits);
  return <article className="billing-plan" data-plan={plan.code} aria-label={`${plan.name} plan`}>
    <div className="billing-plan-title"><h2>{plan.name}</h2>{build && price && <span>Recommended</span>}</div>
    <p className="billing-muted">{build ? 'Create and redesign your site with AI.' : 'Keep your website online and up to date.'}</p>
    <div className="billing-price-row">
      {price ? <p className="billing-price">{formatBillingAmount(price.amount_minor)} <span>/ month</span></p>
        : <p className="billing-price-unconfigured">Price not configured</p>}
      <PlanIllustration build={build} />
    </div>
    <ul className="billing-plan-features">
      <li>{plan.hosted_site_limit === null ? 'Hosting limit to be confirmed' : `${plan.hosted_site_limit} hosted website${plan.hosted_site_limit === 1 ? '' : 's'}`}</li>
      <li>{plan.ai.monthly_credits === 0 ? 'No monthly AI credits' : <strong>{credits} AI credits per month</strong>}{plan.ai.allocation_status === 'proposed' && ' (proposed)'}</li>
      <li>{build ? 'Add more credits when you need them' : 'Buy credits for occasional AI edits'}</li>
    </ul>
    {build && saving !== null && <p className="billing-saving">Save {formatBillingAmount(saving)} vs. buying {credits} credits with Maintain.</p>}
    {checkout && price ? checkout(price.id, 'subscription', 'Subscribe to ' + plan.name)
      : <button type="button" disabled className="billing-locked"><Lock />Choose {plan.name}</button>}
  </article>;
}

export function PricingCatalogView({ catalog, selectedId, onPackChange, checkout }: { checkout?: Checkout;
  catalog: BillingCatalog; selectedId?: string; onPackChange: (id: string) => void;
}) {
  const packs = catalog.credit_packs.filter(pack => pack.status !== 'retired');
  const selected = packs.find(pack => pack.id === selectedId) ?? packs[0];
  const saving = monthlySaving(catalog);
  const plans = catalog.plans.filter(plan => plan.status !== 'retired');
  return <div className="pricing-catalog">
    {plans.length === 0 ? <p role="status">No plans currently available.</p> : <>
      <div className="billing-plan-grid" data-plan-count={plans.length}>
        {plans.map(plan => <PlanCard key={plan.id} plan={plan} saving={saving} checkout={checkout} />)}
      </div>
      <div className="billing-included">
        <strong>Included with {plans.length === 2 ? 'both plans' : 'every plan'}</strong>
        <ul>{['Custom domain & HTTPS', 'Online reservations', 'Visitor analytics', 'Manual content edits'].map(feature => <li key={feature}>{feature}</li>)}</ul>
      </div>
    </>}
    {selected && <section className="billing-packs" aria-label="Credit add-ons">
      <div className="billing-pack-intro">
        <h2>Extra AI credits</h2>
        <p>Add credits to either plan for AI edits, menu scans and photo enhancements.</p>
        <p>Plan credits reset every month and are used first. {packs.every(pack => pack.validity_policy === 'never_expires') && 'Purchased credits never expire.'}</p>
      </div>
      <div className="billing-pack-picker">
        <fieldset><legend>Choose a credit pack</legend>
          {packs.map(pack => <label key={pack.id} className={selected.id === pack.id ? 'is-selected' : ''}>
            <input type="radio" name="credit-pack" checked={selected.id === pack.id} onChange={() => onPackChange(pack.id)} />
            <strong>{formatBillingCredits(pack.credits)}</strong><span>credits</span>
            <span className="pack-amount">{formatBillingAmount(pack.amount_minor)}</span>
          </label>)}
        </fieldset>
        <div className="billing-pack-total">
          <p aria-live="polite">{formatBillingCredits(selected.credits)} credits · {selected.validity_policy === 'never_expires' ? 'No expiry'
            : selected.validity_days ? `Valid for ${selected.validity_days} days` : 'Validity to be confirmed'}</p>
          {checkout ? checkout(selected.id, 'pack', 'Buy for ' + formatBillingAmount(selected.amount_minor))
            : <button className="billing-locked" type="button" disabled><Lock />Buy for {formatBillingAmount(selected.amount_minor)}</button>}
        </div>
      </div>
    </section>}
  </div>;
}

export function CatalogPreview({ state, checkout }: { checkout?: Checkout; state: ReturnType<typeof useCatalog> }) {
  if (state.error) return <div className="billing-error" role="alert"><p>{state.error}</p><button type="button" onClick={state.retry}>Try again</button></div>;
  if (!state.catalog) return <p className="billing-read-status" role="status">Loading plans…</p>;
  return <PricingCatalogView catalog={state.catalog} selectedId={state.selectedId} onPackChange={state.select} checkout={checkout} />;
}

export default function PricingPage({ navigate, busy, authenticated }: PricingPageProps) {
  const state = useCatalog();
  return <div className="billing-page pricing-page">
    <header className="billing-hero">
      <p className="billing-eyebrow">Pricing · USD</p>
      <h1>Plans for your restaurant</h1>
      <p>Start with Build, then switch to Maintain once your site is live.</p>
      <p className="billing-preview"><Lock />Pricing preview. Payments are not enabled.</p>
    </header>
    <CatalogPreview state={state} />
    <div className="billing-actions">
      <PageLink href={authenticated ? '/app' : '/auth/register'} navigate={navigate} disabled={busy} className="billing-primary">
        {authenticated ? 'Open your workspace' : 'Try Table Folk'} <span aria-hidden="true">↗</span>
      </PageLink>
      <span className="billing-muted">No payment required.</span>
    </div>
  </div>;
}
