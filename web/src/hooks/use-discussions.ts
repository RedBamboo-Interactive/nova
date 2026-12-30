import { useState, useCallback, useEffect, useRef, useMemo, useSyncExternalStore, startTransition } from "react"
import { useToast, useUiEnvironment } from "@redbamboo/ui"
import { api, ApiError } from "../lib/api"
import type { AwaitingAnswer } from "../lib/discussion-state"
import { useDiscussionSummaries } from "./use-discussion-summaries"
import { newDiscussionBody } from "../lib/new-discussion-request"
import type { DelegationActivitySnapshot, DiscussionHistoryOverlay, DiscussionHistoryPageResponse, DiscussionInfo, DiscussionMessage, ClaudeStreamEvent, WsEvent, EventType } from "../lib/types"
import type { BackgroundTaskInfo, ChatInputPart, ChatQueueSummary, MessageBlock, MessagePart, PendingQuestion, PermissionApprovals, PermissionDecisionPayload, QuestionAnswerPayload, QuestionOutcome, QuestionState, ChatEvent, ImageAttachment, SendOptions, TranscriptCursor, UploadedAttachment } from "@redbamboo/chat"
import { abandonPermissions, canonicalUserMessageUids, isTranscriptPageMetadata, toPersistedTranscriptPage, closePermission, DeferredInvalidationCoordinator, DurableTranscriptPager, findFocusBlockIndex, isPermissionQuestion, permissionPendingQuestion, processStreamEvent, readPermissionRequest, rebuildBlocks, TranscriptAccumulator, visibleApprovals } from "@redbamboo/chat"
import { addPermissionNotice, readPermissionNotice, type PermissionNotice } from "../lib/permission-notices"
import { answeredQuestionState, clearedQuestionState, liveQuestionFields, mayHoldPendingControls, permissionDecisionRequest, restorePendingQuestions, settleAcceptedDecision, type ApprovalLifecycle } from "../lib/permission-approvals"
import { projectProviderRecovery, type RecoveryReceipt, type RecoverySession } from "../lib/provider-authentication-recovery"

/** The shared approval lifecycle; Nova only projects it. */
const APPROVALS: ApprovalLifecycle = {
  processStreamEvent, closePermission, abandonPermissions, readPermissionRequest, permissionPendingQuestion, visibleApprovals,
}
import type { PersistedMessage } from "@redbamboo/chat"
import { appendEvent, byTimestamp, isRawEventMessage, markEventFrameSources, orderMessages, withCurrentEventPresentation } from "../lib/message-order"
import { readNoteSender } from "../lib/agent-note"
import { heldFromOverlays, withHeld, withoutHeld, type HeldEvents } from "../lib/held-events"
import { accumulateHistoryOverlays, coalesceDiscussionTurnBlocks, filterInternalBootstrapBlock, mergeDiscussionAndSessionBlocks, mergeNovaMessageArrival, mergePagedDiscussionRecordsAndOverlays, withVoiceReplyDetails } from "../lib/discussion-transcript"
import { applySavedWithoutSession, applySendRefusedAsStopped, applyStartedSession, stopReasonOf, applySessionStatus, applySettledSessionStatus, cacheAnnouncementMark, isCacheAnnouncement, preservesRecentStreamingLatch, SESSION_STOPPED_CODE, sendNeedsExplicitResume, sessionStreamEffects, shouldRequestSessionTitleSync, type CacheAnnouncementMark, type CacheAnnouncementSession, type RequestedSessionTitle } from "../lib/discussion-runtime"
import { resolveRotatedDiscussionSelection } from "../lib/discussion-rotation"
import { applyConversationMessageArrival, applyDiscussionMessageArrival } from "../lib/discussion-unread"
import { HistoryLifecycleTombstones, historyRevalidationDirection, invalidateHistoryGeneration, isCurrentHistoryGeneration, shouldAccumulatePushedHistoryOverlay, shouldCatchUpHistory } from "../lib/discussion-history-page"
import { COMPACT_HISTORY, createDiscussionHistoryReader } from "../lib/discussion-history-reader"
import { projectToolActivity } from "../lib/discussion-tool-activity"
import {
  clearHistoryLoadFailure,
  describeHistoryLoadFailure,
  INVALID_HISTORY_PAGE_FAILURE,
  isInvalidHistoryPage,
  recordHistoryLoadFailure,
  type DiscussionHistoryFailureState,
  type HistoryLoadFailure,
  type HistoryPageCommit,
} from "../lib/discussion-history-errors"
import { LatestTaskCoordinator } from "@redbamboo/chat/latest-task-coordinator"
import { readProviderRetry, type ProviderRetryStatus } from "@redbamboo/chat/provider-retry"
import { boundedRead, DELEGATION_READ_TIMEOUT_MS, invalidatesDelegationActivity, unavailableDelegationActivity } from "../lib/delegation-activity"
import {
  clearDiscussionArchivePending,
  getDiscussionList,
  getDiscussionListLoadState,
  isDiscussionArchivePending,
  markDiscussionArchivePending,
  setDiscussionList,
  setDiscussionListLoadState,
  subscribeDiscussionList,
  upsertDiscussion,
} from "../lib/discussion-list-store"
import {
  beginArchiveLoad,
  canCommitDiscussionHistory,
  completeArchiveLoad,
  createArchiveContentSearchParams,
  failArchiveLoad,
  getArchiveDiscussionState,
  mergeArchivedSearchResults,
  removeArchivedDiscussion,
  resolveKnownDiscussion,
  setArchiveMode,
  setArchiveQuery,
  subscribeArchiveDiscussionState,
  upsertArchivedDiscussion,
  type ArchiveContentResult,
} from "../lib/archive-discussion-store"
import { unwrapApplicationEnvelope } from "../lib/application-envelope"
import { hideSilentSettle, markInternalInputs } from "../lib/silent-settle"
import { hideVoiceCues } from "../lib/voice-cues"
import { invalidationAction, isViewedDiscussion, nextViewedIds, NO_VIEWED_IDS, readAcknowledgementBlocked, rereadsControlsOnReconcile, rereadsControlsOnSessionUpdate, reuseIfUnchanged, viewedDiscussionIds, type ViewedSet } from "../lib/discussion-viewed-set"
import { useReadingWindows, type HistoryStretch, type ReadingWindowState } from "./use-reading-windows"
import { accumulateMessageContexts, withMessageContexts, type MessageContexts } from "../lib/message-context"

function isClosed(status: string | undefined): boolean {
  return status === "archived" || status === "archiving"
}

/** Read/title acknowledgements update metadata, never a newer linked-session lifecycle. */
function upsertDiscussionMetadata(updated: DiscussionInfo): void {
  const known = getDiscussionList().find(d => d.id === updated.id)
  if (!known || isClosed(known.status) || isDiscussionArchivePending(updated.id)) return
  upsertDiscussion({ ...updated, status: known.status, sessionId: known.sessionId })
}

function stripContextXml(content: string): string {
  return content
    .replace(/<nova-context[\s\S]*?<\/nova-context>\s*/g, "")
    .replace(/<nova-prior-messages?[\s\S]*?<\/nova-prior-messages?>\s*/g, "")
    .replace(/<nova-event[^>]*>([\s\S]*?)<\/nova-event>/g, "$1")
    .trim()
}

type EventResolver = (source: string) => EventType

const HISTORY_PAGE_LIMIT = 500
const INITIAL_HISTORY_TAIL = 500
const HISTORY_TAIL_STEP = 500
const MAX_HISTORY_TAIL = 10_000
// RedCompute batches ordinary transcript records to RedLeaf every 500 ms.
// Revalidate after that durability window instead of treating the first Idle
// snapshot as fully flushed.
const SETTLED_TRANSCRIPT_RELOAD_DELAY_MS = 750
const ARCHIVE_UNDO_WINDOW_MS = 5_000

type HistoryMode = "v2" | "legacy"

function withoutFlag(flags: Record<string, boolean>, id: string): Record<string, boolean> {
  if (!flags[id]) return flags
  const next = { ...flags }
  delete next[id]
  return next
}

function omitToolDetailView<T>(views: Record<string, T>, id: string) {
  if (!views[id]) return views
  const next = { ...views }
  delete next[id]
  return next
}

/** Nova's envelope around the canonical transcript page, whose shape the shared contract checks. */
function isHistoryPageResponse(value: unknown): value is DiscussionHistoryPageResponse {
  if (!value || typeof value !== "object") return false
  const candidate = value as Partial<DiscussionHistoryPageResponse>
  return !!candidate.discussion
    && (candidate.session === null || (!!candidate.session && typeof candidate.session.id === "string"))
    && Array.isArray(candidate.messages)
    && Array.isArray(candidate.overlays)
    && isTranscriptPageMetadata(candidate.page)
}

function historyResponseSessionId(data: DiscussionHistoryPageResponse): string | null {
  return data.discussion.sessionId ?? data.session?.id ?? null
}

/**
 * Nova wraps every outgoing user message in context XML, and apps that own a
 * discussion wrap theirs in an application envelope; the transcript shows only
 * the part the human typed. Returns null for a message that was pure context
 * and has nothing left to display.
 */
function stripContextBlocks(m: MessageBlock): MessageBlock | null {
  const textPart = m.parts.find((p) => p.type === "text")
  if (!textPart?.content) return m
  const unwrapped = unwrapApplicationEnvelope(textPart.content)
  const cleaned = unwrapped.includes("<nova-") ? stripContextXml(unwrapped) : unwrapped
  if (cleaned === textPart.content) return m
  if (!cleaned) return null
  return { ...m, parts: m.parts.map((p) => p === textPart ? { ...p, content: cleaned } : p) }
}

/** Canonical blocks, each internal input still marked as one and each event frame naming its source. */
function rebuildNovaBlocks(records: PersistedMessage[]): MessageBlock[] {
  return withVoiceReplyDetails(
    markEventFrameSources(markInternalInputs(rebuildBlocks(records), records), records),
    records,
  )
}

function hideVoiceProgressMarker(blocks: MessageBlock[]): MessageBlock[] {
  const marker = "<!--leaf-voice-progress-->"
  return blocks.map(block => {
    const matches = (part: MessageBlock["parts"][number]) =>
      block.role === "assistant" && part.type === "text" && part.phase === "commentary" && part.content.includes(marker)
    if (!block.parts.some(matches)) return block
    return { ...block, parts: block.parts.map(part => matches(part)
      ? { ...part, content: part.content.replaceAll(marker, "").trimEnd() } : part) }
  })
}

/** Strip Nova's context wrappers, then apply the frieze ordering rule. */
function cleanMessages(blocks: MessageBlock[], resolve?: EventResolver): MessageBlock[] {
  const prepared: MessageBlock[] = []
  for (const block of blocks) {
    // Event detection has to run first: stripContextXml() unwraps <nova-event>
    // tags, which is one of the two markers identifying a legacy event message.
    if (isRawEventMessage(block)) {
      prepared.push(block)
      continue
    }
    if (block.role !== "user") {
      prepared.push(block)
      continue
    }
    const cleaned = stripContextBlocks(block)
    if (cleaned) prepared.push(cleaned)
  }
  return orderMessages(prepared, resolve)
}

function toChatMessages(messages: DiscussionMessage[]): MessageBlock[] {
  const blocks = messages.map((m) => {
    // Structured event metadata arrives as a sibling event_data part — stash it
    // on the block so formatEventMessage can fold it into the event part.
    let eventData: Record<string, unknown> | undefined
    const eventDataPart = m.parts.find((p) => p.type === "event_data")
    if (eventDataPart?.content) {
      try {
        const parsed = JSON.parse(eventDataPart.content)
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) eventData = parsed
      } catch { /* legacy or garbled — text-only event */ }
    }
    // A user message's stored context first, so the projection's own keys below win.
    const metadata: Record<string, unknown> = m.metadata && typeof m.metadata === "object" ? { ...m.metadata } : {}
    if (m.source) metadata.source = m.source
    if (m.messageUid) metadata.messageUid = m.messageUid
    if (eventData) metadata.eventData = eventData
    if (m.stampedSender) metadata.stampedSender = m.stampedSender
    return {
      id: m.messageUid ?? m.id,
      role: m.role,
      parts: m.parts
        .filter((p) => p.type !== "event_data")
        .map((p): MessagePart => ({
          type: p.type === "tool_use" || p.type === "tool_result" ? p.type : p.type === "audio" ? "audio" : p.type === "image" ? "image" : "text",
          content: p.content ?? "",
          toolName: p.toolName,
          toolInput: p.toolInput,
          url: p.url,
          base64: p.base64,
          mediaType: p.mediaType,
          attachments: p.attachments,
          payloadRef: p.payloadRef,
          phase: p.phase,
        })),
      timestamp: m.timestamp,
      senderAgentId: m.senderAgentId,
      metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
    }
  })
  return coalesceDiscussionTurnBlocks(blocks)
}

interface DiscussionProjection {
  stored: MessageBlock[] | undefined
  resolver: EventResolver | undefined
  cache: WeakMap<MessagePart, MessagePart>
  projected: MessageBlock[]
}

const NO_BACKGROUND_TASKS: BackgroundTaskInfo[] = []

/** One discussion's view: what the centre shows today, for any discussion. Same object while nothing in it changed. */
/** Window event, detail `{ discussionId }`: a discussion's archive committed after its Undo window. */
export const DISCUSSION_ARCHIVED_EVENT = "nova:discussion-archived"

export interface DiscussionView {
  discussionId: string | null
  discussion: DiscussionInfo | null
  messages: MessageBlock[]
  toolDetailView: { sessionId: string; epoch: string } | undefined
  isStreaming: boolean
  supportsSteering: boolean
  supportsRollback: boolean
  backgroundTasks: BackgroundTaskInfo[]
  providerRetry: ProviderRetryStatus | null
  isInterrupting: boolean
  isResumePending: boolean
  stopReason: string | null
  providerRecovery: RecoveryReceipt["recovery"] | null | undefined
  pendingQuestion: PendingQuestion | null
  questionOutcome: QuestionOutcome | null
  permissionApprovals: PermissionApprovals | null
  permissionNotices: PermissionNotice[] | undefined
  isLoadingMessages: boolean
  isResolvingDiscussion: boolean
  hasEarlierMessages: boolean
  heldEventUids: HeldEvents[string] | undefined
  isLoadingEarlier: boolean
  historyLoadFailure: HistoryLoadFailure | null
  earlierHistoryLoadFailure: HistoryLoadFailure | null
  /** Shown instead of `messages` while the reader is at a message far back; `messages` stays the live tail. */
  readingWindow: ReadingWindowState | null
}

