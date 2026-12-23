import PhotoCandidateCard from './PhotoCandidateCard';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { api, ApiError, merchantRequest, onSessionExpired } from './api';
import { assetApi, assetFileMime } from './asset-api';
import type { Asset, AssetUploadAttempt } from './assets-types';
import { conversationClient, conversationWriteUncertain, eventBlocks, isConversationActive, validateConversationInput } from './conversation-client';
import type { ConversationActionView, ConversationAttempt, ConversationState, ConversationTurnView } from './conversation-types';
import AgentInfoPanel, { AgentConfirmationReview, AgentError, canReviewAgentAction } from './AgentInfoPanel';
import type { AgentSnapshot } from './AgentInfoPanel';
import { isMenuJobActive, menuApi } from './menu-api';
import { isWebsiteJobActive, websiteApi } from './website-api';
import WebsitePanel from './WebsitePanel';
import type { Restaurant } from './types';
import type { WebsiteJobStatus } from './website-types';
import './agent-workspace.css';
import AttachmentThumbnail from './AttachmentThumbnail';
import { installDialogFocus } from './useDialogFocus';

export interface AgentWorkspaceProps {
  id: string; active?: boolean; locales: string[]; busy: boolean; headerInTopbar?: boolean;
  onBusyChange: (value: boolean) => void; onDirtyChange: (value: boolean) => void; onUpdated: (restaurant: Restaurant) => void;
}
export const agentGuide = 'Start with your menu or opening hours. I’ll help you prepare a website you can review before publishing.';
const labels: Record<string, string> = { read_workspace: 'Reading saved information', update_restaurant_info: 'Updating restaurant information',
  recognize_menu: 'Starting menu recognition', save_menu_draft: 'Saving menu draft', confirm_menu: 'Reviewing saved menu',
  enhance_photo: 'Enhancing photo', save_photo_to_library: 'Saving photo to assets', generate_website: 'Starting website generation', prepare_publication: 'Preparing publication review', finish: 'Completing reply' };
