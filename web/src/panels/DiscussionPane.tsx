import { translateUi, useUiText } from "../localization"
import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from "react"
import { useNavigate } from "react-router-dom"
import { normalizeIcon, useToast, useUiEnvironment } from "@redbamboo/ui"
import { ChatPanel, ChatBlockRenderersProvider, CardHostProvider, PendingContextAttachment, eventInputMessageUid, fetchTranscriptPayload, parseEventPart, useChatJobs, useComposerFocusSettings, useOfflineSessionNodes, useMaintenanceStatus, type AttachmentTransport, type ChatJob, type ComposerAutoFocusMode, type ChatInputPart, type ChatQueueSnapshot, type ChatQueueTransport, type ChatQueuedItem, type EventQueueStatus, type ImageAttachment, type MessageBlock, type OutgoingMessageDraft, type ParsedEvent, type PermissionDecisionPayload, type QuestionAnswerPayload, type ReadingWindow, type RenderEventDetails, type ResolveEventQueueStatus, type SendOptions, type TranscriptPayloadLoader, type TranscriptPayloadRef, type UploadedAttachment } from "@redbamboo/chat"
import { PluginExtensionSlot, formatContextMessage } from "@redbamboo/utility"
import type { DiscussionView, useDiscussions } from "../hooks/use-discussions"
import type { useNovaAgents, useSidebarGrouping } from "../App"
import type { PendingVisibleContextController } from "../hooks/use-pending-visible-context"
import type { SessionStatsState } from "../hooks/use-session-stats"
import { useSessionHealth } from "../hooks/use-session-health"
import { useDiscussionToolFields } from "../hooks/use-discussion-tool-fields"
import { useConversationTimeline } from "../hooks/use-conversation-timeline"
import { useProviderAuthenticationRecovery } from "../hooks/use-provider-authentication-recovery"
import { useReactions } from "../hooks/use-reactions"
import { useCardHost } from "../hooks/use-card-host"
import { useComposerHandoff } from "../hooks/use-composer-handoff"
import { useLocalSettings } from "../hooks/use-local-settings"
import { LiveReportBlock, LiveReportHostProvider, type LiveReportHost } from "../components/live-report/live-report"
import { LIVE_REPORT_LANGUAGE } from "../lib/live-report"
import { DiscussionStateDetails } from "../components/discussion/discussion-summary"
import { currentDiscussionSummary } from "../lib/discussion-summaries"
import { composerPlaceholder, savesMessagesDuringUpdate } from "../lib/discussion-runtime"
import { DiscussionThumbnailCacheContext, type useDiscussionThumbnailCache } from "../components/discussion/discussion-thumbnail"
import { discussionLabel, groupingIcon } from "../lib/discussion-grouping"
import { NovaStatusLine } from "../components/nova-status-line"
import { DelegationsInfo, delegationActivityGroup } from "../components/delegation-activity"
import { withWaitingActivity } from "../lib/waiting-activity"
import { withDiscussionStateActivity } from "../lib/discussion-state-activity"
import { STATE_COLOURS, discussionStateResolver, type StateAction } from "../lib/discussion-state"
import { PERMISSION_NOTICE_SUMMARY } from "../lib/permission-notices"
import { behaviourMarks, type agentsWithHeartbeat } from "../lib/discussion-behaviours"
import { ReactionPills, AddReactionButton, useReactionEmoji } from "../components/discussion/reactions"
import { reactionMenuEntries } from "../components/discussion/reaction-actions"
import { JOB_MARKER_KEY, friezeMarkerScope, friezeMarkerVisibility, normalizeFriezeDensity, normalizeHiddenFriezeMarkers } from "../lib/frieze-marker-settings"
import { computeJobHref, createDiscussionJobsTransport, jobFrameConcernsDiscussion, stopDiscussionJob } from "../lib/discussion-jobs"
import { versionedAvatarSrc } from "../lib/agent-directory-sync"
import { providerUsageStore } from "../components/discussion/live-quota-ring"
import { StateActionButton } from "../components/discussion/state-action-button"
import { lastPersonRequest, retryLabel } from "../lib/last-person-request"
import { api, novaExecution } from "../lib/api"
import { discussionTitleLookup, type createDiscussionTitleResolver } from "../lib/discussion-display-title"
import { useDiscussionDisplayDay } from "../components/discussion/discussion-display-day"
import { applyPendingVisibleContext } from "../lib/pending-visible-context-store"
import { NOVA_DRAFT_STORAGE_KEY } from "../lib/new-discussion-draft"
import { delegationEventPath } from "../lib/delegation-session-link"
import { AgentNoteExchange } from "../components/discussion/agent-note-exchange"
import type { DiscussionInfo } from "../lib/types"
import { DelegationExchange } from "../components/discussion/delegation-exchange"
import { describeAgentNote, type NoteOriginDiscussion } from "../lib/agent-note-presentation"
import { HELD_EVENT_LABEL } from "../lib/held-events"
import { formatOwningApp } from "../lib/discussion-owner"

type Discussions = ReturnType<typeof useDiscussions>
type NovaAgents = ReturnType<typeof useNovaAgents>

const NO_MESSAGES: MessageBlock[] = []

/** Fenced blocks Nova renders itself in its messages: one stable map, so the chat never re-creates its components. */
const HELD_EVENT_STATUS: EventQueueStatus = { label: HELD_EVENT_LABEL, failed: false, pending: true, actions: null }
const NOVA_BLOCKS = { [LIVE_REPORT_LANGUAGE]: LiveReportBlock }

export function resolveImageSrc(src: string): string | undefined {
  if (/^[A-Za-z]:[\\\/]/.test(src))
    return `/api/apps/nova/file?path=${encodeURIComponent(src)}`
  return src
}

