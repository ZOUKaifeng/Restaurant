import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError } from './api';
import AssetsPanel from './AssetsPanel';
import { menuApi, menuDataProblem, isMenuJobActive } from './menu-api';
import { profileFields, profilePatch, toProfileDraft } from './profile';
import type { ProfileDraft } from './profile';
import type { MenuData, MenuState } from './menu-types';
import type { OpeningHoursView, OpeningInterval, Restaurant, RestaurantProfile, Versioned } from './types';
import type { WebsiteState } from './website-types';
import type { ConversationActionView } from './conversation-types';
import type { Asset } from './assets-types';

export type AgentSnapshot = { restaurant: Versioned<Restaurant>; hours: Versioned<OpeningHoursView>; menu: MenuState; website: WebsiteState; assets: Asset[] };
export const agentFieldLabels: Record<keyof RestaurantProfile, string> = {
  name: 'Restaurant name', description: 'Description', cuisine_label: 'Cuisine', primary_locale: 'Language',
  country_code: 'Country code', region: 'Region', city: 'City', address_line1: 'Address line 1', address_line2: 'Address line 2',
  postal_code: 'Postal code', contact_email: 'Contact email', phone: 'Phone', timezone: 'Time zone', currency_code: 'Currency code',
};
const weekdays = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export function hoursProblem(rows: OpeningInterval[]): string | null {
  if (rows.length > 21) return 'Use at most 21 opening intervals.';
  const segments: Array<{ start: number; end: number; index: number }> = [], week = 7 * 1440;
  for (const [index, row] of rows.entries()) {
    if (!Number.isInteger(row.weekday) || row.weekday < 1 || row.weekday > 7 || ![0, 1].includes(row.closes_day_offset)
      || !Number.isInteger(row.sort_order) || row.sort_order < 0 || row.sort_order > 20
      || !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.opens_at_local) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(row.closes_at_local)) return 'Complete each interval with a valid day and time.';
    const minutes = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const start = (row.weekday - 1) * 1440 + minutes(row.opens_at_local);
    const end = (row.weekday - 1 + row.closes_day_offset) * 1440 + minutes(row.closes_at_local);
    if (end <= start || end - start > 1440) return 'Each interval must be longer than zero and no longer than 24 hours.';
    segments.push({ start, end: Math.min(end, week), index });
    if (end > week) segments.push({ start: 0, end: end - week, index });
  }
  segments.sort((a, b) => a.start - b.start);
  for (let i = 1; i < segments.length; i++) if (segments[i].start < segments[i - 1].end && segments[i].index !== segments[i - 1].index) return 'Opening intervals overlap, including overnight or Sunday boundaries.';
  return null;
}
export function AgentError({ error }: { error: unknown }) {
  if (!error) return null;
  const code = error instanceof ApiError && /^[A-Z0-9_]{1,150}$/.test(error.code) ? error.code : 'REQUEST_UNCONFIRMED';
  return <div className="agent-error" role="alert">{error instanceof ApiError && error.status === 401 ? 'Session expired. Sign in again.' : 'Could not confirm the result. Check the latest saved data before continuing.'} <details><summary>Diagnostic details</summary><code>{code}</code></details></div>;
}
function record(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function proposalMenu(action?: ConversationActionView): MenuData | null {
  if (action?.tool_name !== 'save_menu_draft') return null;
  const data = record(record(action.arguments)?.data);
  if (!data || !Array.isArray(data.categories) || !Array.isArray(data.warnings)) return null;
  const result: MenuData = { categories: [], warnings: [] };
  for (const value of data.categories) {
    const category = record(value);
    if (!category || typeof category.name !== 'string' || !Array.isArray(category.items)) return null;
    const items = [];
    for (const value of category.items) {
      const item = record(value);
      if (!item || typeof item.name !== 'string' || ![item.description, item.price_text, item.review_note].every(v => v === null || typeof v === 'string')) return null;
      items.push({ name: item.name, description: item.description as string | null, price_text: item.price_text as string | null, review_note: item.review_note as string | null });
    }
    result.categories.push({ name: category.name, items });
  }
  if (!data.warnings.every(v => typeof v === 'string')) return null;
  result.warnings = data.warnings;
  return menuDataProblem(result) ? null : result;
}
export function canReviewAgentAction(action: ConversationActionView): boolean {
  const result = record(action.result);
  if (result?.needs_user_confirmation !== true || !Number.isSafeInteger(result.expected_restaurant_revision) || !Number.isSafeInteger(result.expected_menu_revision)) return false;
  if (action.tool_name === 'save_menu_draft') return proposalMenu(action) !== null;
  if (action.tool_name === 'confirm_menu') return true;
  if (action.tool_name !== 'update_restaurant_info' || !Array.isArray(result.changes)) return false;
  return result.changes.every(value => {
    const change = record(value);
    if (!change || typeof change.field !== 'string') return false;
    if (change.field === 'opening_hours') return Array.isArray(change.after) && change.after.every(value => {
      const row = record(value);
      return row && typeof row.weekday === 'number' && row.weekday >= 1 && row.weekday <= 7 && typeof row.opens_at_local === 'string' && typeof row.closes_at_local === 'string' && [0, 1].includes(Number(row.closes_day_offset));
    });
    return Object.hasOwn(agentFieldLabels, change.field) && [change.before, change.after].every(value => value === null || typeof value === 'string');
  });
}
export function AgentMenuReview({ data }: { data: MenuData }) {
  return <div className="agent-menu-review">{data.categories.map((category, index) => <details key={index} open><summary>{category.name} · {category.items.length} items</summary><ul>{category.items.map((item, index) => <li key={index}><strong>{item.name}</strong>{item.price_text && <span> · {item.price_text}</span>}{item.description && <p>{item.description}</p>}{item.review_note && <p>{item.review_note}</p>}</li>)}</ul></details>)}{data.warnings.map((warning, index) => <p key={index}>{warning}</p>)}</div>;
}
export function AgentConfirmationReview({ action }: { action: ConversationActionView }) {
  const proposed = proposalMenu(action);
  if (proposed) return <AgentMenuReview data={proposed} />;
  if (action.tool_name === 'confirm_menu') return <p>Review the saved menu in Info before confirming this exact revision.</p>;
  const changes = record(action.result)?.changes;
  return <>{Array.isArray(changes) && changes.map((value, index) => {
    const change = record(value);
    if (!change || typeof change.field !== 'string') return null;
    const field = change.field;
    if (field === 'opening_hours' && Array.isArray(change.after)) {
      const after = change.after;
      const removed = (Array.isArray(change.before) ? change.before : []).flatMap(value => {
        const day = record(value)?.weekday;
        return typeof day === 'number' && !after.some(row => record(row)?.weekday === day) ? [day] : [];
      });
      return <div key={index}><strong>Opening hours</strong>{after.map((value, index) => {
        const row = record(value); return row && typeof row.weekday === 'number' && typeof row.opens_at_local === 'string' && typeof row.closes_at_local === 'string'
          ? <p key={index}>{weekdays[row.weekday - 1]} · {row.opens_at_local}–{row.closes_at_local}{row.closes_day_offset === 1 ? ' (+1 day)' : ''}</p> : null;
      })}{[...new Set(removed)].map(day => <p key={`closed-${day}`}>{weekdays[day - 1]} · Closed</p>)}
        {after.length === 0 && removed.length === 0 && <p>No opening hours</p>}</div>;
    }
    if (!Object.hasOwn(agentFieldLabels, field) || ![change.before, change.after].every(v => v === null || typeof v === 'string')) return null;
    return <p key={index}><strong>{agentFieldLabels[field as keyof RestaurantProfile]}</strong>: {change.before === null ? 'Not set' : String(change.before)} → {change.after === null ? 'Clear' : String(change.after)}</p>;
  })}</>;
}

export default function AgentInfoPanel({ snapshot, active, busy, stale, onBusyChange, onDirtyChange, onSaved, onConflict, onRefresh }: {
  snapshot: AgentSnapshot; active: boolean; busy: boolean; stale: boolean;
  onBusyChange: (value: boolean) => void; onDirtyChange: (value: boolean) => void;
  onSaved: () => Promise<void>; onConflict: () => void; onRefresh: () => void;
}) {
  const [baseline, setBaseline] = useState(snapshot);
  const [draft, setDraft] = useState<ProfileDraft>(() => toProfileDraft(snapshot.restaurant.data));
  const [rows, setRows] = useState<OpeningInterval[]>(() => structuredClone(snapshot.hours.data.intervals));
  const [menu, setMenu] = useState<MenuData>(() => structuredClone(snapshot.menu.draft?.data ?? { categories: [], warnings: [] }));
  const [cleared, setCleared] = useState<string[]>([]), [reviewed, setReviewed] = useState(false), [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null), [assetsOpen, setAssetsOpen] = useState(false), [assetsDirty, setAssetsDirty] = useState(false);
  const flight = useRef<AbortController | null>(null), mounted = useRef(true), dirtyRef = useRef(false);
  const callbacks = useRef({ onBusyChange, onDirtyChange, onSaved, onConflict }); callbacks.current = { onBusyChange, onDirtyChange, onSaved, onConflict };
  const restaurant = baseline.restaurant.data;
  const draftRef = useRef(draft), rowsRef = useRef(rows), menuRef = useRef(menu), assetsDirtyRef = useRef(assetsDirty);
  draftRef.current = draft; rowsRef.current = rows; menuRef.current = menu; assetsDirtyRef.current = assetsDirty;
  const patch = profilePatch(draft, restaurant);
  const profileDirty = Object.keys(patch).length > 0, hoursDirty = JSON.stringify(rows) !== JSON.stringify(baseline.hours.data.intervals);
  const menuDirty = JSON.stringify(menu) !== JSON.stringify(baseline.menu.draft?.data ?? { categories: [], warnings: [] });
  const dirty = profileDirty || hoursDirty || menuDirty || assetsDirty; dirtyRef.current = dirty;
  const baselineStale = snapshot.restaurant.etag !== baseline.restaurant.etag || snapshot.hours.etag !== baseline.hours.etag
    || (snapshot.menu.draft?.revision ?? 0) !== (baseline.menu.draft?.revision ?? 0);
  useEffect(() => { onDirtyChange(dirty); }, [dirty, onDirtyChange]);
  useEffect(() => {
    if (dirtyRef.current) {
      if (snapshot.restaurant.etag !== baseline.restaurant.etag || snapshot.hours.etag !== baseline.hours.etag
        || (snapshot.menu.draft?.revision ?? 0) !== (baseline.menu.draft?.revision ?? 0)) callbacks.current.onConflict();
      return;
    }
    const nextDraft = toProfileDraft(snapshot.restaurant.data), nextRows = structuredClone(snapshot.hours.data.intervals);
    const nextMenu = structuredClone(snapshot.menu.draft?.data ?? { categories: [], warnings: [] });
    draftRef.current = nextDraft; rowsRef.current = nextRows; menuRef.current = nextMenu;
    setBaseline(snapshot); setDraft(nextDraft); setRows(nextRows); setMenu(nextMenu); setCleared([]); setReviewed(false);
  }, [snapshot]);
  function reportDirty(nextDraft = draftRef.current, nextRows = rowsRef.current, nextMenu = menuRef.current, nextAssetsDirty = assetsDirtyRef.current) {
    const changed = Object.keys(profilePatch(nextDraft, baseline.restaurant.data)).length > 0
      || JSON.stringify(nextRows) !== JSON.stringify(baseline.hours.data.intervals)
      || JSON.stringify(nextMenu) !== JSON.stringify(baseline.menu.draft?.data ?? { categories: [], warnings: [] }) || nextAssetsDirty;
    dirtyRef.current = changed; callbacks.current.onDirtyChange(changed);
  }
  function changeProfile(next: ProfileDraft) { draftRef.current = next; reportDirty(next); setDraft(next); }
  function changeRows(next: OpeningInterval[]) { rowsRef.current = next; reportDirty(undefined, next); setRows(next); }
  const changeAssetsDirty = useCallback((value: boolean) => { assetsDirtyRef.current = value; reportDirty(undefined, undefined, undefined, value); setAssetsDirty(value); }, [baseline]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; flight.current?.abort(); callbacks.current.onBusyChange(false); };
  }, []);
  useEffect(() => { if (!active) flight.current?.abort(); }, [active]);
  const locked = !active || busy || pending || stale || baselineStale || !['draft', 'active'].includes(snapshot.restaurant.data.status) || snapshot.menu.jobs.some(isMenuJobActive);
  const implicitClear = Object.entries(patch).some(([field, value]) => value === null && !cleared.includes(field));
  const problem = hoursProblem(rows);
  function discard() {
    if (pending || busy || !active) return;
    if (stale || baselineStale) { onRefresh(); return; }
    const nextDraft = toProfileDraft(restaurant), nextRows = structuredClone(baseline.hours.data.intervals);
    const nextMenu = structuredClone(baseline.menu.draft?.data ?? { categories: [], warnings: [] });
    draftRef.current = nextDraft; rowsRef.current = nextRows; menuRef.current = nextMenu;
    setDraft(nextDraft); setRows(nextRows); setMenu(nextMenu); setCleared([]); setReviewed(false); setError(null);
    dirtyRef.current = assetsDirty; callbacks.current.onDirtyChange(assetsDirty);
  }
  async function run(write: (signal: AbortSignal) => Promise<unknown>) {
    if (locked || flight.current) return;
    const controller = new AbortController(); flight.current = controller; setPending(true); setError(null); onBusyChange(true);
    try {
      await write(controller.signal);
      if (controller.signal.aborted || !mounted.current) return;
      dirtyRef.current = false; callbacks.current.onDirtyChange(false);
      await callbacks.current.onSaved();
      if (!controller.signal.aborted && mounted.current) { setReviewed(false); setCleared([]); }
    } catch (caught) {
      if (mounted.current) { setError(caught); callbacks.current.onConflict(); }
    } finally { if (flight.current === controller) { flight.current = null; callbacks.current.onBusyChange(false); if (mounted.current) setPending(false); } }
  }
  function saveProfile(event: FormEvent) {
    event.preventDefault(); if (!profileDirty || hoursDirty || menuDirty || implicitClear) return;
    void run(async signal => { const next = await api.updateRestaurant(restaurant.id, patch, baseline.restaurant.etag); if (mounted.current && !signal.aborted) setDraft(toProfileDraft(next.data)); });
  }
  function saveHours(event: FormEvent) {
    event.preventDefault(); if (!hoursDirty || profileDirty || menuDirty || !restaurant.timezone || problem) return;
    void run(async signal => { const next = await api.updateHours(restaurant.id, { intervals: rows }, baseline.hours.etag); if (mounted.current && !signal.aborted) setRows(structuredClone(next.data.intervals)); });
  }
  function changeMenu(next: MenuData) { menuRef.current = next; reportDirty(undefined, undefined, next); setMenu(next); setReviewed(false); }
  function saveAll() {
    if (locked || implicitClear || (hoursDirty && (problem || !draft.timezone)) || (menuDirty && menuDataProblem(menu))) return;
    void run(signal => api.saveContent(restaurant.id, {
      ...(profileDirty ? { restaurant_patch: patch } : {}),
      ...(hoursDirty ? { opening_hours: rows } : {}),
      ...(menuDirty ? { menu_data: menu, expected_menu_revision: baseline.menu.draft?.revision ?? 0 } : {}),
    }, baseline.restaurant.etag, signal));
  }
  return <section className="agent-info" aria-label="Saved restaurant information">
    {(stale || baselineStale) && <div className="agent-notice"><p>Saved data changed or a write needs checking. Your edits are retained.</p><button type="button" disabled={busy || pending || !active} onClick={onRefresh}>Discard and reload…</button></div>}
    <AgentError error={error} />
    <details open><summary>Restaurant details</summary><form onSubmit={saveProfile}><fieldset disabled={locked}>
      {profileFields.map(field => <div className="agent-field" key={field.key}><label htmlFor={`agent-${field.key}`}>{agentFieldLabels[field.key]}</label>
        {field.key === 'description' ? <textarea id={`agent-${field.key}`} rows={3} maxLength={field.maxLength} value={draft[field.key]} onChange={e => changeProfile({ ...draft, [field.key]: e.target.value })} />
          : <input id={`agent-${field.key}`} type={field.type ?? 'text'} maxLength={field.maxLength} pattern={field.pattern} required={field.key === 'name' || field.key === 'primary_locale'} value={draft[field.key]} onChange={e => changeProfile({ ...draft, [field.key]: e.target.value })} />}
        {field.key !== 'name' && field.key !== 'primary_locale' && restaurant[field.key] !== null && <button type="button" className="agent-text-button" onClick={() => { changeProfile({ ...draft, [field.key]: '' }); setCleared(current => [...new Set([...current, field.key])]); }}>Clear {agentFieldLabels[field.key]}</button>}
      </div>)}
      {implicitClear && <p>Use the field’s Clear button to explicitly remove a saved value.</p>}
      <button type="submit" disabled={!profileDirty || hoursDirty || menuDirty || implicitClear}>Save details</button>
    </fieldset></form></details>
    <details><summary>Opening hours · {snapshot.hours.data.timezone ?? 'Time zone not set'}</summary><form onSubmit={saveHours}><fieldset disabled={locked}>
      <p>Use the restaurant’s time zone. Guests can request a table during these opening hours; unlisted days are closed.</p>
      {rows.map((row, index) => <div className="agent-hour" key={index}>
        <label>Day<select value={row.weekday} onChange={e => changeRows(rows.map((r, i) => i === index ? { ...r, weekday: Number(e.target.value) } : r))}>{weekdays.map((day, i) => <option value={i + 1} key={day}>{day}</option>)}</select></label>
        <label>Opens<input type="time" required value={row.opens_at_local} onChange={e => changeRows(rows.map((r, i) => i === index ? { ...r, opens_at_local: e.target.value } : r))} /></label>
        <label>Closes<input type="time" required value={row.closes_at_local} onChange={e => changeRows(rows.map((r, i) => i === index ? { ...r, closes_at_local: e.target.value } : r))} /></label>
        <label>Ends<select value={row.closes_day_offset} onChange={e => changeRows(rows.map((r, i) => i === index ? { ...r, closes_day_offset: Number(e.target.value) as 0 | 1 } : r))}><option value={0}>Same day</option><option value={1}>Next day</option></select></label>
        <button type="button" onClick={() => changeRows(rows.filter((_, i) => i !== index))}>Remove interval</button>
      </div>)}
      <button type="button" disabled={rows.length >= 21} onClick={() => changeRows([...rows, { weekday: 1, opens_at_local: '', closes_at_local: '', closes_day_offset: 0, accepts_requests: false, sort_order: rows.length }])}>Add interval</button>
      {problem && hoursDirty && <p role="alert">{problem}</p>}<button type="submit" disabled={!hoursDirty || profileDirty || menuDirty || !restaurant.timezone || !!problem}>Save hours</button>
    </fieldset></form></details>
    <details open={snapshot.menu.draft?.status === 'draft' || undefined}><summary>Menu · {snapshot.menu.draft?.status ?? 'empty'} · revision {snapshot.menu.draft?.revision ?? 0}</summary><fieldset disabled={locked}>
      {menu.categories.map((category, ci) => <details key={ci} open><summary>{category.name || 'New category'}</summary>
        <label>Category<input required maxLength={150} value={category.name} onChange={e => changeMenu({ ...menu, categories: menu.categories.map((c, i) => i === ci ? { ...c, name: e.target.value } : c) })} /></label>
        {category.items.map((item, ii) => <div className="agent-menu-item" key={ii}>{(['name', 'description', 'price_text', 'review_note'] as const).map(field => <label key={field}>{field === 'name' ? 'Dish name' : field === 'price_text' ? 'Price as written' : field === 'review_note' ? 'Review note' : 'Description'}<input required={field === 'name'} maxLength={field === 'name' ? 200 : field === 'description' ? 1000 : field === 'price_text' ? 80 : 500} value={item[field] ?? ''} onChange={e => changeMenu({ ...menu, categories: menu.categories.map((c, i) => i === ci ? { ...c, items: c.items.map((it, j) => j === ii ? { ...it, [field]: e.target.value || null } : it) } : c) })} /></label>)}<button type="button" onClick={() => changeMenu({ ...menu, categories: menu.categories.map((c, i) => i === ci ? { ...c, items: c.items.filter((_, j) => j !== ii) } : c) })}>Remove dish</button></div>)}
        <button type="button" disabled={menu.categories.reduce((n, c) => n + c.items.length, 0) >= 80} onClick={() => changeMenu({ ...menu, categories: menu.categories.map((c, i) => i === ci ? { ...c, items: [...c.items, { name: '', description: null, price_text: null, review_note: null }] } : c) })}>Add dish</button>
        <button type="button" onClick={() => changeMenu({ ...menu, categories: menu.categories.filter((_, i) => i !== ci) })}>Remove category</button>
      </details>)}
      {menu.warnings.map((warning, index) => <p key={index}>{warning}</p>)}
      <button type="button" disabled={menu.categories.length >= 20} onClick={() => changeMenu({ ...menu, categories: [...menu.categories, { name: '', items: [] }] })}>Add category</button>
      <button type="button" disabled={!menuDirty || profileDirty || hoursDirty || !!menuDataProblem(menu)} onClick={() => void run(async signal => { const next = await menuApi.save(restaurant.id, { data: menu, expected_revision: baseline.menu.draft?.revision ?? 0 }, signal); if (mounted.current && !signal.aborted) setMenu(structuredClone(next.data)); })}>Save menu draft</button>
      <label className="agent-check"><input type="checkbox" checked={reviewed} disabled={menuDirty || profileDirty || hoursDirty || !snapshot.menu.draft || snapshot.menu.draft.status !== 'draft'} onChange={e => setReviewed(e.target.checked)} />I reviewed every dish, price, and warning in this saved menu.</label>
      <button type="button" disabled={!reviewed || menuDirty || profileDirty || hoursDirty || snapshot.menu.draft?.status !== 'draft'} onClick={() => void run(signal => menuApi.confirm(restaurant.id, { expected_revision: baseline.menu.draft!.revision, confirmed: true }, signal))}>Confirm saved menu</button>
    </fieldset></details>
    <details onToggle={e => setAssetsOpen(e.currentTarget.open)}><summary>Photos and files</summary>{assetsOpen && <AssetsPanel compact active={active} restaurantId={restaurant.id} busy={locked} onBusyChange={onBusyChange} onDirtyChange={changeAssetsDirty} />}</details>
    {(profileDirty || hoursDirty || menuDirty) && <div className="agent-notice agent-save-bar"><p>Unsaved changes. Save everything together; your website stays unchanged until you update its preview and publish.</p><button type="button" className="agent-send" disabled={locked || implicitClear || (hoursDirty && (!!problem || !draft.timezone)) || (menuDirty && !!menuDataProblem(menu))} onClick={saveAll}>{pending ? 'Saving…' : 'Save all changes'}</button><button type="button" disabled={busy || pending || !active} onClick={discard}>Discard manual edits</button></div>}
  </section>;
}