const legacyMenuReply = 'Menu recognition is queued. The result will be an unconfirmed draft. Review it in the menu panel and explicitly confirm it.';
const legacyWebsiteReply = 'Website generation is queued and will create a new candidate version. Review the result in the website panel. Nothing has been published.';
function object(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function pendingJobId(action: ConversationActionView, tool: string): string | null {
  if (action.tool_name !== tool || action.status !== 'succeeded') return null;
  const result = object(action.result), id = result?.job_id;
  return result?.pending_job === true && typeof id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(id) ? id : null;
}
function recognitionJobId(action: ConversationActionView) { return pendingJobId(action, 'recognize_menu'); }
function websiteReceipt(turn: ConversationTurnView) {
  for (let i = turn.actions.length - 1; i >= 0; i--) {
    const action = turn.actions[i], jobId = pendingJobId(action, 'generate_website');
    if (!jobId) continue;
    const result = object(action.result), outcome = object(result?.website_outcome);
    const value = outcome?.status, versionId = outcome?.version_id;
    const status: 'succeeded' | 'failed' | null = value === 'succeeded' || value === 'failed' ? value : null;
    return { actionId: action.id, jobId, awaiting: result?.await_website_result === true && result.status === 'queued', status,
      versionId: status === 'succeeded' && typeof versionId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(versionId) ? versionId : null };
  }
  return null;
}
function isLegacyWebsiteReply(turn: ConversationTurnView, receipt: ReturnType<typeof websiteReceipt>) {
  return !!receipt && !receipt.awaiting && turn.reply === legacyWebsiteReply
    && !turn.actions.some(action => action.tool_name === 'finish' && action.status === 'succeeded');
}
function websiteActive(status: WebsiteJobStatus | null | undefined) { return status === 'queued' || status === 'running'; }
function websiteTerminal(status: WebsiteJobStatus | null | undefined) { return status === 'succeeded' || status === 'failed'; }
function findWebsiteJob(website: AgentSnapshot['website'] | undefined, jobId: string) {
  return website?.jobs.find(job => job.id === jobId && job.kind === 'generate');
}
type LegacyWebsiteJob = { status: WebsiteJobStatus; versionId: string | null };
async function readLegacyWebsiteJob(id: string, jobId: string, signal: AbortSignal): Promise<LegacyWebsiteJob | null> {
  // 旧回执只有任务 ID，而网站状态仅列出最近的任务。
  try {
    const { data } = await merchantRequest<unknown>(`/restaurants/${encodeURIComponent(id)}/website/jobs/${jobId}`, { signal, session: true });
    const job = object(data), status = job?.status, versionId = job?.result_version_id;
    if (job?.id === jobId && job.kind === 'generate' && (status === 'queued' || status === 'running' || status === 'succeeded' || status === 'failed')) {
      return { status, versionId: typeof versionId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(versionId) ? versionId : null };
    }
  } catch { /* 旧任务读不到时，不用入队回执推断结果。 */ }
  return null;
}
function isMenuReview(tool: string) { return tool === 'confirm_menu' || tool === 'save_menu_draft'; }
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
    need('assets') ? readAllAssets(id, signal) : previous!.assets,
  ]);
  if (restaurant.etag !== hours.etag || restaurant.data.revision !== hours.data.restaurant_revision) throw new ApiError(412, 'REVISION_CONFLICT');
  if (need('menu') && (menu.draft?.revision ?? 0) !== website.menu.revision) throw new ApiError(412, 'MENU_REVISION_CONFLICT');
  if (previous && (restaurant.data.revision < previous.restaurant.data.revision || (menu.draft?.revision ?? 0) < (previous.menu.draft?.revision ?? 0)
    || website.publication.revision < previous.website.publication.revision)) throw new ApiError(412, 'REVISION_CONFLICT');
  return { restaurant, hours, menu, website, assets };
}
async function readAllAssets(id: string, signal: AbortSignal): Promise<Asset[]> {
  const items = new Map<string, Asset>(), cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await assetApi.list(id, cursor, signal);
    page.items.forEach(item => items.set(item.id, item));
    if (!page.next_cursor) break;
    if (cursors.has(page.next_cursor)) throw new ApiError(502, 'RESPONSE_INVALID');
    cursors.add(page.next_cursor); cursor = page.next_cursor;
  } while (!signal.aborted);
  return [...items.values()];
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
type Attachment = { file: File | null; attempt: AssetUploadAttempt | null; asset: Asset | null };
type PendingSend = { request: Extract<ConversationAttempt, { kind: 'turn' }>; attachments: Attachment[] };
export default function AgentWorkspace({ id, active = true, busy, onBusyChange, onDirtyChange, onUpdated }: AgentWorkspaceProps) {
  const [snapshot, setSnapshot] = useState<AgentSnapshot | null>(null), [conversation, setConversation] = useState<ConversationState | null>(null);
  const [streamingPreview, setStreamingPreview] = useState<{ restaurantId: string; turnId: string; text: string } | null>(null);
  const streamFlight = useRef<AbortController | null>(null), disabledStreams = useRef({ id, turns: new Set<string>() });
  const [legacyWebsiteJobs, setLegacyWebsiteJobs] = useState(() => new Map<string, LegacyWebsiteJob>());
  const legacyWebsiteJobsRef = useRef(legacyWebsiteJobs);
  const [message, setMessage] = useState(''), [attachments, setAttachments] = useState<Attachment[]>([]), [savedPickerOpen, setSavedPickerOpen] = useState(false);
  const [attempt, setAttempt] = useState<ConversationAttempt | null>(() => restoreAttempt(id));
  const [pending, setPending] = useState(false), [uploading, setUploading] = useState(false), [error, setError] = useState<unknown>(null), [readError, setReadError] = useState<unknown>(null);
  const [reading, setReading] = useState(true), [expired, setExpired] = useState(false), [visible, setVisible] = useState(() => typeof document === 'undefined' || !document.hidden);
  const [infoAvailable, setInfoAvailable] = useState(false), [collapsed, setCollapsed] = useState(false), [view, setView] = useState<'info' | 'preview'>('info');
  const [previewKey, setPreviewKey] = useState<string | null>(null);
  const [manualDirty, setManualDirty] = useState(false), [websiteDirty, setWebsiteDirty] = useState(false), [manualBusy, setManualBusy] = useState(false), [websiteBusy, setWebsiteBusy] = useState(false);
  const [stale, setStale] = useState(false), [discardPrompt, setDiscardPrompt] = useState(false), [editorEpoch, setEditorEpoch] = useState(0);
  const [reviewAction, setReviewAction] = useState<{ turnId: string; action: ConversationActionView } | null>(null), [reviewed, setReviewed] = useState(false), [cancelTarget, setCancelTarget] = useState<string | null>(null);
  const closeDialog = useCallback(() => { if (!pending) { setReviewAction(null); setCancelTarget(null); setDiscardPrompt(false); } }, [pending]);
  useEffect(() => installDialogFocus(!!reviewAction || !!cancelTarget || discardPrompt, closeDialog), [!!reviewAction, !!cancelTarget, discardPrompt, closeDialog]);
  const followReplies = useRef(true);
  const [newReply, setNewReply] = useState(false);
  const [reload, setReload] = useState(0), [acknowledged, setAcknowledged] = useState<string | null>(null), [storageWarning, setStorageWarning] = useState(false);
  const snapshotRef = useRef(snapshot), conversationRef = useRef(conversation), cursor = useRef('0'), attemptRef = useRef(attempt), attachmentsRef = useRef(attachments), ackRef = useRef(acknowledged);
  snapshotRef.current = snapshot; conversationRef.current = conversation; attemptRef.current = attempt; attachmentsRef.current = attachments; ackRef.current = acknowledged;
  const dirtyRef = useRef(false); dirtyRef.current = manualDirty || websiteDirty;
  const context = useRef({ id, active, visible, expired }); context.current = { id, active, visible, expired };
  const callbacks = useRef({ onBusyChange, onDirtyChange, onUpdated }); callbacks.current = { onBusyChange, onDirtyChange, onUpdated };
  const readFlight = useRef<AbortController | null>(null), writeFlight = useRef<AbortController | null>(null), mounted = useRef(false), needsRefresh = useRef(new Set<string>());
  const picker = useRef<HTMLInputElement>(null), composer = useRef<HTMLFormElement>(null), bottom = useRef<HTMLDivElement>(null), initiallyLoaded = useRef(false), lastWebsite = useRef<string | null>(null);
  const pendingSend = useRef<PendingSend | null>(null);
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
    return () => { mounted.current = false; readFlight.current?.abort(); writeFlight.current?.abort(); streamFlight.current?.abort(); callbacks.current.onBusyChange(false); };
  }, []);
  useEffect(() => {
    const changed = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', changed); return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => onSessionExpired(() => {
    context.current.expired = true; readFlight.current?.abort(); writeFlight.current?.abort(); streamFlight.current?.abort(); setStreamingPreview(null); keepAttempt(null);
    pendingSend.current = null; attachmentsRef.current = [];
    setExpired(true); setSnapshot(null); setConversation(null); setAttachments([]); setMessage(''); setReviewAction(null);
  }), [keepAttempt]);
  useEffect(() => { if (!active || !visible) { readFlight.current?.abort(); writeFlight.current?.abort(); streamFlight.current?.abort(); } }, [active, visible]);
  const applySnapshot = useCallback((next: AgentSnapshot, force = false) => {
    const previous = snapshotRef.current;
    const changed = !previous || previous.restaurant.etag !== next.restaurant.etag || (previous.menu.draft?.revision ?? 0) !== (next.menu.draft?.revision ?? 0);
    if (dirtyRef.current && changed && !force) { setStale(true); return false; }
    snapshotRef.current = next; setSnapshot(next); callbacks.current.onUpdated(next.restaurant.data);
    if (!initiallyLoaded.current && hasAgentInfo(next)) setInfoAvailable(true);
    if (force) { dirtyRef.current = false; setManualDirty(false); setWebsiteDirty(false); setStale(false); setDiscardPrompt(false); setEditorEpoch(value => value + 1); }
    return true;
  }, []);
  const openNewPreview = useCallback((website: AgentSnapshot['website']) => {
    const candidate = [...website.versions].sort((a, b) => b.version_number - a.version_number)[0];
    const latest = candidate?.id ?? website.publication.published_version_id;
    if (!latest || latest === lastWebsite.current || dirtyRef.current) return;
    lastWebsite.current = latest;
    // 即使轮询跳过任务运行阶段，预览面板也从真实的新版本初始化。
    setPreviewKey(latest); setView('preview'); setCollapsed(false);
  }, []);
  const refreshSaved = useCallback(async () => {
    readFlight.current?.abort(); readFlight.current = null;
    const controller = new AbortController(); readFlight.current = controller;
    try {
      const next = await readSnapshot(id, controller.signal, snapshotRef.current ?? undefined);
      if (controller.signal.aborted || !mounted.current || context.current.id !== id || !context.current.active) throw new DOMException('请求已取消', 'AbortError');
      applySnapshot(next, true); openNewPreview(next.website); needsRefresh.current.clear(); setReadError(null); checkResult();
    } finally { if (readFlight.current === controller) readFlight.current = null; }
  }, [id, applySnapshot, openNewPreview, checkResult]);
  useEffect(() => {
    if (!active || !visible || expired || ownBusy || (busy && !ownBusy)) return;
    const controller = new AbortController(); readFlight.current?.abort(); readFlight.current = controller;
    let timer: number | undefined;
    const unavailableLegacyJobs = new Set<string>();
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
        const recognitionJobIds = new Set(state.turns.flatMap(turn => turn.actions).map(recognitionJobId).filter(jobId => jobId !== null));
        if ([...recognitionJobIds].some(jobId => !previous?.menu.jobs.some(job => job.id === jobId && !isMenuJobActive(job)))) blocks.add('menu');
        const oldTurns = conversationRef.current?.turns ?? [];
        const merged = new Map(oldTurns.map(turn => [turn.id, turn])); state.turns.forEach(turn => merged.set(turn.id, turn));
        const websiteTurns = [...merged.values()].flatMap(turn => {
          const receipt = websiteReceipt(turn);
          return receipt ? [{ turn, receipt, legacy: isLegacyWebsiteReply(turn, receipt) }] : [];
        });
        const legacyJobs = legacyWebsiteJobsRef.current;
        if (websiteTurns.some(({ turn, receipt, legacy }) => {
          const oldTurn = oldTurns.find(old => old.id === turn.id), oldReceipt = oldTurn && websiteReceipt(oldTurn);
          const tracking = isConversationActive(turn.status) || oldTurn?.status !== turn.status;
          return oldReceipt?.jobId !== receipt.jobId || oldReceipt.status !== receipt.status || oldReceipt.versionId !== receipt.versionId
            || (tracking && (receipt.versionId ? !previous?.website.versions.some(version => version.id === receipt.versionId)
              : !receipt.status && !websiteTerminal(findWebsiteJob(previous?.website, receipt.jobId)?.status)))
            || (legacy && !receipt.status && websiteActive(legacyJobs.get(receipt.jobId)?.status));
        })) blocks.add('website');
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
        const legacyJobIds = [...new Set(websiteTurns.filter(({ legacy, receipt }) => legacy && !receipt.status).map(({ receipt }) => receipt.jobId))];
        const checkedLegacyJobs = await Promise.all(legacyJobIds.map(async jobId => {
          const saved = legacyJobs.get(jobId), job = findWebsiteJob(next?.website, jobId);
          if (job && (!websiteTerminal(saved?.status) || websiteTerminal(job.status))) return [jobId, { status: job.status, versionId: job.result_version_id }] as const;
          if (websiteTerminal(saved?.status) || unavailableLegacyJobs.has(jobId)) return [jobId, saved] as const;
          const checked = await readLegacyWebsiteJob(id, jobId, controller.signal);
          if (!checked) unavailableLegacyJobs.add(jobId);
          return [jobId, checked] as const;
        }));
        if (controller.signal.aborted || !mounted.current || context.current.id !== id || !context.current.active) return;
        const resolvedLegacyJobs = new Map(legacyJobs);
        let legacyJobsChanged = false;
        for (const [jobId, job] of checkedLegacyJobs) {
          const saved = legacyJobs.get(jobId);
          if (job && (job.status !== saved?.status || job.versionId !== saved.versionId)) { resolvedLegacyJobs.set(jobId, job); legacyJobsChanged = true; }
          if (!job) legacyJobsChanged = resolvedLegacyJobs.delete(jobId) || legacyJobsChanged;
        }
        if (legacyJobsChanged) { legacyWebsiteJobsRef.current = resolvedLegacyJobs; setLegacyWebsiteJobs(resolvedLegacyJobs); }
        const adoptedWebsite = next && applySnapshot(next) ? next.website : null;
        needsRefresh.current.clear(); initiallyLoaded.current = true;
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
        if (adoptedWebsite) openNewPreview(adoptedWebsite);
        if (publicationReviewReady && state.events.some(event => event.type === 'tool_succeeded' && object(event.payload)?.tool_name === 'prepare_publication')) { setView('preview'); setCollapsed(false); }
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
        const hasActive = state.turns.some(turn => isConversationActive(turn.status)) || !!ackRef.current || !!next?.menu.jobs.some(isMenuJobActive)
          || !!next?.website.jobs.some(isWebsiteJobActive) || legacyJobIds.some(jobId => websiteActive(resolvedLegacyJobs.get(jobId)?.status));
        if (hasActive || state.events.length === 200) timer = window.setTimeout(() => void poll(), 2000);
      } catch (caught) {
        if (!controller.signal.aborted && mounted.current) { setReadError(caught); setReading(false); }
      }
    }
    void poll();
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); if (readFlight.current === controller) readFlight.current = null; };
  }, [id, active, visible, expired, reload, ownBusy, busy, applySnapshot, openNewPreview, keepAttempt]);
  const streamTurnId = conversation?.turns.findLast(turn => turn.restaurant_id === id && isConversationActive(turn.status))?.id;
  useEffect(() => {
    if (disabledStreams.current.id !== id) disabledStreams.current = { id, turns: new Set() };
    setStreamingPreview(null);
    if (!active || !visible || expired || !streamTurnId || disabledStreams.current.turns.has(streamTurnId)) return;
    const turnId = streamTurnId, controller = new AbortController();
    streamFlight.current = controller;
    let timer: number | undefined, terminal = false;
    const current = () => !controller.signal.aborted && mounted.current && context.current.id === id
      && context.current.active && context.current.visible && !context.current.expired
      && conversationRef.current?.turns.findLast(turn => turn.restaurant_id === id && isConversationActive(turn.status))?.id === turnId;
    async function connect() {
      if (!current() || terminal) return;
      try {
        await conversationClient.stream(id, turnId, update => {
          if (!current() || terminal) return;
          if (!isConversationActive(update.status)) {
            terminal = true; setStreamingPreview(null); checkResult();
          } else {
            setStreamingPreview(update.status === 'running' && update.preview !== null
              ? { restaurantId: id, turnId, text: update.preview } : null);
          }
        }, controller.signal);
      } catch (caught) {
        if (!current()) return;
        const retryable = caught instanceof ApiError && (caught.status === 0 || caught.status >= 500 &&
          !['RESPONSE_INVALID', 'UNAUTHENTICATED', 'FORBIDDEN', 'SESSION_INVALID', 'NOT_FOUND', 'REQUEST_INVALID'].includes(caught.code));
        if (!retryable) {
          disabledStreams.current.turns.add(turnId); setStreamingPreview(null); return;
        }
      }
      if (current() && !terminal) timer = window.setTimeout(() => { timer = undefined; void connect(); }, 1000);
    }
    void connect();
    return () => {
      controller.abort(); if (timer !== undefined) window.clearTimeout(timer);
      if (streamFlight.current === controller) streamFlight.current = null;
    };
  }, [id, active, visible, expired, streamTurnId, checkResult]);
  useEffect(() => {
    if (followReplies.current) bottom.current?.scrollIntoView?.({ block: 'end', behavior: 'instant' });
    else setNewReply(true);
  }, [conversation?.turns, pending, streamingPreview]);
  const hasWebsite = !!snapshot && (snapshot.website.versions.length > 0 || snapshot.website.publication.published_version_id !== null);
  const canShowRight = infoAvailable || hasWebsite;
  const waitingTurn = conversation?.turns.find(turn => turn.status === 'waiting_confirmation');
  const activeTurn = conversation?.turns.find(turn => isConversationActive(turn.status) || turn.status === 'waiting_confirmation');
  const turnViews = conversation?.turns.map(turn => {
    const receipt = websiteReceipt(turn);
    const turnActive = isConversationActive(turn.status), legacyWebsite = isLegacyWebsiteReply(turn, receipt);
    const websiteJob = receipt && findWebsiteJob(snapshot?.website, receipt.jobId);
    const legacyJob = legacyWebsite && receipt ? legacyWebsiteJobs.get(receipt.jobId) : undefined;
    const websiteStatus = receipt?.status ?? (websiteTerminal(legacyJob?.status) ? legacyJob?.status : websiteJob?.status ?? legacyJob?.status);
    const buildingWebsite = turnActive && !!receipt && !websiteTerminal(websiteStatus)
      && (websiteActive(websiteStatus) || receipt.awaiting);
    const websiteVersion = websiteJob?.result_version_id ?? receipt?.versionId ?? legacyJob?.versionId;
    let websiteMessage = !turnActive && websiteStatus === 'failed' ? 'Website generation failed.' : null;
    if (!turnActive && !websiteMessage && (legacyWebsite || !turn.reply)) {
      if (websiteStatus === 'succeeded' && websiteVersion && (legacyWebsite || turn.status === 'succeeded')) websiteMessage = 'Website generation completed.';
      else if (legacyWebsite) websiteMessage = websiteStatus === 'queued' ? 'Website generation is queued.'
        : websiteStatus === 'running' ? 'Website generation is running.' : 'Website generation result is unavailable.';
    }
    const jobId = turn.actions.map(recognitionJobId).find(id => id !== null);
    const job = snapshot?.menu.jobs.find(job => job.id === jobId);
    const jobActive = !!job && isMenuJobActive(job);
    const readingMenu = jobActive && turnActive;
    const terminalJob = job && !jobActive ? job : null;
    let progress = null;
    if (buildingWebsite) progress = 'Building website…';
    else if (readingMenu) progress = 'Reading menu…';
    else if (turnActive && !turn.reply && websiteTerminal(websiteStatus)) progress = 'Preparing reply…';
    else if (turn.status === 'running' && !turn.reply) {
      if (terminalJob && !receipt) progress = 'Preparing reply…';
      else if (!jobId && !receipt && turn.asset_ids.length > 0 && !turn.actions.some(action => action.status === 'pending')) progress = 'Reading screenshots…';
    }
    const receiptStatus = jobId ? object(object(turn.actions.find(action => recognitionJobId(action) === jobId)?.result)?.menu_outcome)?.status : null;
    const jobStatus = job?.status ?? (receiptStatus === 'superseded' ? 'succeeded' :
      receiptStatus === 'succeeded' || receiptStatus === 'failed' ? receiptStatus : undefined);
    const showMenuStatus = (jobStatus === 'succeeded' || jobStatus === 'failed') &&
      (turn.reply === legacyMenuReply || (!turn.reply && !turnActive));
    const menuStatus = showMenuStatus ? (jobStatus === 'succeeded' ? 'Menu recognition completed.' : 'Menu recognition failed.') : null;
    const replyPreview = active && visible && !expired && turnActive && !turn.reply && streamingPreview?.restaurantId === id
      && streamingPreview.turnId === turn.id ? streamingPreview.text : null;
    return { turn, jobId, readingMenu, progress, menuStatus, jobStatus, receipt, websiteStatus, websiteMessage, buildingWebsite, legacyWebsite, replyPreview };
  }) ?? [];
  const activeMenuJobs = snapshot?.menu.jobs.filter(isMenuJobActive) ?? [];
  const backgroundMenuJobs = activeMenuJobs.filter(job => !turnViews.some(turn => turn.readingMenu && turn.jobId === job.id));
  const activeWebsiteJobs = snapshot?.website.jobs.filter(isWebsiteJobActive) ?? [];
  const representedWebsiteIds = new Set(turnViews.flatMap(view => view.receipt && (view.buildingWebsite
    || (isConversationActive(view.turn.status) && websiteTerminal(view.websiteStatus))) ? [view.receipt.jobId] : []));
  const backgroundWebsiteJobs = activeWebsiteJobs.filter(job => job.kind !== 'generate' || !representedWebsiteIds.has(job.id));
  const panelWebsite = snapshot?.website && (backgroundWebsiteJobs.length < activeWebsiteJobs.length ? { ...snapshot.website,
    jobs: snapshot.website.jobs.filter(job => job.kind !== 'generate' || !isWebsiteJobActive(job) || !representedWebsiteIds.has(job.id)) } : snapshot.website);
  const hasLegacyWebsiteJob = turnViews.some(view => view.legacyWebsite && websiteActive(view.websiteStatus));
  const hasJobs = activeMenuJobs.length > 0 || activeWebsiteJobs.length > 0 || hasLegacyWebsiteJob;
  const sendLocked = locked || !!attempt || reading || !!readError || !snapshot || !conversation?.model_configured || stale || dirtyRef.current || !!activeTurn || !!acknowledged || hasJobs;
  async function execute(request: ConversationAttempt, retry = false, sending?: PendingSend) {
    if (locked || writeFlight.current || request.restaurantId !== id || !mounted.current || !context.current.active || !context.current.visible || context.current.expired) return;
    const controller = new AbortController(); writeFlight.current = controller; readFlight.current?.abort(); setPending(true); setError(null);
    const current = () => !controller.signal.aborted && mounted.current && context.current.id === id && context.current.active && context.current.visible && !context.current.expired;
    if (!sending) keepAttempt(request);
    try {
      if (sending) {
        setUploading(sending.attachments.some(item => !item.asset));
        for (let i = 0; i < sending.attachments.length; i++) {
          if (!current()) return;
          const item = sending.attachments[i];
          if (item.asset) continue;
          const uploadAttempt = item.attempt ?? { file: item.file!, kind: 'restaurant_photo' as const, rights: true, key: crypto.randomUUID() };
          sending.attachments = sending.attachments.map((entry, index) => index === i ? { ...entry, attempt: uploadAttempt } : entry);
          attachmentsRef.current = sending.attachments; setAttachments(sending.attachments);
          const result = await assetApi.upload(id, uploadAttempt, controller.signal);
          if (!current()) return;
          sending.attachments = sending.attachments.map((entry, index) => index === i ? { ...entry, asset: result.data } : entry);
          attachmentsRef.current = sending.attachments; setAttachments(sending.attachments);
        }
        if (!current()) return;
        request = { ...sending.request, body: { ...sending.request.body, asset_ids: sending.attachments.map(item => item.asset!.id) } };
        keepAttempt(request); pendingSend.current = null; setUploading(false);
      }
      if (retry) {
        const checked = await conversationClient.get(id, '0', controller.signal);
        if (!current()) return;
        if (request.kind === 'cancel') {
          const turnId = request.turnId;
          const target = checked.turns.find(turn => turn.id === turnId);
          if (!target) throw new ApiError(409, 'CANCELLATION_STATUS_UNAVAILABLE');
          if (!isConversationActive(target.status) && target.status !== 'waiting_confirmation') {
            keepAttempt(null); setCancelTarget(null); checkResult(); return;
          }
        }
      }
      if (!current()) return;
      if (request.kind === 'turn') {
        const accepted = await conversationClient.turn(id, request.body, request.key, controller.signal);
        if (!current()) return;
        ackRef.current = accepted.turn_id; setAcknowledged(accepted.turn_id); keepAttempt(null); setMessage(''); attachmentsRef.current = []; setAttachments([]); setSavedPickerOpen(false); pendingSend.current = null;
      } else if (request.kind === 'confirm') {
        await conversationClient.confirm(id, request.turnId, request.body, controller.signal);
        if (!current()) return;
        setReviewAction(null); setReviewed(false);
      } else {
        await conversationClient.cancel(id, request.turnId, controller.signal);
        if (!current()) return;
        setCancelTarget(null);
      }
      needsRefresh.current = new Set(['restaurant', 'menu', 'website', 'assets']); checkResult();
    } catch (caught) {
      if (current()) {
        if (sending && pendingSend.current === sending && caught instanceof ApiError && caught.status >= 400 && caught.status < 500 && !conversationWriteUncertain(caught)) {
          pendingSend.current = null;
          const next = sending.attachments.map(item => item.asset ? item : { ...item, attempt: null });
          attachmentsRef.current = next; setAttachments(next);
        }
        if (request.kind === 'cancel' && (retry || conversationWriteUncertain(caught))) setCancelTarget(null);
        if (!conversationWriteUncertain(caught) && !(request.kind === 'cancel' && retry)) keepAttempt(null);
        setError(caught);
        if (caught instanceof ApiError && (caught.status === 412 || caught.status === 428 || /REVISION_CONFLICT/.test(caught.code))) setStale(true);
      }
    } finally { if (writeFlight.current === controller) { writeFlight.current = null; if (mounted.current) { setPending(false); setUploading(false); } } }
  }
  function send(event: FormEvent) {
    event.preventDefault(); if (sendLocked || writeFlight.current || !snapshot || (!message.trim() && !attachmentsRef.current.length)) return;
    try {
      const files = pendingSend.current?.attachments ?? attachmentsRef.current;
      if (files.length > 8) throw new ApiError(422, 'ATTACHMENT_LIMIT');
      files.forEach(item => { if (item.file) assetFileMime(item.file, 'restaurant_photo'); });
      const sending = pendingSend.current ?? { attachments: files, request: { kind: 'turn' as const, restaurantId: id, key: crypto.randomUUID(), body: validateConversationInput({
        message: message.trim() ? message : 'Read the attached images and help me set up my restaurant.', asset_ids: [], image_consent: files.length > 0,
        public_assets_confirmed: true, expected_restaurant_revision: snapshot.restaurant.data.revision, expected_menu_revision: snapshot.menu.draft?.revision ?? 0,
      }) } };
      pendingSend.current = sending;
      void execute(sending.request, false, sending);
    } catch (caught) { setError(caught); }
  }
  function selectFiles(files: File[]) {
    if (locked || writeFlight.current || attemptRef.current || pendingSend.current) return;
    try {
      if (attachmentsRef.current.length + files.length > 8) throw new ApiError(422, 'ATTACHMENT_LIMIT');
      files.forEach(file => assetFileMime(file, 'restaurant_photo'));
      const next = [...attachmentsRef.current, ...files.map(file => ({ file, attempt: null, asset: null }))]; attachmentsRef.current = next; setAttachments(next);
      setError(null);
    } catch (caught) { setError(caught); }
  }
  function openReview(turnId: string, action: ConversationActionView) { setReviewAction({ turnId, action }); setReviewed(false); }
  const reviewCurrent = reviewAction && conversation?.turns.find(turn => turn.id === reviewAction.turnId && turn.status === 'waiting_confirmation')?.actions.find(action => action.id === reviewAction.action.id && action.status === 'pending');
  const reviewSignature = JSON.stringify(reviewAction?.action.result);
  const reviewStale = !reviewCurrent || !snapshot || !canReviewAgentAction(reviewCurrent) || JSON.stringify(reviewCurrent.result) !== reviewSignature || stale || dirtyRef.current
    || object(reviewCurrent.result)?.expected_restaurant_revision !== snapshot.restaurant.data.revision
    || (isMenuReview(reviewCurrent.tool_name) && object(reviewCurrent.result)?.expected_menu_revision !== (snapshot.menu.draft?.revision ?? 0));
  const attachmentLocked = locked || !!attempt || !!pendingSend.current;
  const savedPhotos = (snapshot?.assets ?? []).filter(item => item.status === 'ready' && item.kind !== 'menu_source'
    && (item.mime_type === 'image/jpeg' || item.mime_type === 'image/png') && !!item.rights_confirmed_at);
  const pickerOpen = savedPickerOpen && savedPhotos.length > 0;
  useEffect(() => {
    if (!pickerOpen) return;
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setSavedPickerOpen(false); };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && composer.current?.contains(target)) return;
      setSavedPickerOpen(false);
    };
    document.addEventListener('keydown', escape); document.addEventListener('pointerdown', outside);
    return () => { document.removeEventListener('keydown', escape); document.removeEventListener('pointerdown', outside); };
  }, [pickerOpen]);
  function useSavedAsset(item: Asset) {
    if (attachmentLocked) return;
    const selected = attachmentsRef.current.some(entry => entry.asset?.id === item.id);
    const next = selected ? attachmentsRef.current.filter(entry => entry.asset?.id !== item.id)
      : attachmentsRef.current.length >= 8 ? attachmentsRef.current
        : [...attachmentsRef.current, { file: null, attempt: null, asset: item }];
    attachmentsRef.current = next; setAttachments(next);
  }
  if (expired) return <p role="alert">Session expired. Sign in again; no request will be replayed.</p>;
  return <section className={`agent-workspace${canShowRight && !collapsed ? ' agent-with-panel' : ''}`} aria-label="Restaurant agent workspace">
    {canShowRight && snapshot && <aside className="agent-right" hidden={collapsed} aria-label="Restaurant details and preview"><header className="agent-panel-header"><div role="group" aria-label="Panel view"><button type="button" aria-pressed={view === 'info'} onClick={() => setView('info')}>Info</button><button type="button" aria-pressed={view === 'preview'} disabled={!hasWebsite} onClick={() => setView('preview')}>Preview</button></div><button type="button" aria-label="Collapse panel" onClick={() => setCollapsed(true)}>Back to chat</button></header>
      {canShowRight && <div hidden={view !== 'info'}><AgentInfoPanel key={`${id}:${editorEpoch}`} snapshot={snapshot} active={active && visible && !expired} busy={pending || uploading || websiteBusy || !!attempt || !!activeTurn || hasJobs || (busy && !ownBusy)} stale={stale} onBusyChange={manualBusyChanged} onDirtyChange={manualDirtyChanged} onSaved={refreshSaved} onConflict={conflict} onRefresh={() => setDiscardPrompt(true)} /></div>}
      {hasWebsite && <div hidden={view !== 'preview'}><WebsitePanel key={previewKey} compact onRepairBindings={versionId => {
        const request = `Please enable content editing for website version ${versionId}. Use it as base_version_id, preserve its layout and CSS, and replace hardcoded restaurant details, menu facts and factual attributes with restaurant components everywhere they appear. Create a new editable candidate; do not publish it. Do not add photos.`;
        setMessage(current => current.trim() ? `${current}\n\n${request}` : request);
        composer.current?.querySelector('textarea')?.focus();
        composer.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }} managedState={panelWebsite} onRefreshState={checkResult} onContentSaved={() => checkResult()} onContentVersionSelected={versionId => { lastWebsite.current = versionId; }} restaurant={snapshot.restaurant.data} active={active && visible && !expired} busy={pending || uploading || manualBusy || !!attempt || !!activeTurn || hasLegacyWebsiteJob || (busy && !ownBusy)} restaurantDirty={manualDirty || stale} onBusyChange={websiteBusyChanged} onJobsChange={() => {}} onDirtyChange={websiteDirtyChanged} onRestaurantConflict={conflict} /></div>}
    </aside>}
    <div className={`agent-chat${conversation?.turns.length ? '' : ' agent-chat-empty'}${pickerOpen ? ' agent-chat-picker-open' : ''}`}>
      {canShowRight && collapsed && <button type="button" className="agent-expand" onClick={() => setCollapsed(false)}>Open {view === 'preview' && hasWebsite ? 'Preview' : 'Info'}</button>}
      {!!conversation?.turns.length && <div className="agent-messages" role="log" aria-label="Conversation" onScroll={event => { const node = event.currentTarget; followReplies.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80; if (followReplies.current) setNewReply(false); }}>
        {turnViews.map(({ turn, progress, menuStatus, jobStatus, receipt, websiteStatus, websiteMessage, legacyWebsite, replyPreview }) => <article className="agent-turn" key={turn.id}>
          <div className="agent-user-message"><p>{turn.message}</p>{turn.asset_ids.length > 0 && <ul className="agent-attachment-names">{turn.asset_ids.map(assetId => <li key={assetId}>{snapshot?.assets.find(asset => asset.id === assetId)?.original_filename ?? 'Unavailable attached file'}</li>)}</ul>}</div>
          {progress && <p className="agent-muted" role="status">{progress}</p>}
          {turn.actions.length > 0 && <details className="agent-tool-progress"><summary>{turn.status === 'running' && !progress ? 'Working' : turn.status === 'waiting_confirmation' ? 'Your confirmation is needed' : turn.status === 'failed' ? 'Stopped' : 'Recorded actions'} · {turn.actions.length}</summary><ul>{turn.actions.map(action => <li key={action.id}>{labels[action.tool_name] ?? 'Agent action'} · {recognitionJobId(action) ? jobStatus ?? 'queued' : receipt?.actionId === action.id ? websiteStatus ?? (receipt.awaiting && isConversationActive(turn.status) ? 'queued' : 'result unavailable') : action.status}{typeof object(action.result)?.job_id === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(String(object(action.result)?.job_id)) && <span> · Job {String(object(action.result)?.job_id)}</span>}</li>)}</ul></details>}
          {menuStatus && <p className="agent-muted">{menuStatus}</p>}
          {turn.actions.filter(action => action.tool_name === 'enhance_photo' && typeof object(action.result)?.candidate_id === 'string').map(action =>
            <PhotoCandidateCard key={action.id} restaurantId={id} candidateId={object(action.result)!.candidate_id as string}
              active={active && visible && !expired} busy={locked || !!activeTurn || !!attempt} onSaved={checkResult}
              onAdjust={photo => { setMessage(current => `${current.trim() ? current + '\n\n' : ''}Please adjust photo candidate ${photo.id} using original ${photo.source_asset_id}. `); composer.current?.querySelector('textarea')?.focus(); }} />)}
          {websiteMessage && <p className={websiteStatus === 'failed' ? 'agent-error' : 'agent-muted'}>{websiteMessage}</p>}
          {replyPreview !== null && <p className="agent-reply" aria-label="Reply preview">{replyPreview}</p>}
          {!menuStatus && !(websiteMessage && legacyWebsite) && turn.reply && <p className="agent-reply">{turn.reply}</p>}
          {turn.status === 'failed' && <p className="agent-error">This turn failed. No automatic retry. {turn.error_code && /^[A-Z0-9_]{1,150}$/.test(turn.error_code) ? turn.error_code : ''}</p>}
          {turn.status === 'cancelled' && <p className="agent-muted">Cancelled · previously saved changes are retained.</p>}
          {turn.status === 'waiting_confirmation' && turn.actions.filter(action => action.status === 'pending' && object(action.result)?.needs_user_confirmation === true).map(action => <button type="button" key={action.id} disabled={locked || !!attempt} onClick={() => openReview(turn.id, action)}>Review {isMenuReview(action.tool_name) ? 'menu' : 'changes'}</button>)}
          {(isConversationActive(turn.status) || turn.status === 'waiting_confirmation') && <button type="button" className="agent-text-button" disabled={locked || !!attempt} onClick={() => setCancelTarget(turn.id)}>Cancel turn…</button>}
        </article>)}<div ref={bottom} />
      </div>}
      <div className="agent-composer-area">
        {newReply && <button type="button" className="agent-new-reply" onClick={() => { followReplies.current = true; setNewReply(false); bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }}>New reply ↓</button>}
        {snapshot && !snapshot.website.publication.published_version_id && <section className="agent-setup" aria-label="Website setup progress"><ol>
          <li data-complete={snapshot.restaurant.data.readiness.ready_for_publication}>Restaurant details</li>
          <li data-complete={snapshot.menu.draft?.status === 'confirmed'}>Review menu</li>
          <li data-complete={hasWebsite}>Website preview</li><li data-complete={false}>Publish</li>
        </ol><div className="agent-quick-actions"><button type="button" disabled={locked} onClick={() => { setInfoAvailable(true); setView('info'); setCollapsed(false); }}>Edit restaurant details</button><button type="button" disabled={locked} onClick={() => picker.current?.click()}>Upload menu photos</button><button type="button" disabled={locked || !!message.trim()} onClick={() => setMessage('Help me choose a visual style for my restaurant website.')}>Explore a style</button></div></section>}
        {!conversation?.turns.length && <p className="agent-guide">{agentGuide}</p>}
        <AgentError error={readError || error} />
        {!!readError && !attempt && <button type="button" className="agent-text-button" disabled={locked || reading} onClick={checkResult}>Check result</button>}
        {storageWarning && <p className="agent-notice">Local retry storage is unavailable. Keep this page open while a result is unknown.</p>}
        {attempt && !pending && <div className="agent-notice"><p>{attempt.kind === 'cancel' ? 'Cancellation is not confirmed. Check recorded status; nothing is resent automatically.' : 'Original request retained. Check result before manually retrying the exact request.'}</p><button type="button" disabled={locked} onClick={checkResult}>Check result</button><button type="button" disabled={locked || reading} onClick={() => void execute(attempt, true)}>{attempt.kind === 'cancel' ? 'Retry original cancel' : 'Retry original request'}</button></div>}
        {stale && <div className="agent-notice"><p>Saved data changed. Manual edits have not been overwritten.</p><button type="button" disabled={locked} onClick={() => setDiscardPrompt(true)}>Discard and reload…</button></div>}
        {acknowledged && <p className="agent-muted" role="status">Turn accepted. Reading its recorded status.</p>}
        {!reading && conversation && !conversation.model_configured && (conversation.turns.length > 0 || !!message.trim()) && <p className="agent-muted">AI is not configured. No simulated replies are available.</p>}
        {(backgroundMenuJobs.length > 0 || backgroundWebsiteJobs.length > 0) && <details className="agent-tool-progress"><summary>Background tools are working</summary>{backgroundMenuJobs.map(job => <p key={job.id}>Menu recognition · {job.status} · {job.id}</p>)}{backgroundWebsiteJobs.map(job => <p key={job.id}>Website generation · {job.status} · {job.id}</p>)}</details>}
        <form ref={composer} className="agent-composer" onSubmit={send} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { e.preventDefault(); selectFiles(Array.from(e.dataTransfer.files)); }}>
          <textarea aria-label="Message your restaurant agent" rows={2} maxLength={8000} placeholder="Ask a question, or attach a real photo to improve it" value={attempt?.kind === 'turn' ? attempt.body.message : message} disabled={locked || !!attempt || !!pendingSend.current} onChange={e => setMessage(e.target.value)} onPaste={e => { const files = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/')); if (files.length) { e.preventDefault(); selectFiles(files); } }} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          {attachments.length > 0 && <div className="agent-attachments"><ul>{attachments.map((item, index) => <li key={index}><AttachmentThumbnail file={item.file} savedUrl={item.asset?.content_url} /><span className="agent-attachment-name">{item.asset?.original_filename ?? item.file?.name ?? 'Saved file'}</span><button type="button" className="agent-attachment-remove" disabled={attachmentLocked} aria-label={`Remove ${item.asset?.original_filename ?? item.file?.name ?? 'file'}`} onClick={() => { const next = attachmentsRef.current.filter((_, i) => i !== index); attachmentsRef.current = next; setAttachments(next); }}>×</button></li>)}</ul></div>}
          {pickerOpen && <div className="agent-saved-assets" aria-label="Saved photos">
            <p className="agent-picker-count">{attachments.length} / 8 selected · {savedPhotos.length} saved photos</p><ul>{savedPhotos.map(item => { const selected = attachments.some(entry => entry.asset?.id === item.id); return <li key={item.id}><button type="button" className={`agent-saved-asset${selected ? ' selected' : ''}`} aria-pressed={selected} aria-label={`Use ${item.original_filename}`} disabled={attachmentLocked || (attachments.length >= 8 && !selected)} onClick={() => useSavedAsset(item)}><img src={item.content_url} alt="" /></button></li>; })}</ul>
            <button type="button" className="agent-text-button" disabled={attachmentLocked || attachments.length >= 8} onClick={() => { setSavedPickerOpen(false); picker.current?.click(); }}>Choose from computer</button></div>}
          <div className="agent-composer-controls"><div className="agent-attach-controls"><input ref={picker} type="file" hidden multiple accept=".jpg,.jpeg,.png" onChange={e => { selectFiles(Array.from(e.target.files ?? [])); e.target.value = ''; }} /><button type="button" aria-label="Attach photos" disabled={attachmentLocked || attachments.length >= 8} onClick={() => { if (savedPhotos.length) setSavedPickerOpen(value => !value); else picker.current?.click(); }}>Attach</button></div><button type="submit" className="agent-send" disabled={sendLocked || (!message.trim() && attachments.length === 0)}>{pending ? 'Sending…' : 'Send'}</button></div>
        </form>
      </div>
    </div>
    {reviewAction && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Review agent changes"><h2>Review before confirming</h2><AgentConfirmationReview action={reviewAction.action} />{reviewAction.action.tool_name === 'confirm_menu' && snapshot?.menu.draft && <button type="button" onClick={() => { setView('info'); setCollapsed(false); setReviewAction(null); }}>Open saved menu</button>}{reviewStale && <p role="alert">This confirmation is no longer current. Check the saved result.</p>}<label className="agent-check"><input type="checkbox" checked={reviewed} disabled={locked || reviewStale} onChange={e => setReviewed(e.target.checked)} />I reviewed these exact changes{reviewAction.action.tool_name.includes('menu') ? ', including every dish, price, and warning' : ''}.</label><button type="button" disabled={locked || !!attempt || !reviewed || reviewStale} onClick={() => void execute({ kind: 'confirm', restaurantId: id, turnId: reviewAction.turnId, body: { action_id: reviewAction.action.id } })}>Confirm changes</button><button type="button" disabled={pending} onClick={() => setReviewAction(null)}>Keep reviewing</button></section></div>}
    {cancelTarget && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Cancel this turn"><h2>Cancel this turn?</h2><p>Previously saved data is kept. Unfinished screenshot work stops. No new turn is started.</p><button type="button" disabled={locked || !!attempt} onClick={() => void execute({ kind: 'cancel', restaurantId: id, turnId: cancelTarget, body: {} })}>Confirm cancellation</button><button type="button" disabled={pending} onClick={() => setCancelTarget(null)}>Keep running</button></section></div>}
    {discardPrompt && <div className="agent-modal-backdrop"><section className="agent-modal" role="dialog" aria-modal="true" aria-label="Discard manual edits"><h2>Discard manual edits and reload?</h2><p>Unsaved Info edits will be replaced only after a validated read. Conversation requests are not replayed or discarded.</p><button type="button" disabled={locked || !!attempt || !!waitingTurn} onClick={() => { void refreshSaved().catch(caught => { if (mounted.current) setReadError(caught); }); }}>Discard and reload</button><button type="button" onClick={() => setDiscardPrompt(false)}>Keep editing</button></section></div>}
  </section>;
}
