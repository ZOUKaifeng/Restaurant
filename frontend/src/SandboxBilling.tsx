import { useEffect, useRef, useState } from 'react';
import { CatalogPreview, type useCatalog } from './PricingPage';
import { beginSandbox, formatBillingAmount as money, formatBillingCredits as credits, manageSandbox, readOverview,
  type SandboxAction, type SandboxOrder, type SandboxWallet } from './billing-client';

const statuses: Record<string,string> = {
  creating: 'Checkout interrupted', pending: 'Awaiting approval', approved: 'Awaiting payment confirmation',
  active: 'Active', suspended: 'Suspended', past_due: 'Payment overdue', cancelled: 'Cancelled',
  expired: 'Expired', completed: 'Paid', failed: 'Failed', refunded: 'Refunded', review: 'Under review',
};
const date = (value: string) => new Date(value).toLocaleDateString('en-US', { dateStyle: 'medium' });
const open = (order: SandboxOrder) => ['creating','pending','approved','active','suspended','past_due'].includes(order.status);

type Props = { initial: SandboxWallet; pricing?: ReturnType<typeof useCatalog>; busy: boolean };
export function SandboxBilling({ initial, pricing, busy }: Props) {
  const [wallet, setWallet] = useState<SandboxWallet | undefined>(initial);
  const [message, setMessage] = useState('');
  const [working, setWorking] = useState(false);
  const flight = useRef<AbortController | null>(null);
  const disabled = busy || working;

  async function run(task: (signal: AbortSignal) => Promise<void>) {
    if (flight.current) return;
    const controller = new AbortController();
    flight.current = controller;
    setWorking(true);
    setMessage('');
    try {
      await task(controller.signal);
    } catch {
      if (controller.signal.aborted) return;
      // A provider request may have completed even if we lost the response.
      try { setWallet((await readOverview(controller.signal)).paypal_sandbox); } catch { /* keep last known data */ }
      if (!controller.signal.aborted) setMessage('Could not confirm this action. Check the order under Plans & credits before trying again.');
    } finally {
      if (flight.current === controller) {
        flight.current = null;
        setWorking(false);
      }
    }
  }
  function checkout(item: string, key: string = crypto.randomUUID()) {
    void run(async signal => {
      const url = await beginSandbox(item, key, signal);
      if (!signal.aborted) window.location.assign(url);
    });
  }
  function manage(order: SandboxOrder, action: SandboxAction) {
    if (action === 'cancel' && !window.confirm('Stop monthly renewal for ' + order.name + '? You keep the rest of the paid test period.')) return;
    if (action === 'discard' && !window.confirm(order.kind === 'subscription' ? 'Discard this subscription and cancel any later approval through its old PayPal link?' : 'Discard this unfinished sandbox checkout?')) return;
    void run(async signal => {
      await manageSandbox(order.id, action, signal);
      const updated = (await readOverview(signal)).paypal_sandbox;
      if (signal.aborted) return;
      setWallet(updated);
      const match = updated?.orders.find(o => o.id === order.id);
      if (match && (pricing || !['completed', 'active'].includes(match.status))) {
        setMessage(match.name + ' · ' + statuses[match.status]);
      }
    });
  }
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const order = initial.orders.find(o => o.id === params.get('checkout'));
    const timer = window.setTimeout(() => {
      if (!params.has('checkout')) return;
      window.history.replaceState(window.history.state, '', window.location.pathname);
      if (!order) return;
      if (params.get('result') === 'return') manage(order, 'sync');
      if (params.get('result') === 'cancel') setMessage('You left PayPal. Open Plans & credits to resume checkout.');
    }, 0);
    return () => {
      window.clearTimeout(timer);
      flight.current?.abort();
      flight.current = null;
    };
  }, [initial]);

  if (!wallet) return <p role="status">Sandbox access has ended. Reload to see your billing details.</p>;
  if (!pricing) return <>
    <div role="status" className="sandbox-notice">{working ? 'Checking your sandbox payment…' : message}</div>
    <PurchaseHistory wallet={wallet} />
  </>;

  const current = wallet.orders.filter(open);
  const subscription = current.find(o => o.kind === 'subscription');
  const pack = current.find(o => o.kind === 'pack');
  function controls(order: SandboxOrder) {
    const unfinished = ['creating','pending'].includes(order.status);
    return <div className="sandbox-controls">
      {unfinished && wallet?.allow_checkout && <button disabled={disabled} onClick={() => checkout(order.item_id, order.request_key)}>Resume PayPal</button>}
      {order.status !== 'creating' && <button disabled={disabled} onClick={() => manage(order,'sync')}>Check status</button>}
      {unfinished && <button disabled={disabled} onClick={() => manage(order,'discard')}>Discard</button>}
      {!unfinished && order.kind === 'subscription' && open(order) &&
        <button disabled={disabled} onClick={() => manage(order,'cancel')}>Cancel renewal</button>}
    </div>;
  }
  return <div className="sandbox-billing">
    <aside className="sandbox-banner"><strong>PayPal Sandbox</strong>
      <span>Use a test buyer account. No real charges or changes to your workspace allowance.</span>
      <button disabled={disabled} onClick={() => void run(async signal => setWallet((await readOverview(signal)).paypal_sandbox))}>Refresh</button>
    </aside>
    <div role="status" className="sandbox-notice">{working ? 'Checking your sandbox payment…' : message}</div>
    <div className="billing-overview">
      <section className="billing-section">
        <p className="billing-label">Test subscription</p>
        <h2>{subscription?.name ?? 'No active plan'}</h2>
        {subscription ? <>
          <p className="billing-muted">{money(subscription.amount_minor)} / month · {statuses[subscription.status]}</p>
          {controls(subscription)}
        </> : <p className="billing-muted">Choose a plan below to test monthly billing.</p>}
      </section>
      <section className="billing-section">
        <p className="billing-label">Simulated AI credits</p>
        <h2>{credits(Math.round((wallet.plan + wallet.pack) * 100) / 100)} available</h2>
        <dl className="billing-facts">
          <div><dt>Plan balance</dt><dd>{credits(wallet.plan)}</dd></div>
          <div><dt>Extra credits</dt><dd>{credits(wallet.pack)}</dd></div>
          <div><dt>Used to date</dt><dd>{credits(wallet.used)}</dd></div>
        </dl>
      </section>
    </div>
    {pack && <section className="sandbox-row"><strong>{pack.name} · {money(pack.amount_minor)}</strong>
      <span>{statuses[pack.status]}</span>{controls(pack)}</section>}
    {wallet.orders.some(o => !open(o)) && <details className="billing-details">
      <summary>Past orders</summary>
      {wallet.orders.filter(o => !open(o)).map(o => <div key={o.id} className="sandbox-row">
        <span>{date(o.created_at)}</span><strong>{o.name}</strong><span>{statuses[o.status]}</span>
        {o.status !== 'cancelled' && controls(o)}
      </div>)}
    </details>}
    {wallet.allow_checkout ? <section className="billing-compare">
      <p className="billing-muted">Sandbox prices in USD. Plans renew monthly until cancelled. Credit packs are one-time purchases.</p>
      <CatalogPreview state={pricing} checkout={(id,kind,title) => {
        const existing = kind === 'pack' ? pack : subscription;
        const label = existing ? existing.item_id === id && existing.status === 'active' ? 'Current plan' : 'Manage above' : title + ' ↗';
        return <button type="button" className="billing-primary" disabled={disabled || !!existing} onClick={() => checkout(id)}>{label}</button>;
      }}/>
    </section> : <p className="sandbox-notice">New sandbox purchases are paused.</p>}
  </div>;
}