/** Uploads and removals of composer attachments; no discussion state, so one object serves every pane. */
export const attachmentTransport: AttachmentTransport = {
  async upload(file) {
    const form = new FormData()
    form.append("file", file, file.name)
    const response = await novaExecution.fetch("/ai-session/input-attachments", { method: "POST", credentials: "include", body: form })
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: response.statusText }))
      throw new Error(error.message ?? error.error ?? response.statusText)
    }
    return response.json() as Promise<UploadedAttachment>
  },
  async delete(attachmentId) {
    const response = await novaExecution.fetch(`/ai-session/input-attachments/${encodeURIComponent(attachmentId)}`, { method: "DELETE", credentials: "include" })
    if (!response.ok && response.status !== 404) throw new Error("The attachment could not be removed")
  },
  getDownloadUrl(attachment) { return attachment.downloadUrl },
}

/** One discussion's input queue. Session Info subscribes to the same updates. */
export function discussionQueueTransport(activeDiscussionId: string, window: Window): ChatQueueTransport {
  return {
    list: () => api.get<ChatQueueSnapshot>(`/api/apps/nova/discussions/${activeDiscussionId}/input-queue?includeTerminal=true`),
    cancel: (itemId) => api.delete<ChatQueuedItem>(`/api/apps/nova/discussions/${activeDiscussionId}/input-queue/${itemId}`),
    retry: (itemId) => api.post<ChatQueuedItem>(`/api/apps/nova/discussions/${activeDiscussionId}/input-queue/${itemId}/retry`),
    steer: (itemId) => api.post(`/api/apps/nova/discussions/${activeDiscussionId}/input-queue/${itemId}/steer`),
    sendNow: async () => { await api.post(`/api/apps/nova/discussions/${activeDiscussionId}/input-queue/send-now`) },
    subscribe(listener) {
      const onUpdate = (event: Event) => {
        const detail = (event as CustomEvent<{ discussionId?: string }>).detail
        if (detail?.discussionId === activeDiscussionId) listener()
      }
      window.addEventListener("nova:input-queue-updated", onUpdate)
      window.addEventListener("nova:maintenance-refresh", listener)
      return () => {
        window.removeEventListener("nova:input-queue-updated", onUpdate)
        window.removeEventListener("nova:maintenance-refresh", listener)
      }
    },
  }
}

/** Tool outputs stored with one discussion's transcript. The voice panel reads them too. */
export function useTranscriptPayloadLinks(activeDiscussionId: string | null) {
  const loadTranscriptPayload = useCallback<TranscriptPayloadLoader>((ref, range, signal) => {
    if (!activeDiscussionId) return Promise.reject(new Error("This discussion is not active"))
    const url = `/api/apps/nova/discussions/${encodeURIComponent(activeDiscussionId)}/messages/${ref.recordId}/output`
    return fetchTranscriptPayload(url, ref, range, signal)
  }, [activeDiscussionId])
  const getTranscriptPayloadDownloadUrl = useCallback((ref: TranscriptPayloadRef) =>
    activeDiscussionId
      ? `/api/apps/nova/discussions/${encodeURIComponent(activeDiscussionId)}/messages/${ref.recordId}/output?download=true`
      : "#",
  [activeDiscussionId])
  const getTranscriptPayloadMediaUrl = useCallback((ref: TranscriptPayloadRef) =>
    activeDiscussionId
      ? `/api/apps/nova/discussions/${encodeURIComponent(activeDiscussionId)}/messages/${ref.recordId}/output`
      : "#",
  [activeDiscussionId])
  return { loadTranscriptPayload, getTranscriptPayloadDownloadUrl, getTranscriptPayloadMediaUrl }
}

export interface DiscussionPaneProps {
  discussionId: string | null
  /** The pane that owns the keyboard: the one last pressed or focused, the centre by default. */
  focused: boolean
  /** This discussion's view from the runtime (`viewOf`). */
  view: DiscussionView
  /** False while the discussion is not ready to show: the pane renders `placeholder` and keeps its state. */
  ready: boolean
  placeholder: ReactNode
  header?: ReactNode
  /** A large cached transcript waits one paint after a switch. */
  historyRenderPending: boolean
  /** The Journal covers the chat (centre only): discussion notices and provider recovery stay hidden. */
  coveredByJournal: boolean

  // What every pane shares: the list and its live state.
  discussions: DiscussionInfo[]
  archivedDiscussions: DiscussionInfo[]
  titleOf: ReturnType<typeof createDiscussionTitleResolver>
  groupingView: ReturnType<typeof useSidebarGrouping>["grouping"]["view"]
  projectGrouping: boolean
  delegationActivity: Discussions["delegationActivity"]
  backgroundTasksByDiscussion: Discussions["backgroundTasksByDiscussion"]
  awaitingAnswerByDiscussion: Discussions["awaitingAnswerByDiscussion"]
  summaryViews: Discussions["summaryViews"]
  heartbeatAgents: ReturnType<typeof agentsWithHeartbeat>
  offlineSessionNodes: ReturnType<typeof useOfflineSessionNodes>
  thumbnails: ReturnType<typeof useDiscussionThumbnailCache>
  agents: NovaAgents["agents"]
  getAgent: NovaAgents["getAgent"]
  avatarRevision: NovaAgents["avatarRevision"]
  upstreamConnected: boolean
  maintenance: ReturnType<typeof useMaintenanceStatus>
  providers: Parameters<typeof useSessionHealth>[2]
  pendingContext: PendingVisibleContextController

  // The runtime's actions, each taking the discussion id.
  sendMessage: Discussions["sendMessage"]
  sendInput: Discussions["sendInput"]
  interruptDiscussion: Discussions["interruptDiscussion"]
  answerQuestion: Discussions["answerQuestion"]
  decidePermission: Discussions["decidePermission"]
  stopBackgroundTask: Discussions["stopBackgroundTask"]
  loadEarlierMessages: Discussions["loadEarlierMessages"]
  readOnFromMessage: Discussions["readOnFromMessage"]
  closeReadingWindow: Discussions["closeReadingWindow"]
  retryHistoryLoad: Discussions["retryHistoryLoad"]
  rollbackDiscussion: Discussions["rollbackDiscussion"]
  reopenDiscussion: Discussions["reopenDiscussion"]

