import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, onSessionExpired } from './api';
import { assetApi, assetFileMime } from './asset-api';
import type { Asset, AssetKind, AssetUploadAttempt } from './assets-types';
import { conversationClient, conversationWriteUncertain, eventBlocks, isConversationActive, validateConversationInput } from './conversation-client';
import type { ConversationActionView, ConversationAttempt, ConversationState } from './conversation-types';
import AgentInfoPanel, { AgentConfirmationReview, AgentError, canReviewAgentAction } from './AgentInfoPanel';
import type { AgentSnapshot } from './AgentInfoPanel';
import { isMenuJobActive, menuApi } from './menu-api';
import { isWebsiteJobActive, websiteApi } from './website-api';
import WebsitePanel from './WebsitePanel';
import type { Restaurant } from './types';
import './agent-workspace.css';

export interface AgentWorkspaceProps {
  id: string; active?: boolean; locales: string[]; busy: boolean; headerInTopbar?: boolean;
  onBusyChange: (value: boolean) => void; onDirtyChange: (value: boolean) => void; onUpdated: (restaurant: Restaurant) => void;
}
export const agentGuide = 'Share your restaurant name, opening hours, or a few photos and screenshots.';
const labels: Record<string, string> = { read_workspace: 'Reading saved information', update_restaurant_info: 'Updating restaurant information',
  recognize_menu: 'Starting menu recognition', save_menu_draft: 'Saving menu draft', confirm_menu: 'Reviewing saved menu',
  generate_website: 'Starting website generation', prepare_publication: 'Preparing publication review', finish: 'Completing reply' };