export function PurchaseHistory({ wallet }: { wallet?: SandboxWallet }) {
  const receipts = wallet?.receipts ?? [];
  return <section className="purchase-history" aria-label="Purchase history">
    <div className="purchase-heading">
      <h2>{receipts.length === 20 ? 'Latest 20 purchases' : 'Purchase history'}</h2>
      {wallet && <span className="purchase-sandbox">Sandbox · Test payments only</span>}
    </div>
    {receipts.length === 0 ? <div className="purchase-empty">
      <svg aria-hidden="true" width="40" height="40" viewBox="0 0 40 40" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" strokeLinecap="round">
        <path d="M9 4h22v32l-5.5-4-5.5 4-5.5-4L9 36V4Zm6 9h10m-10 6h10m-10 6h5" />
      </svg>
      <p>No purchases yet</p>
      <p className="billing-muted">Your plan payments and credit purchases will appear here.</p>
    </div> : <table>
      <thead><tr><th scope="col">Date</th><th scope="col">Purchase</th><th scope="col">Status</th><th scope="col">Amount (USD)</th></tr></thead>
      <tbody>{receipts.map(r => <tr key={r.id}>
        <td><time dateTime={r.paid_at}>{date(r.paid_at)}</time></td>
        <th scope="row">{r.name}<small>{r.expires_at ? 'Monthly plan · Through ' + date(r.expires_at) : 'One-time purchase'}</small></th>
        <td><span className="purchase-state" data-state={r.status}>{statuses[r.status]}</span></td>
        <td>{money(r.amount_minor)}</td>
      </tr>)}</tbody>
    </table>}
  </section>;
}