export function useDiscussions(eventResolver?: EventResolver) {
  const { toast, dismiss: dismissToast } = useToast()
  const environment = useUiEnvironment()
  // The Nova page and the anchored panes service run separate runtimes. The list
  // is server state, so both observe one module-level snapshot while all
  // view state below (selection, loaded transcript, dialogs) remains local.
  const discussions = useSyncExternalStore(subscribeDiscussionList, getDiscussionList, getDiscussionList)
  const discussionListLoadState = useSyncExternalStore(subscribeDiscussionList, getDiscussionListLoadState, getDiscussionListLoadState)
  const archiveState = useSyncExternalStore(
    subscribeArchiveDiscussionState,
    getArchiveDiscussionState,
    getArchiveDiscussionState,
  )
  const setDiscussions = setDiscussionList
  const { views: summaryViews, refresh: refreshSummaries } = useDiscussionSummaries(environment.window)
  const [delegationActivity, setDelegationActivity] = useState<DelegationActivitySnapshot>({})
  const delegationActivityRef = useRef(delegationActivity)
  delegationActivityRef.current = delegationActivity
  const delegationReads = useRef(new LatestTaskCoordinator<string>())
  const changedDelegationSessions = useRef(new Set<string>())
  // The last session title requested per discussion, so repeated frames do not re-request it.
  const requestedSessionTitlesRef = useRef(new Map<string, RequestedSessionTitle>())
  const freshDelegationRead = useRef(true)
  const delegationInvalidations = useMemo(() => new DeferredInvalidationCoordinator<string>(environment.window, 500), [environment.window])
  useEffect(() => () => delegationInvalidations.clear(), [delegationInvalidations])
  // A hidden document reads no delegation activity: requests (and what they asked for,
  // fresh or changed sessions) wait, and one refresh runs when it is visible again.
  const delegationRefreshDeferred = useRef(false)
  const refreshDelegationActivity = useCallback((fresh = false) => {
    if (fresh) freshDelegationRead.current = true
    if (environment.document.visibilityState === "hidden") {
      delegationRefreshDeferred.current = true
      return Promise.resolve()
    }
    delegationRefreshDeferred.current = false
    return delegationReads.current.run("activity", async () => {
      const fresh = freshDelegationRead.current
      const changed = [...changedDelegationSessions.current]
      const query = new URLSearchParams()
      if (fresh) query.set("fresh", "true")
      freshDelegationRead.current = false
      for (const id of changed) query.append("sessionId", id)
      changedDelegationSessions.current.clear()
      try {
        // Bounded: one read that never settles would hold every later refresh behind it.
        setDelegationActivity(await boundedRead(signal => api.get<DelegationActivitySnapshot>(
          `/api/apps/nova/discussions/delegations?${query}`, signal), DELEGATION_READ_TIMEOUT_MS, environment.window))
      } catch (error) {
        // What an unanswered read asked for is still owed: the next read asks for it again.
        if (fresh) freshDelegationRead.current = true
        for (const id of changed) changedDelegationSessions.current.add(id)
        setDelegationActivity(previous => error instanceof ApiError && [401, 403, 404].includes(error.status)
          ? {} : unavailableDelegationActivity(previous))
      }
    })
  }, [environment.document, environment.window])
  useEffect(() => {
    const onVisible = () => {
      if (environment.document.visibilityState === "visible" && delegationRefreshDeferred.current)
        void refreshDelegationActivity()
    }
    environment.document.addEventListener("visibilitychange", onVisible)
    return () => environment.document.removeEventListener("visibilitychange", onVisible)
  }, [environment.document, refreshDelegationActivity])
  const [activeDiscussionId, setActiveDiscussionId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Record<string, MessageBlock[]>>({})
  // Events held for each discussion's next turn, by uid (delivery with-next).
  const [heldEvents, setHeldEvents] = useState<HeldEvents>({})
  const transcriptAccumulatorsRef = useRef(new Map<string, TranscriptAccumulator>())
  const durableTranscriptPagersRef = useRef(new Map<string, DurableTranscriptPager>())
  const historyOverlaysRef = useRef(new Map<string, Map<string, DiscussionHistoryOverlay>>())
  // Each user message's stored context by uid, kept and dropped with the overlays.
  const historyMessageContextsRef = useRef(new Map<string, MessageContexts>())
  const historySessionIdsRef = useRef(new Map<string, string | null>())
  const historyModesRef = useRef(new Map<string, HistoryMode>())
  const historyHardResetRef = useRef(new Set<string>())
  const historyLifecycleRef = useRef(new HistoryLifecycleTombstones())
  const snapshotCoordinatorRef = useRef(new LatestTaskCoordinator<string>())
  const transcriptAccumulator = useCallback((discussionId: string) => {
    let accumulator = transcriptAccumulatorsRef.current.get(discussionId)
    if (!accumulator) {
      accumulator = new TranscriptAccumulator()
      transcriptAccumulatorsRef.current.set(discussionId, accumulator)
    }
    return accumulator
  }, [])
  const durableTranscriptPager = useCallback((discussionId: string) => {
    let pager = durableTranscriptPagersRef.current.get(discussionId)
    if (!pager) {
      pager = new DurableTranscriptPager()
      durableTranscriptPagersRef.current.set(discussionId, pager)
    }
    return pager
  }, [])
  const [streaming, setStreaming] = useState<Record<string, boolean>>({})
  const [steeringSupport, setSteeringSupport] = useState<Record<string, boolean>>({})
  const [rollbackSupport, setRollbackSupport] = useState<Record<string, boolean>>({})
  // Live background work per discussion (session.backgroundTasks). It never
  // makes a discussion busy; it only feeds the background status line.
  const [backgroundTasksByDiscussion, setBackgroundTasksByDiscussion] = useState<Record<string, BackgroundTaskInfo[]>>({})
  // RedCompute's live providerRetry: the provider is waiting to retry a failed model request.
  const [providerRetryByDiscussion, setProviderRetryByDiscussion] = useState<Record<string, ProviderRetryStatus | null>>({})
  /**
   * A session frame or read says whether its provider is retrying. Only an Active session can be.
   * Both are whole session snapshots and RedCompute leaves null fields out of them, so a snapshot
   * without providerRetry means the retry is over: the stream resumed inside the same turn.
   */
  const applyProviderRetry = useCallback((id: string, session: { status?: string; providerRetry?: unknown }) => {
    const next = session.status === "Active" ? readProviderRetry(session.providerRetry) : null
    setProviderRetryByDiscussion(previous => (previous[id] ?? null) === null && next === null ? previous
      : { ...previous, [id]: next })
  }, [])
  /** Discussions whose session is parked on a question or an approval (workState awaiting_answer), for the list. */
  const [awaitingAnswerByDiscussion, setAwaitingAnswerByDiscussion] = useState<Record<string, AwaitingAnswer>>({})
  const [pendingQuestions, setPendingQuestions] = useState<Record<string, PendingQuestion | null>>({})
  // How each discussion's last question ended, so a resolved card can say
  // "timed out" rather than the flat "Answered" it used to claim regardless.
  const [questionOutcomes, setQuestionOutcomes] = useState<Record<string, QuestionOutcome | null>>({})
  // Approvals seen in each discussion's live stream (QuestionState.permissions),
  // so an approval card keeps its outcome after it resolves. Live control
  // state, never transcript: a reload shows the settled tool call alone.
  const [permissionApprovals, setPermissionApprovals] = useState<Record<string, PermissionApprovals | null>>({})
  /** Asks an unattended session denied: live notices only, never transcript, never a card. */
  const [permissionNotices, setPermissionNotices] = useState<Record<string, PermissionNotice[]>>({})
  // processStreamEvent is pure — the question lifecycle has to be threaded back
  // in on every event, and from a ref so it is current inside the updater.
  const questionStatesRef = useRef<Record<string, QuestionState>>({})
  const [interrupting, setInterrupting] = useState<Record<string, boolean>>({})
  // True once the backend reports a discussion's CLI process was force-killed
  // and is being replaced, until the follow-up status/error lands. isStreaming
  // is already false by then, but a queued message isn't safe to send yet —
  // see @redbamboo/chat's process-stream-event.ts "killed" handling.
  const [resumePending, setResumePending] = useState<Record<string, boolean>>({})
  // Why each discussion's session is stopped, as the last session read or event said (null: not stopped).
  // Fed by every arrival path (hydrateRuntime: list read, history load, admission; session.updated; session.ended).
  const [stopReasons, setStopReasons] = useState<Record<string, string | null>>({})
  const [recoveryReceipts, setRecoveryReceipts] = useState<Record<string, RecoveryReceipt>>({})
  const recordStopReason = useCallback((id: string, sessionStatus: string | undefined, stopReason?: string | null) => {
    const next = stopReasonOf(sessionStatus, stopReason)
    setStopReasons(previous => (previous[id] ?? null) === next ? previous : { ...previous, [id]: next })
  }, [])
  const resumePendingRef = useRef(resumePending)
  resumePendingRef.current = resumePending
  const [dismissedIds, setDismissedIds] = useState<Set<string>>(new Set())
  const [isSpawning, setIsSpawning] = useState(false)
  const [upstreamConnected, setUpstreamConnected] = useState(true)
  // Per discussion: several viewed discussions can load at once, and one's load must not end another's spinner.
  const [loadingDiscussionIds, setLoadingDiscussionIds] = useState<Record<string, boolean>>({})
  const [resolvingDiscussionId, setResolvingDiscussionId] = useState<string | null>(null)
  const [loadingEarlierDiscussionIds, setLoadingEarlierDiscussionIds] = useState<Record<string, boolean>>({})
  const loadingEarlierRef = useRef(new Set<string>())
  const [hasEarlierMessages, setHasEarlierMessages] = useState<Record<string, boolean>>({})
  const [historyLoadFailures, setHistoryLoadFailures] = useState<DiscussionHistoryFailureState>({})
  const [toolDetailViews, setToolDetailViews] = useState<Record<string, { sessionId: string; epoch: string }>>({})
  const historyReader = useMemo(() => createDiscussionHistoryReader(path => api.get(path), isHistoryPageResponse), [])
  const loadedRef = useRef<Set<string>>(new Set())
  // Exists only for old servers that do not expose history-page. V2 never
  // derives pagination state from an accumulating tail count.
  const legacyHistoryTailRef = useRef<Record<string, number>>({})
  const loadGenerationRef = useRef<Record<string, number>>({})
  const activeObservedAfterSendRef = useRef<Record<string, boolean>>({})
  const sessionUpdateGenerationRef = useRef<Record<string, number>>({})
  // Snapshot arbitration also observes stream/send events; keep it separate
  // from the session-update generation that owns delayed settlement work.
  const runtimeReadGenerationRef = useRef<Record<string, number>>({})
  // Each session as last read or announced, by session id: tells a cache announcement from a turn's end.
  const cacheMarksRef = useRef(new Map<string, CacheAnnouncementMark>())
  const handleWsEventRef = useRef<((event: WsEvent, settling?: boolean) => void) | null>(null)
  const confidentialInvalidations = useMemo(() => new DeferredInvalidationCoordinator<string>({
    setTimeout: (callback, delayMs) => environment.window.setTimeout(callback, delayMs),
    clearTimeout: (handle) => environment.window.clearTimeout(handle),
  }, SETTLED_TRANSCRIPT_RELOAD_DELAY_MS), [environment.window])

  useEffect(() => () => confidentialInvalidations.clear(), [confidentialInvalidations])

  // Product projection only: the stored blocks stay exactly what the shared reconciler holds.
  const eventPresentationCache = useMemo(() => new WeakMap<MessagePart, MessagePart>(), [eventResolver])
  const projectionsRef = useRef(new Map<string, DiscussionProjection>())
  const projectMessages = (key: string, stored: MessageBlock[] | undefined): MessageBlock[] => {
    const previous = projectionsRef.current.get(key)
    if (previous && previous.stored === stored && previous.resolver === eventResolver && previous.cache === eventPresentationCache)
      return previous.projected
    const projected = withVoiceReplyDetails(withCurrentEventPresentation(hideVoiceProgressMarker(hideSilentSettle(hideVoiceCues(stored ?? []))),
      eventResolver, eventPresentationCache))
    projectionsRef.current.set(key, { stored, resolver: eventResolver, cache: eventPresentationCache, projected })
    return projected
  }

  const activeIdRef = useRef(activeDiscussionId)
  activeIdRef.current = activeDiscussionId
  // Discussions on screen besides the centre (anchored panes). The centre is always viewed.
  const [viewedIds, setViewedIds] = useState<ReadonlySet<string>>(NO_VIEWED_IDS)
  const viewedIdsRef = useRef(viewedIds)
  const viewedSet = useCallback((): ViewedSet => ({ centreId: activeIdRef.current, viewedIds: viewedIdsRef.current }), [])
  const isOnScreen = useCallback((id: string) => isViewedDiscussion(viewedSet(), id), [viewedSet])
  const setViewedDiscussionIds = useCallback((ids: Iterable<string>) => {
    const next = nextViewedIds(viewedIdsRef.current, ids)
    if (next === viewedIdsRef.current) return
    viewedIdsRef.current = next
    setViewedIds(next)
  }, [])
  const messagesRef = useRef(messages)
  messagesRef.current = messages
  const streamingRef = useRef(streaming)
  streamingRef.current = streaming
  const latchStreaming = useCallback((discussionId: string) => {
    streamingRef.current = { ...streamingRef.current, [discussionId]: true }
    setStreaming((prev) => ({ ...prev, [discussionId]: true }))
  }, [])
  // Synchronous view of the list for event handlers: reading status via a
  // setState updater's side effect is not reliable (updaters may run later).
  const discussionsRef = useRef(discussions)
  discussionsRef.current = discussions
  const archivedDiscussionsRef = useRef(archiveState.knownItems)
  archivedDiscussionsRef.current = archiveState.knownItems
  const pendingQuestionsRef = useRef(pendingQuestions)
  pendingQuestionsRef.current = pendingQuestions

  /**
   * Take down a discussion's question card. `outcome` records *why* it went —
   * a card torn down by the session dying was never answered, and labelling
   * that "Answered" is the bug this whole path exists to stop repeating.
   * Pass null when the history itself is gone and there is nothing to label.
   */
  const commitQuestionState = useCallback((discussionId: string, state: QuestionState) => {
    questionStatesRef.current = { ...questionStatesRef.current, [discussionId]: state }
    setPendingQuestions((prev) => ({ ...prev, [discussionId]: state.pending }))
    setQuestionOutcomes((prev) => ({ ...prev, [discussionId]: state.outcome }))
    setPermissionApprovals((prev) => ({ ...prev, [discussionId]: state.permissions ?? null }))
    // The live state is fresher than the last session read: the list badge follows it.
    const awaiting = state.pending ? (isPermissionQuestion(state.pending) ? "permission" : "question")
      : visibleApprovals(state.permissions, null).some(approval => approval.outcome === null) ? "permission" : false
    setAwaitingAnswerByDiscussion(prev => prev[discussionId] === awaiting ? prev : { ...prev, [discussionId]: awaiting })
  }, [])

  /**
   * `keepApprovals`: the discussion's messages stay on screen (the session
   * ended), so approval cards keep saying how they ended. Paths that replace
   * the history pass false and the cards go with it.
   */
  const clearQuestion = useCallback((discussionId: string, outcome: QuestionOutcome | null, keepApprovals = false) => {
    const previous = questionStatesRef.current[discussionId]
    // An approval is not an AskUserQuestion: ending under one leaves the last
    // question's outcome as it was.
    const questionOutcome = outcome === "session_ended" && isPermissionQuestion(previous?.pending)
      ? previous?.outcome ?? null
      : outcome
    commitQuestionState(discussionId, clearedQuestionState(APPROVALS, previous, questionOutcome, keepApprovals))
  }, [commitQuestionState])

  /**
   * Put a discussion back into the "nothing is running" state. The three flags
   * move together — every terminal path already sets all three, and leaving one
   * behind is what strands the message queue (`resumePending` and a live
   * question are both drain vetoes in @redbamboo/chat's shouldDrain).
   */
  const clearStreamingLatch = useCallback((discussionId: string) => {
    streamingRef.current = { ...streamingRef.current, [discussionId]: false }
    setStreaming((prev) => ({ ...prev, [discussionId]: false }))
    setInterrupting((prev) => ({ ...prev, [discussionId]: false }))
    setResumePending((prev) => ({ ...prev, [discussionId]: false }))
  }, [])

  // A local send latches `streaming` true optimistically, before the server has
  // had time to flip the session to Active. A reconcile landing inside that
  // window would read "not Active", clear the latch, and make the composer look
  // idle mid-turn — which is the exact state the message queue exists to avoid.
  // So a discussion that sent recently is left alone.
  const SEND_GRACE_MS = 10_000
  const lastSendAtRef = useRef<Record<string, number>>({})
  const connectionGenerationRef = useRef(0)
  const runtimeReadOrderRef = useRef(0)
  const recoveryOrders = useRef<Record<string, number>>({})
  const recoveryMounted = useRef(true)
  useEffect(() => {
    recoveryMounted.current = true
    return () => { recoveryMounted.current = false }
  }, [])
  const recordRecovery = useCallback((id: string, order: number, session?: RecoverySession) => {
    if (!recoveryMounted.current || order <= (recoveryOrders.current[id] ?? 0)) return
    recoveryOrders.current[id] = order
    setRecoveryReceipts(previous => {
      const receipt = previous[id]
      const next = session
        ? projectProviderRecovery(receipt, session)
        : receipt?.recovery ? { ...receipt, recovery: null } : receipt
      if (next === receipt) return previous
      if (next) return { ...previous, [id]: next }
      const remaining = { ...previous }
      delete remaining[id]
      return remaining
    })
  }, [])
  const appliedQuestionReadRef = useRef<Record<string, number>>({})
  const lastQuestionFrameRef = useRef<Record<string, { sessionId: string; epoch: string; sequence: number }>>({})
  const captureRuntimeRead = useCallback((id: string) => ({
    order: ++runtimeReadOrderRef.current,
    generation: runtimeReadGenerationRef.current[id] ?? 0,
    connection: connectionGenerationRef.current,
    sessionId: resolveKnownDiscussion(
      getDiscussionList(),
      getArchiveDiscussionState().knownItems,
      id,
    )?.sessionId ?? null,
  }), [])
  const runtimeReadIsCurrent = useCallback((id: string, read: ReturnType<typeof captureRuntimeRead>) => {
    const known = resolveKnownDiscussion(
      getDiscussionList(),
      getArchiveDiscussionState().knownItems,
      id,
    )
    return !!known && !isClosed(known.status) && !isDiscussionArchivePending(id)
      && historyLifecycleRef.current.canRun(id) && known.sessionId === read.sessionId
      && (runtimeReadGenerationRef.current[id] ?? 0) === read.generation
      && connectionGenerationRef.current === read.connection
  }, [])
  const hydrateRuntime = useCallback((id: string, session: (RecoverySession & { status?: string; stopReason?: string | null; supportsSteering?: boolean; supportsRollback?: boolean; backgroundTasks?: BackgroundTaskInfo[]; promptCache?: CacheAnnouncementSession["promptCache"] }) | null | undefined, read: ReturnType<typeof captureRuntimeRead>) => {
    if (!session?.status || session.id !== read.sessionId || !runtimeReadIsCurrent(id, read)) return
    const mark = cacheAnnouncementMark(session)
    // Not every session read says what keeps the cache warm; one that does not leaves what is known.
    if (mark.keepWarm !== null) cacheMarksRef.current.set(session.id, mark)
    recordRecovery(id, read.order, session)
    applyProviderRetry(id, session)
    if (typeof session.supportsSteering === "boolean")
      setSteeringSupport(previous => ({ ...previous, [id]: session.supportsSteering! }))
    if (typeof session.supportsRollback === "boolean")
      setRollbackSupport(previous => ({ ...previous, [id]: session.supportsRollback! }))
    if (typeof session.workState === "string") {
      const awaiting = session.workState === "awaiting_answer"
      // The list read is a generic hint. A typed session control takes precedence.
      setAwaitingAnswerByDiscussion(previous => {
        if (awaiting) return previous[id] ? previous : { ...previous, [id]: true }
        return previous[id] === true ? { ...previous, [id]: false } : previous
      })
    }
    if (Array.isArray(session.backgroundTasks))
      setBackgroundTasksByDiscussion(previous => ({ ...previous, [id]: session.backgroundTasks! }))
    const status = session.status
    recordStopReason(id, status, session.stopReason)
    if (status === "Active") {
      activeObservedAfterSendRef.current[id] = true
      setDiscussions(prev => applySessionStatus(prev, id, status))
      setResumePending(prev => ({ ...prev, [id]: false }))
      if (!pendingQuestionsRef.current[id]) latchStreaming(id)
    } else if (status === "Starting") {
      // Starting cannot accept queue input yet, even without an observed turn.
      setResumePending(prev => ({ ...prev, [id]: true }))
    } else if (["Idle", "Stopped", "Error"].includes(status)) {
      if (preservesRecentStreamingLatch(status, !!streamingRef.current[id], lastSendAtRef.current[id] ?? 0, Date.now(), SEND_GRACE_MS, !!activeObservedAfterSendRef.current[id])) return
      clearStreamingLatch(id)
      delete activeObservedAfterSendRef.current[id]
      setDiscussions(prev => applySessionStatus(prev, id, status, session.stopReason ?? undefined))
    }
  }, [applyProviderRetry, clearStreamingLatch, latchStreaming, runtimeReadIsCurrent, recordStopReason, recordRecovery])

  /**
   * History does not carry actionable controls. Restore them from the current
   * session snapshot. An absent list says nothing; an empty list clears a
   * stale control. A live transition or a newer applied read wins each race.
   */
  const hydratePendingQuestions = useCallback((id: string, sessionId: string, pendingQuestions: unknown, read: ReturnType<typeof captureRuntimeRead>) => {
    if (!Array.isArray(pendingQuestions) || read.sessionId !== sessionId || !runtimeReadIsCurrent(id, read)
      || read.order < (appliedQuestionReadRef.current[id] ?? 0)) return
    appliedQuestionReadRef.current[id] = read.order
    const previous = questionStatesRef.current[id]
    const next = restorePendingQuestions(APPROVALS, previous, pendingQuestions)
    if (next === (previous ?? null) || (!previous && !next.pending && !next.permissions)) return
    commitQuestionState(id, next)
    if (next.pending && streamingRef.current[id]) {
      streamingRef.current = { ...streamingRef.current, [id]: false }
      setStreaming(prev => ({ ...prev, [id]: false }))
    }
  }, [runtimeReadIsCurrent, commitQuestionState])

  /** The info-only session read supplies pending controls even if history is unavailable. */
  const readPendingQuestions = useCallback(async (id: string, sessionId: string) => {
    const read = captureRuntimeRead(id)
    try {
      const data = await api.get<{ session?: { id: string }; pendingQuestions?: unknown }>(`/ai-session/sessions/${encodeURIComponent(sessionId)}?tail=0`)
      if (data.session?.id === sessionId) hydratePendingQuestions(id, data.session.id, data.pendingQuestions, read)
    } catch {
      // The live stream can still open a new question or approval.
    }
  }, [captureRuntimeRead, hydratePendingQuestions])

  /**
   * Re-derive `streaming` from the server for anything still latched true.
   *
   * The flag is otherwise fed purely by pushed events, so a single one that
   * never arrives — a websocket that went stale while the tab was backgrounded,
   * or an event dropped at the `sessionToDiscussion` lookup because the
   * discussion list had not caught up with a new session id — leaves it stuck
   * true with nothing able to clear it. The composer then shows "Responding…"
   * over an idle session and the message queue holds indefinitely.
   *
   * Missing entries in a bounded list are not evidence of an idle session.
   */
  const reconcileStreaming = useCallback(async () => {
    const reads = new Map(getDiscussionList().map(d => [d.id, captureRuntimeRead(d.id)]))
    let list: { id: string; status: string; workState?: string; stopReason?: string; supportsSteering?: boolean; supportsRollback?: boolean; backgroundTasks?: BackgroundTaskInfo[] }[]
    try {
      list = await api.get<{ id: string; status: string; stopReason?: string }[]>("/ai-session/sessions?limit=200")
    } catch { return }
    for (const d of getDiscussionList()) {
      const read = reads.get(d.id)
      const session = list?.find(s => s.id === read?.sessionId)
      if (read && session) {
        hydrateRuntime(d.id, session, read)
        // The sessions list carries no pendingQuestions. Visibility return and
        // reconnect run this, so an Active session of a viewed discussion (or
        // any with an approval still shown open) is re-read for its approvals.
        if (read.sessionId && !isClosed(d.status) && rereadsControlsOnReconcile({
          viewed: isOnScreen(d.id),
          awaitingAnswer: session.workState === "awaiting_answer",
          controlShownOpen: mayHoldPendingControls(undefined, questionStatesRef.current[d.id]),
          sessionMayHoldControls: mayHoldPendingControls(session.status, questionStatesRef.current[d.id]),
        }))
          void readPendingQuestions(d.id, read.sessionId)
      }
    }
  }, [captureRuntimeRead, hydrateRuntime, isOnScreen, readPendingQuestions])

  // The two moments this client has reason to distrust its own event history:
  // coming back to a tab that may have been suspended, and a socket that just
  // reconnected (handled in handleUpstreamReconnect).
  useEffect(() => {
    const onVisible = () => { if (environment.document.visibilityState === "visible") reconcileStreaming() }
    environment.document.addEventListener("visibilitychange", onVisible)
    environment.window.addEventListener("focus", onVisible)
    return () => {
      environment.document.removeEventListener("visibilitychange", onVisible)
      environment.window.removeEventListener("focus", onVisible)
    }
  }, [environment.document, environment.window, reconcileStreaming])

  const sessionToDiscussion = useMemo(() => {
    const map = new Map<string, string>()
    for (const d of discussions) {
      if (d.sessionId) map.set(d.sessionId, d.id)
    }
    return map
  }, [discussions])

  const refreshDiscussions = useCallback(async (freshDelegations = false) => {
    // Fresh (past RedCompute's short cache) only on reconnect, which sets the flag
    // itself, and on an explicit refresh; every other list refresh reads normally.
    void refreshDelegationActivity(freshDelegations)
    const reads = new Map(getDiscussionList().map(d => [d.id, captureRuntimeRead(d.id)]))
    let list: DiscussionInfo[]
    try {
      list = await api.get<DiscussionInfo[]>("/api/apps/nova/discussions")
    } catch (error) {
      setDiscussionListLoadState("failed")
      throw error
    }
    for (const d of list) {
      const read = reads.get(d.id)
      if (read && d.sessionId === read.sessionId && isClosed(d.status) && runtimeReadIsCurrent(d.id, read)) {
        clearStreamingLatch(d.id)
        clearQuestion(d.id, pendingQuestionsRef.current[d.id] ? "session_ended" : null, true)
      }
    }
    setDiscussions(current => list.filter(d => historyLifecycleRef.current.canRun(d.id)).map(d => {
      const known = current.find(k => k.id === d.id)
      const read = reads.get(d.id)
      if (read && d.sessionId === read.sessionId && isClosed(d.status) && runtimeReadIsCurrent(d.id, read)) return d
      if (known && (isClosed(known.status) || read && !runtimeReadIsCurrent(d.id, read)
          || streamingRef.current[d.id] || resumePendingRef.current[d.id] || pendingQuestionsRef.current[d.id]))
        return { ...d, status: known.status, sessionId: known.sessionId }
      return d
    }))
    setDiscussionListLoadState("ready")
  }, [refreshDelegationActivity, captureRuntimeRead, runtimeReadIsCurrent, clearStreamingLatch, clearQuestion])

  const syncAndRefresh = useCallback(async (freshDelegations = false) => {
    // Sync reconciles every open session with RedCompute and can take seconds,
    // while the persisted list reads in milliseconds. Until the list has been
    // shown once, show it first and let the post-sync refresh correct statuses.
    if (getDiscussionListLoadState() !== "ready") await refreshDiscussions().catch(() => {})
    await api.post("/api/apps/nova/discussions/sync").catch(() => {})
    await refreshDiscussions(freshDelegations)
  }, [refreshDiscussions])

  const refreshArchivedDiscussions = useCallback(async (
    query = getArchiveDiscussionState().query,
    agentId: string | null = null,
    append = false,
  ) => {
    const normalizedQuery = query.trim()
    const current = getArchiveDiscussionState()
    const cursor = append && current.query === normalizedQuery && current.agentId === agentId
      ? current.cursor
      : null
    beginArchiveLoad(normalizedQuery, append, agentId)

    const listing = new URLSearchParams({
      status: "archived",
      limit: normalizedQuery ? "100" : "50",
      includeLive: "true",
      includeHeartbeats: "false",
      includeArchiving: "true",
    })
    if (normalizedQuery) listing.set("search", normalizedQuery)
    if (agentId) listing.set("agent", agentId)
    if (cursor) listing.set("cursor", cursor)

    try {
      const pagePromise = api.get<{
        items: DiscussionInfo[]
        nextCursor: string | null
        hasMore: boolean
      }>(`/api/apps/nova/discussions?${listing}`)
      const contentPromise = normalizedQuery
        ? (() => {
            const search = createArchiveContentSearchParams(normalizedQuery, agentId)
            return api.get<{ results: ArchiveContentResult[] }>(
              `/api/apps/nova/discussions/search?${search}`,
            )
          })()
        : Promise.resolve({ results: [] as ArchiveContentResult[] })
      const [page, content] = await Promise.all([pagePromise, contentPromise])
      const items = normalizedQuery
        ? mergeArchivedSearchResults(page.items, content.results ?? [])
        : page.items
      completeArchiveLoad(
        items,
        normalizedQuery ? null : page.nextCursor,
        normalizedQuery ? false : page.hasMore,
        normalizedQuery,
        agentId,
        append && !normalizedQuery,
      )
    } catch (error) {
      failArchiveLoad(normalizedQuery, agentId)
      throw error
    }
  }, [])

  // The Journal keeps Live selected under it without anyone reading it, so nothing may say it was read.
  // It covers the centre only; another viewed discussion is on screen beside it and is read.
  const readAcknowledgementPausedRef = useRef(false)
  const acknowledgeRead = useCallback(async (id: string, conversationRevision: number) => {
    if (readAcknowledgementBlocked(readAcknowledgementPausedRef.current, viewedSet(), id)) return
    try {
      const updated = await api.put<DiscussionInfo>(`/api/apps/nova/discussions/${id}/read`, {
        conversationRevision,
      })
      upsertDiscussionMetadata(updated)
    } catch { /* a later refresh preserves any still-unread revision */ }
  }, [viewedSet])

  const setReadAcknowledgementPaused = useCallback((paused: boolean, acknowledgeOnResume: boolean) => {
    const resumed = readAcknowledgementPausedRef.current && !paused
    readAcknowledgementPausedRef.current = paused
    if (!resumed || !acknowledgeOnResume) return
    for (const id of viewedDiscussionIds(viewedSet())) {
      const viewed = discussionsRef.current.find((discussion) => discussion.id === id)
      if (viewed) void acknowledgeRead(viewed.id, viewed.conversationRevision)
    }
  }, [acknowledgeRead, viewedSet])

  useEffect(() => {
    // A failed read is surfaced through discussionListLoadState with a retry.
    // Then hydrate live session state (background tasks included) for every listed
    // discussion, which otherwise arrives only with its next session.updated.
    syncAndRefresh().then(() => reconcileStreaming(), () => {})
  }, [syncAndRefresh, reconcileStreaming])

  // Reads and joins are defined further down; a stretch only opens once a person asks for one.
  const readingHostRef = useRef<Parameters<typeof useReadingWindows>[0] | null>(null)
  const { windows: readingWindows, openAt: openMessage, readOn: readOnFromMessage, close: closeReadingWindow } = useReadingWindows({
    live: id => readingHostRef.current?.live(id) ?? null,
    read: async (id, direction, at) => readingHostRef.current!.read(id, direction, at),
    project: (discussion, stretch) => readingHostRef.current!.project(discussion, stretch),
    join: (id, stretch) => readingHostRef.current!.join(id, stretch),
  })

  const resetHistoryPaging = useCallback((id: string, forgetCapability = false) => {
    closeReadingWindow(id)
    // Invalidate any response already in flight before clearing its anchors.
    invalidateHistoryGeneration(loadGenerationRef.current, id)
    durableTranscriptPagersRef.current.get(id)?.reset()
    historyOverlaysRef.current.delete(id)
    historyMessageContextsRef.current.delete(id)
    historySessionIdsRef.current.delete(id)
    historyHardResetRef.current.add(id)
    transcriptAccumulatorsRef.current.get(id)?.reset()
    legacyHistoryTailRef.current[id] = INITIAL_HISTORY_TAIL
    if (forgetCapability) historyModesRef.current.delete(id)
    setHasEarlierMessages((prev) => ({ ...prev, [id]: false }))
    setHistoryLoadFailures((prev) => clearHistoryLoadFailure(prev, id))
    setToolDetailViews(prev => omitToolDetailView(prev, id))
  }, [closeReadingWindow])

  const retireHistoryPaging = useCallback((id: string) => {
    closeReadingWindow(id)
    historyLifecycleRef.current.retire(id)
    recordRecovery(id, ++runtimeReadOrderRef.current)
    invalidateHistoryGeneration(loadGenerationRef.current, id)
    transcriptAccumulatorsRef.current.get(id)?.reset()
    durableTranscriptPagersRef.current.get(id)?.reset()
    transcriptAccumulatorsRef.current.delete(id)
    durableTranscriptPagersRef.current.delete(id)
    historyOverlaysRef.current.delete(id)
    historyMessageContextsRef.current.delete(id)
    historySessionIdsRef.current.delete(id)
    historyModesRef.current.delete(id)
    historyHardResetRef.current.delete(id)
    delete legacyHistoryTailRef.current[id]
    loadedRef.current.delete(id)
    setHistoryLoadFailures((prev) => clearHistoryLoadFailure(prev, id))
    setToolDetailViews(prev => omitToolDetailView(prev, id))
  }, [closeReadingWindow, recordRecovery])

  /** What a contiguous stretch of history shows, before any live event is applied to it. */
  const projectStretch = useCallback((discussion: DiscussionInfo, { pager, overlays, contexts }: HistoryStretch) => {
    const { records } = pager.current()
    return withMessageContexts(cleanMessages(
      mergePagedDiscussionRecordsAndOverlays(
        toChatMessages([...overlays.values()]),
        discussion.setupBootstrapMessageUid
          ? records.filter(record => record.messageUid !== discussion.setupBootstrapMessageUid)
          : records,
        rebuildNovaBlocks,
      ),
      eventResolver,
    ), contexts)
  }, [eventResolver])

  /** Draws the live window from its records and what arrived live since, keeping blocks only this client has. */
  const commitLiveWindow = useCallback((id: string, generation: number, discussion: DiscussionInfo, dropLocal = false) => {
    const pager = durableTranscriptPager(id)
    const accumulator = transcriptAccumulator(id)
    const { epoch, throughSequence } = pager.current()
    const authoritative = projectStretch(discussion, {
      pager, overlays: historyOverlaysRef.current.get(id) ?? new Map(), contexts: historyMessageContextsRef.current.get(id) ?? new Map(),
    })
    const cursor: TranscriptCursor | null = epoch && throughSequence !== null ? { epoch, throughSequence } : null
    setMessages((prev) => {
      if (!historyLifecycleRef.current.canRun(id)
        || loadGenerationRef.current[id] !== generation) return prev
      const reconciled = accumulator.commitSnapshot(generation, authoritative, cursor).messages
      const durableIds = new Set([...reconciled.map(message => message.id), ...canonicalUserMessageUids(reconciled)])
      // Keep only locally-created blocks with a stable id while their durable
      // bridge is in flight. No V2 path compares message content or timestamps.
      const transient = dropLocal
        ? []
        : (prev[id] ?? []).filter(message =>
            !durableIds.has(message.id)
            && (message.role === "user" || message.id.startsWith("error-")))
      return { ...prev, [id]: [...reconciled, ...transient].sort(byTimestamp) }
    })
  }, [durableTranscriptPager, projectStretch, transcriptAccumulator])

  const commitHistoryPage = useCallback((
    id: string,
    generation: number,
    data: DiscussionHistoryPageResponse,
    direction: "newest" | "before" | "after",
    expectedCursor?: string | null,
    runtimeRead?: ReturnType<typeof captureRuntimeRead>,
  ): HistoryPageCommit => {
    // Rotation/archive/clear leave a monotonic tombstone. Reject the old page
    // before it can mutate pager state, overlays, metadata, or visible blocks.
    if (!historyLifecycleRef.current.canRun(id)
      || !isCurrentHistoryGeneration(loadGenerationRef.current, id, generation))
      return "stale"
    const known = resolveKnownDiscussion(
      getDiscussionList(),
      getArchiveDiscussionState().knownItems,
      id,
    )
    if (!canCommitDiscussionHistory(
      known,
      isDiscussionArchivePending(id),
      runtimeRead?.sessionId,
    )) return "stale"
    if (data.session && data.discussion.sessionId && data.session.id !== data.discussion.sessionId)
      return "stale"
    // An overlay-only older page can omit session metadata while its outer
    // cursor still belongs to the discussion's linked session.
    const responseSessionId = historyResponseSessionId(data)
    const hadSessionIdentity = historySessionIdsRef.current.has(id)
    const previousSessionId = historySessionIdsRef.current.get(id) ?? null
    const sessionChanged = hadSessionIdentity && previousSessionId !== responseSessionId
    const hardResetPending = historyHardResetRef.current.has(id)
    const pager = durableTranscriptPager(id)
    const accumulator = transcriptAccumulator(id)

    // An older/after response belongs to the anchor that requested it. If the
    // discussion rotated to another session in flight, discard it and let the
    // caller recover from the newest page.
    if (sessionChanged) {
      if (direction !== "newest") return "stale"
      pager.reset()
      accumulator.reset()
      historyOverlaysRef.current.delete(id)
      historyMessageContextsRef.current.delete(id)
      pager.startNewestPage(generation)
      accumulator.startSnapshot(generation)
    }

    const previousEpoch = pager.current().epoch
    const page = toPersistedTranscriptPage(data.messages, data.page)
    const result = direction === "newest"
      ? pager.commitNewestPage(generation, page)
      : direction === "before"
        ? pager.prependOlderPage(generation, expectedCursor ?? null, page)
        : pager.appendNewerPage(generation, expectedCursor ?? null, page)
    // A page the pager cannot validate is a server contract failure, not a
    // superseded request. Callers must surface or recover it, never drop it.
    if (!result.accepted) return isInvalidHistoryPage(result.rejection) ? "invalid" : "stale"

    setHistoryLoadFailures((prev) => clearHistoryLoadFailure(
      prev,
      id,
      direction === "before" ? "earlier" : "initial",
    ))

    const epochChanged = previousEpoch !== null && previousEpoch !== result.epoch
    if (epochChanged) {
      historyOverlaysRef.current.delete(id)
      historyMessageContextsRef.current.delete(id)
    }
    if (sessionChanged || epochChanged) closeReadingWindow(id)
    const overlays = accumulateHistoryOverlays(
      historyOverlaysRef.current.get(id) ?? new Map(),
      data.overlays,
    )
    historyOverlaysRef.current.set(id, overlays)
    const messageContexts = accumulateMessageContexts(
      historyMessageContextsRef.current.get(id) ?? new Map(),
      data.messageContexts,
    )
    historyMessageContextsRef.current.set(id, messageContexts)
    historySessionIdsRef.current.set(id, responseSessionId)
    const detailEpoch = data.page.projection === COMPACT_HISTORY ? result.epoch : null
    setToolDetailViews(prev => {
      if (!responseSessionId || !detailEpoch) return omitToolDetailView(prev, id)
      const current = prev[id]
      return current?.sessionId === responseSessionId && current.epoch === detailEpoch
        ? prev : { ...prev, [id]: { sessionId: responseSessionId, epoch: detailEpoch } }
    })
    historyHardResetRef.current.delete(id)
    historyModesRef.current.set(id, "v2")
    setHasEarlierMessages((prev) =>
      historyLifecycleRef.current.canRun(id)
        && isCurrentHistoryGeneration(loadGenerationRef.current, id, generation)
        ? { ...prev, [id]: result.hasEarlier }
        : prev)
    if (!historyLifecycleRef.current.canRun(id)
      || !isCurrentHistoryGeneration(loadGenerationRef.current, id, generation))
      return "stale"
    setHeldEvents(prev => heldFromOverlays(prev, id, data.overlays))
    if (isClosed(data.discussion.status)) {
      upsertArchivedDiscussion(data.discussion)
    } else if (runtimeRead && runtimeReadIsCurrent(id, runtimeRead)) {
      if (responseSessionId !== runtimeRead.sessionId) {
        clearStreamingLatch(id)
        clearQuestion(id, null)
        delete activeObservedAfterSendRef.current[id]
      }
      upsertDiscussion(data.discussion)
      hydrateRuntime(id, data.session, { ...runtimeRead, sessionId: responseSessionId })
    }

    commitLiveWindow(id, generation, data.discussion, hardResetPending || sessionChanged || epochChanged)
    return "committed"
  }, [closeReadingWindow, commitLiveWindow, durableTranscriptPager, transcriptAccumulator, hydrateRuntime, runtimeReadIsCurrent, clearStreamingLatch, clearQuestion])

  readingHostRef.current = {
    live: id => {
      const pager = durableTranscriptPagersRef.current.get(id)
      if (!pager || !historyLifecycleRef.current.canRun(id) || historyModesRef.current.get(id) !== "v2") return null
      const { epoch, records } = pager.current()
      return {
        epoch, sessionId: historySessionIdsRef.current.get(id) ?? null,
        holds: uid => records.some(record => record.messageUid === uid) || findFocusBlockIndex(messagesRef.current[id] ?? [], uid) >= 0,
      }
    },
    read: async (id, direction, at) => {
      const data = await historyReader.read(await historyReader.profile(), id, HISTORY_PAGE_LIMIT, direction, at)
      return isHistoryPageResponse(data) ? data : null
    },
    project: projectStretch,
    join: (id, stretch) => {
      const pager = durableTranscriptPagersRef.current.get(id)
      const discussion = resolveKnownDiscussion(discussionsRef.current, archivedDiscussionsRef.current, id)
      if (!pager || !discussion || !pager.joinOlderWindow(stretch.pager.current())) return false
      // Where both hold a row the live window's copy is the newer one.
      historyOverlaysRef.current.set(id, new Map([...stretch.overlays, ...historyOverlaysRef.current.get(id) ?? []]))
      historyMessageContextsRef.current.set(id, new Map([...stretch.contexts, ...historyMessageContextsRef.current.get(id) ?? []]))
      const { hasEarlier } = pager.current()
      setHasEarlierMessages(prev => ({ ...prev, [id]: hasEarlier }))
      setHistoryLoadFailures(prev => clearHistoryLoadFailure(prev, id, "earlier"))
      // The current read, finished or in flight, keeps its number: its answer still belongs to this window.
      commitLiveWindow(id, loadGenerationRef.current[id] ?? 0, discussion)
      return true
    },
  }

  const loadMessagesUncoalesced = useCallback(async (
    id: string,
    tail = INITIAL_HISTORY_TAIL,
    force = false,
    sessionIdOverride?: string | null,
    preferDiscussionApi = false,
  ) => {
    if (!historyLifecycleRef.current.canRun(id)) return
    if (!force && loadedRef.current.has(id)) return

    const currentDiscussion = resolveKnownDiscussion(
      discussionsRef.current,
      archivedDiscussionsRef.current,
      id,
    )
    if (!currentDiscussion) return
    // An accepted-message event can beat the POST response that updates the
    // shared discussion record with a newly-created session id. Carrying the
    // event's id into this revalidation avoids a timing-dependent empty load.
    const disc = sessionIdOverride && sessionIdOverride !== currentDiscussion.sessionId
      ? { ...currentDiscussion, sessionId: sessionIdOverride }
      : currentDiscussion

    setLoadingDiscussionIds(prev => prev[id] ? prev : { ...prev, [id]: true })
    loadedRef.current.add(id)
    const generation = (loadGenerationRef.current[id] ?? 0) + 1
    const runtimeRead = captureRuntimeRead(id)
    loadGenerationRef.current[id] = generation
    const accumulator = transcriptAccumulator(id)
    accumulator.startSnapshot(generation)
    const isCurrentLoad = () => loadGenerationRef.current[id] === generation
    const commitMessages = (authoritative: MessageBlock[], cursor?: TranscriptCursor | null) => {
      if (!isCurrentLoad()) return
      setHistoryLoadFailures((prev) => clearHistoryLoadFailure(prev, id, "initial"))
      setMessages((prev) => {
        if (!isCurrentLoad()) return prev
        const current = prev[id] ?? []
        const reconciled = accumulator.commitSnapshot(generation, authoritative, cursor).messages
        const reconciledIds = new Set(reconciled.map(message => message.id))
        const authoritativeUserContent = new Set(reconciled
          .filter(message => message.role === "user")
          .map(message => stripContextXml(message.parts[0]?.content ?? "")))
        // Product-local overlays are not transcript arbitration: ambient Nova
        // events and newly admitted user/error blocks can race the HTTP read.
        const overlays = current.filter(message => !reconciledIds.has(message.id) && (
          (typeof message.metadata?.source === "string" && message.metadata.source.startsWith("event:"))
          || (message.role === "user"
            && !authoritativeUserContent.has(stripContextXml(message.parts[0]?.content ?? "")))
          || message.id.startsWith("error-")
        ))
        const merged = [...reconciled, ...overlays].sort(byTimestamp)
        return { ...prev, [id]: merged }
      })
    }
    const commitHistory = (hasEarlier: boolean) => {
      if (!isCurrentLoad()) return
      legacyHistoryTailRef.current[id] = tail
      setHasEarlierMessages((prev) => ({ ...prev, [id]: hasEarlier }))
    }
    const recordNewestFailure = (failure: HistoryLoadFailure) => {
      if (!isCurrentLoad() || !historyLifecycleRef.current.canRun(id)) return
      // Blocks projected from live stream events alone are not a loaded
      // transcript. Only a committed durable window may stay quiet on failure.
      const durableWindowLoaded = durableTranscriptPagersRef.current.get(id)?.current().newestCursor != null
      setHistoryLoadFailures((prev) => recordHistoryLoadFailure(
        prev,
        id,
        "initial",
        failure,
        durableWindowLoaded && failure.code !== "history_compact_unavailable",
      ))
    }
    try {
      if (historyModesRef.current.get(id) !== "legacy") {
        const pager = durableTranscriptPager(id)
        pager.startNewestPage(generation)
        let profile: Awaited<ReturnType<typeof historyReader.profile>> | undefined
        try {
          profile = await historyReader.profile()
          const data = await historyReader.read(profile, id, HISTORY_PAGE_LIMIT, "newest")
          if (!isHistoryPageResponse(data)) {
            // A 200 response without the V2 envelope is a capability mismatch,
            // not a partially valid page. Fall back as one complete legacy path.
            historyModesRef.current.set(id, "legacy")
            historyOverlaysRef.current.delete(id)
            historyMessageContextsRef.current.delete(id)
          } else {
            const commit = commitHistoryPage(id, generation, data, "newest", undefined, runtimeRead)
            if (commit !== "committed") loadedRef.current.delete(id)
            if (commit === "invalid") recordNewestFailure(INVALID_HISTORY_PAGE_FAILURE)
            // The page carries no control state. A pending control waits only on an
            // active session; an open one here must also be checked against it.
            const pageSessionId = data.session?.id
            if (commit === "committed" && pageSessionId && !isClosed(data.discussion.status)
              && mayHoldPendingControls(data.session?.status, questionStatesRef.current[id]))
              void readPendingQuestions(id, pageSessionId)
            return
          }
        } catch (error) {
          if (profile === "standard" && error instanceof ApiError && error.status === 404) {
            historyModesRef.current.set(id, "legacy")
            historyOverlaysRef.current.delete(id)
            historyMessageContextsRef.current.delete(id)
          } else {
            // V2 server errors preserve the loaded window. Never reinterpret a
            // failed cursor/page response as an old rolling-tail snapshot.
            loadedRef.current.delete(id)
            recordNewestFailure(describeHistoryLoadFailure(error))
            return
          }
        }
      }

      if ((disc?.type === "live" || disc?.type === "heartbeat") && disc?.sessionId) {
        // LIVE + heartbeat: merge session messages (chat) with Nova API messages
        // (events — tick digests are events in the heartbeat's stream)
        let sessionMsgs: MessageBlock[] = []
        let sessionHasEarlier = false
        let sessionCursor: TranscriptCursor | null = null
        try {
          const data = await api.get<{ session: { id: string; status?: string; stopReason?: string; title?: string }; messages: PersistedMessage[]; transcript?: TranscriptCursor; pendingQuestions?: unknown }>(`/ai-session/sessions/${disc.sessionId}?tail=${tail}`)
          if (isCurrentLoad()) {
            hydrateRuntime(id, data.session, runtimeRead)
            hydratePendingQuestions(id, data.session.id, data.pendingQuestions, runtimeRead)
          }
          if (data.messages?.length) {
            sessionMsgs = filterInternalBootstrapBlock(
              rebuildNovaBlocks(data.messages),
              disc.setupBootstrapMessageUid,
            )
            sessionHasEarlier = data.messages.length >= tail
            sessionCursor = data.transcript ?? null
          }
        } catch {}

        let apiMsgs: MessageBlock[] = []
        let apiHasEarlier = false
        try {
          const data = await api.get<{ discussion: DiscussionInfo; messages: DiscussionMessage[] }>(`/api/apps/nova/discussions/${id}?tail=${tail}`)
          if (data.messages?.length) {
            apiHasEarlier = data.messages.length >= tail
            apiMsgs = toChatMessages(data.messages)
          }
        } catch {}

        // Nova API messages first: when both stores hold the same logical
        // message (shared uid), the Nova copy wins dedup — it carries the
        // source metadata that drives event rendering. Order on screen is
        // unaffected (the merge re-sorts by timestamp below).
        const merged = mergeDiscussionAndSessionBlocks(apiMsgs, sessionMsgs, stripContextXml)

        commitMessages(cleanMessages(merged, eventResolver), sessionCursor)
        commitHistory(sessionHasEarlier || apiHasEarlier)
        return
      }

      // An accepted user-message event is published only after Nova has stored
      // its canonical bridge record. Read that endpoint first for convergence:
      // the raw Compute transcript can legitimately lag the accepted send.
      if (preferDiscussionApi) {
        try {
          const data = await api.get<{ discussion: DiscussionInfo; messages: DiscussionMessage[] }>(`/api/apps/nova/discussions/${id}?tail=${tail}`)
          let sessionMsgs: MessageBlock[] = []
          let sessionHasEarlier = false
          let sessionCursor: TranscriptCursor | null = null
          if (disc.sessionId) {
            try {
              const session = await api.get<{ session: { id: string; status?: string; stopReason?: string; title?: string; supportsSteering?: boolean; supportsRollback?: boolean; backgroundTasks?: BackgroundTaskInfo[] }; messages: PersistedMessage[]; transcript?: TranscriptCursor; pendingQuestions?: unknown }>(`/ai-session/sessions/${disc.sessionId}?tail=${tail}`)
              if (isCurrentLoad()) {
                hydrateRuntime(id, session.session, runtimeRead)
                hydratePendingQuestions(id, session.session.id, session.pendingQuestions, runtimeRead)
              }
              if (session.messages?.length) {
                sessionMsgs = filterInternalBootstrapBlock(
                  rebuildNovaBlocks(session.messages),
                  disc.setupBootstrapMessageUid,
                )
                sessionHasEarlier = session.messages.length >= tail
                sessionCursor = session.transcript ?? null
              }
            } catch {
              // The authorized discussion projection remains a safe fallback.
            }
          }
          const merged = mergeDiscussionAndSessionBlocks(
            toChatMessages(data.messages ?? []),
            sessionMsgs,
            stripContextXml,
          )
          commitMessages(cleanMessages(merged, eventResolver), sessionCursor)
          commitHistory(data.messages.length >= tail || sessionHasEarlier)
          return
        } catch {
          // Preserve the ordinary raw-session fallback if the canonical read
          // itself is temporarily unavailable.
        }
      }

      if (disc?.sessionId) {
        try {
          const data = await api.get<{ session: { id: string; status?: string; stopReason?: string; title?: string }; messages: PersistedMessage[]; transcript?: TranscriptCursor; pendingQuestions?: unknown }>(`/ai-session/sessions/${disc.sessionId}?tail=${tail}`)
          if (isCurrentLoad()) {
            hydrateRuntime(id, data.session, runtimeRead)
            hydratePendingQuestions(id, data.session.id, data.pendingQuestions, runtimeRead)
          }
          if (data.messages?.length) {
            const sessionMsgs = filterInternalBootstrapBlock(
              rebuildNovaBlocks(data.messages),
              disc.setupBootstrapMessageUid,
            )
            let discussionMsgs: MessageBlock[] = []
            let discussionHasEarlier = false
            try {
              const projected = await api.get<{ discussion: DiscussionInfo; messages: DiscussionMessage[] }>(`/api/apps/nova/discussions/${id}?tail=${tail}`)
              discussionMsgs = toChatMessages(projected.messages ?? [])
              discussionHasEarlier = projected.messages.length >= tail
            } catch {
              // Raw session history remains authoritative when the discussion
              // projection is temporarily unavailable.
            }
            const merged = mergeDiscussionAndSessionBlocks(
              discussionMsgs,
              sessionMsgs,
              stripContextXml,
            )
            commitMessages(cleanMessages(merged, eventResolver), data.transcript)
            commitHistory(data.messages.length >= tail || discussionHasEarlier)
            return
          }
        } catch {
          // A failed history read says nothing about provider lifecycle. Auth,
          // network, and overloaded-store failures must not fan out into
          // session resumes. Fall through to Nova's durable projection;
          // stopped sessions resume only on the user's own send.
        }
      }

      try {
        const data = await api.get<{ discussion: DiscussionInfo; messages: DiscussionMessage[] }>(`/api/apps/nova/discussions/${id}?tail=${tail}`)
        commitMessages(cleanMessages(toChatMessages(data.messages ?? []), eventResolver))
        commitHistory(data.messages.length >= tail)
      } catch { /* discussion not found */ }
    } finally {
      if (isCurrentLoad()) setLoadingDiscussionIds(prev => withoutFlag(prev, id))
    }
  }, [commitHistoryPage, durableTranscriptPager, eventResolver, historyReader, transcriptAccumulator, hydratePendingQuestions, readPendingQuestions])

  const loadMessages = useCallback((
    id: string,
    tail = INITIAL_HISTORY_TAIL,
    force = false,
    sessionIdOverride?: string | null,
    preferDiscussionApi = false,
  ) => snapshotCoordinatorRef.current.run(id, () =>
    loadMessagesUncoalesced(id, tail, force, sessionIdOverride, preferDiscussionApi),
    force,
  ), [loadMessagesUncoalesced])

  /** Catch up from the retained newest outer cursor without replacing history. */
  const catchUpMessages = useCallback((
    id: string,
    sessionIdOverride?: string | null,
    preferDiscussionApi = false,
  ) => {
    if (!historyLifecycleRef.current.canRun(id)) return Promise.resolve()
    const pager = durableTranscriptPagersRef.current.get(id)
    if (!pager || historyRevalidationDirection(
      historyModesRef.current.get(id),
      pager?.current().newestCursor,
    ) !== "after") {
      const tail = legacyHistoryTailRef.current[id] ?? INITIAL_HISTORY_TAIL
      return loadMessages(id, tail, true, sessionIdOverride, preferDiscussionApi)
    }
    const activePager = pager

    return snapshotCoordinatorRef.current.run(id, async () => {
      if (!historyLifecycleRef.current.canRun(id)) return
      loadedRef.current.add(id)
      while (true) {
        const requestId = (loadGenerationRef.current[id] ?? 0) + 1
        const runtimeRead = captureRuntimeRead(id)
        loadGenerationRef.current[id] = requestId
        const expectedCursor = activePager.startNewerPage(requestId)
        if (!expectedCursor) return
        transcriptAccumulator(id).startSnapshot(requestId)
        try {
          const data = await historyReader.read(await historyReader.profile(), id, HISTORY_PAGE_LIMIT, "after", expectedCursor)
          if (!isHistoryPageResponse(data)) {
            loadedRef.current.delete(id)
            return
          }
          if (historySessionIdsRef.current.has(id)
            && historySessionIdsRef.current.get(id) !== historyResponseSessionId(data)) {
            resetHistoryPaging(id)
            loadedRef.current.delete(id)
            void loadMessages(id, INITIAL_HISTORY_TAIL, true, sessionIdOverride)
            return
          }
          const commit = commitHistoryPage(id, requestId, data, "after", expectedCursor, runtimeRead)
          // A forward catch-up carries no control state either: after a phone
          // app switch the question or approval that parked meanwhile only shows in the
          // session read, exactly as after a full reload.
          const pageSessionId = data.session?.id
          if (commit === "committed" && pageSessionId && !isClosed(data.discussion.status)
            && mayHoldPendingControls(data.session?.status, questionStatesRef.current[id]))
            void readPendingQuestions(id, pageSessionId)
          if (commit !== "committed") {
            loadedRef.current.delete(id)
            if (commit === "invalid") {
              // An unverifiable catch-up page leaves an unknown hole after the
              // loaded window. Recover like a stale cursor: one fresh newest page.
              resetHistoryPaging(id)
              void loadMessages(id, INITIAL_HISTORY_TAIL, true, sessionIdOverride)
            }
            return
          }
          if (!activePager.current().hasLater) return
        } catch (error) {
          loadedRef.current.delete(id)
          if (error instanceof ApiError && error.status === 409
            && (error.code === "history_cursor_stale" || error.code === "history_cursor_mismatch")) {
            resetHistoryPaging(id)
            // Queue a fresh newest page behind this stale anchored request.
            void loadMessages(id, INITIAL_HISTORY_TAIL, true, sessionIdOverride)
          } else if (historyLifecycleRef.current.canRun(id) && isCurrentHistoryGeneration(loadGenerationRef.current, id, requestId)) {
            const failure = describeHistoryLoadFailure(error)
            if (failure.code === "history_compact_unavailable")
              setHistoryLoadFailures(prev => recordHistoryLoadFailure(prev, id, "initial", failure))
          }
          return
        }
      }
    }, true)
  }, [commitHistoryPage, historyReader, loadMessages, readPendingQuestions, resetHistoryPaging, transcriptAccumulator])

  const loadEarlierMessages = useCallback(async (id: string) => {
    if (!historyLifecycleRef.current.canRun(id)) return
    if (loadingEarlierRef.current.has(id) || !hasEarlierMessages[id]) return
    loadingEarlierRef.current.add(id)
    setLoadingEarlierDiscussionIds(prev => ({ ...prev, [id]: true }))
    try {
      if (historyModesRef.current.get(id) === "v2") {
        await snapshotCoordinatorRef.current.run(id, async () => {
          if (!historyLifecycleRef.current.canRun(id)) return
          const pager = durableTranscriptPager(id)
          const requestId = (loadGenerationRef.current[id] ?? 0) + 1
          const runtimeRead = captureRuntimeRead(id)
          loadGenerationRef.current[id] = requestId
          const expectedCursor = pager.startOlderPage(requestId)
          if (!expectedCursor || !pager.current().hasEarlier) return
          transcriptAccumulator(id).startSnapshot(requestId)
          try {
            const data = await historyReader.read(await historyReader.profile(), id, HISTORY_PAGE_LIMIT, "before", expectedCursor)
            if (!isHistoryPageResponse(data)) return
            if (historySessionIdsRef.current.has(id)
              && historySessionIdsRef.current.get(id) !== historyResponseSessionId(data)) {
              resetHistoryPaging(id)
              loadedRef.current.delete(id)
              void loadMessages(id, INITIAL_HISTORY_TAIL, true)
              return
            }
            if (commitHistoryPage(id, requestId, data, "before", expectedCursor, runtimeRead) === "invalid")
              setHistoryLoadFailures((prev) => recordHistoryLoadFailure(
                prev,
                id,
                "earlier",
                INVALID_HISTORY_PAGE_FAILURE,
              ))
          } catch (error) {
            if (error instanceof ApiError && error.status === 409
              && (error.code === "history_cursor_stale" || error.code === "history_cursor_mismatch")) {
              resetHistoryPaging(id)
              loadedRef.current.delete(id)
              // Queue a newest-page recovery behind this anchored request.
              void loadMessages(id, INITIAL_HISTORY_TAIL, true)
            } else if (historyLifecycleRef.current.canRun(id)
              && isCurrentHistoryGeneration(loadGenerationRef.current, id, requestId)) {
              setHistoryLoadFailures((prev) => recordHistoryLoadFailure(
                prev,
                id,
                "earlier",
                describeHistoryLoadFailure(error),
              ))
            }
          }
        })
        return
      }

      const currentTail = legacyHistoryTailRef.current[id] ?? INITIAL_HISTORY_TAIL
      if (currentTail >= MAX_HISTORY_TAIL) {
        setHasEarlierMessages((prev) => ({ ...prev, [id]: false }))
        return
      }
      const nextTail = Math.min(MAX_HISTORY_TAIL, currentTail + HISTORY_TAIL_STEP)
      await loadMessages(id, nextTail, true)
    } finally {
      loadingEarlierRef.current.delete(id)
      setLoadingEarlierDiscussionIds(prev => withoutFlag(prev, id))
    }
  }, [commitHistoryPage, durableTranscriptPager, hasEarlierMessages, historyReader, loadMessages, resetHistoryPaging, transcriptAccumulator])

  /** Reloads every viewed discussion (the centre first); the name predates anchored panes. */
  const reloadActiveMessages = useCallback((force?: boolean) => {
    for (const id of viewedDiscussionIds(viewedSet())) {
      if (!force && streamingRef.current[id]) continue
      loadedRef.current.delete(id)
      if (force && historyModesRef.current.get(id) === "v2")
        void catchUpMessages(id)
      else
        void loadMessages(id)
    }
  }, [catchUpMessages, loadMessages, viewedSet])

  const retryHistoryLoad = useCallback((id: string) => {
    if (!historyLifecycleRef.current.canRun(id)) return Promise.resolve()
    loadedRef.current.delete(id)
    return loadMessages(id, INITIAL_HISTORY_TAIL, true)
  }, [loadMessages])

  /**
   * Show a discussion: an archived one may load again, a loaded one catches up
   * from its cursor (else loads), then what it holds is acknowledged as read.
   * The centre's selection and anchored panes both open through here.
   */
  const openDiscussion = useCallback((id: string) => {
    const known = resolveKnownDiscussion(
      discussionsRef.current,
      archivedDiscussionsRef.current,
      id,
    )
    if (known && isClosed(known.status)) historyLifecycleRef.current.revive(id)
    // A discussion opens at its live end.
    closeReadingWindow(id)
    startTransition(() => {
      // Render an already loaded discussion immediately, then revalidate its
      // current tail. WebSocket delivery is best-effort across mobile suspend
      // and network handoffs; revisiting a cached discussion is the durable
      // recovery boundary for any messages or tool calls missed in between.
      const wasLoaded = loadedRef.current.has(id)
      const tail = legacyHistoryTailRef.current[id] ?? INITIAL_HISTORY_TAIL
      const revision = known?.conversationRevision ?? 0
      const pager = durableTranscriptPagersRef.current.get(id)
      const refresh = shouldCatchUpHistory(
        historyModesRef.current.get(id),
        pager?.current().newestCursor,
        wasLoaded,
      )
        ? catchUpMessages(id)
        : loadMessages(id, tail, false)
      void refresh
        .then(() => acknowledgeRead(id, revision))
    })
  }, [acknowledgeRead, catchUpMessages, closeReadingWindow, loadMessages])

  const selectDiscussion = useCallback((id: string) => {
    const previousId = activeIdRef.current
    setHistoryLoadFailures((prev) => {
      const withoutPrevious = previousId ? clearHistoryLoadFailure(prev, previousId) : prev
      return clearHistoryLoadFailure(withoutPrevious, id)
    })
    const known = resolveKnownDiscussion(
      discussionsRef.current,
      archivedDiscussionsRef.current,
      id,
    )
    setActiveDiscussionId(id)
    if (!known) {
      setResolvingDiscussionId(id)
      void api.get<{ discussion: DiscussionInfo }>(
        `/api/apps/nova/discussions/${encodeURIComponent(id)}?tail=0`,
      ).then(data => {
        historyLifecycleRef.current.revive(id)
        if (isClosed(data.discussion.status)) upsertArchivedDiscussion(data.discussion)
        else upsertDiscussion(data.discussion)
      }).catch(() => {
        // Missing and unauthorized deep links remain selected but unresolved.
      }).finally(() => setResolvingDiscussionId(current => current === id ? null : current))
    }
    openDiscussion(id)
  }, [openDiscussion])

  const clearDiscussionSelection = useCallback(() => {
    const previousId = activeIdRef.current
    if (previousId)
      setHistoryLoadFailures((prev) => clearHistoryLoadFailure(prev, previousId))
    setActiveDiscussionId(null)
  }, [])

  const visibleDiscussions = useMemo(
    () => discussions.filter((d) => !dismissedIds.has(d.id) && !isClosed(d.status)),
    [discussions, dismissedIds],
  )
  const archivedDiscussions = useMemo(() => {
    const known = new Set(archiveState.items.map(item => item.id))
    const localClosing = discussions.filter(item => isClosed(item.status) && !known.has(item.id))
    return [...localClosing, ...archiveState.items]
  }, [archiveState.items, discussions])

  // Every viewed discussion loads once the list knows it (a deep link can arrive before the list).
  useEffect(() => {
    for (const id of viewedDiscussionIds({ centreId: activeDiscussionId, viewedIds })) {
      if (!loadedRef.current.has(id)) loadMessages(id)
    }
  }, [discussions, archiveState.knownItems, activeDiscussionId, viewedIds, loadMessages])

  const createDiscussion = useCallback(async (
    agentId?: string,
    qualityTier?: string,
    provider?: string,
    options?: { idempotencyKey?: string; nodeId?: string | null },
  ) => {
    setIsSpawning(true)
    try {
      const d = await api.post<DiscussionInfo>("/api/apps/nova/discussions",
        newDiscussionBody(agentId, qualityTier, provider, options))
      historyLifecycleRef.current.revive(d.id)
      // The creation websocket can beat the HTTP response and insert a sparse
      // placeholder. Always replace it with the authoritative returned record
      // so every surface gets the entity and session ids needed for chat.
      upsertDiscussion(d)
      setActiveDiscussionId(d.id)
      setMessages((prev) => ({ ...prev, [d.id]: [] }))
      loadedRef.current.add(d.id)
      return d
    } finally {
      setIsSpawning(false)
    }
  }, [])

  /**
   * Resume a stopped discussion's session ahead of a user send. Skipped when the
   * live session is already running or RedCompute auto-resumes it on send; the
   * server resume is idempotent for a session a stale view still shows stopped.
   */
  const resumeForSend = useCallback(async (disc: DiscussionInfo) => {
    const live = await api.get<{ session?: { status?: string; stopReason?: string | null } }>(
      `/ai-session/sessions/${disc.sessionId}?tail=0`,
    ).catch(() => null)
    if (live?.session && !sendNeedsExplicitResume(live.session.status, live.session.stopReason)) return
    const result = await api.post<{ sessionId: string | null; status: DiscussionInfo["status"] }>(
      `/api/apps/nova/discussions/${disc.id}/resume`,
    )
    upsertDiscussion({ ...disc, sessionId: result.sessionId, status: result.status })
    // Resumed by the person's own send: no longer stopped, so the composer is back to its usual placeholder.
    recordStopReason(disc.id, "Idle")
  }, [upsertDiscussion, recordStopReason])

  const deliverMessage = useCallback(async (
    discussionId: string,
    content: string,
    images?: ImageAttachment[],
    options?: SendOptions,
    input?: ChatInputPart[],
    attachments?: UploadedAttachment[],
  ) => {
    const disc = discussionsRef.current.find((d) => d.id === discussionId)
    if (!disc) return

    // The shared queue has already rendered the outgoing bubble. For an idle
    // send, show the running state in the same render cycle instead of waiting
    // for HTTP admission and a later provider lifecycle event.
    // One the page found in its own store may have been answered long ago, so it waits for the answer.
    const locallyStartedTurn = !!options?.idempotencyKey && !options.recovered && !streamingRef.current[discussionId]
    if (locallyStartedTurn) {
      runtimeReadGenerationRef.current[discussionId] = (runtimeReadGenerationRef.current[discussionId] ?? 0) + 1
      lastSendAtRef.current[discussionId] = Date.now()
      activeObservedAfterSendRef.current[discussionId] = false
      latchStreaming(discussionId)
      setDiscussions((prev) =>
        prev.map((d) => d.id === discussionId ? { ...d, status: "thinking" as const } : d)
      )
    }
    const admissionRead = captureRuntimeRead(discussionId)

    // A stopped session resumes on the user's own send, never on an automated
    // injection or on a message the page found in its store: the server refuses
    // that one unless it already has it. Failure throws so the shared queue
    // keeps the message as failed.
    if (disc.status === "stopped" && disc.sessionId && !options?.recovered) {
      try {
        await resumeForSend(disc)
      } catch (error) {
        if (locallyStartedTurn && runtimeReadIsCurrent(discussionId, admissionRead)) clearStreamingLatch(discussionId)
        setDiscussions((prev) =>
          prev.map((d) => d.id === discussionId && d.status === "thinking" ? { ...d, status: "stopped" as const } : d)
        )
        throw error
      }
    }

    const displayContent = options?.displayContent ?? (
      content
        .replace(/<nova-context[\s\S]*?<\/nova-context>\s*/g, "")
        .replace(/<nova-prior-messages?[\s\S]*?<\/nova-prior-messages?>\s*/g, "")
        .trim()
      || attachments?.map(attachment => attachment.name).join(", ")
      || (images?.length ? "Image" : "New discussion")
    )

    if (!disc.title && disc.messageCount === 0) {
      const title = displayContent.length > 60 ? displayContent.slice(0, 59) + "…" : displayContent
      setDiscussions((prev) =>
        prev.map((d) => d.id === discussionId ? { ...d, title, titleSource: "fallback" } : d)
      )
      api.put<DiscussionInfo>(
        `/api/apps/nova/discussions/${discussionId}/title/fallback`,
        { title },
      ).then(upsertDiscussionMetadata).catch(() => {})
    }

    type Admission = {
      success: boolean
      accepted: boolean
      /** The discussion already had this message: nothing was sent or started. */
      existing?: boolean
      sessionId?: string
      disposition: "queued" | "delivered"
      queueItemId?: string | null
      queue?: ChatQueueSummary
      metadata?: Record<string, unknown>
      messageUid?: string | null
    }

    // The server looks for an earlier copy of this message only in what it recorded since. An age, not a
    // time: the two clocks need not agree.
    const sentAt = Date.parse(options?.createdAt ?? "")
    const ageMs = Number.isNaN(sentAt) ? undefined : Math.max(0, Date.now() - sentAt)
    // The attachments' names and types are only shown if this message has to wait for a session.
    const body = input
      ? { input, inputMethod: options?.inputMethod, delivery: options?.delivery, displayContent, messageUid: options?.messageUid, ageMs,
          attachments: attachments?.map(({ id, kind, name, mediaType, size }) => ({ id, kind, name, mediaType, size })) }
      : { content, images, inputMethod: options?.inputMethod, delivery: options?.delivery, displayContent, messageUid: options?.messageUid, ageMs }
    let res: Admission
    try {
      res = options?.idempotencyKey
        ? await api.postWithHeaders<Admission>(
            `/api/apps/nova/discussions/${discussionId}/message`, body,
            { "X-Idempotency-Key": options.idempotencyKey },
          )
        : await api.post<Admission>(`/api/apps/nova/discussions/${discussionId}/message`, body)
    } catch (error) {
      if (locallyStartedTurn && runtimeReadIsCurrent(discussionId, admissionRead)) clearStreamingLatch(discussionId)
      if (error instanceof ApiError && error.code === "maintenance_draining")
        environment.window.dispatchEvent(new Event("nova:maintenance-refresh"))
      // Refused because the session is stopped and this copy was stale: show it stopped so the next send resumes first.
      if (error instanceof ApiError && error.status === 409 && error.code === SESSION_STOPPED_CODE)
        setDiscussions((prev) => applySendRefusedAsStopped(prev, discussionId))
      throw error
    }

    if (res.sessionId && res.sessionId !== disc.sessionId && runtimeReadIsCurrent(discussionId, admissionRead)) {
      setDiscussions((prev) =>
        prev.map((d) => d.id === discussionId ? { ...d, sessionId: res.sessionId! } : d)
      )
    }

    if (res.disposition === "delivered" && !res.existing) {
      // Actual delivery also supersedes an older admission's lifecycle read,
      // including when the optimistic latch was already set by that send.
      runtimeReadGenerationRef.current[discussionId] = (runtimeReadGenerationRef.current[discussionId] ?? 0) + 1
      // The shared remote queue owns the immediately visible outgoing bubble.
      // Direct callers without its idempotency identity retain the legacy append.
      if (!options?.idempotencyKey) {
        const userMsg: MessageBlock = {
          id: res.messageUid ?? crypto.randomUUID(),
          role: "user",
          parts: [{ type: "text", content: displayContent, images, attachments }],
          timestamp: new Date().toISOString(),
          ...(res.metadata ? { metadata: res.metadata } : {}),
        }
        setMessages((prev) => {
          const current = prev[discussionId] ?? []
          return current.some(message => message.id === userMsg.id)
            ? prev
            : { ...prev, [discussionId]: [...current, userMsg] }
        })
      }
      lastSendAtRef.current[discussionId] = Date.now()
      activeObservedAfterSendRef.current[discussionId] = false
      latchStreaming(discussionId)
      setInterrupting((prev) => ({ ...prev, [discussionId]: false }))
      setResumePending((prev) => ({ ...prev, [discussionId]: false }))
      setDiscussions((prev) =>
        prev.map((d) => d.id === discussionId ? { ...d, status: "thinking" as const } : d)
      )
    }
    // Saved for after an update, with no session anywhere: nothing runs and there is no session to ask.
    if (locallyStartedTurn && res.disposition === "queued" && !admissionRead.sessionId && !res.sessionId
      && runtimeReadIsCurrent(discussionId, admissionRead)) {
      delete lastSendAtRef.current[discussionId]
      clearStreamingLatch(discussionId)
      setDiscussions(prev => applySavedWithoutSession(prev, discussionId))
    }
    // Waiting confirms that admission did not start this optimistic turn, and so
    // does a message the discussion already had. But maintenance can also pause
    // input to an already Active provider. Resolve
    // that distinction from one authorized exact-session snapshot. Do not delay
    // the shared queue acknowledgement or repeatedly poll a blocked input.
    if (locallyStartedTurn && (res.existing || res.disposition === "queued"
      && (res.queue?.state === "waiting_for_session" || !!res.queue?.blockedReason))
      && admissionRead.sessionId && (!res.sessionId || res.sessionId === admissionRead.sessionId)
      && runtimeReadIsCurrent(discussionId, admissionRead)) {
      void api.get<{ session?: { id: string; status?: string; stopReason?: string | null } }>(
        `/ai-session/sessions/${admissionRead.sessionId}`,
      ).then(({ session }) => {
        if (!runtimeReadIsCurrent(discussionId, admissionRead) || session?.id !== admissionRead.sessionId) return
        if (session.status === "Idle") {
          // Bypass only this send's pre-Active grace. Questions, restart/start
          // state and any newer observed work retain their established owners.
          if (activeObservedAfterSendRef.current[discussionId]
            || pendingQuestionsRef.current[discussionId] || resumePendingRef.current[discussionId]) return
          delete lastSendAtRef.current[discussionId]
          clearStreamingLatch(discussionId)
          setDiscussions(prev => applySessionStatus(prev, discussionId, "Idle"))
        } else {
          hydrateRuntime(discussionId, session, admissionRead)
        }
      }).catch(() => { /* Unavailable lifecycle evidence cannot establish Idle. */ })
    }
    return res
  }, [clearStreamingLatch, latchStreaming, captureRuntimeRead, runtimeReadIsCurrent, hydrateRuntime, resumeForSend])

  const sendMessage = useCallback((discussionId: string, content: string, images?: ImageAttachment[], options?: SendOptions) =>
    deliverMessage(discussionId, content, images, options), [deliverMessage])

  const sendInput = useCallback((discussionId: string, input: ChatInputPart[], attachments: UploadedAttachment[], options?: SendOptions) => {
    const content = input
      .filter((part): part is Extract<ChatInputPart, { type: "text" }> => part.type === "text")
      .map(part => part.text)
      .join("\n")
    return deliverMessage(discussionId, content, undefined, options, input, attachments)
  }, [deliverMessage])

  /** Stop one background task. Its terminal state arrives as a `task` record and session.updated. */
  // A rollback moved the transcript to a new epoch, so what is held here is from before it. What
  // is on screen stays until the newest page replaces it.
  const reloadAfterRollback = useCallback((discussionId: string) => {
    resetHistoryPaging(discussionId)
    loadedRef.current.delete(discussionId)
    return loadMessages(discussionId, INITIAL_HISTORY_TAIL, true)
  }, [loadMessages, resetHistoryPaging])

  /** Rejects with the server's own words. Says what to give back to the composer. */
  const rollbackDiscussion = useCallback(async (discussionId: string, messageUid: string) => {
    const result = await api.post<{ restoredText?: string | null; discussion: DiscussionInfo }>(
      `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/rollback`,
      { messageUid },
    )
    await reloadAfterRollback(discussionId)
    return { restoredText: result.restoredText }
  }, [reloadAfterRollback])

  const stopBackgroundTask = useCallback(async (discussionId: string, taskId: string) => {
    const disc = discussionsRef.current.find((d) => d.id === discussionId)
    if (!disc?.sessionId) return
    await api.post(`/ai-session/sessions/${disc.sessionId}/background-tasks/${encodeURIComponent(taskId)}/stop`)
  }, [])

  const interruptDiscussion = useCallback(async (discussionId: string) => {
    const disc = discussionsRef.current.find((d) => d.id === discussionId)
    if (!disc?.sessionId) return
    try {
      const res = await api.post<{ interrupted: boolean; reason?: string }>(
        `/ai-session/sessions/${disc.sessionId}/interrupt`
      )
      // A refused interrupt ("NotActive") means the server has no running turn
      // — and it emits no stream event to say so, because from its side nothing
      // happened. `streaming` is a latch fed only by pushed events, so if one
      // was ever missed there is otherwise nothing left to clear it: the
      // composer shows "Responding…" over an idle session and the message queue
      // holds forever, with stop as the only escape hatch and stop doing
      // nothing. Believe the server and unlatch here.
      if (!res?.interrupted) clearStreamingLatch(discussionId)
    } catch { /* best effort */ }
  }, [clearStreamingLatch])

  /**
   * Stop the session behind a discussion to free its process. The discussion
   * stays listed, greyed; the user's next send resumes it.
   */
  const stopDiscussion = useCallback(async (discussionId: string) => {
    const disc = discussionsRef.current.find((d) => d.id === discussionId)
    if (!disc?.sessionId || disc.status === "stopped" || isClosed(disc.status)) return
    try {
      await api.post(`/ai-session/sessions/${disc.sessionId}/stop`)
      clearStreamingLatch(discussionId)
      setDiscussions((prev) => prev.map((d) => d.id === discussionId && !isClosed(d.status) ? { ...d, status: "stopped" as const } : d))
      await api.put(`/api/apps/nova/discussions/${discussionId}/stopped`)
    } catch (err) {
      toast({ variant: "error", title: "Failed to stop discussion", description: err instanceof Error ? err.message : "Unknown error" })
    }
  }, [clearStreamingLatch, toast])

  /**
   * Two different things wear the name "answer" here.
   *
   * When the session is parked on an AskUserQuestion the CLI is blocked on a
   * control request, and only `/question` (echoing the live requestId from the
   * `question` stream event) unblocks it — a conversation turn would sit in the
   * queue behind the parked tool call. Without a requestId, either because the
   * backend never sent one or because the page was reloaded and the transient
   * event can't be replayed, `/answer` is still the right and only channel.
   */
  const answerQuestion = useCallback(async (discussionId: string, answer: string, payload?: QuestionAnswerPayload) => {
    const disc = discussionsRef.current.find((d) => d.id === discussionId)
    if (!disc?.sessionId) return
    // An approval is decided with its buttons (decidePermission), never with
    // typed or spoken text: posting that as an answer would be refused.
    const state = questionStatesRef.current[discussionId]
    const pending = state?.pending
    if (!pending || isPermissionQuestion(pending)) return
    const requestId = payload?.requestId ?? pending.requestId ?? null
    if (requestId !== (pending.requestId ?? null)) return
    runtimeReadGenerationRef.current[discussionId] = (runtimeReadGenerationRef.current[discussionId] ?? 0) + 1
    commitQuestionState(discussionId, answeredQuestionState(APPROVALS, state, requestId))
    lastSendAtRef.current[discussionId] = Date.now()
    activeObservedAfterSendRef.current[discussionId] = true
    setStreaming((prev) => ({ ...prev, [discussionId]: true }))
    setInterrupting((prev) => ({ ...prev, [discussionId]: false }))
    setResumePending((prev) => ({ ...prev, [discussionId]: false }))
    try {
      if (requestId) {
        // With no structured payload, send the answer as freeform text.
        const body: Record<string, unknown> = { requestId }
        if (payload?.decline) { body.decline = true; body.reason = payload.reason }
        else if (payload?.answers?.length) body.answers = payload.answers
        else body.response = payload?.response ?? answer
        await api.post(`/ai-session/sessions/${disc.sessionId}/question`, body)
      } else {
        await api.post(`/ai-session/sessions/${disc.sessionId}/answer`, { answer })
      }
    } catch (err) {
      // 409 request_not_pending: the question timed out, was cancelled, or was
      // answered from another client while this card was still on screen. The
      // card is already gone, which is the correct outcome — the accompanying
      // question_resolved event carries the real reason. Nothing to report.
      if (err instanceof ApiError && err.status === 409) return
      setStreaming((prev) => ({ ...prev, [discussionId]: false }))
      void readPendingQuestions(discussionId, disc.sessionId)
    }
  }, [commitQuestionState, readPendingQuestions])

  /**
   * A person's decision on a tool call waiting for approval. Posted to the same
   * `/question` route with `{requestId, decision}`; RedCompute takes it only
   * from a person (403 approval_requires_person otherwise). A refusal rejects
   * with the server's message so the card shows it and keeps its buttons.
   * Accepted, the card settles at once; the server's question_resolved says the same.
   */
  const decidePermission = useCallback(async (discussionId: string, payload: PermissionDecisionPayload) => {
    const disc = discussionsRef.current.find((d) => d.id === discussionId)
    if (!disc?.sessionId) throw new Error("This approval can no longer be answered here.")
    const { path, body } = permissionDecisionRequest(disc.sessionId, payload)
    await api.post(path, body)
    const settled = settleAcceptedDecision(APPROVALS, questionStatesRef.current[discussionId], payload)
    if (!settled) return
    commitQuestionState(discussionId, settled.question)
    if (settled.isStreaming) latchStreaming(discussionId)
  }, [commitQuestionState, latchStreaming])

  const reopenDiscussion = useCallback(async (discussionId: string): Promise<boolean> => {
    try {
      const reopened = await api.post<DiscussionInfo>(
        `/api/apps/nova/discussions/${discussionId}/reopen`,
      )
      historyLifecycleRef.current.revive(discussionId)
      removeArchivedDiscussion(discussionId)
      upsertDiscussion(reopened)

      try {
        const resumed = await api.post<{ sessionId: string | null; status: "idle" }>(
          `/api/apps/nova/discussions/${discussionId}/resume?reopened=true`,
        )
        upsertDiscussion({ ...reopened, sessionId: resumed.sessionId, status: resumed.status })
        return true
      } catch (error) {
        toast({
          variant: "error",
          title: "Discussion reopened, but the session could not restart",
          description: error instanceof Error ? error.message : "The provider transcript may no longer be available.",
        })
        return false
      }
    } catch (error) {
      toast({
        variant: "error",
        title: "Could not reopen discussion",
        description: error instanceof Error ? error.message : "Unknown error",
      })
      return false
    }
  }, [toast])

  const handleWsEvent = useCallback((event: WsEvent, settling = false) => {
    const activityData = event.data as Record<string, unknown>
    const linked = new Set(Object.values(delegationActivityRef.current).flatMap(activity => activity.linkedSessionIds))
    if (invalidatesDelegationActivity(event.type, activityData, linked, new Set(discussionsRef.current.map(d => d.id)))) {
      const sessionId = event.type === "session.updated" ? activityData.id : activityData.sessionId
      if (typeof sessionId === "string" && linked.has(sessionId)) changedDelegationSessions.current.add(sessionId)
      delegationInvalidations.schedule("activity", () => { void refreshDelegationActivity() })
    }
    if (event.type === "ai-session.changed") {
      const { sessionId } = event.data as { sessionId?: string }
      if (!sessionId) return
      const discId = sessionToDiscussion.get(sessionId)
      if (!discId) return

      recordRecovery(discId, ++runtimeReadOrderRef.current)
      // Confidential stream and lifecycle frames are deliberately replaced by
      // this opaque invalidation. Recover through the authorized transcript API;
      // never reconstruct content from the ambient WebSocket payload.
      if (invalidationAction(isOnScreen(discId)) === "mark-stale") {
        loadedRef.current.delete(discId)
        return
      }
      confidentialInvalidations.schedule(discId, () => {
        const current = discussionsRef.current.find((discussion) => discussion.id === discId)
        if (!current || current.sessionId !== sessionId || isClosed(current.status)) return
        if (invalidationAction(isOnScreen(discId)) === "mark-stale") {
          loadedRef.current.delete(discId)
          return
        }
        environment.window.dispatchEvent(new CustomEvent("nova:input-queue-updated", {
          detail: { discussionId: discId, sessionId },
        }))
        loadedRef.current.delete(discId)
        void catchUpMessages(discId, sessionId)
        void reconcileStreaming()
      })
    } else if (event.type === "session.input-queue.updated") {
      const update = event.data as {
        sessionId?: string | null
        discussionId?: string
        transition?: string
      }
      // Nova names the discussion: a message waiting for an update has no session yet, and the session it
      // then starts is new to this client.
      const discId = (update.sessionId ? sessionToDiscussion.get(update.sessionId) : undefined)
        ?? discussionsRef.current.find((discussion) => discussion.id === update.discussionId)?.id
      if (!discId) return
      const startedSession = update.sessionId
      if (startedSession) setDiscussions((prev) => applyStartedSession(prev, discId, startedSession))
      environment.window.dispatchEvent(new CustomEvent("nova:input-queue-updated", {
        detail: {
          discussionId: discId,
          sessionId: update.sessionId,
          transition: update.transition,
        },
      }))
      if (update.transition === "delivered") {
        lastSendAtRef.current[discId] = Date.now()
        activeObservedAfterSendRef.current[discId] = false
        latchStreaming(discId)
        setDiscussions((prev) => applySessionStatus(prev, discId, "Active"))
        loadedRef.current.delete(discId)
        void catchUpMessages(discId, update.sessionId, true)
        void refreshDiscussions()
      }
    } else if (event.type === "session.updated") {
      const session = event.data as RecoverySession & { status: string; stopReason?: string; title?: string; supportsSteering?: boolean; supportsRollback?: boolean; backgroundTasks?: BackgroundTaskInfo[]; promptCache?: CacheAnnouncementSession["promptCache"] }
      const discId = sessionToDiscussion.get(session.id)
      if (!discId) return
      const known = discussionsRef.current.find((d) => d.id === discId)
      if (!known || isClosed(known.status) || isDiscussionArchivePending(discId) || !historyLifecycleRef.current.canRun(discId)) return
      if (!settling && known.sessionId === session.id)
        recordRecovery(discId, ++runtimeReadOrderRef.current, session)
      if (known.sessionId === session.id) applyProviderRetry(discId, session)
      recordStopReason(discId, session.status, session.stopReason)
      if (typeof session.supportsSteering === "boolean")
        setSteeringSupport(previous => ({ ...previous, [discId]: session.supportsSteering! }))
      if (typeof session.supportsRollback === "boolean")
        setRollbackSupport(previous => ({ ...previous, [discId]: session.supportsRollback! }))
      if (Array.isArray(session.backgroundTasks))
        setBackgroundTasksByDiscussion(previous => ({ ...previous, [discId]: session.backgroundTasks! }))
      if (shouldRequestSessionTitleSync(known, session.title, requestedSessionTitlesRef.current.get(discId))) {
        const requested: RequestedSessionTitle = { sessionId: known.sessionId ?? null, title: session.title!.trim() }
        requestedSessionTitlesRef.current.set(discId, requested)
        void api.put<DiscussionInfo>(`/api/apps/nova/discussions/${discId}/title/session`)
          .then(upsertDiscussionMetadata)
          .catch(() => {
            // Not applied: let the next frame with this title ask again.
            if (requestedSessionTitlesRef.current.get(discId) === requested) requestedSessionTitlesRef.current.delete(discId)
          })
      }

      // Before anything below marks a turn as settled, or outdates a read or a settlement still pending.
      if (!settling) {
        const mark = cacheAnnouncementMark(session)
        const previousMark = cacheMarksRef.current.get(session.id)
        cacheMarksRef.current.set(session.id, mark)
        if (isCacheAnnouncement(session.status, previousMark, mark)) return
      }

      const updateGeneration = (sessionUpdateGenerationRef.current[discId] ?? 0) + 1
      runtimeReadGenerationRef.current[discId] = (runtimeReadGenerationRef.current[discId] ?? 0) + 1
      sessionUpdateGenerationRef.current[discId] = updateGeneration
      // This frame invalidated an in-flight session read. On a viewed chat it
      // must also re-read controls, including a missed native approval frame.
      if (rereadsControlsOnSessionUpdate(isOnScreen(discId), session.status, session.workState)) {
        void readPendingQuestions(discId, session.id)
      }
      if (session.status === "Starting") {
        setResumePending(prev => ({ ...prev, [discId]: true }))
        return
      }
      if (session.status !== "Active") {
        const nowMs = Date.now()
        if (preservesRecentStreamingLatch(
          session.status,
          !!streamingRef.current[discId],
          lastSendAtRef.current[discId] ?? 0,
          nowMs,
          SEND_GRACE_MS,
          !!activeObservedAfterSendRef.current[discId],
        )) {
          environment.window.setTimeout(
            () => {
              // Re-run the one settlement path after the pre-Active grace.
              // Any newer lifecycle event cancels this stale callback.
              if (sessionUpdateGenerationRef.current[discId] === updateGeneration)
                handleWsEventRef.current?.(event, true)
            },
            Math.max(0, SEND_GRACE_MS - (nowMs - (lastSendAtRef.current[discId] ?? 0))) + 50,
          )
          return
        }
        clearStreamingLatch(discId)
        delete activeObservedAfterSendRef.current[discId]
        // Closed (archived/archiving) discussions are terminal: never echo
        // session events back to the server for them.
        if (!known || isClosed(known.status) || isDiscussionArchivePending(discId)) return
        const isRestartRecovery = session.status === "Stopped"
          && (session.stopReason === "maintenance_restart" || session.stopReason === "orphaned_on_restart")
        const isStopped = !isRestartRecovery
          && (session.status === "Stopped" || session.status === "Error")
        setDiscussions((prev) =>
          applySettledSessionStatus(prev, discId, session.status, new Date().toISOString(), session.stopReason)
        )
        if (isStopped) {
          api.put(`/api/apps/nova/discussions/${discId}/stopped`).catch(() => {})
        } else {
          const scheduleTranscriptReload = (conversationRevision?: number) => {
            environment.window.setTimeout(async () => {
              if (sessionUpdateGenerationRef.current[discId] !== updateGeneration) return
              // Discussions not on screen recover when next opened.
              loadedRef.current.delete(discId)
              if (invalidationAction(isOnScreen(discId)) === "mark-stale") return
              await catchUpMessages(discId)
              if (conversationRevision !== undefined)
                await acknowledgeRead(discId, conversationRevision)
            }, SETTLED_TRANSCRIPT_RELOAD_DELAY_MS)
          }
          void api.put<DiscussionInfo>(`/api/apps/nova/discussions/${discId}/activity`)
            .then((updated) => {
              if (sessionUpdateGenerationRef.current[discId] !== updateGeneration) return
              upsertDiscussionMetadata(updated)
              scheduleTranscriptReload(updated.conversationRevision)
            })
            .catch(() => scheduleTranscriptReload())
        }
      } else {
        // The discussion list and the transcript must describe the same runtime.
        // A turn can start in another window or through an automation, so the
        // local optimistic send is not an authoritative source of this state.
        activeObservedAfterSendRef.current[discId] = true
        setResumePending(prev => ({ ...prev, [discId]: false }))
        setDiscussions((prev) => applySessionStatus(prev, discId, session.status))
        // Active means a turn is running even when this client didn't start
        // it — an automation, the heartbeat, or the same discussion open on
        // his phone. Without this there is no path back to streaming=true, so
        // the composer looks idle and the message queue drains straight into a
        // live turn. A pending question is the exception: the turn is Active
        // but blocked on the user, and answers go through onAnswerQuestion.
        if (!pendingQuestionsRef.current[discId]) latchStreaming(discId)
      }
    } else if (event.type === "session.ended") {
      const { id, stopReason } = event.data as { id: string; stopReason?: string }
      const discId = sessionToDiscussion.get(id)
      if (!discId) return
      recordRecovery(discId, ++runtimeReadOrderRef.current)
      recordStopReason(discId, "Stopped", stopReason)
      sessionUpdateGenerationRef.current[discId] =
        (sessionUpdateGenerationRef.current[discId] ?? 0) + 1
      runtimeReadGenerationRef.current[discId] = (runtimeReadGenerationRef.current[discId] ?? 0) + 1
      delete activeObservedAfterSendRef.current[discId]
      setStreaming((prev) => ({ ...prev, [discId]: false }))
      // Background tasks die with the provider process; their squares settle
      // from the durable `lost` records.
      setBackgroundTasksByDiscussion((prev) => ({ ...prev, [discId]: [] }))
      setProviderRetryByDiscussion((prev) => prev[discId] ? { ...prev, [discId]: null } : prev)
      // A card still up when the session died was never answered.
      clearQuestion(discId, pendingQuestionsRef.current[discId] ? "session_ended" : questionStatesRef.current[discId]?.outcome ?? null, true)
      setInterrupting((prev) => ({ ...prev, [discId]: false }))
      setResumePending((prev) => ({ ...prev, [discId]: false }))
      const known = discussionsRef.current.find((d) => d.id === discId)
      const closed = !known || isClosed(known.status) || isDiscussionArchivePending(discId)
      const isRestartRecovery = stopReason === "maintenance_restart" || stopReason === "orphaned_on_restart"
      setDiscussions((prev) =>
        prev.map((d) => d.id === discId && !isClosed(d.status)
          ? { ...d, status: isRestartRecovery ? "idle" as const : "stopped" as const }
          : d)
      )
      if (!closed && !isRestartRecovery)
        api.put(`/api/apps/nova/discussions/${discId}/stopped`).catch(() => {})
    } else if (event.type === "discussion.created") {
      const { discussionId, agentId, status, type } = event.data as { discussionId: string; agentId?: string; status?: string; type?: string }
      if (!discussionId) return
      historyLifecycleRef.current.revive(discussionId)
      setDiscussions((prev) => {
        if (prev.some((d) => d.id === discussionId)) return prev
        const newDisc: DiscussionInfo = {
          id: discussionId,
          // The WS event doesn't carry the entity id; share stays disabled for
          // this placeholder until the next discussions refresh fills it in.
          entityId: "",
          title: null,
          titleSource: null,
          sessionId: null,
          status: (status ?? "idle") as DiscussionInfo["status"],
          type: (type ?? "chat") as DiscussionInfo["type"],
          createdAt: new Date().toISOString(),
          lastActivity: new Date().toISOString(),
          messageCount: 0,
          lastReadAt: null,
          conversationRevision: 0,
          readConversationRevision: 0,
          agentId: agentId ?? null,
        }
        return [newDisc, ...prev]
      })
      // Clients that did not originate the create have only the sparse event
      // payload. Hydrate the canonical record so title/session routing works.
      void refreshDiscussions()
      void refreshSummaries()
    } else if (event.type === "discussion.changed") {
      const { discussionId, change } = event.data as { discussionId?: string; change?: string }
      if (change === "summary") {
        void refreshSummaries()
        return
      }
      if (!discussionId) return
      if (change === "input-queue")
        environment.window.dispatchEvent(new CustomEvent("nova:input-queue-updated", { detail: { discussionId } }))
      void refreshSummaries()
      void refreshDiscussions()
      const archive = getArchiveDiscussionState()
      if (archive.enabled)
        void refreshArchivedDiscussions(archive.query, archive.agentId).catch(() => {})
      if (invalidationAction(isOnScreen(discussionId)) === "mark-stale") return
      loadedRef.current.delete(discussionId)
      void catchUpMessages(discussionId)
    } else if (event.type === "discussion.event") {
      const { discussionId, content, source, senderAgentId, stampedSender, messageUid, metadata, timestamp: serverTs, held } = event.data as { discussionId: string; sessionId: string; content: string; source: string; senderAgentId?: string; stampedSender?: DiscussionMessage["stampedSender"]; messageUid?: string | null; metadata?: Record<string, unknown> | null; timestamp?: string; held?: boolean | null }
      if (!discussionId) return
      if (held && messageUid) setHeldEvents(prev => withHeld(prev, discussionId, messageUid))
      const ts = serverTs ?? new Date().toISOString()
      if (messageUid && shouldAccumulatePushedHistoryOverlay(
        historyModesRef.current.get(discussionId),
      )) {
        const sourceTag = source ? `event:${source}` : "event:system"
        const overlay: DiscussionHistoryOverlay = {
          id: messageUid,
          messageUid,
          role: "assistant",
          parts: [
            { type: "text", content },
            { type: "event_data", content: JSON.stringify(metadata ?? {}) },
          ],
          timestamp: ts,
          senderAgentId,
          source: sourceTag,
          stampedSender,
        }
        const overlays = accumulateHistoryOverlays(
          historyOverlaysRef.current.get(discussionId) ?? new Map(),
          [overlay],
        )
        historyOverlaysRef.current.set(discussionId, overlays)
      }
      setDiscussions((prev) => applyDiscussionMessageArrival(prev, discussionId, ts))
      setMessages((prev) => ({
        ...prev,
        [discussionId]: appendEvent(prev[discussionId] ?? [], {
          messageUid: messageUid ?? undefined,
          source: source ? `event:${source}` : "event:system",
          content,
          data: metadata ?? null,
          timestamp: ts,
          senderAgentId,
          stampedSender: readNoteSender(stampedSender),
        }, eventResolver),
      }))
    } else if (event.type === "discussion.event-released") {
      const { discussionId, messageUid } = event.data as { discussionId?: string; messageUid?: string }
      if (discussionId && messageUid) setHeldEvents(prev => withoutHeld(prev, discussionId, messageUid))
    } else if (event.type === "discussion.nova-message") {
      const { discussionId, content, audioUrl, senderAgentId, messageUid, voiceReply, timestamp: serverTs,
        conversationRevision, readConversationRevision } = event.data as {
          discussionId: string
          content: string
          audioUrl?: string
          senderAgentId?: string
          messageUid?: string
          voiceReply?: string
          timestamp?: string
          conversationRevision?: number
          readConversationRevision?: number
        }
      if (!discussionId) return
      const ts = serverTs ?? new Date().toISOString()
      if (messageUid && shouldAccumulatePushedHistoryOverlay(
        historyModesRef.current.get(discussionId),
      )) {
        const parts: DiscussionHistoryOverlay["parts"] = [{ type: "text", content }]
        if (audioUrl) parts.push({ type: "audio", content: audioUrl })
        const overlay: DiscussionHistoryOverlay = {
          id: messageUid,
          messageUid,
          role: "assistant",
          parts,
          timestamp: ts,
          senderAgentId,
          source: "nova-message",
          ...(voiceReply ? { metadata: { voiceReply } } : {}),
        }
        const overlays = accumulateHistoryOverlays(
          historyOverlaysRef.current.get(discussionId) ?? new Map(),
          [overlay],
        )
        historyOverlaysRef.current.set(discussionId, overlays)
      }
      const isViewing = isOnScreen(discussionId)
      setDiscussions((prev) => typeof conversationRevision === "number"
        ? applyConversationMessageArrival(
            prev,
            discussionId,
            ts,
            conversationRevision,
            readConversationRevision,
          )
        : applyDiscussionMessageArrival(prev, discussionId, ts))
      setMessages((prev) => {
        const current = prev[discussionId] ?? []
        const merged = mergeNovaMessageArrival(current, {
          content,
          audioUrl,
          senderAgentId,
          messageUid,
          voiceReply,
          timestamp: ts,
          fallbackId: `nova-msg-${Date.now()}`,
        })
        return merged === current ? prev : { ...prev, [discussionId]: merged }
      })
      if (isViewing && typeof conversationRevision === "number")
        void acknowledgeRead(discussionId, conversationRevision)
    } else if (event.type === "discussion.user-message") {
      const { discussionId, sessionId, messageUid } = event.data as { discussionId?: string; sessionId?: string | null; messageUid?: string | null }
      if (!discussionId) return
      if (sessionId) {
        setDiscussions((prev) => prev.map((discussion) => discussion.id === discussionId
          ? { ...discussion, sessionId }
          : discussion))
      }
      // The send is now durable in RedCompute. Revalidate every mounted runtime
      // viewing it instead of copying the queue winner's optimistic block across
      // views; this also converges other open clients and attachment-rich messages.
      loadedRef.current.delete(discussionId)
      if (invalidationAction(isOnScreen(discussionId)) === "mark-stale") return
      if (historyModesRef.current.get(discussionId) !== "v2"
        && messageUid
        && (messagesRef.current[discussionId] ?? []).some(message => message.id === messageUid)) return
      void catchUpMessages(discussionId, sessionId, true)
    } else if (event.type === "discussion.cleared") {
      const { discussionId } = event.data as { discussionId: string }
      if (!discussionId) return
      setDiscussions((prev) => prev.map((discussion) => discussion.id === discussionId
        ? { ...discussion, conversationRevision: 0, readConversationRevision: 0 }
        : discussion))
      setMessages((prev) => ({ ...prev, [discussionId]: [] }))
      resetHistoryPaging(discussionId)
      setStreaming((prev) => ({ ...prev, [discussionId]: false }))
      clearQuestion(discussionId, null)
      setInterrupting((prev) => ({ ...prev, [discussionId]: false }))
      setResumePending((prev) => ({ ...prev, [discussionId]: false }))
      loadedRef.current.delete(discussionId)
      loadMessages(discussionId, INITIAL_HISTORY_TAIL, true)
    } else if (event.type === "discussion.rolled_back") {
      const { discussionId } = event.data as { discussionId: string }
      if (!discussionId) return
      void reloadAfterRollback(discussionId)
      void refreshDiscussions()
    } else if (event.type === "discussion.rotated") {
      const { oldDiscussionId, newDiscussionId } = event.data as { oldDiscussionId: string; newDiscussionId: string; agentId: string }
      historyLifecycleRef.current.revive(newDiscussionId)
      setDiscussions((prev) => prev.filter((d) => d.id !== oldDiscussionId))
      setMessages((prev) => { const next = { ...prev }; delete next[oldDiscussionId]; return next })
      retireHistoryPaging(oldDiscussionId)
      setActiveDiscussionId((current) => resolveRotatedDiscussionSelection(current, oldDiscussionId, newDiscussionId))
      refreshDiscussions()
    } else if (event.type === "session.stream") {
      const { sessionId, provider, event: evt, timestamp: serverTimestamp } = event.data as {
        sessionId: string
        provider?: string
        event: ClaudeStreamEvent
        timestamp?: string
      }
      const discId = sessionToDiscussion.get(sessionId)
      if (!discId) return
      // The same native opening frame can arrive again after the answer. Its
      // transcript identity stays the same, so it must not repark the turn.
      if (evt.type === "question" && evt.kind !== "permission" && evt.epoch && evt.sequence != null) {
        const last = lastQuestionFrameRef.current[discId]
        if (last?.sessionId === sessionId && last.epoch === evt.epoch && evt.sequence <= last.sequence) return
        lastQuestionFrameRef.current[discId] = { sessionId, epoch: evt.epoch, sequence: evt.sequence }
      }
      // Background work streams while the main loop is idle: it says nothing about
      // the session's status, so it must not invalidate a runtime status read.
      if (!evt.parentToolUseId && evt.type !== "task")
        runtimeReadGenerationRef.current[discId] = (runtimeReadGenerationRef.current[discId] ?? 0) + 1
      const known = getDiscussionList().find(d => d.id === discId)
      if (!known || isClosed(known.status) || isDiscussionArchivePending(discId) || !historyLifecycleRef.current.canRun(discId)) return
      // A denied ask: a small live notice beside the timeline, kept out of the transcript
      // accumulator and the turn state. The denial also reaches the transcript as that tool
      // call's result, so a reload shows the tool call and this notice is gone.
      if ((evt.type as string) === "permission_denied") {
        setPermissionNotices(prev => ({ ...prev, [discId]: addPermissionNotice(prev[discId], readPermissionNotice(evt)) }))
        return
      }
      // Copied field by field rather than spread, so keep this in step with
      // ChatEvent: anything missed here is silently dropped, and `requestId` in
      // particular is the only handle on a parked question — without it the
      // answer has nothing to echo back and the session stays blocked.
      const chatEvent: ChatEvent = {
        type: evt.type as ChatEvent["type"],
        provider,
        content: evt.content ?? null,
        toolName: evt.toolName ?? null,
        toolInput: typeof evt.toolInput === "string"
          ? evt.toolInput
          : evt.toolInput ? JSON.stringify(evt.toolInput) : null,
        toolResult: evt.toolResult ?? null,
        payloadRef: evt.payloadRef ?? null,
        ...projectToolActivity(evt),
        messageId: evt.messageId ?? null,
        toolUseId: evt.toolUseId ?? null,
        isPartial: evt.isPartial,
        messageUid: evt.messageUid ?? null,
        phase: evt.phase ?? null,
        timestamp: serverTimestamp ?? new Date().toISOString(),
        requestId: evt.requestId ?? null,
        // kind/permission/decision: a `question` of kind permission is an
        // approval, not an AskUserQuestion; dropping kind would draw the wrong card.
        ...liveQuestionFields(evt),
        parentToolUseId: evt.parentToolUseId ?? null,
        turnOrigin: evt.turnOrigin ?? null,
        epoch: evt.epoch ?? null,
        sequence: evt.sequence ?? null,
      }

      setMessages((prev) => {
        const current = prev[discId] ?? []
        const result = processStreamEvent(current, true, chatEvent, resumePendingRef.current[discId] ?? false, questionStatesRef.current[discId])
        const reconciled = transcriptAccumulator(discId).receiveLive(chatEvent, current)
        // Background work only changes messages: no streaming latch, no Stop, no
        // steering, no question state and no forced Active.
        const effects = sessionStreamEffects(chatEvent, result)
        if (effects.applyTurnState) {
          setStreaming((p) => ({ ...p, [discId]: result.isStreaming }))
          setInterrupting((p) => ({ ...p, [discId]: result.interrupting }))
          setResumePending((p) => ({ ...p, [discId]: result.resumePending }))
          // The lifecycle is owned by processStreamEvent now — it knows that
          // "interrupting" is transitional and must not drop a live question, and
          // that only a question_resolved says how one actually ended. Mirror it
          // wholesale rather than second-guessing it here.
          commitQuestionState(discId, result.question)
        }
        // "killed" is terminal but NOT safe/idle yet — the process is being
        // replaced, and the discussion list must not advertise it as available
        // until the follow-up status says so.
        if (effects.settleIdle) {
          setDiscussions((p) =>
            p.map((d) => d.id === discId ? { ...d, status: "idle" as const } : d)
          )
        } else if (effects.forceActive) {
          // Recover when session.updated raced ahead of a newly-associated
          // session id. Any live stream activity is sufficient evidence that
          // the discussion is running.
          setDiscussions((p) => applySessionStatus(p, discId, "Active"))
        }
        if (reconciled.gapDetected) {
          queueMicrotask(() => void catchUpMessages(discId, sessionId))
        }
        return { ...prev, [discId]: reconciled.messages }
      })
    }
  }, [sessionToDiscussion, clearQuestion, commitQuestionState, clearStreamingLatch, refreshDiscussions, refreshSummaries, refreshArchivedDiscussions, refreshDelegationActivity, delegationInvalidations, loadMessages, reloadAfterRollback, catchUpMessages, environment.window, latchStreaming, acknowledgeRead, transcriptAccumulator, confidentialInvalidations, reconcileStreaming, readPendingQuestions, resetHistoryPaging, retireHistoryPaging, recordRecovery, applyProviderRetry, isOnScreen])
  handleWsEventRef.current = handleWsEvent

  const handleUpstreamDisconnect = useCallback(() => {
    connectionGenerationRef.current++
    streamingRef.current = {}
    resumePendingRef.current = {}
    setUpstreamConnected(false)
    setRecoveryReceipts(previous => Object.fromEntries(Object.entries(previous)
      .map(([id, receipt]) => [id, { ...receipt, recovery: null }])))
    setStreaming({})
    questionStatesRef.current = {}
    setPendingQuestions({})
    setQuestionOutcomes({})
    setPermissionApprovals({})
    setInterrupting({})
    setResumePending({})
  }, [])

  const handleUpstreamReconnect = useCallback(() => {
    setUpstreamConnected(true)
    freshDelegationRead.current = true
    // The socket cannot replay frames emitted while the client was suspended.
    // Refresh every viewed tail now and make every other cached discussion load
    // authoritatively the next time it is opened.
    loadedRef.current.clear()
    refreshDiscussions()
    void refreshSummaries()
    for (const viewedId of viewedDiscussionIds(viewedSet())) environment.window.dispatchEvent(new CustomEvent("nova:input-queue-updated", {
      detail: { discussionId: viewedId },
    }))
    reloadActiveMessages(true)
    // Anything that stayed latched while the socket was down has to be settled
    // against the server: the events that would have cleared it were emitted
    // into a connection nobody was holding.
    reconcileStreaming()
  }, [refreshDiscussions, refreshSummaries, reloadActiveMessages, reconcileStreaming, viewedSet, environment.window])

  const commitArchive = useCallback(async (id: string, disc: DiscussionInfo | undefined) => {
    try {
      await api.delete(`/api/apps/nova/discussions/${id}`)
      setMessages((prev) => { const next = { ...prev }; delete next[id]; return next })
      retireHistoryPaging(id)
      // The close is final (the Undo window is over): an anchored pane showing it lets go of its slot.
      environment.window.dispatchEvent(new CustomEvent(DISCUSSION_ARCHIVED_EVENT, { detail: { discussionId: id } }))
      // Intent stays in the set after success: the server now owns the state
      // and default list fetches exclude closed discussions anyway.
    } catch (err) {
      clearDiscussionArchivePending(id)
      if (disc) setDiscussions((ds) => ds.map((d) => d.id === id ? { ...d, status: disc.status } : d))
      toast({ variant: "error", title: "Failed to archive", description: err instanceof Error ? err.message : "Unknown error" })
    }
  }, [environment.window, retireHistoryPaging, toast])

  // Close is one tap away from Info on a phone, so the DELETE waits out an Undo
  // window instead of firing immediately. Reopen is a separate explicit action.
  const pendingArchiveCommitsRef = useRef(new Map<string, () => void>())
  useEffect(() => {
    const pending = pendingArchiveCommitsRef.current
    // Leaving Nova (or the page) inside the window commits the close the user
    // asked for rather than silently dropping it.
    const flush = () => { for (const commit of [...pending.values()]) commit() }
    environment.window.addEventListener("pagehide", flush)
    return () => {
      environment.window.removeEventListener("pagehide", flush)
      flush()
    }
  }, [environment.window])

  const archiveDiscussion = useCallback((id: string, options?: { onUndo?: () => void }) => {
    const disc = discussionsRef.current.find((d) => d.id === id)
    if (disc?.type === "live") {
      toast({ variant: "error", title: "Can't archive", description: "The daily discussion archives when a fresh one starts" })
      return
    }
    const pending = pendingArchiveCommitsRef.current
    if (pending.has(id)) return
    // Optimistic close: record the intent first so list refreshes and session
    // events during the window and the DELETE cannot resurrect the row.
    markDiscussionArchivePending(id)
    setHistoryLoadFailures((prev) => clearHistoryLoadFailure(prev, id))
    const wasActive = activeIdRef.current === id
    if (wasActive) setActiveDiscussionId(null)

    let toastId = ""
    const commit = () => {
      if (!pending.delete(id)) return
      environment.window.clearTimeout(timer)
      void commitArchive(id, disc)
    }
    const timer = environment.window.setTimeout(commit, ARCHIVE_UNDO_WINDOW_MS)
    pending.set(id, commit)
    toastId = toast({
      title: "Discussion closed",
      description: disc?.title || undefined,
      variant: "default",
      duration: ARCHIVE_UNDO_WINDOW_MS,
      action: {
        label: "Undo",
        onClick: () => {
          if (!pending.delete(id)) return
          environment.window.clearTimeout(timer)
          dismissToast(toastId)
          clearDiscussionArchivePending(id)
          if (disc) setDiscussions((ds) => ds.map((d) => d.id === id ? { ...d, status: disc.status } : d))
          if (wasActive) setActiveDiscussionId(id)
          options?.onUndo?.()
        },
      },
    })
  }, [commitArchive, dismissToast, environment.window, toast])

  const dismissDiscussion = useCallback((id: string) => {
    setDismissedIds((prev) => new Set(prev).add(id))
    setDiscussions((prev) => prev.filter((d) => d.id !== id))
    setMessages((prev) => { const next = { ...prev }; delete next[id]; return next })
    retireHistoryPaging(id)
    if (activeDiscussionId === id) setActiveDiscussionId(null)
  }, [activeDiscussionId, retireHistoryPaging])

  const rotateDiscussion = useCallback(async (id: string): Promise<string | null> => {
    try {
      const disc = discussionsRef.current.find((d) => d.id === id)
      let newDiscussionId: string | null = null
      if (disc?.type === "heartbeat" && disc.agentId) {
        const response = await api.post<{ discussionId: string | null }>(`/api/apps/nova/heartbeat/${disc.agentId}/rotate`)
        newDiscussionId = response.discussionId
      } else {
        const response = await api.post<{ archived: DiscussionInfo; created: DiscussionInfo }>(`/api/apps/nova/discussions/${id}/rotate`)
        newDiscussionId = response.created.id
        upsertDiscussion(response.created)
      }
      setDiscussions((prev) => prev.filter((d) => d.id !== id))
      setMessages((prev) => { const next = { ...prev }; delete next[id]; return next })
      retireHistoryPaging(id)
      if (newDiscussionId) {
        const replacementId = newDiscussionId
        historyLifecycleRef.current.revive(replacementId)
        setActiveDiscussionId((current) => resolveRotatedDiscussionSelection(current, id, replacementId))
      }
      toast(disc?.type === "heartbeat"
        ? { variant: "success", title: "Heartbeat rotated", description: "Fresh Heartbeat discussion created" }
        : { variant: "success", title: "New daily discussion started" })
      return newDiscussionId
    } catch (err) {
      toast({ variant: "error", title: "Failed to rotate", description: err instanceof Error ? err.message : "Unknown error" })
      return null
    }
  }, [retireHistoryPaging, toast])

  const renameDiscussion = useCallback(async (id: string, title: string) => {
    const updated = await api.put<DiscussionInfo>(`/api/apps/nova/discussions/${id}/title`, { title })
    upsertDiscussionMetadata(updated)
  }, [])

  const updateDiscussionTitle = useCallback(async (id: string) => {
    const result = await api.post<{ discussion: DiscussionInfo; jobId?: string; qualityTier: "fast" }>(
      `/api/apps/nova/discussions/${id}/title/generate`,
    )
    upsertDiscussion(result.discussion)
    return result.discussion
  }, [])

  const setConfidential = useCallback(async (id: string, confidential: boolean) => {
    await api.put(`/api/apps/nova/discussions/${id}/confidential`, { confidential })
    setDiscussions((prev) => prev.map((d) => d.id === id ? { ...d, confidential } : d))
  }, [])

  // The server answers with the discussion, effective value and source included.
  const setLiveTimeline = useCallback(async (id: string, liveTimeline: boolean) => {
    const updated = await api.put<DiscussionInfo>(`/api/apps/nova/discussions/${id}/live-timeline`, { liveTimeline })
    upsertDiscussion(updated)
  }, [])

  /** Orchestrated: when it goes idle, its Agent's Heartbeat decides what's next. */
  const setOrchestrated = useCallback(async (id: string, orchestrated: boolean) => {
    const updated = await api.put<DiscussionInfo>(`/api/apps/nova/discussions/${id}/orchestrated`, { orchestrated })
    upsertDiscussion(updated)
  }, [])

  /** "Run on": the node the discussion's next sessions run on; null follows the session default. */
  const setRunOnNode = useCallback(async (id: string, nodeId: string | null) => {
    const updated = await api.put<DiscussionInfo>(`/api/apps/nova/discussions/${id}/node`, { nodeId })
    upsertDiscussion(updated)
  }, [])

  const viewsRef = useRef(new Map<string, DiscussionView>())
  const readingViewsRef = useRef(new Map<string, ReadingWindowState>())
  const projectReading = (id: string): ReadingWindowState | null => {
    const stored = readingWindows[id]
    const key = `${id}:reading`
    if (!stored) {
      projectionsRef.current.delete(key)
      readingViewsRef.current.delete(id)
      return null
    }
    const next = { ...stored, messages: projectMessages(key, stored.messages) }
    const view = reuseIfUnchanged(readingViewsRef.current.get(id), next)
    readingViewsRef.current.set(id, view)
    return view
  }
  const viewOf = (id: string | null): DiscussionView => {
    const discussion = id ? resolveKnownDiscussion(discussions, archiveState.knownItems, id) ?? null : null
    const recovery = discussion ? recoveryReceipts[discussion.id]?.recovery : null
    const key = id ?? ""
    const next: DiscussionView = {
      discussionId: id,
      discussion,
      messages: projectMessages(key, id ? messages[id] : undefined),
      toolDetailView: id ? toolDetailViews[id] : undefined,
      isStreaming: id ? streaming[id] ?? false : false,
      supportsSteering: id ? steeringSupport[id] ?? false : false,
      supportsRollback: id ? rollbackSupport[id] ?? false : false,
      backgroundTasks: id ? backgroundTasksByDiscussion[id] ?? NO_BACKGROUND_TASKS : NO_BACKGROUND_TASKS,
      providerRetry: id ? providerRetryByDiscussion[id] ?? null : null,
      isInterrupting: id ? interrupting[id] ?? false : false,
      isResumePending: id ? resumePending[id] ?? false : false,
      stopReason: id ? stopReasons[id] ?? null : null,
      providerRecovery: recovery?.sessionId === discussion?.sessionId ? recovery : null,
      pendingQuestion: id ? pendingQuestions[id] ?? null : null,
      questionOutcome: id ? questionOutcomes[id] ?? null : null,
      permissionApprovals: id ? permissionApprovals[id] ?? null : null,
      permissionNotices: id ? permissionNotices[id] : undefined,
      isLoadingMessages: id ? loadingDiscussionIds[id] ?? false : false,
      isResolvingDiscussion: resolvingDiscussionId === id && resolvingDiscussionId !== null,
      hasEarlierMessages: id ? hasEarlierMessages[id] ?? false : false,
      heldEventUids: id ? heldEvents[id] : undefined,
      isLoadingEarlier: id ? loadingEarlierDiscussionIds[id] ?? false : false,
      historyLoadFailure: id ? historyLoadFailures[id]?.initial ?? null : null,
      earlierHistoryLoadFailure: id ? historyLoadFailures[id]?.earlier ?? null : null,
      readingWindow: id ? projectReading(id) : null,
    }
    const view = reuseIfUnchanged(viewsRef.current.get(key), next)
    viewsRef.current.set(key, view)
    return view
  }
  const activeView = viewOf(activeDiscussionId)
  // The centre's first page has been read or has failed (a load marks the id before it starts).
  // Only the boot curtain reads this; it says nothing about later catch-up reads.
  const activeHistorySettled = !!activeDiscussionId && !activeView.isLoadingMessages
    && (loadedRef.current.has(activeDiscussionId) || !!activeView.historyLoadFailure)
  return {
    discussions: visibleDiscussions,
    discussionListLoadState,
    archivedDiscussions,
    archiveMode: archiveState.enabled,
    archiveListLoadState: archiveState.loadState,
    archiveQuery: archiveState.query,
    archiveHasMore: archiveState.hasMore,
    setArchiveMode,
    setArchiveQuery,
    refreshArchivedDiscussions,
    activeDiscussion: activeView.discussion,
    activeDiscussionId,
    activeMessages: activeView.messages,
    activeToolDetailView: activeView.toolDetailView,
    isStreaming: activeView.isStreaming,
    supportsSteering: activeView.supportsSteering,
    supportsRollback: activeView.supportsRollback,
    rollbackDiscussion,
    backgroundTasks: activeView.backgroundTasks,
    backgroundTasksByDiscussion,
    providerRetry: activeView.providerRetry,
    awaitingAnswerByDiscussion,
    stopBackgroundTask,
    isInterrupting: activeView.isInterrupting,
    isResumePending: activeView.isResumePending,
    activeStopReason: activeView.stopReason,
    activeProviderRecovery: activeView.providerRecovery,
    isSpawning,
    pendingQuestion: activeView.pendingQuestion,
    questionOutcome: activeView.questionOutcome,
    permissionApprovals: activeView.permissionApprovals,
    permissionNotices: activeView.permissionNotices,
    viewOf,
    selectDiscussion,
    openDiscussion,
    setViewedDiscussionIds,
    clearDiscussionSelection,
    setReadAcknowledgementPaused,
    createDiscussion,
    sendMessage,
    sendInput,
    interruptDiscussion,
    stopDiscussion,
    answerQuestion,
    decidePermission,
    archiveDiscussion,
    rotateDiscussion,
    dismissDiscussion,
    renameDiscussion,
    updateDiscussionTitle,
    setConfidential,
    setLiveTimeline,
    setOrchestrated,
    setRunOnNode,
    reopenDiscussion,
    loadEarlierMessages,
    openMessage,
    readOnFromMessage,
    closeReadingWindow,
    refreshDiscussions,
    delegationActivity,
    refreshDelegationActivity,
    summaryViews,
    syncAndRefresh,
    reloadActiveMessages,
    retryHistoryLoad,
    handleWsEvent,
    isLoadingMessages: activeView.isLoadingMessages,
    activeHistorySettled,
    isResolvingDiscussion: activeView.isResolvingDiscussion,
    hasEarlierMessages: activeView.hasEarlierMessages,
    heldEventUids: activeView.heldEventUids,
    isLoadingEarlier: activeView.isLoadingEarlier,
    historyLoadFailure: activeView.historyLoadFailure,
    earlierHistoryLoadFailure: activeView.earlierHistoryLoadFailure,
    upstreamConnected,
    handleUpstreamDisconnect,
    handleUpstreamReconnect,
  }
}