  // What the host owns for this pane.
  /** The session read Session Info shares with the composer's health pill. */
  sessionStats: SessionStatsState["stats"]
  /** Opens Session Info for this discussion; absent where the pane has none (anchored panes), so the pill shows no details button. */
  openSessionDetails?: () => void
  onOpenDiscussion: (id: string) => void
  resolveEventLink: (event: ParsedEvent) => (() => void) | undefined
  resolveFileLink: (filePath: string, opts?: { line?: number }) => () => void
  focusMessageRequest: Parameters<typeof ChatPanel>[0]["focusMessageRequest"]
  onFocusMessageResult: Parameters<typeof ChatPanel>[0]["onFocusMessageResult"]
  /** Brings one of the person's messages to the top, reading earlier history when it is not loaded. */
  onGoToMessage: (uid: string) => void
  renderAttachmentActions: (props: { disabled: boolean }) => ReactNode
  speechBackend: Parameters<typeof ChatPanel>[0]["speechBackend"]
  pushToTalkKey: Parameters<typeof ChatPanel>[0]["pushToTalkKey"]
  /** Overrides the composer focus setting: a pane that doesn't own the keyboard never takes focus on its own. */
  autoFocusMode?: ComposerAutoFocusMode
  stateActionBusy: boolean
  onStateAction: (action: StateAction) => Promise<void> | void
}

/**
 * One discussion's chat: the ChatPanel and the hooks that belong to its discussion (jobs, cards,
 * queue, tool fields, attachments, provider recovery, reactions, activity row, questions).
 * The centre renders through it; the header, voice, Journal and list stay with ChatView.
 */
