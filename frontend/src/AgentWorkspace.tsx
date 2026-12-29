import SavedAssetImage from './SavedAssetImage';
import AssetsPanel from './AssetsPanel';
import { placementInput } from './photo-placement';
import type { WebsiteSelection } from './WebsitePicker';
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
import { isWebsiteJobActive, isWebsiteWriteUncertain, websiteApi } from './website-api';
import WebsitePanel from './WebsitePanel';
import type { Restaurant } from './types';
import type { WebsiteGenerateInput, WebsiteJobStatus } from './website-types';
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
  generate_illustration: 'Drawing illustration', enhance_photo: 'Enhancing photo', save_photo_to_library: 'Saving photo to assets', generate_website: 'Starting website generation', prepare_publication: 'Preparing publication review', finish: 'Completing reply' };
const legacyMenuReply = 'Menu recognition is queued. The result will be an unconfirmed draft. Review it in the menu panel and explicitly confirm it.';
const legacyWebsiteReply = 'Website generation is queued and will create a new candidate version. Review the result in the website panel. Nothing has been published.';
function object(value: unknown): Record<string, unknown> | null { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function displayText(text: string) {
  return text.replace(/AI-enhanced-phc_[\w-]{24}\.(?:png|jpe?g)/gi, 'Enhanced photo')
    .replace(/AI-illustration-phc_[\w-]{24}\.(?:png|jpe?g)/gi, 'AI illustration')
    .replace(/(?:phc|ast|wsv|wsj)_[\w-]{24}(?![\w-])/g, id =>
      ({phc:'image preview',ast:'saved file',wsv:'website draft',wsj:'website task'}[id.slice(0,3)] ?? id));
}
function photoAction(action: ConversationActionView) {
  return ['enhance_photo','generate_illustration'].includes(action.tool_name) && typeof object(action.result)?.candidate_id === 'string';
}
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
  const [restaurant, hours, menu, website] = await Promise.all([
    need('restaurant') || need('hours') ? api.restaurant(id, signal) : previous!.restaurant,
    need('restaurant') || need('hours') ? api.hours(id, signal) : previous!.hours,
    need('menu') ? menuApi.get(id, signal) : previous!.menu,
    need('website') || need('menu') ? websiteApi.get(id, signal) : previous!.website,
  ]);
  if (restaurant.etag !== hours.etag || restaurant.data.revision !== hours.data.restaurant_revision) throw new ApiError(412, 'REVISION_CONFLICT');
  if (need('menu') && (menu.draft?.revision ?? 0) !== website.menu.revision) throw new ApiError(412, 'MENU_REVISION_CONFLICT');
  if (previous && (restaurant.data.revision < previous.restaurant.data.revision || (menu.draft?.revision ?? 0) < (previous.menu.draft?.revision ?? 0)
    || website.publication.revision < previous.website.publication.revision)) throw new ApiError(412, 'REVISION_CONFLICT');
  return { restaurant, hours, menu, website, assets: previous?.assets ?? [] };
}
async function readAllAssets(id: string, signal: AbortSignal, onPage: (items: Asset[], complete: boolean) => void): Promise<void> {
  const items = new Map<string, Asset>(), cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await assetApi.list(id, cursor, signal);
    page.items.forEach(item => items.set(item.id, item));
    if (signal.aborted) return;
    onPage([...items.values()], !page.next_cursor);
    if (!page.next_cursor) break;
    if (cursors.has(page.next_cursor)) throw new ApiError(502, 'RESPONSE_INVALID');
    cursors.add(page.next_cursor); cursor = page.next_cursor;
  } while (!signal.aborted);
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
  const [infoAvailable, setInfoAvailable] = useState(false), [collapsed, setCollapsed] = useState(false), [view, setView] = useState<'info' | 'preview' | 'assets'>('info');
  const [assetsOpened,setAssetsOpened] = useState(false);
  const [assetsReload, setAssetsReload] = useState(0), [assetsReading, setAssetsReading] = useState(true);
  const [assetsError, setAssetsError] = useState<unknown>(null);
  const assetLibrary = useRef<Asset[]>([]), assetsInitialized = useRef(false);
  const [savingPhoto,setSavingPhoto] = useState(false);
  const [assetDirty,setAssetDirty] = useState(false), [assetBusy,setAssetBusy] = useState(false);
  const [selection,setSelection] = useState<{label:string; data:Record<string,string>} | null>(null);
  const [placing,setPlacing] = useState(false), [placementJob,setPlacementJob] = useState<string | null>(null);
  const [placementError,setPlacementError] = useState('');
  const placement = useRef<{body:WebsiteGenerateInput; key:string} | null>(null);
  const streamLive = useRef(false);
  const focusChat = () => {
    if (window.matchMedia?.('(max-width: 1060px)').matches) setCollapsed(true);
    window.requestAnimationFrame?.(()=>composer.current?.querySelector('textarea')?.focus());
  };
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
  const dirtyRef = useRef(false); dirtyRef.current = manualDirty || websiteDirty || assetDirty;
  const context = useRef({ id, active, visible, expired }); context.current = { id, active, visible, expired };
  const callbacks = useRef({ onBusyChange, onDirtyChange, onUpdated }); callbacks.current = { onBusyChange, onDirtyChange, onUpdated };
  const readFlight = useRef<AbortController | null>(null), writeFlight = useRef<AbortController | null>(null), mounted = useRef(false), needsRefresh = useRef(new Set<string>());
  const picker = useRef<HTMLInputElement>(null), composer = useRef<HTMLFormElement>(null), bottom = useRef<HTMLDivElement>(null), initiallyLoaded = useRef(false), lastWebsite = useRef<string | null>(null);
  const pendingSend = useRef<PendingSend | null>(null);
  const ownBusy = savingPhoto || pending || uploading || manualBusy || websiteBusy || assetBusy || placing;
  const locked = !active || !visible || expired || busy || ownBusy;
  const keepAttempt = useCallback((next: ConversationAttempt | null) => {
    attemptRef.current = next; setAttempt(next);
    try { if (next) sessionStorage.setItem(attemptKey(id), JSON.stringify(next)); else sessionStorage.removeItem(attemptKey(id)); }
    catch { setStorageWarning(true); }
  }, [id]);
  const manualDirtyChanged = useCallback((value: boolean) => { dirtyRef.current = value || websiteDirty || assetDirty; setManualDirty(value); }, [websiteDirty,assetDirty]);
  const websiteDirtyChanged = useCallback((value: boolean) => { dirtyRef.current = value || manualDirty || assetDirty; setWebsiteDirty(value); }, [manualDirty,assetDirty]);
  const manualBusyChanged = useCallback((value: boolean) => setManualBusy(value), []);
  const websiteBusyChanged = useCallback((value: boolean) => setWebsiteBusy(value), []);
  const refreshAssets = useCallback(() => setAssetsReload(value => value + 1), []);
  const checkResult = useCallback(() => { needsRefresh.current = new Set(['restaurant', 'menu', 'website']); setReload(value => value + 1); }, []);
  const conflict = useCallback(() => { setStale(true); }, []);
  useEffect(() => { callbacks.current.onBusyChange(active && ownBusy); }, [active, ownBusy]);
  const dirty = manualDirty || websiteDirty || assetDirty || !!selection || !!message.trim() || attachments.length > 0 || !!attempt;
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
    assetLibrary.current = []; setAssetsError(null);
    setExpired(true); setSelection(null); placement.current=null; setSnapshot(null); setConversation(null); setAttachments([]); setMessage(''); setReviewAction(null);
  }), [keepAttempt]);
  useEffect(() => { if (!active || !visible) { readFlight.current?.abort(); writeFlight.current?.abort(); streamFlight.current?.abort(); } }, [active, visible]);
  const applySnapshot = useCallback((next: AgentSnapshot, force = false) => {
    const previous = snapshotRef.current;
    if (!force && next === previous) return true;
    next = { ...next, assets: assetLibrary.current };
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
      applySnapshot(next, true); openNewPreview(next.website); needsRefresh.current.clear(); initiallyLoaded.current = true; setReadError(null); setReload(value => value + 1);
    } finally { if (readFlight.current === controller) readFlight.current = null; }
  }, [id, applySnapshot, openNewPreview]);
  useEffect(() => {
    if (!active || !visible || expired || ownBusy || (busy && !ownBusy)) return;
    const controller = new AbortController(); readFlight.current?.abort(); readFlight.current = controller;
    let timer: number | undefined;
    const unavailableLegacyJobs = new Set<string>();
    let quietPolls = 0, readFailures = 0;
    async function poll() {
      if (controller.signal.aborted) return;
      setReading(true);
      try {
        const previous = snapshotRef.current;
        const state = await conversationClient.get(id, cursor.current, controller.signal);
        if (controller.signal.aborted || context.current.expired) return;
        const firstConversation = !conversationRef.current;
        const oldTurns = conversationRef.current?.turns ?? [];
        const merged = new Map(oldTurns.map(turn => [turn.id, turn])); state.turns.forEach(turn => merged.set(turn.id, turn));
        const events = new Map((conversationRef.current?.events ?? []).map(event => [event.sequence, event]));
        state.events.forEach(event => events.set(event.sequence, event));
        const nextConversation = { ...state, turns: [...merged.values()].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)), events: [...events.values()].slice(-400) };
        // Show history immediately on entry. For later refreshes, keep the existing action locks
        // until any changed revisions and job statuses have been checked.
        if (!previous) { conversationRef.current = nextConversation; setConversation(nextConversation); }
        const blocks = new Set(needsRefresh.current);
        const committed = state.events.filter(event => eventBlocks(event).length > 0);
        for (const event of committed) for (const block of eventBlocks(event)) blocks.add(block);
        if (previous?.menu.jobs.some(isMenuJobActive)) blocks.add('menu');
        if (previous?.website.jobs.some(isWebsiteJobActive) || (placementJob && !websiteTerminal(legacyWebsiteJobsRef.current.get(placementJob)?.status))) blocks.add('website');
        const recognitionJobIds = new Set(state.turns.flatMap(turn => turn.actions).map(recognitionJobId).filter(jobId => jobId !== null));
        if ([...recognitionJobIds].some(jobId => !previous?.menu.jobs.some(job => job.id === jobId && !isMenuJobActive(job)))) blocks.add('menu');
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
        // The initial library read starts after the first conversation response, so its historical
        // asset events are already covered. Later writes invalidate only the independent library.
        if (blocks.delete('assets') && !firstConversation) refreshAssets();
        for (const block of blocks) needsRefresh.current.add(block);
        let next = previous;
        if (!next || blocks.size > 0 || !initiallyLoaded.current) next = await readSnapshot(id, controller.signal, previous ?? undefined, blocks.size ? blocks : undefined);
        const legacyJobIds = [...new Set(websiteTurns.filter(({ legacy, receipt }) => legacy && !receipt.status).map(({ receipt }) => receipt.jobId))];
        // A direct photo placement may have left the recent jobs list as well.
        if (placementJob && !legacyJobIds.includes(placementJob)) legacyJobIds.push(placementJob);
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
        if (previous) { conversationRef.current = nextConversation; setConversation(nextConversation); }
        const adoptedWebsite = next && applySnapshot(next) ? next.website : null;
        needsRefresh.current.clear(); initiallyLoaded.current = true;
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
        readFailures = 0; setReadError(null); setReading(false);
        const hasActive = state.turns.some(turn => isConversationActive(turn.status)) || !!ackRef.current || !!next?.menu.jobs.some(isMenuJobActive)
          || !!next?.website.jobs.some(isWebsiteJobActive) || legacyJobIds.some(jobId => websiteActive(resolvedLegacyJobs.get(jobId)?.status));
        const lifecycle = (c: ConversationTurnView[]) => c.map(t => [t.id,t.status,t.actions.length]);
        const phases = (jobs?: AgentSnapshot['website']['jobs']) => jobs?.map(j => [j.id,j.status,j.progress?.phase]);
        const menuPhases = (jobs?: AgentSnapshot['menu']['jobs']) => jobs?.map(j => [j.id,j.status]);
        const progressed = state.events.length || JSON.stringify(lifecycle(oldTurns)) !== JSON.stringify(lifecycle(nextConversation.turns))
          || JSON.stringify(menuPhases(previous?.menu.jobs)) !== JSON.stringify(menuPhases(next?.menu.jobs))
          || JSON.stringify(phases(previous?.website.jobs)) !== JSON.stringify(phases(next?.website.jobs));
        quietPolls = progressed ? 0 : quietPolls + 1;
        // SSE carries live text and terminal receipts. Keep slower fallback reads for tool changes.
        const delay = quietPolls < 3 ? 2000 : streamLive.current ? 10000 : Math.min(8000, quietPolls * 1000);
        if (hasActive || state.events.length === 200) timer = window.setTimeout(() => void poll(), delay);
      } catch (caught) {
        if (!controller.signal.aborted && mounted.current) {
          setReadError(caught); setReading(false);
          const retryable = caught instanceof ApiError && !['RESPONSE_INVALID', 'ETAG_INVALID'].includes(caught.code)
            && (caught.status === 0 || [408, 429, 502, 503, 504].includes(caught.status)
            || caught.status === 412 && ['REVISION_CONFLICT', 'MENU_REVISION_CONFLICT'].includes(caught.code));
          if (retryable && readFailures < 3) {
            const delay = caught instanceof ApiError && caught.status === 429 ? Math.max(5, caught.retryAfter ?? 60) * 1000 : 1000 * 2 ** readFailures;
            readFailures++; timer = window.setTimeout(() => void poll(), delay);
          }
        }
      }
    }
    void poll();
    return () => { controller.abort(); if (timer !== undefined) window.clearTimeout(timer); if (readFlight.current === controller) readFlight.current = null; };
  }, [id, active, visible, expired, reload, placementJob, ownBusy, busy, applySnapshot, openNewPreview, keepAttempt, refreshAssets]);
  // Asset metadata is independent of the coherent restaurant/menu snapshot. Publish each page
  // without withholding chat or blocking edits while the rest of the library is read.
  useEffect(() => {
    if (!active || !visible || expired || !conversation) return;
    const controller = new AbortController(), initialLibrary = !assetsInitialized.current;
    const current = () => !controller.signal.aborted && mounted.current && context.current.id === id && !context.current.expired;
    const publishAssets = (items: Asset[], complete: boolean) => {
      if (!current()) return;
      // During a refresh keep the last complete list until all pages are available.
      if (!initialLibrary && !complete) return;
      assetLibrary.current = items;
      const saved = snapshotRef.current;
      if (saved) { const next = { ...saved, assets: assetLibrary.current }; snapshotRef.current = next; setSnapshot(next); }
      if (initialLibrary && items.some(item => item.status === 'ready')) setInfoAvailable(true);
      if (complete) assetsInitialized.current = true;
    };
    setAssetsReading(true); setAssetsError(null);
    void readAllAssets(id, controller.signal, publishAssets).catch(caught => {
      if (current()) setAssetsError(caught);
    }).finally(() => { if (current()) setAssetsReading(false); });
    return () => controller.abort();
  }, [id, active, visible, expired, !!conversation, assetsReload]);
  const attachedIds = [...new Set(conversation?.turns.flatMap(turn => turn.asset_ids) ?? [])].sort().join(',');
  useEffect(() => {
    if (!active || !visible || expired || assetsReading || assetsError) return;
    const controller = new AbortController();
    const missing = attachedIds.split(',').filter(assetId => assetId && !assetLibrary.current.some(asset => asset.id === assetId)).slice(0, 100);
    // Old/deleted attachments may be absent from the library; recover names without holding up chat.
    void (async () => {
      for (const assetId of missing) {
        try {
          const asset = (await assetApi.get(id, assetId, controller.signal)).data;
          if (controller.signal.aborted) return;
          if (!assetLibrary.current.some(item => item.id === asset.id)) assetLibrary.current = [...assetLibrary.current, asset];
          const saved = snapshotRef.current;
          if (saved) { const next = { ...saved, assets: assetLibrary.current }; snapshotRef.current = next; setSnapshot(next); }
        } catch (caught) {
          if (controller.signal.aborted) return;
          if (!(caught instanceof ApiError && caught.status === 404)) { setAssetsError(caught); return; }
        }
      }
    })();
    return () => controller.abort();
  }, [id, active, visible, expired, assetsReading, assetsError, attachedIds]);
  const streamTurnId = conversation?.turns.findLast(turn => turn.restaurant_id === id && isConversationActive(turn.status))?.id;
  useEffect(() => {
    if (disabledStreams.current.id !== id) disabledStreams.current = { id, turns: new Set() };
    setStreamingPreview(null);
    if (!active || !visible || expired || !streamTurnId || disabledStreams.current.turns.has(streamTurnId)) return;
    const turnId = streamTurnId, controller = new AbortController();
    streamFlight.current = controller;
    let timer: number | undefined, terminal = false, reconnects = 0;
    const current = () => !controller.signal.aborted && mounted.current && context.current.id === id
      && context.current.active && context.current.visible && !context.current.expired
      && conversationRef.current?.turns.findLast(turn => turn.restaurant_id === id && isConversationActive(turn.status))?.id === turnId;
    async function connect() {
      if (!current() || terminal) return;
      try {
        await conversationClient.stream(id, turnId, update => {
          if (!current() || terminal) return;
          streamLive.current = true; reconnects = 0;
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
          streamLive.current = false; disabledStreams.current.turns.add(turnId); setStreamingPreview(null); return;
        }
      }
      if (current()) streamLive.current = false;
      if (current() && !terminal) timer = window.setTimeout(() => { timer = undefined; void connect(); }, Math.min(30000,1000 * 2 ** reconnects++));
    }
    void connect();
    return () => {
      controller.abort(); if (timer !== undefined) window.clearTimeout(timer);
      if (streamFlight.current === controller) { streamFlight.current = null; streamLive.current = false; }
    };
  }, [id, active, visible, expired, streamTurnId, checkResult]);
  const lastReplies = useRef(new Map<string, string | null>());
  useEffect(() => {
    const turns = conversation?.turns ?? [];
    const changed = turns.some(turn => turn.reply && lastReplies.current.get(turn.id) !== turn.reply);
    const added = turns.length > lastReplies.current.size;
    lastReplies.current = new Map(turns.map(turn => [turn.id, turn.reply]));
    if (followReplies.current && (changed || added)) bottom.current?.scrollIntoView?.({ block: 'end', behavior: 'instant' });
    else if (changed) setNewReply(true);
  }, [conversation?.turns]);
  useEffect(() => {
    if (!streamingPreview?.text) return;
    if (followReplies.current) bottom.current?.scrollIntoView?.({ block: 'end', behavior: 'instant' });
    else setNewReply(true);
  }, [streamingPreview?.turnId, streamingPreview?.text]);
  useEffect(() => {
    if (collapsed && followReplies.current) bottom.current?.scrollIntoView?.({block:'nearest'});
  },[collapsed,view]);
  // Photo cards can grow after the turn arrives. Only follow them when the reader was at the end.
  useEffect(() => {
    const log = bottom.current?.parentElement;
    if (!log || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followReplies.current) log.scrollTop = log.scrollHeight;
    });
    for (const article of log.children) observer.observe(article);
    return () => observer.disconnect();
  }, [conversation?.turns.length, collapsed]);
  const hasWebsite = !!snapshot && (snapshot.website.versions.length > 0 || snapshot.website.publication.published_version_id !== null);
  const canShowRight = !!snapshot && (infoAvailable || hasWebsite);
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
  const placementResult = placementJob ? legacyWebsiteJobs.get(placementJob) ?? findWebsiteJob(snapshot?.website, placementJob) : undefined;
  const placementUnknown = !!placementJob && (!placementResult || !!readError && websiteActive(placementResult.status));
  const placementActive = websiteActive(placementResult?.status) || (placementUnknown && reading);
  const sendLocked = placementActive || locked || !!attempt || reading || !!readError || !snapshot || !conversation?.model_configured || stale || dirtyRef.current || !!activeTurn || !!acknowledged || hasJobs;
  async function execute(request: ConversationAttempt, retry = false, sending?: PendingSend) {
    if (locked || writeFlight.current || request.restaurantId !== id || !mounted.current || !context.current.active || !context.current.visible || context.current.expired) return;
    const controller = new AbortController(); writeFlight.current = controller; readFlight.current?.abort(); setPending(true); setError(null);
    const current = () => !controller.signal.aborted && mounted.current && context.current.id === id && context.current.active && context.current.visible && !context.current.expired;
    let uploaded = false;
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
          uploaded = true;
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
        ackRef.current = accepted.turn_id; setAcknowledged(accepted.turn_id); keepAttempt(null); setSelection(null); setMessage(''); attachmentsRef.current = []; setAttachments([]); setSavedPickerOpen(false); pendingSend.current = null;
      } else if (request.kind === 'confirm') {
        await conversationClient.confirm(id, request.turnId, request.body, controller.signal);
        if (!current()) return;
        setReviewAction(null); setReviewed(false);
      } else {
        await conversationClient.cancel(id, request.turnId, controller.signal);
        if (!current()) return;
        setCancelTarget(null);
      }
      checkResult();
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
    } finally {
      if (writeFlight.current === controller) {
        writeFlight.current = null;
        if (mounted.current) {
          if (!context.current.expired && (uploaded || sending?.attachments.some(item =>
            item.asset && !assetLibrary.current.some(asset => asset.id === item.asset?.id)))) refreshAssets();
          setPending(false); setUploading(false);
        }
      }
    }
  }
  function send(event: FormEvent) {
    event.preventDefault(); if (sendLocked || writeFlight.current || !snapshot || (!message.trim() && !attachmentsRef.current.length)) return;
    try {
      const files = pendingSend.current?.attachments ?? attachmentsRef.current;
      if (files.length > 8) throw new ApiError(422, 'ATTACHMENT_LIMIT');
      files.forEach(item => { if (item.file) assetFileMime(item.file, 'restaurant_photo'); });
      const sending = pendingSend.current ?? { attachments: files, request: { kind: 'turn' as const, restaurantId: id, key: crypto.randomUUID(), body: validateConversationInput({
        message: (message.trim() ? message : 'Read the attached images and help me set up my restaurant.') +
          (selection ? '\n\n[Editor selection] ' + JSON.stringify(selection.data) : ''), asset_ids: [], image_consent: files.length > 0,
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
  const reviewStale = reading || !!readError || !reviewCurrent || !snapshot || !canReviewAgentAction(reviewCurrent) || JSON.stringify(reviewCurrent.result) !== reviewSignature || stale || dirtyRef.current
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
  function pickElement(item: WebsiteSelection) {
    setSelection({ label:item.label, data:{ base_version_id:item.version, element_path:item.path, selected_text:item.label } });
    focusChat();
  }
  function enhance(asset: Asset,preset: string) {
    if (attachmentLocked || attachmentsRef.current.length >= 8 && !attachmentsRef.current.some(a=>a.asset?.id===asset.id)) return;
    if (!attachmentsRef.current.some(a=>a.asset?.id===asset.id)) useSavedAsset(asset);
    setSelection({ label:preset + ' · ' + (asset.origin === 'upload' ? asset.original_filename : 'Enhanced photo'), data:{source_asset_id:asset.id,preset:preset.toLowerCase()} });
    setMessage(current => [current.trim(), `Enhance this real photo in the ${preset} style. Keep the food and setting true to the original.`].filter(Boolean).join('\n'));
    focusChat();
  }
  async function placeImage(assetId: string, replacedId?: string | null, layout?: WebsiteGenerateInput['photo_layout'], retry = false) {
    const current = snapshotRef.current;
    if (!current || !mounted.current || !context.current.active || context.current.expired || writeFlight.current || hasJobs || activeTurn || attemptRef.current || placementActive) return;
    if (retry ? placement.current?.body.required_asset_id !== assetId : !!placement.current) return;
    const input = retry ? placement.current!.body : placementInput(current,assetId,replacedId,layout);
    setPlacementJob(null); setPlacementError('');
    if (dirtyRef.current || stale || current.menu.draft?.status === 'draft' || input.asset_ids.length > 8) {
      setPlacementError(input.asset_ids.length > 8 ? 'This draft already uses eight images. Ask in chat to replace one.' :
        current.menu.draft?.status === 'draft' ? 'Review and confirm your menu in Info before creating a draft.' : 'Save or discard your open edits before creating a draft.');
      checkResult(); return;
    }
    const request = placement.current ?? {body:input,key:crypto.randomUUID()};
    placement.current = request;
    const controller = new AbortController(); writeFlight.current = controller;
    setPlacing(true); readFlight.current?.abort();
    try {
      const receipt = await websiteApi.generate(id,request.body,request.key,controller.signal);
      if (controller.signal.aborted) throw new DOMException('Interrupted', 'AbortError');
      if (!mounted.current) return;
      placement.current = null;
      setPlacementJob(receipt.job_id);
    } catch (e) {
      if (mounted.current && !context.current.expired) {
        if (!controller.signal.aborted && !isWebsiteWriteUncertain(e)) placement.current=null;
        setPlacementError(placement.current ? 'Draft request unconfirmed. Check history before retrying.' :
          e instanceof ApiError && e.status === 429 ? 'Too many requests. Wait a minute, then try again.' :
          e instanceof ApiError && e.code === 'WEBSITE_TRANSLATION_REQUIRED' ? 'Review translations in Info before creating a new draft.' :
          'Could not start the draft. Check the latest version and saved details, then try again.');
      }
    } finally {
      if (writeFlight.current === controller) writeFlight.current=null;
      if (mounted.current && !context.current.expired) { setPlacing(false); checkResult(); }
    }
  }
  const useBlocked = !snapshot || locked || !!activeTurn || !!attempt || hasJobs || placementActive || !!placement.current || !!readError || stale || !!acknowledged;
  const status = placementUnknown && !reading ? 'Draft status unavailable. Check again or open History.' : placing || placementActive ? 'Creating your website draft…' : placementError || (placementResult?.status === 'failed'
    ? 'Draft failed. The image is saved in Assets. You can try again.' : placementResult?.status === 'succeeded' ? 'New preview ready · unpublished' : '');
  function showPanel(next: typeof view) { if (next === 'assets') setAssetsOpened(true); setInfoAvailable(true); setView(next); setCollapsed(false); }
  if (expired) return <p role="alert">Session expired. Sign in again; no request will be replayed.</p>;
  return <section className={`agent-workspace${canShowRight && !collapsed ? ' agent-with-panel' : ''}`} aria-label="Restaurant agent workspace">
    {snapshot && <header className="agent-panel-header"><div role="group" aria-label="Panel view">
      <button type="button" aria-pressed={collapsed || !canShowRight} onClick={() => setCollapsed(true)}>Chat</button>
      <button type="button" aria-pressed={!collapsed && view === 'preview'} disabled={!hasWebsite} onClick={() => showPanel('preview')}>Preview</button>
      <button type="button" aria-pressed={!collapsed && canShowRight && view === 'info'} onClick={() => showPanel('info')}>Info</button>
      <button type="button" aria-pressed={!collapsed && view === 'assets'} onClick={() => showPanel('assets')}>Assets</button>
    </div>
    {status && <div className="placement-status" role="status">{status}
      {placementUnknown && !reading && <button type="button" disabled={locked} onClick={checkResult}>Check draft</button>}
      {placement.current && !placing && <button type="button" disabled={locked || reading || hasJobs || !!activeTurn || !!attempt} onClick={()=>void placeImage(placement.current!.body.required_asset_id!,null,undefined,true)}>Retry draft request</button>}
      {!placing && (!placementActive || placementUnknown && !reading) && <button type="button" aria-label="Dismiss draft status" onClick={()=>{setPlacementJob(null);setPlacementError('');placement.current=null;}}>×</button>}
    </div>}
    {canShowRight && !collapsed && <button type="button" className="agent-collapse" aria-label="Collapse panel" onClick={() => setCollapsed(true)}>Back to chat</button>}
    </header>}
    {canShowRight && snapshot && <aside className="agent-right" hidden={collapsed} aria-label="Restaurant details and preview">
      {assetsOpened && <div className="agent-tab" hidden={view !== 'assets'}><AssetsPanel compact restaurantId={id} savedAssets={snapshot.assets} filesLoading={assetsReading} filesFailed={!!assetsError} active={active && visible && !expired}
        busy={pending || uploading || websiteBusy || manualBusy || placing || !!attempt || !!activeTurn || hasJobs || (busy && !ownBusy)}
        onBusyChange={setAssetBusy} onDirtyChange={setAssetDirty} onChanged={refreshAssets}
        onUse={placeImage} useDisabled={useBlocked} onEnhance={attachmentLocked || attachments.length >= 8 ? undefined : enhance} /></div>}
      {canShowRight && <div className="agent-tab" hidden={view !== 'info'}><AgentInfoPanel key={`${id}:${editorEpoch}`} snapshot={snapshot} active={active && visible && !expired} busy={pending || uploading || websiteBusy || placing || assetBusy || assetDirty || !!attempt || !!activeTurn || hasJobs || (busy && !ownBusy)} stale={stale} onBusyChange={manualBusyChanged} onDirtyChange={manualDirtyChanged} onSaved={refreshSaved} onConflict={conflict} onRefresh={() => setDiscardPrompt(true)} /></div>}
      {hasWebsite && <div className="agent-tab" hidden={view !== 'preview'}><WebsitePanel key={previewKey} compact onPick={pickElement} onRepairBindings={versionId => {
        setSelection({label:'Enable content editing',data:{base_version_id:versionId}});
        setMessage(current => [current.trim(), 'Make this design editable. Keep its layout, style and images. Create a draft and do not publish.'].filter(Boolean).join('\n'));
        focusChat();
      }} managedState={panelWebsite} onRefreshState={checkResult} onContentSaved={() => checkResult()} onContentVersionSelected={versionId => { lastWebsite.current = versionId; }} restaurant={snapshot.restaurant.data} active={active && visible && !expired} busy={pending || uploading || manualBusy || placing || assetBusy || assetDirty || !!attempt || !!activeTurn || hasLegacyWebsiteJob || (busy && !ownBusy)} restaurantDirty={manualDirty || stale} onBusyChange={websiteBusyChanged} onJobsChange={() => {}} onDirtyChange={websiteDirtyChanged} onRestaurantConflict={conflict} /></div>}
    </aside>}
    <div className={`agent-chat${conversation?.turns.length ? '' : ' agent-chat-empty'}${pickerOpen ? ' agent-chat-picker-open' : ''}`}>
      {canShowRight && collapsed && <button type="button" className="agent-expand" onClick={() => setCollapsed(false)}>Open {view === 'preview' && hasWebsite ? 'Preview' : view === 'assets' ? 'Assets' : 'Info'}</button>}
      {!!conversation?.turns.length && <div className="agent-messages" role="log" aria-label="Conversation" onScroll={event => { const node = event.currentTarget; followReplies.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80; if (followReplies.current) setNewReply(false); }}>
        {turnViews.map(({ turn, progress, menuStatus, jobStatus, receipt, websiteStatus, websiteMessage, legacyWebsite, replyPreview }) => <article className="agent-turn" key={turn.id}>
          <div className="agent-user-message"><p>{displayText(turn.message.split('\n\n[Editor selection] ')[0])}</p>{turn.asset_ids.length > 0 && <ul className="agent-attachment-names">{turn.asset_ids.map(assetId => <li key={assetId}>{displayText(snapshot?.assets.find(asset => asset.id === assetId)?.original_filename ?? (assetsReading ? 'Loading attached file…' : 'Unavailable attached file'))}</li>)}</ul>}</div>
          {progress && <p className="agent-muted" role="status">{progress}</p>}
          {turn.actions.length > 0 && <details className="agent-tool-progress"><summary>{turn.status === 'running' && !progress ? 'Working' : turn.status === 'waiting_confirmation' ? 'Your confirmation is needed' : turn.status === 'failed' ? 'Stopped' : 'Recorded actions'} · {turn.actions.length}</summary><ul>{turn.actions.map(action => <li key={action.id}>{labels[action.tool_name] ?? 'Agent action'} · {recognitionJobId(action) ? jobStatus ?? 'queued' : receipt?.actionId === action.id ? websiteStatus ?? (receipt.awaiting && isConversationActive(turn.status) ? 'queued' : 'result unavailable') : action.status}</li>)}</ul></details>}
          {menuStatus && <p className="agent-muted">{menuStatus}</p>}
          {turn.actions.filter(photoAction).map(action =>
            <PhotoCandidateCard key={action.id} restaurantId={id} candidateId={object(action.result)!.candidate_id as string}
              active={active && visible && !expired} busy={useBlocked} assets={snapshot?.assets} onSavingChange={setSavingPhoto} onSaved={refreshAssets} filesLoading={assetsReading}
              onUse={(assetId, original, layout) => {
                if (!assetLibrary.current.some(asset => asset.id === assetId)) refreshAssets();
                return placeImage(assetId, original, layout);
              }}
              onAdjust={(photo,preset) => {
                setSelection({label:preset + ' · Photo adjustment',data:{source_asset_id:photo.source_asset_id!,parent_candidate_id:photo.id,preset:preset.toLowerCase()}});
                setMessage(current => [current.trim(), `Adjust this photo in the ${preset} style. `].filter(Boolean).join('\n')); focusChat();
              }} />)}
          {websiteMessage && <p className={websiteStatus === 'failed' ? 'agent-error' : 'agent-muted'}>{websiteMessage}</p>}
          {replyPreview !== null && <p className="agent-reply" aria-label="Reply preview">{displayText(replyPreview)}</p>}
          {!menuStatus && !(websiteMessage && legacyWebsite) && turn.reply && (turn.actions.some(photoAction)
            ? <details className="agent-tool-progress"><summary>Original reply</summary><p className="agent-reply">{displayText(turn.reply)}</p></details>
            : <p className="agent-reply">{displayText(turn.reply)}</p>)}
          {turn.status === 'failed' && <p className="agent-error">{websiteMessage ? 'This earlier attempt did not change the current preview.' : 'This turn failed. No automatic retry.'}</p>}
          {turn.status === 'cancelled' && <p className="agent-muted">Cancelled · previously saved changes are retained.</p>}
          {turn.status === 'waiting_confirmation' && turn.actions.filter(action => action.status === 'pending' && object(action.result)?.needs_user_confirmation === true).map(action => <button type="button" key={action.id} disabled={locked || !!attempt || !snapshot || !!readError || reading} onClick={() => openReview(turn.id, action)}>Review {isMenuReview(action.tool_name) ? 'menu' : 'changes'}</button>)}
          {(isConversationActive(turn.status) || turn.status === 'waiting_confirmation') && <button type="button" className="agent-text-button" disabled={locked || !!attempt} onClick={() => setCancelTarget(turn.id)}>Cancel turn…</button>}
        </article>)}<div ref={bottom} />
      </div>}
      <div className="agent-composer-area">
        {newReply && <button type="button" className="agent-new-reply" onClick={() => { followReplies.current = true; setNewReply(false); bottom.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }); }}>New reply ↓</button>}
        {snapshot && !hasWebsite && !snapshot.website.publication.published_version_id && <section className="agent-setup" aria-label="Website setup progress"><ol>
          <li data-complete={snapshot.restaurant.data.readiness.profile_complete}>Restaurant details (optional)</li>
          <li data-complete={snapshot.menu.draft?.status === 'confirmed'}>Review menu</li>
          <li data-complete={hasWebsite}>Website preview</li><li data-complete={false}>Publish</li>
        </ol><div className="agent-quick-actions"><button type="button" disabled={locked} onClick={() => { setInfoAvailable(true); setView('info'); setCollapsed(false); }}>Edit restaurant details</button><button type="button" disabled={locked} onClick={() => picker.current?.click()}>Upload menu photos</button><button type="button" disabled={locked || !!message.trim()} onClick={() => setMessage('Help me choose a visual style for my restaurant website.')}>Explore a style</button><button type="button" disabled={locked || !!message.trim()} onClick={() => setMessage('Create an original illustration for my restaurant website. Show me a preview before saving.')}>Create illustration</button></div></section>}
        {!conversation && reading && <p className="agent-loading" role="status">Loading your conversation…</p>}
        {conversation && !snapshot && reading && <p className="agent-muted" role="status">Loading saved restaurant details…</p>}
        {conversation && !conversation.turns.length && <p className="agent-guide">{agentGuide}</p>}
        {conversation && assetsReading && <p className="agent-muted" role="status">Loading saved photos…</p>}
        {!!assetsError && <p className="agent-notice" role="status">Some saved files could not be loaded. <button type="button" disabled={locked || assetsReading} onClick={refreshAssets}>Retry saved files</button></p>}
        <AgentError error={readError || error} />
        {!!readError && !attempt && <button type="button" className="agent-text-button" disabled={locked || reading} onClick={checkResult}>Check result</button>}
        {storageWarning && <p className="agent-notice">Local retry storage is unavailable. Keep this page open while a result is unknown.</p>}
        {attempt && !pending && <div className="agent-notice"><p>{attempt.kind === 'cancel' ? 'Cancellation is not confirmed. Check recorded status; nothing is resent automatically.' : 'Original request retained. Check result before manually retrying the exact request.'}</p><button type="button" disabled={locked} onClick={checkResult}>Check result</button><button type="button" disabled={locked || reading} onClick={() => void execute(attempt, true)}>{attempt.kind === 'cancel' ? 'Retry original cancel' : 'Retry original request'}</button></div>}
        {stale && <div className="agent-notice"><p>Saved data changed. Manual edits have not been overwritten.</p><button type="button" disabled={locked} onClick={() => setDiscardPrompt(true)}>Discard and reload…</button></div>}
        {acknowledged && <p className="agent-muted" role="status">Turn accepted. Reading its recorded status.</p>}
        {!reading && conversation && !conversation.model_configured && (conversation.turns.length > 0 || !!message.trim()) && <p className="agent-muted">AI is not configured. No simulated replies are available.</p>}
        {(backgroundMenuJobs.length > 0 || backgroundWebsiteJobs.length > 0) && <details className="agent-tool-progress"><summary>Background tools are working</summary>{backgroundMenuJobs.map(job => <p key={job.id}>Menu recognition · {job.status}</p>)}{backgroundWebsiteJobs.map(job => <p key={job.id}>Website generation · {job.status}</p>)}</details>}
        <form ref={composer} className="agent-composer" onSubmit={send} onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { e.preventDefault(); selectFiles(Array.from(e.dataTransfer.files)); }}>
          {selection && <div className="agent-selection"><span>{selection.label}</span><button type="button" aria-label="Remove selection" disabled={attachmentLocked} onClick={()=>setSelection(null)}>×</button></div>}
          <textarea aria-label="Message your restaurant agent" rows={2} maxLength={selection ? 8000 - JSON.stringify(selection.data).length - 22 : 8000} placeholder={selection ? "Describe what you want to change…" : "Ask a question, improve a real photo or request an illustration"} value={attempt?.kind === 'turn' ? attempt.body.message.split('\n\n[Editor selection] ')[0] : message} disabled={locked || !!attempt || !!pendingSend.current} onChange={e => setMessage(e.target.value)} onPaste={e => { const files = Array.from(e.clipboardData.files).filter(file => file.type.startsWith('image/')); if (files.length) { e.preventDefault(); selectFiles(files); } }} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.form?.requestSubmit(); } }} />
          {attachments.length > 0 && <div className="agent-attachments"><ul>{attachments.map((item, index) => <li key={index}>{item.asset ? <SavedAssetImage asset={item.asset} className="agent-attachment-thumbnail" alt="Attachment preview" /> : <AttachmentThumbnail file={item.file} />}<span className="agent-attachment-name">{displayText(item.asset?.original_filename ?? item.file?.name ?? 'Saved file')}</span><button type="button" className="agent-attachment-remove" disabled={attachmentLocked} aria-label={`Remove ${item.asset?.original_filename ?? item.file?.name ?? 'file'}`} onClick={() => { const next = attachmentsRef.current.filter((_, i) => i !== index); attachmentsRef.current = next; setAttachments(next); }}>×</button></li>)}</ul></div>}
          {pickerOpen && <div className="agent-saved-assets" aria-label="Saved photos">
            <p className="agent-picker-count">{attachments.length} / 8 selected · {savedPhotos.length} saved photos</p><ul>{savedPhotos.map(item => { const selected = attachments.some(entry => entry.asset?.id === item.id); return <li key={item.id}><button type="button" className={`agent-saved-asset${selected ? ' selected' : ''}`} aria-pressed={selected} aria-label={`Use ${displayText(item.original_filename)}`} disabled={attachmentLocked || (attachments.length >= 8 && !selected)} onClick={() => useSavedAsset(item)}><SavedAssetImage asset={item} alt="" /></button></li>; })}</ul>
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