function object(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; }
export function hasAgentInfo(snapshot: AgentSnapshot): boolean {
  const restaurant = snapshot.restaurant.data;
  return ['description', 'cuisine_label', 'country_code', 'region', 'city', 'address_line1', 'address_line2', 'postal_code', 'contact_email', 'phone'].some(key => !!restaurant[key as keyof Restaurant])
    || snapshot.hours.data.intervals.length > 0 || !!snapshot.menu.draft?.data.categories.length || snapshot.assets.some(asset => asset.status === 'ready');
}
async function readSnapshot(id: string, signal: AbortSignal, previous?: AgentSnapshot, blocks?: Set<string>): Promise<AgentSnapshot> {
  const need = (block: string) => !previous || !blocks || blocks.has(block);
  const [restaurant, hours, menu, website, assets] = await Promise.all([
    need('restaurant') || need('hours') ? api.restaurant(id, signal) : previous!.restaurant,
    need('restaurant') || need('hours') ? api.hours(id, signal) : previous!.hours,
    need('menu') ? menuApi.get(id, signal) : previous!.menu,
    need('website') || need('menu') ? websiteApi.get(id, signal) : previous!.website,
    need('assets') ? assetApi.list(id, undefined, signal).then(page => page.items) : previous!.assets,
  ]);
  if (restaurant.etag !== hours.etag || restaurant.data.revision !== hours.data.restaurant_revision) throw new ApiError(412, 'REVISION_CONFLICT');
  if (need('menu') && (menu.draft?.revision ?? 0) !== website.menu.revision) throw new ApiError(412, 'MENU_REVISION_CONFLICT');
  if (previous && (restaurant.data.revision < previous.restaurant.data.revision || (menu.draft?.revision ?? 0) < (previous.menu.draft?.revision ?? 0)
    || website.publication.revision < previous.website.publication.revision)) throw new ApiError(412, 'REVISION_CONFLICT');
  return { restaurant, hours, menu, website, assets };
}
function attemptKey(id: string) { return `conversation-attempt:${id}`; }
function restoreAttempt(id: string): ConversationAttempt | null {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(attemptKey(id)) ?? 'null'), d = object(value);
    if (!d || d.restaurantId !== id) return null;
    if (d.kind === 'turn' && typeof d.key === 'string' && /^[A-Za-z0-9_.:-]{16,128}$/.test(d.key)) return { kind: 'turn', restaurantId: id, key: d.key, body: validateConversationInput(d.body) };
    if ((d.kind === 'confirm' || d.kind === 'cancel') && typeof d.turnId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(d.turnId)) {
      const body = object(d.body); if (!body) return null;
      if (d.kind === 'confirm' && Object.keys(body).length === 1 && typeof body.action_id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(body.action_id)) return { kind: 'confirm', restaurantId: id, turnId: d.turnId, body: { action_id: body.action_id } };
      if (d.kind === 'cancel' && Object.keys(body).length === 0) return { kind: 'cancel', restaurantId: id, turnId: d.turnId, body: {} };
    }
  } catch { /* 无效本地记录不会触发写请求。 */ }
  return null;
}
type Attachment = { file: File; kind: AssetKind; attempt: AssetUploadAttempt | null; asset: Asset | null };
export default function AgentWorkspace({ id, active = true, busy, onBusyChange, onDirtyChange, onUpdated }: AgentWorkspaceProps) {
  const [snapshot, setSnapshot] = useState<AgentSnapshot | null>(null), [conversation, setConversation] = useState<ConversationState | null>(null);
  const [message, setMessage] = useState(''), [attachments, setAttachments] = useState<Attachment[]>([]), [kind, setKind] = useState<AssetKind>('restaurant_photo');
  const [rights, setRights] = useState(false), [imageConsent, setImageConsent] = useState(false), [publicConsent, setPublicConsent] = useState(false), [choosingFiles, setChoosingFiles] = useState(false);
  const [attempt, setAttempt] = useState<ConversationAttempt | null>(() => restoreAttempt(id));
  const [pending, setPending] = useState(false), [uploading, setUploading] = useState(false), [error, setError] = useState<unknown>(null), [readError, setReadError] = useState<unknown>(null);
  const [reading, setReading] = useState(true), [expired, setExpired] = useState(false), [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  const [infoAvailable, setInfoAvailable] = useState(false), [collapsed, setCollapsed] = useState(false), [view, setView] = useState<'info' | 'preview'>('info');
  const [manualDirty, setManualDirty] = useState(false), [websiteDirty, setWebsiteDirty] = useState(false), [manualBusy, setManualBusy] = useState(false), [websiteBusy, setWebsiteBusy] = useState(false);
  const [stale, setStale] = useState(false), [discardPrompt, setDiscardPrompt] = useState(false), [editorEpoch, setEditorEpoch] = useState(0);
  const [reviewAction, setReviewAction] = useState<{ turnId: string; action: ConversationActionView } | null>(null), [reviewed, setReviewed] = useState(false), [cancelTarget, setCancelTarget] = useState<string | null>(null);
  const [reload, setReload] = useState(0), [acknowledged, setAcknowledged] = useState<string | null>(null), [storageWarning, setStorageWarning] = useState(false);
  const snapshotRef = useRef(snapshot), conversationRef = useRef(conversation), cursor = useRef('0'), attemptRef = useRef(attempt), attachmentsRef = useRef(attachments), ackRef = useRef(acknowledged);
  snapshotRef.current = snapshot; conversationRef.current = conversation; attemptRef.current = attempt; attachmentsRef.current = attachments; ackRef.current = acknowledged;
  const dirtyRef = useRef(false); dirtyRef.current = manualDirty || websiteDirty;
  const context = useRef({ id, active, visible, expired }); context.current = { id, active, visible, expired };
  const callbacks = useRef({ onBusyChange, onDirtyChange, onUpdated }); callbacks.current = { onBusyChange, onDirtyChange, onUpdated };
  const readFlight = useRef<AbortController | null>(null), writeFlight = useRef<AbortController | null>(null), mounted = useRef(false), needsRefresh = useRef(new Set<string>());
  const picker = useRef<HTMLInputElement>(null), bottom = useRef<HTMLDivElement>(null), initiallyLoaded = useRef(false), lastWebsite = useRef<string | null>(null);
  const ownBusy = pending || uploading || manualBusy || websiteBusy;
  const locked = !active || !visible || expired || busy || ownBusy;
  const keepAttempt = useCallback((next: ConversationAttempt | null) => {
    attemptRef.current = next; setAttempt(next);
    try { if (next) sessionStorage.setItem(attemptKey(id), JSON.stringify(next)); else sessionStorage.removeItem(attemptKey(id)); }
    catch { setStorageWarning(true); }
  }, [id]);
  const manualDirtyChanged = useCallback((value: boolean) => { dirtyRef.current = value || websiteDirty; setManualDirty(value); }, [websiteDirty]);
  const websiteDirtyChanged = useCallback((value: boolean) => { dirtyRef.current = value || manualDirty; setWebsiteDirty(value); }, [manualDirty]);
  const manualBusyChanged = useCallback((value: boolean) => setManualBusy(value), []);
  const websiteBusyChanged = useCallback((value: boolean) => setWebsiteBusy(value), []);
  const checkResult = useCallback(() => { needsRefresh.current = new Set(['restaurant', 'menu', 'website', 'assets']); setReload(value => value + 1); }, []);
  const conflict = useCallback(() => { setStale(true); }, []);
  useEffect(() => { callbacks.current.onBusyChange(active && ownBusy); }, [active, ownBusy]);
  const dirty = manualDirty || websiteDirty || !!message.trim() || attachments.length > 0 || !!attempt;
  useEffect(() => { callbacks.current.onDirtyChange(dirty); }, [dirty]);
  useEffect(() => {
    if (!dirty && !ownBusy && !acknowledged && !conversation?.turns.some(turn => isConversationActive(turn.status))) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn); return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, ownBusy, acknowledged, conversation]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; readFlight.current?.abort(); writeFlight.current?.abort(); callbacks.current.onBusyChange(false); };
  }, []);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed); return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => onSessionExpired(() => {
    context.current.expired = true; readFlight.current?.abort(); writeFlight.current?.abort(); keepAttempt(null);
    setExpired(true); setSnapshot(null); setConversation(null); setAttachments([]); setMessage(''); setReviewAction(null);
  }), [keepAttempt]);
  useEffect(() => { if (!active || !visible) { readFlight.current?.abort(); writeFlight.current?.abort(); } }, [active, visible]);
  const applySnapshot = useCallback((next: AgentSnapshot, force = false) => {
    const previous = snapshotRef.current;
    const changed = !previous || previous.restaurant.etag !== next.restaurant.etag || (previous.menu.draft?.revision ?? 0) !== (next.menu.draft?.revision ?? 0);
    if (dirtyRef.current && changed && !force) { setStale(true); return; }
    snapshotRef.current = next; setSnapshot(next); callbacks.current.onUpdated(next.restaurant.data);
    if (!initiallyLoaded.current && hasAgentInfo(next)) setInfoAvailable(true);
    const latest = [...next.website.versions].sort((a, b) => b.version_number - a.version_number)[0]?.id ?? next.website.publication.published_version_id;
    if (latest && latest !== lastWebsite.current) { lastWebsite.current = latest; setView('preview'); setCollapsed(false); }
    if (force) { dirtyRef.current = false; setManualDirty(false); setWebsiteDirty(false); setStale(false); setDiscardPrompt(false); setEditorEpoch(value => value + 1); }
  }, []);
  const refreshSaved = useCallback(async () => {
    readFlight.current?.abort(); readFlight.current = null;
    const controller = new AbortController(); readFlight.current = controller;
    try {
      const next = await readSnapshot(id, controller.signal, snapshotRef.current ?? undefined);
      if (controller.signal.aborted || !mounted.current || context.current.id !== id || !context.current.active) throw new DOMException('请求已取消', 'AbortError');
      applySnapshot(next, true); needsRefresh.current.clear(); setReadError(null); checkResult();
    } finally { if (readFlight.current === controller) readFlight.current = null; }
  }, [id, applySnapshot, checkResult]);
  useEffect(() => {
    if (!active || !visible || expired || ownBusy || (busy && !ownBusy)) return;
    const controller = new AbortController(); readFlight.current?.abort(); readFlight.current = controller;
    let timer: number | undefined;
    async function poll() {
      if (controller.signal.aborted) return;
      setReading(true);
      try {
        const previous = snapshotRef.current;
        const state = await conversationClient.get(id, cursor.current, controller.signal);
        if (controller.signal.aborted) return;
        const blocks = new Set(needsRefresh.current);
        const committed = state.events.filter(event => eventBlocks(event).length > 0);
        for (const event of committed) for (const block of eventBlocks(event)) blocks.add(block);
        if (previous?.menu.jobs.some(isMenuJobActive)) blocks.add('menu');
        if (previous?.website.jobs.some(isWebsiteJobActive)) blocks.add('website');
        const recognitionJobIds = new Set(state.turns.flatMap(turn => turn.actions).filter(action => action.status === 'succeeded' && action.tool_name === 'recognize_menu')
          .map(action => object(action.result)?.job_id).filter((jobId): jobId is string => typeof jobId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(jobId)));
        if ([...recognitionJobIds].some(jobId => !previous?.menu.jobs.some(job => job.id === jobId && !isMenuJobActive(job)))) blocks.add('menu');
        let next = previous;
        if (!next || blocks.size > 0 || !initiallyLoaded.current) next = await readSnapshot(id, controller.signal, previous ?? undefined, blocks.size ? blocks : undefined);
        if (next) {
          const missingIds = [...new Set(state.turns.flatMap(turn => turn.asset_ids))].filter(assetId => !next!.assets.some(asset => asset.id === assetId)).slice(0, 100);
          const attached = await Promise.all(missingIds.map(async assetId => {
            try { return (await assetApi.get(id, assetId, controller.signal)).data; }
            catch (caught) { if (caught instanceof ApiError && caught.status === 404) return null; throw caught; }
          }));
          next = { ...next, assets: [...next.assets, ...attached.filter((asset): asset is Asset => asset !== null)] };
        }
        if (controller.signal.aborted || !mounted.current || context.current.id !== id || !context.current.active) return;
        if (next) applySnapshot(next);
        needsRefresh.current.clear(); initiallyLoaded.current = true;
        const oldTurns = conversationRef.current?.turns ?? [];
        const merged = new Map(oldTurns.map(turn => [turn.id, turn])); state.turns.forEach(turn => merged.set(turn.id, turn));
        const oldEvents = conversationRef.current?.events ?? [];
        const mergedEvents = [...oldEvents, ...state.events].slice(-400);
        const nextConversation = { ...state, turns: [...merged.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)), events: mergedEvents };
        conversationRef.current = nextConversation; setConversation(nextConversation);
        if (state.next_cursor) cursor.current = state.next_cursor;
        const realWrite = committed.some(event => {
          const payload = object(event.payload), action = state.turns.flatMap(turn => turn.actions).find(action => action.id === payload?.action_id);
          return action?.status === 'succeeded' && object(action.result)?.pending_job !== true && eventBlocks(event).some(block => ['restaurant', 'hours', 'menu', 'assets'].includes(block));
        });
        const menuJobWritten = !!next?.menu.draft?.data.categories.length && next.menu.draft.revision > (previous?.menu.draft?.revision ?? 0)
          && next.menu.jobs.some(job => job.status === 'succeeded' && job.result_revision !== null && job.result_revision > (previous?.menu.draft?.revision ?? 0)
            && job.result_revision <= next!.menu.draft!.revision && (recognitionJobIds.has(job.id) || !!previous?.menu.jobs.some(old => old.id === job.id && isMenuJobActive(old))));
        if (realWrite || menuJobWritten) { setInfoAvailable(true); setView('info'); setCollapsed(false); }
        const publicationReviewReady = state.turns.some(turn => turn.actions.some(action => action.status === 'succeeded' && action.tool_name === 'prepare_publication'
          && object(action.result)?.needs_user_review === true && next?.website.versions.some(version => version.id === object(action.result)?.version_id)));
        if ((next?.website.versions.length && next.website.versions.some(version => !previous?.website.versions.some(old => old.id === version.id))) || (publicationReviewReady && state.events.some(event => event.type === 'tool_succeeded' && object(event.payload)?.tool_name === 'prepare_publication'))) { setView('preview'); setCollapsed(false); }
        if (ackRef.current && state.turns.some(turn => turn.id === ackRef.current)) { ackRef.current = null; setAcknowledged(null); }
        const retained = attemptRef.current;
        if (retained?.kind === 'cancel') {
          const turn = state.turns.find(turn => turn.id === retained.turnId);
          if (turn && !isConversationActive(turn.status) && turn.status !== 'waiting_confirmation') { keepAttempt(null); setCancelTarget(null); }
        } else if (retained?.kind === 'confirm') {
          const action = state.turns.find(turn => turn.id === retained.turnId)?.actions.find(action => action.id === retained.body.action_id);
          if (action && action.status !== 'pending') keepAttempt(null);
        }
        setReadError(null); setReading(false);
        const hasActive = state.turns.some(turn => isConversationActive(turn.status)) || !!ackRef.current || !!next?.menu.jobs.some(isMenuJobActive) || !!next?.website.jobs.some(isWebsiteJobActive);
        if (hasActive || state.events.length === 200) timer = window.setTimeout(() => void poll(), 2000);
      } catch (caught) {
        if (!controller.signal.aborted && mounted.current) { setReadError(caught); setReading(false); }
      }
    }
    void poll();
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); if (readFlight.current === controller) readFlight.current = null; };
  }, [id, active, visible, expired, reload, ownBusy, busy, applySnapshot, keepAttempt]);
  useEffect(() => { bottom.current?.scrollIntoView?.({ block: 'end', behavior: 'instant' }); }, [conversation?.turns, pending]);
  const hasWebsite = !!snapshot && (snapshot.website.versions.length > 0 || snapshot.website.publication.published_version_id !== null);
  const canShowRight = infoAvailable || hasWebsite;
  const waitingTurn = conversation?.turns.find(turn => turn.status === 'waiting_confirmation');
  const activeTurn = conversation?.turns.find(turn => isConversationActive(turn.status) || turn.status === 'waiting_confirmation');
  const hasJobs = !!snapshot?.menu.jobs.some(isMenuJobActive) || !!snapshot?.website.jobs.some(isWebsiteJobActive);
  const sendLocked = locked || !!attempt || reading || !!readError || !snapshot || !conversation?.model_configured || stale || dirtyRef.current || !!activeTurn || !!acknowledged || hasJobs;
  async function execute(request: ConversationAttempt, retry = false) {
    if (locked || writeFlight.current || request.restaurantId !== id) return;
    const controller = new AbortController(); writeFlight.current = controller; readFlight.current?.abort(); setPending(true); setError(null); keepAttempt(request);
    try {
      if (retry) {
        const checked = await conversationClient.get(id, '0', controller.signal);
        if (controller.signal.aborted) return;
        if (request.kind === 'cancel') {
          const target = checked.turns.find(turn => turn.id === request.turnId);
          if (!target) throw new ApiError(409, 'CANCELLATION_STATUS_UNAVAILABLE');
          if (!isConversationActive(target.status) && target.status !== 'waiting_confirmation') {
            keepAttempt(null); setCancelTarget(null); checkResult(); return;
          }
        }
      }
      if (controller.signal.aborted) return;
      if (request.kind === 'turn') {
        const accepted = await conversationClient.turn(id, request.body, request.key, controller.signal);
        if (controller.signal.aborted) return;
        ackRef.current = accepted.turn_id; setAcknowledged(accepted.turn_id); keepAttempt(null); setMessage(''); setAttachments([]); setRights(false); setImageConsent(false); setPublicConsent(false);
      } else if (request.kind === 'confirm') {
        await conversationClient.confirm(id, request.turnId, request.body, controller.signal);
        if (controller.signal.aborted) return;
        setReviewAction(null); setReviewed(false);
      } else {
        await conversationClient.cancel(id, request.turnId, controller.signal);
        if (controller.signal.aborted) return;
        setCancelTarget(null);
      }
      needsRefresh.current = new Set(['restaurant', 'menu', 'website', 'assets']); checkResult();
    } catch (caught) {
      if (mounted.current) {
        if (request.kind === 'cancel' && (retry || conversationWriteUncertain(caught))) setCancelTarget(null);
        if (!conversationWriteUncertain(caught) && !controller.signal.aborted && !(request.kind === 'cancel' && retry)) keepAttempt(null);
        if (!controller.signal.aborted) setError(caught);
        if (caught instanceof ApiError && (caught.status === 412 || caught.status === 428 || /REVISION_CONFLICT/.test(caught.code))) setStale(true);
      }
    } finally { if (writeFlight.current === controller) { writeFlight.current = null; if (mounted.current) setPending(false); } }
  }
  function send(event: FormEvent) {
    event.preventDefault(); if (sendLocked || !snapshot || !message.trim() || attachments.some(item => !item.asset)) return;
    void execute({ kind: 'turn', restaurantId: id, key: crypto.randomUUID(), body: { message, asset_ids: attachments.map(item => item.asset!.id), image_consent: imageConsent,
      public_assets_confirmed: publicConsent, expected_restaurant_revision: snapshot.restaurant.data.revision, expected_menu_revision: snapshot.menu.draft?.revision ?? 0 } });
  }
  function selectFiles(files: File[]) {
    if (locked || attempt || attachments.some(item => item.attempt && !item.asset)) return;
    try {
      if (attachments.length + files.length > 8 || (kind === 'menu_source' && attachments.filter(item => item.kind === 'menu_source').length + files.length > 4)) throw new ApiError(422, 'ATTACHMENT_LIMIT');
      files.forEach(file => assetFileMime(file, kind));
      const next = [...attachments, ...files.map(file => ({ file, kind, attempt: null, asset: null }))]; attachmentsRef.current = next; setAttachments(next);
      setRights(false); setImageConsent(false); setPublicConsent(false); setError(null);
    } catch (caught) { setError(caught); }
  }
  async function uploadFiles() {
    if (locked || !rights || writeFlight.current || !attachments.length) return;
    const controller = new AbortController(); writeFlight.current = controller; readFlight.current?.abort(); setUploading(true); setError(null);
    let queue = attachmentsRef.current, currentIndex = -1;
    try {
      for (let i = 0; i < queue.length; i++) {
        if (queue[i].asset) continue;
        currentIndex = i;
        const uploadAttempt = queue[i].attempt ?? { file: queue[i].file, kind: queue[i].kind, rights: true, key: crypto.randomUUID() };
        queue = queue.map((item, index) => index === i ? { ...item, attempt: uploadAttempt } : item); attachmentsRef.current = queue; setAttachments(queue);
        const result = await assetApi.upload(id, uploadAttempt, controller.signal);
        if (controller.signal.aborted || !mounted.current) return;
        queue = queue.map((item, index) => index === i ? { ...item, asset: result.data } : item); attachmentsRef.current = queue; setAttachments(queue);
      }
      // 上传仅保留附件元数据，不冒充 Agent 已写入餐厅信息。
      needsRefresh.current.add('assets'); checkResult();
    } catch (caught) {
      if (!controller.signal.aborted && mounted.current) {
        if (!conversationWriteUncertain(caught) && currentIndex >= 0) {
          queue = queue.map((item, index) => index === currentIndex ? { ...item, attempt: null } : item);
          attachmentsRef.current = queue; setAttachments(queue); setRights(false); setImageConsent(false); setPublicConsent(false);
        }
        setError(caught);
      }
    }
    finally { if (writeFlight.current === controller) { writeFlight.current = null; if (mounted.current) setUploading(false); } }
  }
  function openReview(turnId: string, action: ConversationActionView) { setReviewAction({ turnId, action }); setReviewed(false); }
  const reviewCurrent = reviewAction && conversation?.turns.find(turn => turn.id === reviewAction.turnId && turn.status === 'waiting_confirmation')?.actions.find(action => action.id === reviewAction.action.id && action.status === 'pending');
  const reviewSignature = JSON.stringify(reviewAction?.action.result);
  const reviewStale = !reviewCurrent || !snapshot || !canReviewAgentAction(reviewCurrent) || JSON.stringify(reviewCurrent.result) !== reviewSignature || stale || dirtyRef.current
    || object(reviewCurrent.result)?.expected_restaurant_revision !== snapshot.restaurant.data.revision
    || object(reviewCurrent.result)?.expected_menu_revision !== (snapshot.menu.draft?.revision ?? 0);
  const attachmentLocked = locked || !!attempt || attachments.some(item => item.attempt !== null && item.asset === null);
  if (expired) return <p role="alert">Session expired. Sign in again; no request will be replayed.</p>;
  return <section className={`agent-workspace${canShowRight && !collapsed ? ' agent-with-panel' : ''}`} aria-label="Restaurant agent workspace">
    <div className={`agent-chat${conversation?.turns.length ? '' : ' agent-chat-empty'}`}>
      {canShowRight && collapsed && <button type="button" className="agent-expand" onClick={() => setCollapsed(false)}>Open {view === 'preview' && hasWebsite ? 'Preview' : 'Info'}</button>}
      {!!conversation?.turns.length && <div className="agent-messages" role="log" aria-label="Conversation">
        {conversation.turns.map(turn => <article className="agent-turn" key={turn.id}>
          <div className="agent-user-message"><p>{turn.message}</p>{turn.asset_ids.length > 0 && <ul className="agent-attachment-names">{turn.asset_ids.map(assetId => <li key={assetId}>{snapshot?.assets.find(asset => asset.id === assetId)?.original_filename ?? 'Unavailable attached file'}</li>)}</ul>}</div>
          {turn.actions.length > 0 && <details className="agent-tool-progress"><summary>{turn.status === 'running' ? 'Working' : turn.status === 'waiting_confirmation' ? 'Your confirmation is needed' : turn.status === 'failed' ? 'Stopped' : 'Recorded actions'} · {turn.actions.length}</summary><ul>{turn.actions.map(action => <li key={action.id}>{labels[action.tool_name] ?? 'Agent action'} · {action.status}{typeof object(action.result)?.job_id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(String(object(action.result)?.job_id)) && <span> · Job {String(object(action.result)?.job_id)}</span>}</li>)}</ul></details>}
          {turn.reply && <p className="agent-reply">{turn.reply}</p>}
          {turn.status === 'failed' && <p className="agent-error">This turn failed. No automatic retry. {turn.error_code && /^[A-Z0-9_]{1,150}$/.test(turn.error_code) ? turn.error_code : ''}</p>}
          {turn.status === 'cancelled' && <p className="agent-muted">Cancelled · previously saved changes are retained.</p>}
          {turn.status === 'waiting_confirmation' && turn.actions.filter(action => action.status === 'pending' && object(action.result)?.needs_user_confirmation === true).map(action => <button type="button" key={action.id} disabled={locked || !!attempt} onClick={() => openReview(turn.id, action)}>Review {action.tool_name === 'confirm_menu' || action.tool_name === 'save_menu_draft' ? 'menu' : 'changes'}</button>)}
          {(isConversationActive(turn.status) || turn.status === 'waiting_confirmation') && <button type="button" className="agent-text-button" disabled={locked || !!attempt} onClick={() => setCancelTarget(turn.id)}>Cancel turn…</button>}
        </article>)}<div ref={bottom} />
      </div>}
      <div className="agent-composer-area">
        {!conversation?.turns.length && <p className="agent-guide">{agentGuide}</p>}
        <AgentError error={readError || error} />
        {storageWarning && <p className="agent-notice">Local retry storage is unavailable. Keep this page open while a result is unknown.</p>}
        {attempt && !pending && <div className="agent-notice"><p>{attempt.kind === 'cancel' ? 'Cancellation is not confirmed. Check recorded status; nothing is resent automatically.' : 'Original request retained. Check result before manually retrying the exact request.'}</p><button type="button" disabled={locked} onClick={checkResult}>Check result</button><button type="button" disabled={locked || reading} onClick={() => void execute(attempt, true)}>{attempt.kind === 'cancel' ? 'Retry original cancel' : 'Retry original request'}</button></div>}
        {stale && <div className="agent-notice"><p>Saved data changed. Manual edits have not been overwritten.</p><button type="button" disabled={locked} onClick={() => setDiscardPrompt(true)}>Discard and reload…</button></div>}
        {acknowledged && <p className="agent-muted" role="status">Turn accepted. Reading its recorded status.</p>}
        {!reading && conversation && !conversation.model_configured && (conversation.turns.length > 0 || !!message.trim()) && <p className="agent-muted">AI is not configured. No simulated replies are available.</p>}
        {hasJobs && <details className="agent-tool-progress"><summary>Background tools are working</summary>{snapshot?.menu.jobs.filter(isMenuJobActive).map(job => <p key={job.id}>Menu recognition · {job.status} · {job.id}</p>)}{snapshot?.website.jobs.filter(isWebsiteJobActive).map(job => <p key={job.id}>Website generation · {job.status} · {job.id}</p>)}</details>}
        <form className="agent-composer" onSubmit={send} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { e.preventDefault(); selectFiles(Array.from(e.dataTransfer.files)); }}>
          <textarea aria-label="Message your restaurant agent" rows={2} maxLength={8000} placeholder="Message your restaurant agent" value={attempt?.kind === 'turn' ? attempt.body.message : message} disabled={locked || !!attempt} onChange={e => setMessage(e.target.value)} onPaste={e => { const files = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/')); if (files.length) { e.preventDefault(); selectFiles(files); } }} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          {attachments.length > 0 && <div className="agent-attachments"><ul>{attachments.map((item, index) => <li key={index}><span>{item.asset?.original_filename ?? item.file.name} · {item.asset ? 'Uploaded' : item.attempt ? 'Upload unconfirmed' : 'Not uploaded'}</span><button type="button" disabled={attachmentLocked} aria-label={`Remove ${item.file.name}`} onClick={() => { setAttachments(current => current.filter((_, i) => i !== index)); setImageConsent(false); setPublicConsent(false); setRights(false); }}>Remove</button></li>)}</ul>
            <label className="agent-check"><input type="checkbox" checked={rights} disabled={attachmentLocked} onChange={e => setRights(e.target.checked)} />I own or have permission to use these files.</label>
            <button type="button" disabled={locked || !rights || !!attempt || attachments.every(item => item.asset)} onClick={() => void uploadFiles()}>{uploading ? 'Uploading…' : attachments.some(item => item.attempt && !item.asset) ? 'Retry original upload' : 'Upload files'}</button>
            <label className="agent-check"><input type="checkbox" checked={imageConsent} disabled={locked || !!attempt} onChange={e => setImageConsent(e.target.checked)} />I authorize sending these images to AI for processing.</label>
            <label className="agent-check"><input type="checkbox" checked={publicConsent} disabled={locked || !!attempt} onChange={e => setPublicConsent(e.target.checked)} />I authorize using these files on my public website.</label>
            {!imageConsent && <p className="agent-muted">Without image consent, only file metadata is attached. Images are not sent to AI.</p>}
          </div>}
          <div className="agent-composer-controls"><div className="agent-attach-controls"><input ref={picker} type="file" hidden multiple accept={kind === 'menu_source' ? '.jpg,.jpeg,.png,.pdf' : '.jpg,.jpeg,.png'} onChange={e => { selectFiles(Array.from(e.target.files ?? [])); e.target.value = ''; setChoosingFiles(false); }} /><button type="button" aria-label="Attach photos or files" disabled={attachmentLocked || attachments.length >= 8} onClick={() => setChoosingFiles(true)}>Attach</button></div><button type="submit" className="agent-send" disabled={sendLocked || !message.trim() || attachments.some(item => !item.asset)}>{pending ? 'Sending…' : 'Send'}</button></div>
        </form>
        {!!conversation?.turns.length && attachments.length === 0 && <details className="agent-tool-progress"><summary>Website permissions</summary><label className="agent-check"><input type="checkbox" checked={publicConsent} disabled={locked || !!attempt} onChange={e => setPublicConsent(e.target.checked)} />I authorize using my saved restaurant information and selected existing photos on my public website.</label><p>This does not authorize sending image pixels to AI or publishing automatically.</p></details>}
        {!!conversation?.turns.length && <details className="agent-tool-progress"><summary>Recorded model usage</summary><p>{conversation.usage.calls} calls · {conversation.usage.known_calls} known · {conversation.usage.unknown_calls} unknown · {conversation.usage.total_tokens === null ? 'Unknown token total' : `${conversation.usage.total_tokens} known tokens`}. Observation only; unknown usage is not zero.</p></details>}
        {(readError || conversation?.turns.length) && !attempt && <button type="button" className="agent-text-button agent-check-result" disabled={locked || reading} onClick={checkResult}>Check result</button>}
      </div>
    </div>
    {canShowRight && snapshot && <aside className="agent-right" hidden={collapsed} aria-label="Restaurant details and preview"><header className="agent-panel-header"><div role="group" aria-label="Right panel view"><button type="button" aria-pressed={view === 'info'} onClick={() => setView('info')}>Info</button><button type="button" aria-pressed={view === 'preview'} disabled={!hasWebsite} onClick={() => setView('preview')}>Preview</button></div><button type="button" aria-label="Collapse right panel" onClick={() => setCollapsed(true)}>Collapse</button></header>
      {canShowRight && <div hidden={view !== 'info'}><AgentInfoPanel key={`${id}:${editorEpoch}`} snapshot={snapshot} active={active && visible && !expired} busy={pending || uploading || websiteBusy || !!attempt || !!activeTurn || hasJobs || (busy && !ownBusy)} stale={stale} onBusyChange={manualBusyChanged} onDirtyChange={manualDirtyChanged} onSaved={refreshSaved} onConflict={conflict} onRefresh={() => setDiscardPrompt(true)} /></div>}
      {hasWebsite && <div hidden={view !== 'preview'}><WebsitePanel compact managedState={snapshot.website} onRefreshState={checkResult} restaurant={snapshot.restaurant.data} active={active && visible && !expired} busy={pending || uploading || manualBusy || !!attempt || !!activeTurn || (busy && !ownBusy)} restaurantDirty={manualDirty || stale} onBusyChange={websiteBusyChanged} onJobsChange={() => {}} onDirtyChange={websiteDirtyChanged} onRestaurantConflict={conflict} /></div>}
    </aside>}
    {choosingFiles && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Attach files"><h2>Attach photos or files</h2><label>File type<select aria-label="Attachment type" value={kind} disabled={attachmentLocked} onChange={e => setKind(e.target.value as AssetKind)}><option value="restaurant_photo">Restaurant photo</option><option value="menu_source">Menu image or PDF</option><option value="dish_photo">Dish photo</option><option value="logo">Logo</option></select></label><p>Up to 8 chat attachments; up to 4 menu images for recognition. PDFs cannot be recognized.</p><button type="button" disabled={attachmentLocked} onClick={() => picker.current?.click()}>Choose files</button><button type="button" onClick={() => setChoosingFiles(false)}>Cancel</button></section></div>}
    {reviewAction && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Review agent changes"><h2>Review before confirming</h2><AgentConfirmationReview action={reviewAction.action} />{reviewAction.action.tool_name === 'confirm_menu' && snapshot?.menu.draft && <button type="button" onClick={() => { setView('info'); setCollapsed(false); setReviewAction(null); }}>Open saved menu</button>}{reviewStale && <p role="alert">This confirmation is no longer current. Check the saved result.</p>}<label className="agent-check"><input type="checkbox" checked={reviewed} disabled={locked || reviewStale} onChange={e => setReviewed(e.target.checked)} />I reviewed these exact changes{reviewAction.action.tool_name.includes('menu') ? ', including every dish, price, and warning' : ''}.</label><button type="button" disabled={locked || !!attempt || !reviewed || reviewStale} onClick={() => void execute({ kind: 'confirm', restaurantId: id, turnId: reviewAction.turnId, body: { action_id: reviewAction.action.id } })}>Confirm changes</button><button type="button" disabled={pending} onClick={() => setReviewAction(null)}>Keep reviewing</button></section></div>}
    {cancelTarget && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Cancel this turn"><h2>Cancel this turn?</h2><p>Previously committed information and queued jobs are not undone. No new turn is started.</p><button type="button" disabled={locked || !!attempt} onClick={() => void execute({ kind: 'cancel', restaurantId: id, turnId: cancelTarget, body: {} })}>Confirm cancellation</button><button type="button" disabled={pending} onClick={() => setCancelTarget(null)}>Keep running</button></section></div>}
    {discardPrompt && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Discard manual edits"><h2>Discard manual edits and reload?</h2><p>Unsaved Info edits will be replaced only after a validated read. Conversation requests are not replayed or discarded.</p><button type="button" disabled={locked || !!attempt || !!waitingTurn} onClick={() => { void refreshSaved().catch(caught => { if (mounted.current) setReadError(caught); }); }}>Discard and reload</button><button type="button" onClick={() => setDiscardPrompt(false)}>Keep editing</button></section></div>}
  </section>;
}