export const DiscussionPane = memo(function DiscussionPane({
  discussionId,
  view,
  ready,
  placeholder,
  header,
  historyRenderPending,
  coveredByJournal,
  focused,
  discussions,
  archivedDiscussions,
  titleOf,
  groupingView,
  projectGrouping,
  delegationActivity,
  backgroundTasksByDiscussion,
  awaitingAnswerByDiscussion,
  summaryViews,
  heartbeatAgents,
  offlineSessionNodes,
  thumbnails,
  agents,
  getAgent,
  avatarRevision,
  upstreamConnected,
  maintenance,
  providers,
  pendingContext,
  sendMessage,
  sendInput,
  interruptDiscussion,
  answerQuestion,
  decidePermission,
  stopBackgroundTask,
  loadEarlierMessages,
  readOnFromMessage,
  closeReadingWindow,
  retryHistoryLoad,
  rollbackDiscussion,
  reopenDiscussion,
  sessionStats,
  openSessionDetails,
  onOpenDiscussion,
  resolveEventLink,
  resolveFileLink,
  focusMessageRequest,
  onFocusMessageResult,
  onGoToMessage,
  renderAttachmentActions,
  speechBackend,
  pushToTalkKey,
  autoFocusMode: autoFocusOverride,
  stateActionBusy,
  onStateAction,
}: DiscussionPaneProps) {
  const { t: uiText, language } = useUiText()
  const navigate = useNavigate()
  const environment = useUiEnvironment()
  const { toast } = useToast()
  const settings = useLocalSettings()
  const now = useDiscussionDisplayDay()
  const dailyLabel = uiText("dailyDiscussion")

  // ChatView's names, so the code moved from it reads as it did: "active" is this pane's discussion.
  const activeDiscussionId = discussionId
  const activeDiscussion = view.discussion
  const activeMessages = view.messages
  const activeToolDetailView = view.toolDetailView
  const activeStopReason = view.stopReason
  const activeProviderRecovery = view.providerRecovery
  const {
    isStreaming, supportsSteering, supportsRollback, backgroundTasks, providerRetry, isInterrupting, isResumePending,
    pendingQuestion, questionOutcome, permissionApprovals, permissionNotices, isLoadingMessages, hasEarlierMessages,
    heldEventUids, isLoadingEarlier, historyLoadFailure, earlierHistoryLoadFailure, readingWindow: reading,
  } = view
  const handleSelectDiscussion = onOpenDiscussion
  const handleStateAction = onStateAction
  const activeAgent = activeDiscussion ? getAgent(activeDiscussion.agentId) : undefined
  const activeDisplayTitle = activeDiscussion ? titleOf(activeDiscussion) : null
  const discussionClosed = activeDiscussion?.status === "archived" || activeDiscussion?.status === "archiving"
  // Another app owns this discussion (a Storyboard campaign Agent thread): Nova shows
  // its transcript but never writes to it or sends into its session.
  const owningApp = activeDiscussion?.ownedBy ? formatOwningApp(activeDiscussion.ownedBy.app) : null
  const avatarBase = activeAgent ? activeAgent.avatarUrl : "/api/apps/nova/avatar"
  const avatarSrc = versionedAvatarSrc(avatarBase, avatarRevision)

  const conversationRollback = useMemo(() => activeDiscussionId
    ? {
        supported: supportsRollback,
        request: (messageUid: string) => rollbackDiscussion(activeDiscussionId, messageUid),
      }
    : undefined, [activeDiscussionId, supportsRollback, rollbackDiscussion])
  const payloadSessionId = activeDiscussion?.sessionId ?? null
  const toolDetails = useDiscussionToolFields(
    !ready || historyRenderPending ? null : activeDiscussionId,
    payloadSessionId,
    activeToolDetailView?.sessionId === payloadSessionId ? activeToolDetailView.epoch : undefined,
  )
  const { loadTranscriptPayload, getTranscriptPayloadDownloadUrl, getTranscriptPayloadMediaUrl } = useTranscriptPayloadLinks(activeDiscussionId)

  const offlineSessionNode = activeDiscussion?.sessionId ? offlineSessionNodes.get(activeDiscussion.sessionId) : undefined
  const sessionHealth = useSessionHealth(sessionStats, providerUsageStore, providers, openSessionDetails)

  const prepareOutgoingMessage = useCallback((message: OutgoingMessageDraft): OutgoingMessageDraft => {
    if (!activeDiscussionId) return message
    const pending = pendingContext.consume(activeDiscussionId)
    if (!pending) return message
    return applyPendingVisibleContext({
      ...message,
      content: formatContextMessage(pending.context, message.content),
    }, pending)
  }, [activeDiscussionId, pendingContext])

  const activePendingContext = pendingContext.get(activeDiscussionId)

  const handleSend = useCallback((content: string, images?: ImageAttachment[], options?: SendOptions) => {
    if (!activeDiscussionId) return
    return sendMessage(activeDiscussionId, content, images, options)
  }, [activeDiscussionId, sendMessage])

  // What a LIVE report needs around it: titles, workstreams (the sidebar groups) and a way to answer.
  const liveReportHost = useMemo<LiveReportHost>(() => ({
    discussions,
    groupOf: (discussionId) => {
      const discussion = discussions.find(d => d.id === discussionId)
      const label = discussion && projectGrouping ? discussionLabel(discussion, groupingView) : undefined
      if (!label?.group) return null
      const visual = groupingView?.groups?.find(group => group.name === label.group)
      return { name: label.group, icon: `ph-bold ph-${groupingIcon(visual?.icon)}` }
    },
    agent: null,
    reply: (text) => { void handleSend(text) },
    stateOf: discussionStateResolver({
      delegationActivity, backgroundTasks: backgroundTasksByDiscussion, awaitingAnswer: awaitingAnswerByDiscussion,
      summaryViews, heartbeatAgents, titleOf: discussionTitleLookup(discussions, { now, locale: language, dailyLabel }), offlineSessionNodes,
    }),
  }), [discussions, groupingView, handleSend, projectGrouping, delegationActivity, backgroundTasksByDiscussion, awaitingAnswerByDiscussion, summaryViews, heartbeatAgents, offlineSessionNodes, now, language, dailyLabel])

  // Cards in the Agent's replies remember what the person chose, and Send is the person's own message.
  const cardHost = useCardHost(activeDiscussionId, activeAgent?.name, useCallback((text: string) => { void handleSend(text) }, [handleSend]))

  const handleSendInput = useCallback((input: ChatInputPart[], attachments: UploadedAttachment[], options?: SendOptions) => {
    if (!activeDiscussionId) return
    return sendInput(activeDiscussionId, input, attachments, options)
  }, [activeDiscussionId, sendInput])

  const queueTransport = useMemo<ChatQueueTransport | undefined>(() => activeDiscussionId
    ? discussionQueueTransport(activeDiscussionId, environment.window)
    : undefined, [activeDiscussionId, environment.window])

  const handleInterrupt = useCallback(() => {
    if (!activeDiscussionId) return
    interruptDiscussion(activeDiscussionId)
  }, [activeDiscussionId, interruptDiscussion])

  // `answer` is the readable form; `payload` is what actually goes on the wire
  // (the picked labels, or freeform text typed instead of picking).
  const handleAnswerQuestion = useCallback((answer: string, payload?: QuestionAnswerPayload) => {
    if (!activeDiscussionId) return
    answerQuestion(activeDiscussionId, answer, payload)
  }, [activeDiscussionId, answerQuestion])

  // Rejects with the server's words (approval_requires_person...), which the card shows.
  const handlePermissionDecision = useCallback((payload: PermissionDecisionPayload) => {
    if (!activeDiscussionId) return Promise.reject(new Error("No discussion is open."))
    return decidePermission(activeDiscussionId, payload)
  }, [activeDiscussionId, decidePermission])

  const handleLoadEarlier = useCallback(() => {
    if (!activeDiscussionId) return
    return loadEarlierMessages(activeDiscussionId)
  }, [activeDiscussionId, loadEarlierMessages])

  // Far back, the chat shows the stretch around that message; the live messages keep arriving behind it.
  const readingWindow = useMemo<ReadingWindow | null>(() => reading && activeDiscussionId ? {
    ...reading,
    onLoadEarlier: () => readOnFromMessage(activeDiscussionId, "before"),
    onLoadLater: () => readOnFromMessage(activeDiscussionId, "after"),
    onReturnToLatest: () => closeReadingWindow(activeDiscussionId),
  } : null, [activeDiscussionId, closeReadingWindow, reading, readOnFromMessage])

  const handleRetryHistory = useCallback(() => {
    if (!activeDiscussionId) return
    return retryHistoryLoad(activeDiscussionId)
  }, [activeDiscussionId, retryHistoryLoad])

  const [reopenPending, setReopenPending] = useState(false)
  const handleReopen = useCallback(async () => {
    if (!activeDiscussionId || reopenPending) return
    setReopenPending(true)
    try {
      await reopenDiscussion(activeDiscussionId)
    } finally {
      setReopenPending(false)
    }
  }, [activeDiscussionId, reopenDiscussion, reopenPending])

  // The Agent's Heartbeat is what picks an Orchestrated discussion up: without an open one, nothing would.
  const agentHasHeartbeat = !!activeDiscussion && heartbeatAgents.has(activeDiscussion.agentId)
  const activeDelegations = activeDiscussion ? delegationActivity[activeDiscussion.id] : undefined
  const summaryView = activeDiscussion && !activeDiscussion.confidential ? summaryViews[activeDiscussion.id] : undefined
  const activeSummary = isStreaming ? null : currentDiscussionSummary(activeDiscussion, summaryView)
  // The activity row's state square says what the list row's square says, through the same function.
  // An Orchestrated discussion waiting on another names it, from the Heartbeat's decision (the current summary).
  const discussionTitle = useMemo(() => discussionTitleLookup(discussions, { now, locale: language, dailyLabel }), [discussions, now, language, dailyLabel])
  const activeState = activeDiscussion ? discussionStateResolver({
    delegationActivity, backgroundTasks: backgroundTasksByDiscussion, summaryViews, heartbeatAgents, titleOf: discussionTitle, offlineSessionNodes,
    awaitingAnswer: { [activeDiscussion.id]: pendingQuestion ? (pendingQuestion.kind === "permission" ? "permission" : "question")
      : awaitingAnswerByDiscussion[activeDiscussion.id] },
  })(activeDiscussion) : null

  // Delegations are host work in the chat's one activity row, after the
  // session, its agents and its background tasks.
  const delegationRowActivity = useMemo(() => delegationActivityGroup(activeDelegations), [activeDelegations])
  const handleStopBackgroundTask = useCallback((taskId: string) =>
    activeDiscussionId ? stopBackgroundTask(activeDiscussionId, taskId) : undefined,
  [activeDiscussionId, stopBackgroundTask])
  // Asks an unattended session denied: small notes under the newest assistant message, not cards and
  // not answerable. Live only; the denial also reaches the transcript as that tool call's result.
  const renderPermissionNotices = useCallback((_block: MessageBlock, index: number) => {
    if (!permissionNotices?.length) return null
    if (index !== activeMessages.findLastIndex(message => message.role === "assistant")) return null
    return (
      <div data-testid="permission-denied-notices" className="mt-1 space-y-0.5">
        {permissionNotices.map((notice, i) => (
          <details key={i} className="text-xs text-text-muted">
            <summary className="cursor-pointer">
              <span>{PERMISSION_NOTICE_SUMMARY}</span>
            </summary>
            <div className="ml-4 mt-1 space-y-1 break-words whitespace-pre-wrap">
              {notice.action && <div>{notice.action}</div>}
              <div>{notice.toolName}: {notice.reason}</div>
            </div>
          </details>
        ))}
      </div>
    )
  }, [permissionNotices, activeMessages])
  const discussionNoticeRoot = useRef<HTMLDivElement>(null)
  const hideComposer = activeDiscussion?.type === "heartbeat" || discussionClosed || !!owningApp
  useComposerHandoff(activeDiscussionId, discussionNoticeRoot, ready && !!activeDiscussion && !hideComposer)
  const discussionNoticeRows = useMemo(() => activeMessages.map(block => ({
    uid: typeof block.metadata?.messageUid === "string" ? block.metadata.messageUid : block.id,
    role: block.role,
    timestamp: block.timestamp,
    inputMessageUids: block.inputMessageUids,
  })), [activeMessages])
  const showInlineDiscussionNotices = !coveredByJournal && !activeDiscussion?.ownedBy
  const renderDiscussionNoticeAnchor = useCallback((block: MessageBlock, sourceIndices: readonly number[]) => (
    <div
      data-discussion-notice-anchor={sourceIndices.join(" ")}
      data-discussion-notice-tools={block.parts.flatMap(part => part.toolUseId ? [part.toolUseId] : []).join(" ") || undefined}
    />
  ), [])
  const renderStatusLine = useCallback(({ isStreaming, isReconnecting, messages, providerRetry }: { isStreaming: boolean; isReconnecting: boolean; messages: import("@redbamboo/chat").MessageBlock[]; providerRetry: import("@redbamboo/chat").ProviderRetryStatus | null }) => (
    <NovaStatusLine isStreaming={isStreaming} isReconnecting={isReconnecting} messages={messages} providerRetry={providerRetry} />
  ), [])

  // Message senders carry the Agent id; Agent notes know their sender only by
  // the slug in their source, and slugs never take the shape of an id.
  const resolveAgentInfo = useCallback((agentRef: string) => {
    const agent = getAgent(agentRef) ?? agents.find(candidate => candidate.slug === agentRef)
    if (!agent) return undefined
    return { name: agent.name, avatarUrl: agent.avatarUrl }
  }, [agents, getAgent])

  // Read from what this client already lists, so a confidential origin it may
  // not read has no title to show, and a retitle shows without reloading history.
  const resolveNoteDiscussion = useCallback((id: string): (NoteOriginDiscussion & { summary: DiscussionInfo }) | undefined => {
    const open = discussions.find(candidate => candidate.id === id)
    const known = open ?? archivedDiscussions.find(candidate => candidate.id === id)
    if (!known) return undefined
    const closed = known.status === "archived" || known.status === "archiving"
    return {
      title: titleOf(known),
      agentId: known.agentId ?? null,
      archived: !open || closed,
      summary: known,
    }
  }, [archivedDiscussions, discussions, titleOf])
  const summaryDiscussionTitle = useCallback((id: string) => resolveNoteDiscussion(id)?.title ?? null, [resolveNoteDiscussion])
  // The discussion's state is the chat's one activity row when it has something to say: [its square][its icon][its
  // words], the same triplet as its list square's colour and tooltip and as its Status dialog. The square and the
  // words open those details. Otherwise the row is the session's, or its pending question and delegations.
  const activeOrchestration = activeDiscussion ? behaviourMarks(activeDiscussion, agentHasHeartbeat).orchestration : null
  // The state's one button lives in the activity row; a Retry names the request it resends.
  const retryActionLabel = retryLabel(lastPersonRequest(activeMessages))
  const baseStateAction = activeState?.action ?? null
  const stateAction = useMemo(() => baseStateAction?.kind === "retry" ? { ...baseStateAction, label: retryActionLabel } : baseStateAction,
    [baseStateAction, retryActionLabel])
  const hostRowActivity = useMemo(() => withDiscussionStateActivity(withWaitingActivity(delegationRowActivity, pendingQuestion), {
    discussion: activeDiscussion, state: activeState, summary: activeSummary, sessionWorking: isStreaming,
    action: stateAction && <StateActionButton action={stateAction} color={activeState ? STATE_COLOURS[activeState.colour] : undefined} busy={stateActionBusy} onRun={handleStateAction} />,
    renderDetails: close => activeDiscussion && activeState && (
      <DiscussionStateDetails discussion={activeDiscussion} state={activeState} orchestration={activeOrchestration}
        summary={activeSummary} view={summaryView} titleOf={summaryDiscussionTitle} onOpenDiscussion={id => { close(); handleSelectDiscussion(id) }}>
        {activeDelegations && (activeDelegations.ongoingCount > 0 || activeDelegations.unknownCount > 0) && <DelegationsInfo activity={activeDelegations} />}
      </DiscussionStateDetails>
    ),
  }), [delegationRowActivity, pendingQuestion, activeDiscussion, activeState, activeOrchestration, activeDelegations, activeSummary, isStreaming, summaryView, summaryDiscussionTitle, handleSelectDiscussion, stateAction, stateActionBusy, handleStateAction])

  // A note held for the session's next turn is in the discussion but not in the conversation yet.
  const resolveHeldEvent = useCallback<ResolveEventQueueStatus>(part => {
    const uid = eventInputMessageUid(part)
    return uid && heldEventUids?.has(uid) ? HELD_EVENT_STATUS : undefined
  }, [heldEventUids])

  const resolveAgentNote = useCallback((event: ParsedEvent) => {
    const presentation = describeAgentNote(event, {
      currentDiscussionId: activeDiscussionId,
      resolveAgent: resolveAgentInfo,
      resolveDiscussion: resolveNoteDiscussion,
      onOpenDiscussion: handleSelectDiscussion,
    })
    if (!presentation || !activeDiscussion || activeDiscussion.id !== activeDiscussionId) return presentation
    const sent = event.key === "agent-note-sent"
    const counterpart = sent ? event.data?.targetDiscussionId : event.data?.discussionId
    if (typeof counterpart !== "string" || !counterpart || counterpart === activeDiscussion.id) return presentation
    const other = resolveNoteDiscussion(counterpart)
    return {
      ...presentation,
      renderExchange: ({ part, ...slot }) => (
        <DiscussionThumbnailCacheContext.Provider value={thumbnails}>
          <AgentNoteExchange
            key={activeDiscussion.id + ":" + counterpart}
            {...slot}
            current={{
              id: activeDiscussion.id,
              title: activeDisplayTitle ?? "Untitled discussion",
              agentId: activeDiscussion.agentId,
              summary: activeDiscussion,
              canOpen: true,
            }}
            other={{
              id: counterpart,
              title: presentation.discussion,
              agentId: other?.agentId ?? null,
              summary: other?.summary.confidential && !activeDiscussion.confidential ? undefined : other?.summary,
              canOpen: !!presentation.discussionHref,
            }}
            clicked={{
              uid: part.messageUid ?? part.messageId ?? "opened-note",
              direction: sent ? "sent" : "received",
              content: event.text,
              timestamp: event.postedAt ?? event.timestamp,
              agentId: sent ? activeDiscussion.agentId : typeof event.data?.agent === "string" ? event.data.agent : other?.agentId ?? null,
              failed: sent && event.data?.failed === true,
            }}
            onOpenDiscussion={handleSelectDiscussion}
            resolveAgent={resolveAgentInfo}
            resolveImageSrc={resolveImageSrc}
            resolveFileLink={resolveFileLink}
            visualSettings={{
              grouping: groupingView,
              showAvatars: settings.showDiscussionAvatars,
              useThumbnails: settings.useDiscussionThumbnails,
            }}
          />
        </DiscussionThumbnailCacheContext.Provider>
      ),
    } satisfies import("@redbamboo/chat").AgentNotePresentation
  }, [activeDiscussion, activeDiscussionId, activeDisplayTitle, groupingView, handleSelectDiscussion, resolveAgentInfo, resolveFileLink, resolveNoteDiscussion, settings.showDiscussionAvatars, settings.useDiscussionThumbnails, thumbnails])

  const renderEventDetails = useCallback<RenderEventDetails>((event, { part, ...slot }) => {
    if (!activeDiscussion || activeDiscussion.id !== activeDiscussionId || !delegationEventPath(event.key, event.data)) return null
    const sessionId = event.data!.sessionId as string
    const uid = part.messageUid ?? part.messageId
    if (!uid) return null
    let revision: string | null = null
    for (let index = activeMessages.length - 1; index >= 0; index--) {
      const latest = activeMessages[index].parts.findLast(item => {
        if (item.toolName !== "event:delegation" && item.toolName !== "event:delegate") return false
        return parseEventPart(item)?.data?.sessionId === sessionId
      })
      if (!latest) continue
      revision = latest.messageUid ?? latest.messageId ?? activeMessages[index].id
      break
    }
    return (
      <DelegationExchange
        key={activeDiscussion.id + ":" + sessionId}
        {...slot}
        discussion={{
          id: activeDiscussion.id,
          title: activeDisplayTitle ?? "Untitled discussion",
          agent: activeDiscussion.agentId ? resolveAgentInfo(activeDiscussion.agentId)?.name : undefined,
        }}
        sessionId={sessionId}
        opened={{
          uid,
          kind: event.key === "delegate" ? "update" : event.data?.continued === true ? "follow-up" : "brief",
          content: event.text,
          timestamp: event.postedAt ?? event.timestamp,
        }}
        revision={revision}
        navigate={navigate}
      />
    )
  }, [activeDiscussion, activeDiscussionId, activeDisplayTitle, activeMessages, navigate, resolveAgentInfo])

  const { reactions, react, unreact } = useReactions(activeDiscussionId)

  const renderSideActions = useCallback((block: MessageBlock) => {
    const msgKey = block.id
    const msgReactions = reactions[msgKey] ?? []

    const handleToggle = (emoji: string, hasReacted: boolean) => {
      if (hasReacted) unreact(msgKey, emoji)
      else react(msgKey, emoji)
    }
    const handleAdd = (emoji: string) => react(msgKey, emoji)

    return (
      <>
        <ReactionPills reactions={msgReactions} onToggle={handleToggle} />
        <div className="opacity-0 [@media(hover:hover)]:group-hover/msg:opacity-100 group-data-[actions]/msg:opacity-100 transition-opacity duration-150">
          <AddReactionButton onAdd={handleAdd} align={block.role === "user" ? "right" : "left"} />
        </div>
      </>
    )
  }, [reactions, react, unreact])

  // The same picker, as the message menu's React submenu (context menu, ⋮ and touch sheet).
  const reactionEmoji = useReactionEmoji()
  const reactionChoices = useMemo(
    () => reactionEmoji.map(item => ({ emoji: item.emoji, icon: normalizeIcon(item.icon), name: item.name })),
    [reactionEmoji],
  )
  const getMessageActions = useCallback(
    (block: MessageBlock) => reactionMenuEntries(reactionChoices, emoji => react(block.id, emoji)),
    [reactionChoices, react],
  )

  const renderWhatISeeAttachment = useCallback(() => activePendingContext ? (
    <PendingContextAttachment
      context={activePendingContext.context}
      onDismiss={() => pendingContext.clear(activeDiscussionId)}
    />
  ) : null, [activeDiscussionId, activePendingContext, pendingContext])

  const { hiddenFriezeMarkers, friezeDensity } = settings
  // Live and every other discussion keep separate marker preferences.
  const markerScope = friezeMarkerScope(activeDiscussion?.type)
  // The store keeps one object until the setting changes, so this stays stable.
  const hiddenMarkers = useMemo(
    () => normalizeHiddenFriezeMarkers(hiddenFriezeMarkers)[markerScope],
    [hiddenFriezeMarkers, markerScope],
  )
  const isFriezeMarkerVisible = useMemo(() => friezeMarkerVisibility(hiddenMarkers), [hiddenMarkers])
  const timeline = useConversationTimeline({
    discussionId: activeDiscussionId,
    sessionId: activeDiscussion?.sessionId,
    isStreaming,
    visible: settings.showConversationTimeline,
    focused: focused && !coveredByJournal,
    onGoToMessage,
  })
  const jobsTransport = useMemo(() => activeDiscussionId
    ? createDiscussionJobsTransport(activeDiscussionId, (path, init) => novaExecution.fetch(path, init))
    : null, [activeDiscussionId])
  const jobsDiscussion = activeDiscussion ? { id: activeDiscussion.id, sessionId: activeDiscussion.sessionId } : null
  const jobs = useChatJobs({
    enabled: !!activeDiscussion,
    conversationKey: activeDiscussionId,
    since: activeMessages[0]?.timestamp,
    transport: jobsTransport,
    mayConcern: data => !!jobsDiscussion && jobFrameConcernsDiscussion(data, jobsDiscussion),
    confidential: activeDiscussion?.confidential ?? false,
    jobHref: computeJobHref,
  })
  const handleStopJob = useCallback(async (job: ChatJob) => {
    if (!activeDiscussionId) return
    try {
      await stopDiscussionJob(activeDiscussionId, job.id, path => api.post(path))
    } catch (error) {
      toast({ title: translateUi("couldNotStopTheJob"), description: error instanceof Error ? error.message : String(error), variant: "error" })
    }
  }, [activeDiscussionId, toast])
  const composerFocus = useComposerFocusSettings()
  const autoFocusMode = autoFocusOverride ?? composerFocus.autoFocusMode
  const historyPending = historyRenderPending || (isLoadingMessages && activeMessages.length === 0)
  const showDiscussionNotices = !coveredByJournal && !activeDiscussion?.ownedBy
  const showProviderRecovery = showDiscussionNotices && !discussionClosed
    && activeDiscussion?.type !== "heartbeat" && activeDiscussion?.status !== "thinking"
    && upstreamConnected && !historyPending && !isStreaming && !isInterrupting && !isResumePending && !pendingQuestion
  const providerAuthenticationRecovery = useProviderAuthenticationRecovery(
    showProviderRecovery ? activeProviderRecovery ?? null : null,
    activeDiscussion?.id ?? null,
  )

  if (!ready || !activeDiscussion) return placeholder
  return (
    <div ref={discussionNoticeRoot} className="flex-1 flex flex-col min-h-0 min-w-0 relative">
      {historyPending && (
        <div role="status" className="pointer-events-none absolute inset-0 flex items-center justify-center z-10">
          <i aria-hidden="true" className="ph-bold ph-spinner animate-spin text-2xl opacity-40" />
          <span className="sr-only">{uiText("loadingDiscussion")}</span>
        </div>
      )}
      {historyLoadFailure && activeMessages.length === 0 && !historyPending && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-4">
          <div
            role="alert"
            data-slot="history-load-error"
            className="pointer-events-auto w-full max-w-sm rounded-xl border border-destructive-a30 bg-card px-4 py-3 text-center shadow-lg"
          >
            <i aria-hidden="true" className="ph-bold ph-warning-circle text-xl text-destructive" />
            <p className="mt-1 text-sm font-semibold text-contrast">{uiText("couldntLoadThisDiscussion")}</p>
            <p className="mt-1 break-words text-xs leading-relaxed text-text-muted">{historyLoadFailure.message}</p>
            <button
              type="button"
              onClick={handleRetryHistory}
              className="mt-3 inline-flex h-8 items-center justify-center rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-a50"
            >
              {uiText("retry")}
            </button>
          </div>
        </div>
      )}
      {showDiscussionNotices && (
        <PluginExtensionSlot
          key={activeDiscussion.id}
          targetPluginId="nova"
          slotId="discussion-notices"
          context={{ discussionId: activeDiscussion.id, isStreaming, inlineOutreach: true }}
        />
      )}
      <LiveReportHostProvider host={liveReportHost}>
        <CardHostProvider host={cardHost}>
        <ChatBlockRenderersProvider renderers={NOVA_BLOCKS}>
          <ChatPanel
            messages={historyRenderPending ? NO_MESSAGES : activeMessages}
            isStreaming={isStreaming}
            supportsSteering={supportsSteering}
            rollback={conversationRollback}
            backgroundTasks={backgroundTasks}
            onStopBackgroundTask={handleStopBackgroundTask}
            hostActivity={hostRowActivity}
            renderMessageExtra={renderPermissionNotices}
            renderTranscriptAnchor={showInlineDiscussionNotices ? renderDiscussionNoticeAnchor : undefined}
            transcriptTail={showInlineDiscussionNotices && (
              <PluginExtensionSlot
                key={activeDiscussion.id}
                targetPluginId="nova"
                slotId="discussion-transcript-notices"
                context={{ discussionId: activeDiscussion.id, isStreaming, rows: discussionNoticeRows, root: discussionNoticeRoot }}
              />
            )}
            isReconnecting={!upstreamConnected}
            providerRetry={providerRetry}
            interrupting={isInterrupting}
            resumePending={isResumePending}
            onSend={handleSend}
            onSendInput={handleSendInput}
            queueTransport={queueTransport}
            offlineSessionNode={offlineSessionNode}
            queuedEventsWait
            maintenanceStatus={maintenance.status}
            maintenanceStatusUnavailable={maintenance.unavailable}
            hasServerSession={savesMessagesDuringUpdate(activeDiscussion)}
            sessionHealth={sessionHealth}
            providerAuthenticationRecovery={providerAuthenticationRecovery}
            prepareOutgoingMessage={prepareOutgoingMessage}
            attachmentTransport={attachmentTransport}
            enableFileAttachments
            onInterrupt={handleInterrupt}
            sessionId={activeDiscussionId}
            autoFocusMode={autoFocusMode}
            draftStorageKey={NOVA_DRAFT_STORAGE_KEY}
            disabled={discussionClosed || !!owningApp}
            hideComposer={hideComposer}
            pendingQuestion={pendingQuestion}
            questionOutcome={questionOutcome}
            onAnswerQuestion={handleAnswerQuestion}
            permissionApprovals={permissionApprovals}
            onPermissionDecision={owningApp || discussionClosed ? undefined : handlePermissionDecision}
            hasEarlierMessages={hasEarlierMessages && !earlierHistoryLoadFailure}
            onLoadEarlier={handleLoadEarlier}
            isLoadingEarlier={isLoadingEarlier}
            readingWindow={historyRenderPending ? null : readingWindow}
            focusMessageRequest={focusMessageRequest}
            onFocusMessageResult={onFocusMessageResult}
            timeline={timeline}
            placeholder={composerPlaceholder(activeAgent?.name, activeDiscussion.status, activeStopReason, {
              memory: uiText("memoryStopPlaceholder"),
              talk: name => uiText("chatWithAgent", { name }),
            })}
            header={header}
            speechBackend={speechBackend}
            pushToTalkKey={pushToTalkKey}
            resolveImageSrc={resolveImageSrc}
            resolveFileLink={resolveFileLink}
            resolveEventLink={resolveEventLink}
            loadTranscriptPayload={loadTranscriptPayload}
            getTranscriptPayloadMediaUrl={getTranscriptPayloadMediaUrl}
            getTranscriptPayloadDownloadUrl={getTranscriptPayloadDownloadUrl}
            {...toolDetails}
            assistantAvatar={avatarSrc}
            resolveAgentInfo={resolveAgentInfo}
            resolveAgentNote={resolveAgentNote}
            renderEventDetails={renderEventDetails}
            resolveHostEventStatus={resolveHeldEvent}
            isFriezeMarkerVisible={isFriezeMarkerVisible}
            friezeDensity={normalizeFriezeDensity(friezeDensity)}
            hideJobMarkers={hiddenMarkers.includes(JOB_MARKER_KEY)}
            jobs={jobs}
            onStopJob={jobs ? handleStopJob : undefined}
            renderStatusLine={renderStatusLine}
            renderComposerAttachments={renderWhatISeeAttachment}
            renderAttachmentActions={renderAttachmentActions}
            renderSideActions={renderSideActions}
            getMessageActions={getMessageActions}
            footer={owningApp ? (
              <div
                data-slot="owned-discussion-bar"
                className="shrink-0 border-t border-overlay-8 bg-card px-4 py-3"
              >
                <div className="mx-auto flex max-w-3xl items-center gap-2 text-sm text-text-muted">
                  <i aria-hidden="true" className="ph-bold ph-plugs-connected shrink-0" />
                  <span>This discussion belongs to {owningApp}. Continue it there.</span>
                </div>
              </div>
            ) : discussionClosed ? (
              <div
                data-slot="archived-discussion-bar"
                className="shrink-0 border-t border-overlay-8 bg-card px-4 py-3"
              >
                <div className="mx-auto flex max-w-3xl items-center justify-between gap-3">
                  <span className="text-sm text-text-muted">{uiText("thisDiscussionIsArchived")}</span>
                  <button
                    type="button"
                    onClick={() => { void handleReopen() }}
                    disabled={reopenPending || activeDiscussion.status === "archiving" || !activeDiscussion.sessionId}
                    title={!activeDiscussion.sessionId ? uiText("thisArchiveHasNoProviderSessionTo") : undefined}
                    className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary px-3 text-xs font-semibold text-primary-foreground transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <i aria-hidden="true" className={`ph-bold ${reopenPending ? "ph-spinner animate-spin" : "ph-arrow-counter-clockwise"}`} />
                    {activeDiscussion.status === "archiving" ? uiText("finalizing") : reopenPending ? uiText("reopening") : uiText("reopen")}
                  </button>
                </div>
              </div>
            ) : null}
          />
        </ChatBlockRenderersProvider>
        </CardHostProvider>
      </LiveReportHostProvider>
    </div>
  )
})
