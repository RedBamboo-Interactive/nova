import { translateUi, useUiText } from "../localization"
import { useState, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, type ButtonHTMLAttributes, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type Ref } from "react"
import { useParams, useNavigate, useLocation } from "react-router-dom"
import { JournalView } from "../components/journal/journal-view"
import { JOURNAL_ROUTE, isJournalPath, journalPath } from "../lib/journal"
import { MasterDetailLayout, PanelHeader, Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger, Tabs, TabsList, TabsTrigger, useDockController, useDockDragSource, useToast, useUiEnvironment } from "@redbamboo/ui"
import { useOfflineSessionNodes, type MessageBlock } from "@redbamboo/chat"
import { useDiscussionToolFields } from "../hooks/use-discussion-tool-fields"
import { ConversationActionsMenu, EditableTitle, MESSAGE_PARAM, SessionInfoButton, createProviderUsageReset, createSessionNodeSettingsClient, type SessionInferenceSettingsClient, ShareDialog, discussionShareSource, messageDeepLinkStep, useConversationShortcuts, useGoToMessage, useMaintenanceStatus, useShare, useTitleUpdate, withoutMessageParam, usePushToTalkSettings, type ParsedEvent, type ProviderUsageSnapshot, type AccessLevel, type UploadedAttachment, type SessionInfoSkills } from "@redbamboo/chat"
import { captureVisibleAppContext, useBreadcrumbLabel, getEntityHref, runUiSurfaceAction, useCommand, useUiSurface, VisibleAppContextCaptureError, type UiSurfaceActionResult, type VisibleAppContext } from "@redbamboo/utility"
import { DiscussionSidebar, type DiscussionRowAction } from "../components/discussion/discussion-sidebar"
import { DiscussionSearchOpenContext, SearchOverlay } from "../components/discussion/search-overlay"
import { DiscussionThumbnail, DiscussionThumbnailCacheContext, useDiscussionThumbnailCache } from "../components/discussion/discussion-thumbnail"
import { discussionGroupingMode, discussionLabel, discussionSections, groupingIcon, moveDiscussionGroup } from "../lib/discussion-grouping"
import { isMobileClient } from "../components/floating-nova-support"
import { DISCUSSION_SHORTCUTS, discussionActionEntries } from "../components/discussion/discussion-actions"
import { ArtifactsSurface } from "../components/discussion/artifacts-surface"
import { AgentPicker } from "../components/agent-picker"
import { TransitioningAgentAvatar } from "../components/transitioning-agent-avatar"
import { DelegationsInfo } from "../components/delegation-activity"
import { WorktreeChips } from "../components/discussion/worktree-chips"
import { DiscussionBehaviourList, OrchestrationStatus, orchestrationAccent, type BehaviourItem } from "../components/discussion/discussion-behaviour"
import { BEHAVIOUR_ICONS, agentsWithHeartbeat, effectiveBehaviours, hasIntrinsicBehaviours } from "../lib/discussion-behaviours"
import { AttachSkillDialog, SkillChips } from "../components/discussion/skill-chips"
import { capabilityPath, infoAttachments, infoRequests, skillRequestPath } from "../lib/discussion-skills"
import { createNovaSpeechBackend } from "../lib/speech"
import { useLocalSettings } from "../hooks/use-local-settings"
import { versionedAvatarSrc } from "../lib/agent-directory-sync"
import { recordingUsageLoader, resolveLiveProvider, usageKey } from "../lib/provider-usage-store"
import { LiveQuotaContext, providerUsageStore, type LiveQuotaContextValue } from "../components/discussion/live-quota-ring"
import { useDisc, useNovaAgents, useNovaPendingContext, useSidebarGrouping } from "../App"
import { useSessionStats } from "../hooks/use-session-stats"
import { WRAP_UP_START_TIMEOUT_MS, focusPendingPrompt, wrapUpStep, type WrapUpPhase } from "../lib/discussion-state-action"
import type { StateAction } from "../lib/discussion-state"
import { lastPersonRequest } from "../lib/last-person-request"
import { useDiscussionUsage } from "../hooks/use-discussion-usage"
import { useSessionInfoSources } from "../hooks/use-session-info-sources"
import { DiscussionRunOnSetting, runOnAvailable } from "../components/run-on"
import { useFullAccessEnabled } from "../hooks/use-full-access-enabled"
import { FULL_ACCESS_SETTINGS_HREF, changeAccessLevel, openSettingsFromLink, raiseAccessCap } from "../lib/session-access"
import { DiscussionListMenu } from "../components/discussion/discussion-list-menu"
import { discussionGroupPreferences, discussionIconMode, getSettings, saveDiscussionGroupPreferences, setSettings } from "../lib/settings-store"
import { api, novaExecution } from "../lib/api"
import { findCurrentLive, findLiveHeartbeatPair } from "../lib/live-heartbeat"
import { getAdjacentSidebarDiscussion, getSidebarDiscussionOrder } from "../lib/discussion-navigation"
import { createDiscussionTitleResolver } from "../lib/discussion-display-title"
import { useDiscussionDisplayDay } from "../components/discussion/discussion-display-day"
import {
  FLOATING_NOVA_NAVIGATION_EVENT,
  FLOATING_NOVA_SHORTCUT_LIST,
  getFloatingNovaNavigationAction,
  type FloatingNovaNavigationAction,
} from "../lib/floating-navigation"
import {
  FLOATING_NOVA_CAPTURE_CONTEXT_EVENT,
  type FloatingNovaCaptureContextRequest,
} from "../lib/floating-context"
import { fadeOutgoingTranscript } from "../lib/discussion-transcript-fade"
import { isDiscussionSelectionCurrent, resolveRequestedDiscussionId } from "../lib/discussion-view-selection"
import { opensChat } from "../lib/new-discussion-draft"
import { captureMonitorVisualSource, listMonitorVisualSources, monitorCaptureToContext, type MonitorVisualSource } from "../lib/visual-capture"
import { delegationEventPath, delegationSessionPath } from "../lib/delegation-session-link"
import { AGENT_NOTE_KEY } from "../lib/agent-note"
import { formatOwningApp } from "../lib/discussion-owner"
import { useVoiceCallSurface } from "../lib/voice-call-surface"
import { VoiceSessionPanel, voiceSessionPanelProps } from "../components/voice-session-panel"
import { modelDigestClient } from "../lib/model-digest"
import { DiscussionPane, attachmentTransport, discussionQueueTransport, resolveImageSrc, useTranscriptPayloadLinks } from "./DiscussionPane"
import { ANCHOR_ICON, AnchoredPane, type AnchoredPaneShared } from "./AnchoredPane"
import { useAnchorSlots } from "../hooks/use-anchor-slots"
import { useCentreMounted, useFocusOwner } from "../hooks/use-focus-owner"
import { focusOwnerStore } from "../lib/focus-owner"
import { DISCUSSION_ARCHIVED_EVENT } from "../hooks/use-discussions"
import { chooseHook, inertDockDragSource } from "../lib/dock-skew"
import { anchorMenuState, anchorPanelId, anchorStillOpen, anchorsOnScreen, firstFreeSlot, focusedPane, paneInputProps, pressOnSurface, routeCentre, slotOf } from "../lib/anchor-slots"
import type { AgentInfo, DiscussionInfo } from "../lib/types"

const nodeSettingsClient = createSessionNodeSettingsClient(api)
const resetProviderUsage = createProviderUsageReset(api)
const inferenceSettingsClient: SessionInferenceSettingsClient = {
  load: sessionId => api.get(`/ai-session/sessions/${encodeURIComponent(sessionId)}/inference-settings`),
  set: (sessionId, change) => api.put(`/ai-session/sessions/${encodeURIComponent(sessionId)}/inference-settings`, change),
}

const COMPOSER_INPUT = '[data-slot="composer"] textarea'
const NO_ANCHORED: ReadonlySet<string> = new Set()
// A host older than Nova's packages lacks the dock's external drag: anchors are then unavailable, not fatal.
// Chosen once here, so every render calls the same hook.
const anchorDragSource = chooseHook(useDockDragSource, inertDockDragSource)
const useAnchorDragSource = anchorDragSource.hook
const anchorsAvailable = anchorDragSource.available

function keepComposerFocus(event: ReactMouseEvent<HTMLDivElement>) {
  const row = (event.target as Element).closest?.('[data-discussion-id] [data-slot="item-list-row"]')
  if (event.button !== 0 || !row) return

  const focused = event.currentTarget.ownerDocument.activeElement
  if (focused?.matches(`[data-slot="nova-discussion-pane"] ${COMPOSER_INPUT}`)) {
    event.preventDefault()
  }
}

const speechBackend = createNovaSpeechBackend()
const loadNovaMaintenanceStatus = () => api.get<unknown>("/api/apps/nova/maintenance")

interface QualityTierInfo { slug: string; label: string; color?: string; icon?: string }
interface ProviderInfo {
  slug: string
  name: string
  backend: string
  icon?: string
  iconSvgPath?: string
  color?: string
}

interface DiscussionShortcutsProps {
  discussionId: string
  voiceAvailable: boolean
  canManage: boolean
  canShare: boolean
  isLive: boolean
  openVoice: () => void
  openSessionInfo: () => void
  toggleArtifacts: () => void
  startRename: () => void
  updateTitle: (id: string) => Promise<void> | void
  share: () => void
  rotate: (id: string) => Promise<void> | void
}

// Desktop shortcuts for the open discussion; the menus show the same keys.
// Mounted only for the docked chat: the floating window is a shell service that
// lives outside the shell's CommandProvider, where useCommand throws.
function DiscussionShortcuts({
  discussionId,
  voiceAvailable,
  canManage,
  canShare,
  isLive,
  openVoice,
  openSessionInfo,
  toggleArtifacts,
  startRename,
  updateTitle,
  share,
  rotate,
}: DiscussionShortcutsProps) {
  const { t: uiText } = useUiText()
  useCommand("nova-discussion-voice", {
    label: uiText("openVoice"),
    description: uiText("openVoiceCallControlsForTheCurrent"),
    group: "Discussions",
    shortcut: DISCUSSION_SHORTCUTS.voice,
    enabled: voiceAvailable,
    action: openVoice,
  })

  // Close stays app-wide in the shell (nova-close-discussion), so it is not registered here.
  useConversationShortcuts({
    idPrefix: "nova-discussion",
    group: "Discussions",
    noun: "Discussion",
    info: { action: openSessionInfo, description: uiText("showTheSessionModelAndDelegationsOf") },
    artifacts: { action: toggleArtifacts },
    rename: { action: startRename, enabled: canManage },
    updateTitle: { action: () => void updateTitle(discussionId), enabled: canManage },
    share: { action: share, enabled: canShare },
  })

  useCommand("nova-reset-live-timeline", {
    label: uiText("resetDailyDiscussion"),
    description: uiText("archiveThisDailyDiscussionAndStartA"),
    group: "Discussions",
    shortcut: DISCUSSION_SHORTCUTS.reset,
    keywords: ["rotate", "reset", "live"],
    enabled: isLive,
    action: () => void rotate(discussionId),
  })

  return null
}

function ChatHeaderAction({
  icon,
  label,
  iconOnly,
  buttonRef,
  ...props
}: {
  icon: string
  label: string
  iconOnly?: boolean
  buttonRef?: Ref<HTMLButtonElement>
} & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      ref={buttonRef}
      type="button"
      {...props}
      aria-label={props["aria-label"] ?? label}
      data-slot="chat-header-action"
      className="inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs font-medium text-text-muted transition-colors hover:bg-overlay-10 hover:text-contrast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-a50 disabled:pointer-events-none disabled:opacity-50"
    >
      <i aria-hidden="true" className={`${icon} text-sm`} />
      {!iconOnly && <span>{label}</span>}
    </button>
  )
}

function useAvatarStyle() {
  const [opacity, setOpacity] = useState(0.9)
  useEffect(() => {
    const update = () => {
      setOpacity(document.documentElement.dataset.contrast === "low" ? 0.7 : 0.9)
    }
    update()
    const observer = new MutationObserver(update)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-contrast"] })
    return () => observer.disconnect()
  }, [])
  return { opacity }
}

function navigateCodeRed(path: string) {
  // CodeRed is a plugin on this origin now: the kernel bridges codered.navigate
  // onto /ws and the shell routes to /apps/codered client-side.
  novaExecution.fetch(`/api/apps/codered/navigate?path=${encodeURIComponent(path)}`, {
    method: "POST",
    credentials: "include",
  }).catch(() => {})
}

// Three tabs and the menu share the phone's row beside the avatar, so each gives up some air there.
const LIVE_TAB_CLASS = "after:rounded-full after:bg-primary group-data-[orientation=horizontal]/tabs:after:inset-x-1 group-data-[orientation=horizontal]/tabs:after:bottom-[-2px] max-md:gap-1 max-md:px-1 max-md:text-[13px]"

export interface ChatViewProps {
  presentation?: "standard" | "floating"
  selectedDiscussionId?: string | null
  onSelectDiscussion?: (id: string) => void
  onNewDiscussion?: () => void
  onDock?: () => void
}

export function ChatView({
  presentation = "standard",
  selectedDiscussionId = null,
  onSelectDiscussion,
  onNewDiscussion,
  onDock,
}: ChatViewProps = {}) {
  const { t: uiText } = useUiText()
  const { discussionId: urlDiscussionId, date: journalDate } = useParams()
  const navigate = useNavigate()
  const disc = useDisc()
  const environment = useUiEnvironment()
  const floating = presentation === "floating"
  const openAppSearch = useContext(DiscussionSearchOpenContext)
  const [floatingSearchOpen, setFloatingSearchOpen] = useState(false)
  const openSearch = openAppSearch ?? (() => setFloatingSearchOpen(true))
  const mobileClient = isMobileClient(environment.window.navigator)
  const [pendingDiscussionId, setPendingDiscussionId] = useState<string | null>(null)
  const discussionPaneRef = useRef<HTMLDivElement>(null)
  const transcriptFadeRef = useRef<HTMLDivElement>(null)
  const restoreComposerFocusRef = useRef<string | null>(null)
  const location = useLocation()
  const [mobileTab, setMobileTab] = useState(() => (!floating && opensChat(location.state) ? 1 : 0))
  const floatingSurface = useUiSurface("nova:floating-chat")

  // Intercept clicks on CodeRed links and navigate via API instead
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      const anchor = (e.target as HTMLElement).closest("a")
      if (!anchor) return
      const href = anchor.getAttribute("href")
      if (!href) return
      try {
        const url = new URL(href, environment.window.location.origin)
        if (url.hostname === "localhost" && url.port === "18801") {
          e.preventDefault()
          navigateCodeRed(url.pathname + url.search)
        }
      } catch {}
    }
    environment.document.addEventListener("click", handler)
    return () => environment.document.removeEventListener("click", handler)
  }, [environment.document, environment.window.location.origin])

  const {
    discussions,
    discussionListLoadState,
    archivedDiscussions,
    archiveMode,
    archiveListLoadState,
    archiveQuery,
    archiveHasMore,
    setArchiveMode,
    setArchiveQuery,
    refreshArchivedDiscussions,
    activeDiscussion,
    activeDiscussionId,
    activeMessages,
    activeToolDetailView,
    isStreaming,
    rollbackDiscussion,
    backgroundTasksByDiscussion,
    awaitingAnswerByDiscussion,
    stopBackgroundTask,
    isSpawning,
    selectDiscussion,
    clearDiscussionSelection,
    setReadAcknowledgementPaused,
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
    retryHistoryLoad,
    isLoadingMessages,
    isResolvingDiscussion,
    hasEarlierMessages,
    isLoadingEarlier,
    historyLoadFailure,
    earlierHistoryLoadFailure,
    upstreamConnected,
    delegationActivity,
    refreshDelegationActivity,
    syncAndRefresh,
    viewOf,
    openDiscussion,
    setViewedDiscussionIds,
  } = disc
  // The centre's discussion, as DiscussionPane renders it.
  const activeView = viewOf(activeDiscussionId)

  const { agents, getAgent, defaultAgentId, refreshAgents, avatarRevision } = useNovaAgents()

  // The Journal is a route beside a discussion, and the chat under it stays on the Agent's Live.
  // Floating has no route of its own to stand on, so it keeps its two tabs.
  const journalOpen = !floating && isJournalPath(location.pathname)
  const journalAgent = journalOpen ? new URLSearchParams(location.search).get("agent") : null
  const journalLive = journalOpen ? findCurrentLive(discussions, journalAgent ?? defaultAgentId) : null
  const requestedDiscussionId = floating
    ? selectedDiscussionId
    : journalOpen ? (journalLive?.id ?? null) : (urlDiscussionId ?? null)

  // Anchored panes (standard presentation only): discussions pinned in dock panels beside the centre.
  // Their panels dock exactly while the dock is on; on narrow screens they unmount and the slots stay.
  const anchors = useAnchorSlots(!floating)
  const dockController = useDockController()
  const dockEnabled = !floating && (dockController?.enabled ?? false)
  const anchorsDocked = anchorsAvailable && dockEnabled
  const anchoredIds = useMemo(() => anchorsOnScreen(anchors.slots, anchorsDocked), [anchors.slots, anchorsDocked])
  const anchoredSet = useMemo<ReadonlySet<string>>(() => new Set(anchoredIds), [anchoredIds])
  const [centreCleared, setCentreCleared] = useState(false)
  // One discussion is on screen at most once: a route to an anchored discussion leaves the centre as it is.
  // Under the Journal the centre is hidden, so nothing is locked there.
  const centreRoute = routeCentre({
    requested: requestedDiscussionId,
    centre: activeDiscussionId,
    order: getSidebarDiscussionOrder(discussions, null).map(discussion => discussion.id),
    anchored: journalOpen ? NO_ANCHORED : anchoredSet,
    cleared: centreCleared,
  })
  const defaultDiscussionId = centreRoute.fallback
  const synchronizedDiscussionId = resolveRequestedDiscussionId(
    centreRoute.requested,
    pendingDiscussionId,
    defaultDiscussionId,
  )
  const discussionSelectionPending = !isDiscussionSelectionCurrent(synchronizedDiscussionId, activeDiscussionId)
  // Give the selected row and chat frame a paint before mounting a large cached transcript.
  const renderedDiscussionId = useDeferredValue(synchronizedDiscussionId)
  const historyRenderPending = renderedDiscussionId !== synchronizedDiscussionId

  const maintenance = useMaintenanceStatus({
    load: loadNovaMaintenanceStatus,
    refreshEvent: "nova:maintenance-refresh",
  })
  const voiceSurface = useVoiceCallSurface()
  const voiceSession = voiceSurface?.call
  const voiceSessionTriggerRef = useRef<HTMLButtonElement>(null)
  const payloadSessionId = activeDiscussion?.sessionId ?? null
  const toolDetails = useDiscussionToolFields(
    discussionSelectionPending || historyRenderPending ? null : activeDiscussionId,
    payloadSessionId,
    activeToolDetailView?.sessionId === payloadSessionId ? activeToolDetailView.epoch : undefined,
  )
  // The voice panel shows the same tool outputs as the chat.
  const { loadTranscriptPayload, getTranscriptPayloadDownloadUrl } = useTranscriptPayloadLinks(activeDiscussionId)

  // Search can reselect the already open discussion while its sidebar is visible on a phone.
  useLayoutEffect(() => {
    if (!floating && opensChat(location.state)) setMobileTab(1)
  }, [floating, location.key, location.state])

  // On a phone the Journal lives on the chat side of the layout.
  useLayoutEffect(() => {
    if (journalOpen) setMobileTab(1)
  }, [journalOpen])

  // Before the selection below: opening the Journal must not mark the Live under it as read.
  // Coming back to Live is reading it; leaving this view altogether is not.
  useLayoutEffect(() => {
    if (!floating) setReadAcknowledgementPaused(journalOpen, true)
  }, [floating, journalOpen, setReadAcknowledgementPaused])
  useLayoutEffect(() => () => {
    if (!floating) setReadAcknowledgementPaused(false, false)
  }, [floating, setReadAcknowledgementPaused])

  // The pane that owns the keyboard: set by a press or focus inside a pane, the centre by default.
  // Shared with the panes service through the focus store; Float is a window of its own and keeps its own.
  const [floatFocusedId, setFloatFocusedId] = useState<string | null>(null)
  const { owner: ownerId } = useFocusOwner()
  useCentreMounted(!floating)
  const focusedDiscussionId = floating ? floatFocusedId : ownerId
  const setFocusedDiscussionId = floating ? setFloatFocusedId : focusOwnerStore.claim
  const focusAnchoredPane = useCallback((id: string) => {
    setFocusedDiscussionId(id)
    const pane = [...environment.document.querySelectorAll<HTMLElement>('[data-slot="nova-anchored-pane"]')]
      .find(element => element.dataset.discussionId === id)
    pane?.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT)?.focus({ preventScroll: true })
  }, [environment.document])

  // The centre's own discussion went to a pane: the centre empties (through the clear-selection path below)
  // and stays empty until something is picked.
  useLayoutEffect(() => {
    if (centreRoute.vacated) setCentreCleared(true)
    else if (centreCleared && requestedDiscussionId && !centreRoute.locked) setCentreCleared(false)
  }, [centreRoute.vacated, centreRoute.locked, centreCleared, requestedDiscussionId])

  // A route to an anchored discussion (list, search, deep link, back/forward, notification) focuses its pane;
  // the centre keeps what it had and the URL is put back to the centre's.
  useLayoutEffect(() => {
    const locked = centreRoute.locked
    if (!locked) return
    focusAnchoredPane(locked)
    navigate(synchronizedDiscussionId ? `/apps/nova/chat/${synchronizedDiscussionId}` : "/apps/nova/chat", { replace: true })
  }, [centreRoute.locked, focusAnchoredPane, navigate, synchronizedDiscussionId])

  useLayoutEffect(() => {
    if (pendingDiscussionId && requestedDiscussionId === pendingDiscussionId) {
      setPendingDiscussionId(null)
    }
    if (synchronizedDiscussionId && synchronizedDiscussionId !== activeDiscussionId) {
      selectDiscussion(synchronizedDiscussionId)
      setMobileTab(1)
    } else if (!synchronizedDiscussionId && activeDiscussionId) {
      clearDiscussionSelection()
      setMobileTab(0)
    }
  }, [requestedDiscussionId, pendingDiscussionId, synchronizedDiscussionId, activeDiscussionId, selectDiscussion, clearDiscussionSelection])

  // Docked anchored panes are on screen: the runtime keeps them current as it does the centre.
  useEffect(() => {
    if (!floating) setViewedDiscussionIds(anchoredIds)
  }, [anchoredIds, floating, setViewedDiscussionIds])
  useEffect(() => () => {
    if (!floating) setViewedDiscussionIds([])
  }, [floating, setViewedDiscussionIds])

  // Once the list is loaded, a slot whose discussion is gone (deleted, rotated away) or archived frees itself.
  const releaseAnchors = anchors.keep
  useEffect(() => {
    if (floating || discussionListLoadState !== "ready") return
    const listed = new Map(discussions.map(discussion => [discussion.id, discussion] as const))
    releaseAnchors(id => anchorStillOpen(listed, id))
  }, [discussionListLoadState, discussions, floating, releaseAnchors])
  // A close frees its slot when it commits, after the Undo window.
  useEffect(() => {
    if (floating) return
    const onArchived = (event: Event) => {
      const id = (event as CustomEvent<{ discussionId?: string }>).detail?.discussionId
      if (id) releaseAnchors(other => other !== id)
    }
    environment.window.addEventListener(DISCUSSION_ARCHIVED_EVENT, onArchived)
    return () => environment.window.removeEventListener(DISCUSSION_ARCHIVED_EVENT, onArchived)
  }, [environment.window, floating, releaseAnchors])

  // Keep the existing conversation remount, but transfer input focus before paint.
  useLayoutEffect(() => {
    if (!activeDiscussion || discussionSelectionPending || restoreComposerFocusRef.current !== activeDiscussion.id) return
    restoreComposerFocusRef.current = null
    discussionPaneRef.current?.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT)?.focus({ preventScroll: true })
  }, [activeDiscussion, discussionSelectionPending])

  const { language } = useUiText()
  const now = useDiscussionDisplayDay()
  const dailyLabel = uiText("dailyDiscussion")
  const titleOf = useMemo(() => createDiscussionTitleResolver([...discussions, ...archivedDiscussions], { now, locale: language, dailyLabel }),
    [discussions, archivedDiscussions, now, language, dailyLabel])
  const activeDisplayTitle = activeDiscussion ? titleOf(activeDiscussion) : null
  const discussionClosed = activeDiscussion?.status === "archived" || activeDiscussion?.status === "archiving"

  // The route's segment would read "journal"; a dated day has its own crumb under it.
  useBreadcrumbLabel(journalOpen ? JOURNAL_ROUTE : undefined, "Journal")
  useBreadcrumbLabel(journalOpen && journalDate ? journalPath({ day: journalDate }) : undefined, "Journal")
  const multiAgent = agents.length > 1
  const settings = useLocalSettings()
  const pushToTalk = usePushToTalkSettings()
  // Only the focused pane listens for push-to-talk and takes the composer focus on its own.
  const focusedId = focusedPane(focusedDiscussionId, activeDiscussionId, anchoredIds)
  const centreFocused = focusedId === activeDiscussionId
  const centreInput = paneInputProps(centreFocused, pushToTalk.key)
  // The ring shows which pane owns the keyboard, only when there is more than one chat to choose from.
  const showFocusRing = (activeDiscussionId && !journalOpen ? 1 : 0) + anchoredIds.length > 1
  const focusCentre = useCallback(() => setFocusedDiscussionId(activeDiscussionId), [activeDiscussionId])
  const { agentFilter } = settings
  const { grouping, groupSort, groupingMode, collapsedGroups } = useSidebarGrouping()
  const groupingEnabled = groupingMode !== "none"
  const projectGrouping = groupingMode === "project"

  const toggleDiscussionGroup = useCallback((group: string | null) => {
    const current = getSettings()
    const mode = discussionGroupingMode(current)
    const preferences = discussionGroupPreferences(current, mode)
    const { collapsed } = preferences
    saveDiscussionGroupPreferences(current, mode, {
      ...preferences,
      collapsed: collapsed.includes(group) ? collapsed.filter(key => key !== group) : [...collapsed, group],
    })
  }, [])

  const thumbnails = useDiscussionThumbnailCache(discussions)
  const reorderDiscussionGroups = useCallback((source: string, target: string, visibleNames: readonly string[]) => {
    const current = getSettings()
    const mode = discussionGroupingMode(current)
    if (mode === "none" || current.discussionGroupSort !== "manual") return
    const preferences = discussionGroupPreferences(current, mode)
    const order = new Set(preferences.order)
    const sections = discussionSections(discussions, grouping.view, { ...groupSort, manualOrder: preferences.order })
    for (const section of sections) {
      if (section.key !== null) order.add(section.key)
    }
    const next = moveDiscussionGroup([...order], visibleNames, source, target)
    if (next) saveDiscussionGroupPreferences(current, mode, { ...preferences, order: next })
  }, [discussions, grouping.view, groupSort])
  const filteredDiscussions = getSidebarDiscussionOrder(discussions, agentFilter)
  // From the unfiltered list: the sidebar order drops Heartbeat discussions.
  const heartbeatAgents = useMemo(() => agentsWithHeartbeat(discussions), [discussions])
  const filteredArchivedDiscussions = getSidebarDiscussionOrder(archivedDiscussions, agentFilter)

  useEffect(() => {
    if (!archiveMode) return
    const timer = environment.window.setTimeout(() => {
      void refreshArchivedDiscussions(archiveQuery, agentFilter).catch(() => {})
    }, archiveQuery.trim() ? 300 : 0)
    return () => environment.window.clearTimeout(timer)
  }, [agentFilter, archiveMode, archiveQuery, environment.window, refreshArchivedDiscussions])

  const pendingContext = useNovaPendingContext()
  const { toast } = useToast()
  const activeAgent = activeDiscussion ? getAgent(activeDiscussion.agentId) : undefined
  const unresolvedAgentRefresh = useRef<string | null>(null)
  const [fileRepositories, setFileRepositories] = useState<Array<{ path: string }>>([])

  useEffect(() => {
    const agentId = activeDiscussion?.agentId
    if (!agentId || activeAgent) {
      unresolvedAgentRefresh.current = null
      return
    }
    if (agents.length === 0 || unresolvedAgentRefresh.current === agentId) return
    unresolvedAgentRefresh.current = agentId
    refreshAgents()
  }, [activeAgent, activeDiscussion?.agentId, agents.length, refreshAgents])

  useEffect(() => {
    api.get<{ items: Array<{ path: string }> }>("/api/apps/codered/repositories")
      .then((catalog) => setFileRepositories(catalog.items))
      .catch(() => setFileRepositories([]))
  }, [])

  const openFileFor = useCallback(async (agent: AgentInfo | undefined, filePath: string, opts?: { line?: number }) => {
    const normalizedPath = filePath.replace(/\\/g, "/")
    const lowerPath = normalizedPath.toLowerCase()
    const repository = fileRepositories
      .map((item) => item.path.replace(/\\/g, "/").replace(/\/+$/, ""))
      .filter((root) => lowerPath === root.toLowerCase() || lowerPath.startsWith(`${root.toLowerCase()}/`))
      .sort((left, right) => right.length - left.length)[0]

    if (repository) {
      const relativePath = normalizedPath.slice(repository.length).replace(/^\/+/, "")
      const file = relativePath ? `/${encodeURIComponent(relativePath)}` : ""
      const line = opts?.line ? `?line=${opts.line}` : ""
      navigateCodeRed(`/code/${encodeURIComponent(repository)}${file}${line}`)
      return
    }

    try {
      const result = await api.post<{ action: "markdown" | "workspace" | "explorer"; path: string }>(
        "/api/apps/nova/file/open",
        { path: filePath, agentId: agent?.id ?? null },
      )
      if (result.action === "markdown" && agent) {
        setSettings({ agentFilter: agent.id })
        const routePath = result.path.split("/").map(encodeURIComponent).join("/")
        navigate(`/apps/nova/journal/${routePath}`)
      } else if (result.action === "workspace" && agent?.workspaceId) {
        navigate(`/workspace/${agent.workspaceId}`)
      }
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotOpenFile"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    }
  }, [fileRepositories, navigate, toast])

  const resolveFileLink = useCallback((filePath: string, opts?: { line?: number }) => (
    () => { void openFileFor(activeAgent, filePath, opts) }
  ), [activeAgent, openFileFor])

  const sessionStatsDiscussion = useMemo(() => activeDiscussion && { ...activeDiscussion, title: activeDisplayTitle },
    [activeDiscussion, activeDisplayTitle])
  const offlineSessionNodes = useOfflineSessionNodes(
    [...discussions.map(discussion => discussion.sessionId), activeDiscussion?.sessionId], api.get, upstreamConnected,
  )
  const { stats: sessionStats, applyAccessSettings, nodeId: sessionNodeId, projectPath: sessionProjectPath } = useSessionStats(activeDiscussion?.sessionId, isStreaming, sessionStatsDiscussion)
  const loadProviderUsage = useCallback((provider: string, forceRefresh = false) =>
    api.get<ProviderUsageSnapshot>(
      `/ai-session/providers/${encodeURIComponent(provider)}/usage${forceRefresh ? "?refresh=true" : ""}`,
    ), [])
  const shareEntityId = activeDiscussion?.entityId
  const shareSource = useMemo(() => shareEntityId ? discussionShareSource(api, shareEntityId) : null, [shareEntityId])
  const share = useShare(shareSource)
  const [shareDialogOpen, setShareDialogOpen] = useState(false)
  const [sessionInfoTab, setSessionInfoTab] = useState<"overview" | "workspace" | null>(null)
  const sessionInfoOpen = sessionInfoTab !== null
  const discussionUsage = useDiscussionUsage(activeDiscussion?.id, activeDiscussion?.sessionId, sessionInfoOpen)
  const [titleEditing, setTitleEditing] = useState(false)
  const [attachSkillOpen, setAttachSkillOpen] = useState(false)
  const [attachMcpOpen, setAttachMcpOpen] = useState(false)
  const [confidentialityPending, setConfidentialityPending] = useState(false)
  const [liveTimelinePending, setLiveTimelinePending] = useState(false)
  const [orchestratedPending, setOrchestratedPending] = useState(false)
  const [qualityTiers, setQualityTiers] = useState<QualityTierInfo[]>([])
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const providersRef = useRef(providers)
  providersRef.current = providers
  // Session Info's own reads also feed the Live quota ring, so the ring adds no provider calls.
  const recordedUsageLoader = useMemo(() => recordingUsageLoader(
    providerUsageStore,
    loadProviderUsage,
    provider => usageKey(provider, providersRef.current),
  ), [loadProviderUsage])
  const liveQuota = useMemo<LiveQuotaContextValue>(() => ({
    providers,
    load: loadProviderUsage,
    providerFor: live => resolveLiveProvider(
      live,
      getAgent(live.agentId)?.provider,
      live.id === activeDiscussion?.id ? sessionStats?.provider : null,
    ),
  }), [activeDiscussion?.id, getAgent, loadProviderUsage, providers, sessionStats?.provider])
  const [capturingContext, setCapturingContext] = useState(false)
  const capturingContextRef = useRef(false)
  const [contextPickerOpen, setContextPickerOpen] = useState(false)
  const [redLeafPreview, setRedLeafPreview] = useState<VisibleAppContext | null>(null)
  const [monitorSources, setMonitorSources] = useState<MonitorVisualSource[]>([])
  const [monitorSourcesLoading, setMonitorSourcesLoading] = useState(false)
  const [monitorSourcesError, setMonitorSourcesError] = useState<string | null>(null)

  useEffect(() => {
    setSessionInfoTab(null)
    setTitleEditing(false)
  }, [activeDiscussionId])

  useEffect(() => {
    api.get<{ tiers: QualityTierInfo[] }>("/ai-session/quality-modes")
      .then(data => setQualityTiers(data.tiers ?? []))
      .catch(() => {})
    api.get<ProviderInfo[]>("/ai-session/providers/configured")
      .then(data => setProviders(Array.isArray(data) ? data : []))
      .catch(() => {})
  }, [])

  const attachVisibleContext = useCallback(async (
    discussionId: string,
    initialContext: VisibleAppContext,
    filename: string,
    screenshotAlreadyUnavailable = false,
  ) => {
    let context = initialContext
    let screenshotAttachment: UploadedAttachment | undefined
    let degraded = screenshotAlreadyUnavailable

    if (context.screenshot) {
      try {
        const blob = await fetch(`data:${context.screenshot.mediaType};base64,${context.screenshot.base64}`).then(response => response.blob())
        screenshotAttachment = await attachmentTransport.upload(new File([blob], filename, { type: context.screenshot.mediaType }))
      } catch {
        context = { ...context, screenshot: undefined }
        degraded = true
      }
    }

    pendingContext.set(discussionId, {
      context,
      screenshotAttachment,
      discard: screenshotAttachment
        ? () => { void attachmentTransport.delete(screenshotAttachment.id).catch(() => {}) }
        : undefined,
    })

    if (degraded) {
      toast({
        title: translateUi("contextAttachedWithoutScreenshot"),
        description: translateUi("theSourceDetailsAndMetadataAreReady"),
        variant: "default",
      })
    }
  }, [attachmentTransport, pendingContext, toast])

  const captureWhatISee = useCallback(async (): Promise<UiSurfaceActionResult> => {
    const discussionId = activeDiscussionId
    if (!discussionId || !activeDiscussion) {
      return { ok: false, state: "open", error: { code: "discussion_required", message: "Select a discussion before attaching foreground context." } }
    }
    if (activeDiscussion.type === "heartbeat" || activeDiscussion.ownedBy || activeDiscussion.status === "archived" || activeDiscussion.status === "archiving") {
      return { ok: false, state: "open", error: { code: "discussion_read_only", message: "This discussion cannot accept a context attachment." } }
    }
    if (capturingContextRef.current) {
      return { ok: false, state: "open", error: { code: "capture_in_progress", message: "Foreground context is already being captured." } }
    }

    capturingContextRef.current = true
    setCapturingContext(true)
    try {
      const captured = await captureVisibleAppContext({ sourceWindow: window, sourceDocument: document })
      await attachVisibleContext(discussionId, captured.context, "what-i-see-redleaf.png", captured.screenshotStatus === "unavailable")
      setContextPickerOpen(false)
      return { ok: true, state: "open" }
    } catch (error) {
      const sourceChanged = error instanceof VisibleAppContextCaptureError && error.code === "source_changed"
      const message = sourceChanged
        ? "The foreground app changed during capture. Try once more on the page you want to share."
        : error instanceof Error ? error.message : "Foreground context could not be captured."
      toast({ title: sourceChanged ? "Screen changed" : "Context capture failed", description: message, variant: "error" })
      return {
        ok: false,
        state: "open",
        error: { code: sourceChanged ? "source_changed" : "capture_failed", message },
      }
    } finally {
      capturingContextRef.current = false
      setCapturingContext(false)
    }
  }, [activeDiscussion, activeDiscussionId, attachVisibleContext, toast])

  const captureMonitor = useCallback(async (sourceId: string): Promise<void> => {
    const discussionId = activeDiscussionId
    if (!discussionId || !activeDiscussion || capturingContextRef.current) return
    if (activeDiscussion.type === "heartbeat" || activeDiscussion.ownedBy || activeDiscussion.status === "archived" || activeDiscussion.status === "archiving") return

    capturingContextRef.current = true
    setCapturingContext(true)
    try {
      setContextPickerOpen(false)
      await new Promise<void>(resolve => {
        environment.window.requestAnimationFrame(() => environment.window.requestAnimationFrame(() => resolve()))
      })
      const capture = await captureMonitorVisualSource(sourceId)
      await attachVisibleContext(discussionId, monitorCaptureToContext(capture), `what-i-see-${capture.name.toLowerCase().replace(/\s+/g, "-")}.png`)
    } catch (error) {
      toast({
        title: translateUi("monitorCaptureFailed"),
        description: error instanceof Error ? error.message : "The selected monitor could not be captured.",
        variant: "error",
      })
    } finally {
      capturingContextRef.current = false
      setCapturingContext(false)
    }
  }, [activeDiscussion, activeDiscussionId, attachVisibleContext, environment.window, toast])

  const refreshContextSources = useCallback(() => {
    const controller = new AbortController()
    setRedLeafPreview(null)
    setMonitorSources([])
    setMonitorSourcesLoading(true)
    setMonitorSourcesError(null)
    void Promise.allSettled([
      captureVisibleAppContext({ sourceWindow: window, sourceDocument: document })
        .then(captured => setRedLeafPreview(captured.context)),
      listMonitorVisualSources(controller.signal)
        .then(setMonitorSources)
        .catch(error => {
          setMonitorSources([])
          setMonitorSourcesError(error instanceof Error ? error.message : "Physical monitors are unavailable.")
        }),
    ]).finally(() => setMonitorSourcesLoading(false))
    return () => controller.abort()
  }, [])

  useEffect(() => {
    if (!contextPickerOpen) return
    return refreshContextSources()
  }, [contextPickerOpen, refreshContextSources])

  useEffect(() => {
    if (!floating) return
    const handleCaptureRequest = (event: Event) => {
      const request = (event as CustomEvent<FloatingNovaCaptureContextRequest>).detail
      void captureWhatISee().then(result => request?.respond?.(result))
    }
    environment.document.addEventListener(FLOATING_NOVA_CAPTURE_CONTEXT_EVENT, handleCaptureRequest)
    return () => environment.document.removeEventListener(FLOATING_NOVA_CAPTURE_CONTEXT_EVENT, handleCaptureRequest)
  }, [captureWhatISee, environment.document, floating])

  // Session Info follows the same queue updates as the chat.
  const queueTransport = useMemo(() => activeDiscussionId
    ? discussionQueueTransport(activeDiscussionId, environment.window)
    : undefined, [activeDiscussionId, environment.window])

  const handleLoadEarlier = useCallback(() => {
    if (!activeDiscussionId) return
    return loadEarlierMessages(activeDiscussionId)
  }, [activeDiscussionId, loadEarlierMessages])

  // Artifacts: one panel per view that follows the open discussion. "Go to message" asks the chat
  // to centre a message and, while it is not loaded, reads earlier history through the same pager
  // that scrolling up uses.
  const [artifactsOpen, setArtifactsOpen] = useState(false)
  const goToMessage = useGoToMessage({
    conversationId: activeDiscussionId,
    hasEarlier: hasEarlierMessages && !earlierHistoryLoadFailure,
    isLoadingEarlier,
    loadEarlier: handleLoadEarlier,
    onMissing: () => toast({ variant: "error", title: uiText("thatMessageIsNoLongerInThis") }),
  })
  const focusRequest = goToMessage.focusRequest
  const seekingEarlier = goToMessage.seeking
  // A link to one message: go there once its discussion is on screen, then drop the parameter, so
  // Back and a reload don't repeat it. Archived discussions come through the same selection.
  const linkedMessage = floating ? null : new URLSearchParams(location.search).get(MESSAGE_PARAM)
  const handledLink = useRef<string | null>(null)
  useEffect(() => {
    if (!linkedMessage) {
      handledLink.current = null
      return
    }
    const step = messageDeepLinkStep({
      uid: linkedMessage,
      conversationId: urlDiscussionId ?? null,
      activeConversationId: activeDiscussionId,
      loading: isLoadingMessages || isResolvingDiscussion,
      handled: handledLink.current,
    })
    if (step.action !== "go") return
    handledLink.current = step.handled
    setMobileTab(1)
    goToMessage.go(step.uid)
    navigate(
      { pathname: location.pathname, search: withoutMessageParam(location.search) },
      { replace: true, state: location.state },
    )
  }, [activeDiscussionId, goToMessage.go, isLoadingMessages, isResolvingDiscussion, linkedMessage, location.pathname, location.search, location.state, navigate, urlDiscussionId])
  const handleFocusMessageResult = goToMessage.onFocusMessageResult
  const closeArtifacts = useCallback(() => setArtifactsOpen(false), [])
  const openArtifacts = useCallback(() => setArtifactsOpen(true), [])
  const toggleArtifacts = useCallback(() => setArtifactsOpen(open => !open), [])
  const jumpToMessage = goToMessage.go

  const handleRetryHistory = useCallback(() => {
    if (!activeDiscussionId) return
    return retryHistoryLoad(activeDiscussionId)
  }, [activeDiscussionId, retryHistoryLoad])

  const handleSelectDiscussion = useCallback((id: string) => {
    // An anchored discussion already has its pane: focus it and leave the centre alone.
    if (anchoredSet.has(id)) {
      focusAnchoredPane(id)
      return
    }
    setCentreCleared(false)
    if (id !== activeDiscussionId && !journalOpen) {
      const pane = discussionPaneRef.current
      const fadeLayer = transcriptFadeRef.current
      const input = pane?.querySelector(COMPOSER_INPUT)
      restoreComposerFocusRef.current = input && input === pane?.ownerDocument.activeElement ? id : null
      if (pane && fadeLayer && !environment.window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        fadeOutgoingTranscript(pane, fadeLayer)
      }
    }

    // The pending ID masks the previous route until the router or Float host catches up.
    setPendingDiscussionId(id)
    if (floating) onSelectDiscussion?.(id)
    else navigate(`/apps/nova/chat/${id}`)
    setMobileTab(1)
  }, [activeDiscussionId, anchoredSet, environment.window, floating, focusAnchoredPane, journalOpen, navigate, onSelectDiscussion])

  const handleRotateDiscussion = useCallback(async (id: string) => {
    const followReplacement = activeDiscussionId === id
    const newDiscussionId = await rotateDiscussion(id)
    if (followReplacement && newDiscussionId) handleSelectDiscussion(newDiscussionId)
  }, [activeDiscussionId, handleSelectDiscussion, rotateDiscussion])

  // Semantic events navigate only this router/client. Never round-trip through
  // the global codered.navigate WebSocket event for delegation markers.
  const resolveEventLink = useCallback((event: ParsedEvent) => {
    if (event.key === "discussion" || event.key === AGENT_NOTE_KEY) {
      const discussionId = event.data?.discussionId
      if (typeof discussionId !== "string" || !discussionId) return undefined
      return () => handleSelectDiscussion(discussionId)
    }
    // The marker and the delegated-session notices (status, approval waiting) both open the worker.
    if (event.key === "delegation" || event.key === "delegate") {
      const path = delegationEventPath(event.key, event.data)
      return path ? () => navigate(path) : undefined
    }
    return undefined
  }, [handleSelectDiscussion, navigate])

  const openNewDiscussion = useCallback(() => {
    if (onNewDiscussion) onNewDiscussion()
    else environment.window.dispatchEvent(new CustomEvent("nova:open-new-discussion"))
  }, [environment.window, onNewDiscussion])

  useEffect(() => {
    if (!floating) return

    const runNavigation = (action: FloatingNovaNavigationAction) => {
      if (action === "show-discussions") {
        setMobileTab(0)
        return
      }
      if (action === "show-chat") {
        if (activeDiscussionId) setMobileTab(1)
        return
      }
      if (action === "new-discussion") {
        openNewDiscussion()
        return
      }
      const direction = action === "next-discussion" ? 1 : -1
      const adjacent = getAdjacentSidebarDiscussion(discussions, activeDiscussionId, direction, agentFilter, grouping.view, collapsedGroups, groupSort)
      if (adjacent) handleSelectDiscussion(adjacent.id)
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || environment.document.querySelector('[data-slot="dialog-content"]')) return
      if (!event.isComposing && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === "f") {
        event.preventDefault()
        event.stopPropagation()
        setFloatingSearchOpen(true)
        return
      }
      const action = getFloatingNovaNavigationAction(event)
      if (!action) return
      event.preventDefault()
      event.stopPropagation()
      runNavigation(action)
    }
    const handleNavigationEvent = (event: Event) => {
      const action = (event as CustomEvent<{ action?: FloatingNovaNavigationAction }>).detail?.action
      if (action) runNavigation(action)
    }

    environment.document.addEventListener("keydown", handleKeyDown)
    environment.document.addEventListener(FLOATING_NOVA_NAVIGATION_EVENT, handleNavigationEvent)
    return () => {
      environment.document.removeEventListener("keydown", handleKeyDown)
      environment.document.removeEventListener(FLOATING_NOVA_NAVIGATION_EVENT, handleNavigationEvent)
    }
  }, [activeDiscussionId, agentFilter, collapsedGroups, discussions, grouping.view, groupSort, environment.document, floating, handleSelectDiscussion, openNewDiscussion])

  const handleConfidentialToggle = useCallback(async (checked: boolean) => {
    if (!activeDiscussionId || confidentialityPending) return
    setConfidentialityPending(true)
    try {
      await setConfidential(activeDiscussionId, checked)
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotUpdateConfidentiality"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    } finally {
      setConfidentialityPending(false)
    }
  }, [activeDiscussionId, confidentialityPending, setConfidential, toast])

  const handleLiveTimelineToggle = useCallback(async (checked: boolean) => {
    if (!activeDiscussionId || liveTimelinePending) return
    setLiveTimelinePending(true)
    try {
      await setLiveTimeline(activeDiscussionId, checked)
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotUpdateTheDailyTimelineSetting"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    } finally {
      setLiveTimelinePending(false)
    }
  }, [activeDiscussionId, liveTimelinePending, setLiveTimeline, toast])

  const handleOrchestratedToggle = useCallback(async (checked: boolean) => {
    if (!activeDiscussionId || orchestratedPending) return
    setOrchestratedPending(true)
    try {
      await setOrchestrated(activeDiscussionId, checked)
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotUpdateOrchestrated"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    } finally {
      setOrchestratedPending(false)
    }
  }, [activeDiscussionId, orchestratedPending, setOrchestrated, toast])

  const [runOnPending, setRunOnPending] = useState(false)
  const handleRunOnChange = useCallback(async (nodeId: string | null) => {
    if (!activeDiscussionId || runOnPending) return
    setRunOnPending(true)
    try {
      await setRunOnNode(activeDiscussionId, nodeId)
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotChangeWhereNewSessionsRun"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    } finally {
      setRunOnPending(false)
    }
  }, [activeDiscussionId, runOnPending, setRunOnNode, toast])

  const handleShare = useCallback(() => {
    share.reset()
    share.createShare()
    setShareDialogOpen(true)
  }, [share])

  const handleRetryDiscussionList = useCallback(() => {
    if (archiveMode) void refreshArchivedDiscussions(archiveQuery, agentFilter).catch(() => {})
    else syncAndRefresh(true).catch(() => {})
  }, [agentFilter, archiveMode, archiveQuery, refreshArchivedDiscussions, syncAndRefresh])

  const handleToggleArchiveMode = useCallback(() => {
    setArchiveMode(!archiveMode)
  }, [archiveMode, setArchiveMode])

  const handleExitArchiveMode = useCallback(() => {
    setArchiveMode(false)
  }, [setArchiveMode])

  const handleLoadMoreArchived = useCallback(() => {
    void refreshArchivedDiscussions(archiveQuery, agentFilter, true).catch(() => {})
  }, [agentFilter, archiveQuery, refreshArchivedDiscussions])

  const titleUpdate = useTitleUpdate(updateDiscussionTitle, "New discussion", activeDiscussionId)
  const handleUpdateTitle = titleUpdate.run
  const titleUpdatePending = titleUpdate.pending

  const handleCloseDiscussion = useCallback((id: string) => {
    if (id !== activeDiscussionId) {
      archiveDiscussion(id)
      return
    }
    // Closing the open discussion leaves it, wherever the close came from;
    // Undo brings the user back to it.
    archiveDiscussion(id, { onUndo: () => navigate(`/apps/nova/chat/${id}`) })
    navigate("/apps/nova/chat")
  }, [activeDiscussionId, archiveDiscussion, navigate])

  // The state row's one button. "send" posts the prepared message as the person's own through the composer's send
  // path; "wrap_up" does the same, then closes the discussion through the archive path once that turn has completed.
  // The close lives in this tab: if the tab or the chat view goes away mid wrap-up, nothing is half done. The message
  // was already sent, and the discussion simply stays open and Done, with its button still there (it is not
  // closed, archived or hidden until the close itself runs).
  const [wrapUp, setWrapUp] = useState<{ id: string; phase: WrapUpPhase } | null>(null)
  const [actionBusyFor, setActionBusyFor] = useState<string | null>(null)
  // Any pane runs its state action here. One wrap-up is watched at a time: starting another hands the watch over,
  // and the first discussion stays open and Done with its button, as an interrupted wrap-up does.
  const runStateAction = useCallback(async (discussionId: string, messages: MessageBlock[], action: StateAction, root?: ParentNode) => {
    switch (action.kind) {
      case "answer": focusPendingPrompt(root); return
      case "open_discussion": handleSelectDiscussion(action.discussionId); return
      case "open_session": {
        const path = delegationSessionPath({ sessionId: action.sessionId })
        if (path) navigate(path)
        return
      }
      case "retry": {
        // Resends the person's own last message through the composer's send path.
        const request = lastPersonRequest(messages)
        if (request) await sendMessage(discussionId, request)
        return
      }
      case "send":
      case "wrap_up": {
        const id = discussionId
        setActionBusyFor(id)
        if (action.kind === "wrap_up") setWrapUp({ id, phase: "sent" })
        try { await sendMessage(id, action.message) }
        catch { setWrapUp(current => current?.id === id ? null : current) }
        finally { setActionBusyFor(current => current === id ? null : current) }
      }
    }
  }, [handleSelectDiscussion, navigate, sendMessage])
  const handleStateAction = useCallback(async (action: StateAction) => {
    if (!activeDiscussionId) return
    await runStateAction(activeDiscussionId, activeMessages, action)
  }, [activeDiscussionId, activeMessages, runStateAction])
  const stateActionBusyFor = (id: string) => actionBusyFor === id || wrapUp?.id === id
  const wrapUpStatus = wrapUp ? discussions.find(d => d.id === wrapUp.id)?.status : undefined
  useEffect(() => {
    if (!wrapUp) return
    const step = wrapUpStep(wrapUp.phase, wrapUpStatus)
    if (step.next === "close") { setWrapUp(null); handleCloseDiscussion(wrapUp.id) }
    else if (step.next === "cancel") setWrapUp(null)
    else if (step.phase !== wrapUp.phase) setWrapUp({ id: wrapUp.id, phase: step.phase })
    else if (step.phase === "sent") {
      const timer = window.setTimeout(() => setWrapUp(current => current === wrapUp ? null : current), WRAP_UP_START_TIMEOUT_MS)
      return () => window.clearTimeout(timer)
    }
  }, [wrapUp, wrapUpStatus, handleCloseDiscussion])

  const handleFloatDiscussion = useCallback((id: string) => {
    void runUiSurfaceAction("nova:floating-chat", "open", { discussionId: id })
  }, [])

  // Sidebar row actions that drive the open discussion's header (rename, Info,
  // share) open that discussion first and run once it is the active one.
  // Another app owns this discussion (a Storyboard campaign Agent thread): Nova shows
  // its transcript but never writes to it or sends into its session.
  const owningApp = activeDiscussion?.ownedBy ? formatOwningApp(activeDiscussion.ownedBy.app) : null
  const voiceAvailable = !!voiceSurface && !!activeDiscussion && !discussionClosed && !owningApp
    && activeDiscussion.status !== "stopped" && !voiceSession?.origin
  const avatarBase = activeAgent ? activeAgent.avatarUrl : "/api/apps/nova/avatar"
  const avatarSrc = versionedAvatarSrc(avatarBase, avatarRevision)
  const openVoice = useCallback(() => {
    if (!activeDiscussion || !voiceAvailable) return
    setMobileTab(1)
    voiceSurface?.open({
      discussionId: activeDiscussion.id,
      aiSessionId: activeDiscussion.sessionId,
      discussionName: activeDisplayTitle || (activeDiscussion.type === "heartbeat" ? "Heartbeat" : "Untitled discussion"),
      agentName: activeAgent?.name ?? "Nova",
      agentId: activeAgent?.id ?? activeDiscussion.agentId ?? undefined,
      avatarUrl: avatarSrc,
    })
  }, [activeAgent?.name, activeAgent?.id, activeDiscussion, activeDisplayTitle, avatarSrc, voiceAvailable, voiceSurface])
  const openSessionInfo = useCallback((tab: "overview" | "workspace" = "overview") => {
    void refreshDelegationActivity(true)
    setSessionInfoTab(tab)
  }, [refreshDelegationActivity])
  // The composer's health pill: its "Session details" opens Info on the overview, as the Info button does.
  // No onStartFresh / onCompact: RedCompute has no route for either, so those buttons stay hidden.
  const openSessionDetails = useCallback(() => openSessionInfo("overview"), [openSessionInfo])

  // Read RedLeaf's policy each time Info opens, so Full turned on in Settings shows next time.
  const fullAccessEnabled = useFullAccessEnabled(sessionInfoOpen)
  const activeSessionId = activeDiscussion?.sessionId ?? null
  // A read-only discussion changes nothing.
  const accessChangeable = !!activeSessionId && !discussionClosed && !owningApp
  const handleAccessLevelChange = useCallback(async (requested: AccessLevel) => {
    if (!activeSessionId) throw new Error("This discussion has no session yet.")
    // A refusal rejects with RedCompute's message, shown under the Permissions row.
    const level = await changeAccessLevel(api.post, activeSessionId, requested)
    applyAccessSettings(activeSessionId, { accessLevel: level })
  }, [activeSessionId, applyAccessSettings])
  const handleAccessCapRaise = useCallback(async (requested: AccessLevel) => {
    if (!activeSessionId) throw new Error("This discussion has no session yet.")
    const cap = await raiseAccessCap(api.post, activeSessionId, requested)
    applyAccessSettings(activeSessionId, { maxAccessLevel: cap })
  }, [activeSessionId, applyAccessSettings])
  const activeDelegations = activeDiscussion ? delegationActivity[activeDiscussion.id] : undefined
  // Skills, workspace, memory and node: read ahead with the discussion, and again each time Info opens.
  const infoSources = useSessionInfoSources({
    open: sessionInfoOpen,
    discussionId: activeDiscussion?.id,
    agentId: activeAgent?.id,
    workspaceId: activeAgent?.workspaceId,
    sessionNodeId,
    folder: sessionProjectPath,
  })
  const infoNode = infoSources.node
  // A Skill for this discussion only: any open discussion a person talks in, LIVE included.
  const canAttachSkills = !!activeDiscussion && activeDiscussion.type !== "heartbeat" && !discussionClosed && !owningApp
  // The Capabilities tab: the agent's own, plus what this discussion attaches and the agent asks for. The
  // attachments come from the discussion itself, so an attach or a decision shows while the modal is open.
  const infoDiscussionId = activeDiscussion?.id
  const attachedSkills = activeDiscussion?.skills
  const attachedServers = activeDiscussion?.mcpServers
  const skillRequests = activeDiscussion?.skillRequests
  const serverRequests = activeDiscussion?.mcpServerRequests
  const infoSkills = useMemo<SessionInfoSkills | null>(() => {
    const own = infoSources.skills
    const defaultSkillIds = new Set(own?.items.filter(item => item.kind !== "mcp").map(item => item.id))
    const attached = infoAttachments(attachedSkills, attachedServers, infoSources.capabilityAbout, activeAgent?.name)
      .filter(item => item.kind === "mcp" || !defaultSkillIds.has(item.id))
    if (!infoDiscussionId || (!own && attached.length === 0 && !canAttachSkills)) return own
    return {
      items: own?.items ?? [],
      manageHref: own?.manageHref,
      manageLabel: own?.manageLabel,
      collections: own?.collections,
      attached,
      requests: canAttachSkills ? infoRequests(skillRequests, serverRequests) : [],
      onAttach: canAttachSkills ? kind => (kind === "mcp" ? setAttachMcpOpen(true) : setAttachSkillOpen(true)) : undefined,
      onDetach: canAttachSkills
        ? async attachment => { await api.delete(`${capabilityPath(infoDiscussionId, attachment.kind)}/${encodeURIComponent(attachment.id)}`) }
        : undefined,
      onDecide: canAttachSkills
        ? async (request, decision) => {
          await api.post(skillRequestPath(infoDiscussionId, request.id), { decision: decision === "deny" ? "decline" : "approve" })
        }
        : undefined,
    }
  }, [activeAgent?.name, infoDiscussionId, attachedServers, attachedSkills, canAttachSkills, infoSources.capabilityAbout,
    infoSources.skills, serverRequests, skillRequests])
  // Discussion grouping, as the sidebar row uses it: no label (grouping off, confidential, closed or a
  // stale title) changes nothing in the hero.
  const groupLabel = activeDiscussion && projectGrouping ? discussionLabel(activeDiscussion, grouping.view) : undefined
  const groupVisual = groupLabel?.group ? grouping.view?.groups?.find(group => group.name === groupLabel.group) : undefined
  const sessionInfoProps = {
    stats: sessionStats,
    messages: activeMessages,
    agent: activeAgent ? {
      id: activeAgent.id,
      name: activeAgent.name,
      avatarUrl: activeAgent.avatarUrl,
      href: getEntityHref("agent", activeAgent.id),
    } : null,
    qualityTierOptions: qualityTiers.map(t => ({ value: t.slug, label: t.label, color: t.color, icon: t.icon })),
    providerOptions: providers.map(p => ({
      value: p.slug,
      aliases: [p.backend],
      label: p.name,
      color: p.color,
      icon: p.icon,
      iconSvgPath: p.iconSvgPath,
    })),
    loadProviderUsage: recordedUsageLoader,
    resetProviderUsage,
    // Present while there is a discussion, even undefined: the modal reads the key's presence as
    // "loading" (undefined) or "failed" (null). Without a discussion it shows the session alone.
    ...(activeDiscussion ? { discussionUsage } : {}),
    open: sessionInfoOpen,
    initialTab: sessionInfoTab ?? undefined,
    onOpenChange: (open: boolean) => setSessionInfoTab(open ? "overview" : null),
    inferenceSettingsClient: accessChangeable ? inferenceSettingsClient : undefined,
    nodeSettingsClient: accessChangeable ? nodeSettingsClient : undefined,
    modelDigestClient,
    subscribeInferenceSettings: queueTransport?.subscribe,
    onAccessLevelChange: accessChangeable ? handleAccessLevelChange : undefined,
    onAccessCapRaise: accessChangeable ? handleAccessCapRaise : undefined,
    fullAccessEnabled,
    // The floating window has no RedLeaf shell to open Settings in: the link stays text there.
    fullAccessSettingsHref: floating ? undefined : FULL_ACCESS_SETTINGS_HREF,
    subtitle: groupLabel && settings.refineDiscussionTitles && groupLabel.label ? groupLabel.label : undefined,
    titleLeading: activeDiscussion && groupLabel ? (
      <DiscussionThumbnail id={activeDiscussion.id} icon={groupingIcon(groupLabel.icon)}
        target={settings.useDiscussionThumbnails ? groupLabel.thumbnailTarget : undefined} />
    ) : undefined,
    group: groupLabel?.group ? { name: groupLabel.group, icon: `ph ph-${groupingIcon(groupVisual?.icon)}` } : undefined,
    skills: infoSkills,
    node: infoNode,
    workspace: infoSources.workspace,
    memory: infoSources.memory,
    // The messages loaded so far are all the "used in this discussion" lists can count.
    historyPartial: hasEarlierMessages,
    // With a choice of nodes, the discussion's "run on" setting sits under the node. With one node
    // the node section already says every session runs there.
    nodeExtra: activeDiscussion && runOnAvailable && !owningApp && infoNode && !infoNode.onlyNode ? (
      <DiscussionRunOnSetting
        key={activeDiscussion.id}
        title={uiText("runNewSessionsOn")}
        nodeId={activeDiscussion.nodeId ?? null}
        sessionNodeId={sessionNodeId}
        hasSession={!!activeDiscussion.sessionId}
        disabled={runOnPending || discussionClosed}
        onChange={nodeId => void handleRunOnChange(nodeId)}
      />
    ) : undefined,
    workspaceExtra: activeDiscussion ? (
      <>
        {!!activeDiscussion.worktrees?.length && (
          <div>
            <h3 className="mb-2 text-xs font-medium text-text-muted">{uiText("worktrees")}</h3>
            <WorktreeChips worktrees={activeDiscussion.worktrees} />
          </div>
        )}
        <DelegationsInfo activity={activeDelegations} />
      </>
    ) : undefined,
  }

  const [pendingRowAction, setPendingRowAction] = useState<{ id: string; action: DiscussionRowAction } | null>(null)
  const handleRowAction = useCallback((id: string, action: DiscussionRowAction) => {
    setPendingRowAction({ id, action })
    if (id !== activeDiscussionId) handleSelectDiscussion(id)
  }, [activeDiscussionId, handleSelectDiscussion])
  useEffect(() => {
    if (!pendingRowAction || activeDiscussion?.id !== pendingRowAction.id) return
    setPendingRowAction(null)
    setMobileTab(1)
    if (pendingRowAction.action === "info") openSessionInfo()
    else if (pendingRowAction.action === "artifacts") openArtifacts()
    else if (pendingRowAction.action === "rename") setTitleEditing(true)
    else if (pendingRowAction.action === "voice") openVoice()
    else handleShare()
  }, [activeDiscussion?.id, handleShare, openArtifacts, openSessionInfo, openVoice, pendingRowAction])

  // Desktop shortcuts for the open discussion; the menus show the same keys.
  const canManageDiscussion = activeDiscussion?.type === "chat" && !discussionClosed && !owningApp
  const liveViews = findLiveHeartbeatPair(discussions, journalOpen ? journalLive : activeDiscussion)
  // Without the Journal tab, a lone Live has nothing to switch to.
  const liveHeartbeatPair = liveViews && (!floating || liveViews.heartbeat) ? liveViews : null

  const liveHeartbeatTabs = liveHeartbeatPair && (
    <Tabs
      value={journalOpen ? "journal" : activeDiscussion?.type === "heartbeat" ? "heartbeat" : "live"}
      onValueChange={(value) => {
        if (value === "journal") {
          const agentId = liveHeartbeatPair.live.agentId
          navigate(journalPath({ agent: agentId && agentId !== defaultAgentId ? agentId : null }))
          return
        }
        handleSelectDiscussion(value === "heartbeat" && liveHeartbeatPair.heartbeat ? liveHeartbeatPair.heartbeat.id : liveHeartbeatPair.live.id)
      }}
      className="shrink-0"
      style={{ height: "100%" }}
    >
      <TabsList
        variant="line"
        aria-label={uiText("discussionViews")}
        style={{ height: "100%", padding: 0 }}
      >
        <TabsTrigger
          value="live"
          className={LIVE_TAB_CLASS}
          style={{ height: "100%" }}
        >
          {titleOf(liveHeartbeatPair.live) ?? dailyLabel}
        </TabsTrigger>
        {liveHeartbeatPair.heartbeat && (
          <TabsTrigger
            value="heartbeat"
            aria-label={liveHeartbeatPair.heartbeat.status === "thinking" ? uiText("heartbeatTickRunning") : uiText("heartbeat")}
            className={LIVE_TAB_CLASS}
            style={{ height: "100%" }}
          >
            <i
              aria-hidden="true"
              className={`ph-bold ph-heartbeat text-[12px] ${liveHeartbeatPair.heartbeat.status === "thinking" ? "animate-pulse" : ""}`}
              style={{ color: "var(--color-accent-gold)" }}
            />
            {uiText("heartbeat")}
          </TabsTrigger>
        )}
        {!floating && (
          <TabsTrigger
            value="journal"
            className={LIVE_TAB_CLASS}
            style={{ height: "100%" }}
          >
            <i
              aria-hidden="true"
              className="ph-bold ph-notebook text-[12px]"
              style={{ color: "var(--color-accent-purple)" }}
            />
            {uiText("journal")}
          </TabsTrigger>
        )}
      </TabsList>
    </Tabs>
  )

  // The Agent's Heartbeat is what picks an Orchestrated discussion up: without an open one, nothing would.
  const agentHasHeartbeat = !!activeDiscussion && heartbeatAgents.has(activeDiscussion.agentId)
  const effective = activeDiscussion ? effectiveBehaviours(activeDiscussion, agentHasHeartbeat) : null
  const behaviours: BehaviourItem[] = !activeDiscussion || !effective ? [] : [
    ...(hasIntrinsicBehaviours(activeDiscussion) ? [] : [{
      key: "orchestrated",
      icon: BEHAVIOUR_ICONS.orchestrated,
      title: uiText("orchestrated"),
      accent: orchestrationAccent(activeDiscussion),
      description: uiText("whenItGoesIdleTheHeartbeatPicks"),
      checked: effective.orchestrated,
      pending: orchestratedPending,
      blocked: activeDiscussion.confidential ? "Not while Confidential: the Heartbeat would read it"
        : !agentHasHeartbeat ? "Its Agent has no Heartbeat, so nothing would pick it up"
        : null,
      status: <OrchestrationStatus discussion={activeDiscussion} />,
      settingPath: "discussion.orchestrated",
      onChange: handleOrchestratedToggle,
    }]),
    {
      key: "liveTimeline",
      icon: BEHAVIOUR_ICONS.liveTimeline,
      title: uiText("dailyTimeline"),
      accent: "var(--color-accent-teal)",
      description: uiText("includeRecentEventsFromTheDailyDiscussion"),
      checked: effective.liveTimeline,
      pending: liveTimelinePending,
      settingPath: "discussion.liveTimeline",
      onChange: handleLiveTimelineToggle,
    },
    {
      key: "confidential",
      icon: BEHAVIOUR_ICONS.confidential,
      title: uiText("confidential"),
      accent: "var(--color-accent-gold)",
      description: uiText("keptOutOfTheDailyDiscussionThe"),
      checked: effective.confidential,
      pending: confidentialityPending,
      settingPath: "discussion.confidential",
      onChange: handleConfidentialToggle,
    },
  ]
  const sessionBehaviourProps = {
    behaviourSummary: behaviours,
    children: activeDiscussion && <DiscussionBehaviourList items={behaviours} closed={discussionClosed} />,
  }

  // Dragging a list row or the centre's header into the dock anchors that discussion in the first free slot.
  // With every slot taken (or the discussion already anchored) the press stays a plain click.
  const anchorDrop = useRef<{ slot: number; id: string } | null>(null)
  const assignAnchor = anchors.assign
  const startAnchorDrag = useAnchorDragSource({
    onDrop: (panelId) => {
      const drop = anchorDrop.current
      anchorDrop.current = null
      // The centre's own discussion empties the centre through the route rule above.
      if (drop && anchorPanelId(drop.slot) === panelId) assignAnchor(drop.slot, drop.id)
    },
  })
  const dragToAnchor = useCallback((event: ReactPointerEvent<HTMLElement>, discussion: DiscussionInfo, surface: string) => {
    const slot = firstFreeSlot(anchors.slots)
    if (slot === null || slotOf(anchors.slots, discussion.id) !== null) return
    anchorDrop.current = { slot, id: discussion.id }
    startAnchorDrag(pressOnSurface(event, surface), {
      panelId: anchorPanelId(slot), title: titleOf(discussion) || uiText("discussion"), icon: ANCHOR_ICON, tabs: false,
    })
  }, [anchors.slots, startAnchorDrag, titleOf, uiText])
  const handleRowPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>, discussion: DiscussionInfo) => {
    dragToAnchor(event, discussion, '[data-slot="item-list-row"]')
  }, [dragToAnchor])
  const handleHeaderPointerDown = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    if (activeDiscussion) dragToAnchor(event, activeDiscussion, '[data-slot="editable-title"]')
  }, [activeDiscussion, dragToAnchor])
  // The row menu's Anchor item, while panes can dock; on a host too old to anchor, disabled with that reason.
  const anchorDiscussion = anchors.anchor
  const anchorFor = useMemo(() => {
    if (!dockEnabled) return undefined
    return (discussion: DiscussionInfo) => {
      const { reason } = anchorMenuState(anchors.slots, discussion.id, anchorsAvailable)
      return { label: uiText("anchorDiscussion"), disabledReason: reason && uiText(reason), run: () => { anchorDiscussion(discussion.id) } }
    }
  }, [anchorDiscussion, anchors.slots, dockEnabled, uiText])

  const chatHeader = activeDiscussion && (
    <>
    {/* `contents`: the header lays out as before; the wrapper only hears the press that may drag it out. */}
    <div data-slot="nova-centre-header" className="contents" onPointerDown={anchorsDocked ? handleHeaderPointerDown : undefined}>
    <PanelHeader
      leading={
        liveHeartbeatTabs ? <div className="flex flex-1 min-w-0 self-stretch">{liveHeartbeatTabs}</div> : discussionClosed || owningApp ? (
          <span className="truncate text-sm font-medium text-contrast">{activeDisplayTitle || (activeDiscussion.type === "heartbeat" ? uiText("heartbeat") : uiText("untitledDiscussion"))}</span>
        ) : (
          <EditableTitle
            title={activeDisplayTitle || uiText("newDiscussion2")}
            onRename={(title) => renameDiscussion(activeDiscussion.id, title)}
            editing={titleEditing}
            onEditingChange={setTitleEditing}
            inputLabel="Discussion title"
            buttonTitle="Rename discussion"
            name="discussion-title"
          />
        )
      }
    >
      {!!activeDiscussion.worktrees?.length && (
        <ChatHeaderAction
          icon="ph-bold ph-git-branch"
          label={uiText("openDiscussionWorktrees")}
          title={uiText("worktrees")}
          iconOnly
          aria-haspopup="dialog"
          aria-expanded={sessionInfoTab === "workspace"}
          onClick={() => openSessionInfo("workspace")}
        />
      )}
      {!floating && (
        <>
          {/* The controlled modal portals outside this hidden legacy trigger. */}
          {/* Capture sees clicks in the portalled modal (React events follow the tree). */}
          <div className="hidden" onClickCapture={openSettingsFromLink}>
            <SessionInfoButton
              {...sessionInfoProps}
              {...sessionBehaviourProps}
            />
          </div>
          <ConversationActionsMenu
            triggerRef={voiceSessionTriggerRef}
            entries={discussionActionEntries({
              showShortcuts: true,
              onVoice: owningApp ? undefined : openVoice,
              voiceDisabled: !voiceAvailable,
              onAttachSkill: canAttachSkills ? () => setAttachSkillOpen(true) : undefined,
              onAttachMcpServer: canAttachSkills ? () => setAttachMcpOpen(true) : undefined,
              onInfo: openSessionInfo,
              onArtifacts: openArtifacts,
              onRename: canManageDiscussion ? () => setTitleEditing(true) : undefined,
              onUpdateTitle: canManageDiscussion ? () => void handleUpdateTitle(activeDiscussion.id) : undefined,
              updateTitlePending: titleUpdatePending,
              onShare: !discussionClosed && !owningApp && !activeDiscussion.confidential ? handleShare : undefined,
              onFloat: floatingSurface?.supported ? () => handleFloatDiscussion(activeDiscussion.id) : undefined,
              onReset: activeDiscussion.type === "live" ? () => void handleRotateDiscussion(activeDiscussion.id) : undefined,
              onStop: canManageDiscussion && activeDiscussion.sessionId && activeDiscussion.status !== "stopped" ? () => void stopDiscussion(activeDiscussion.id) : undefined,
              onClose: canManageDiscussion ? () => handleCloseDiscussion(activeDiscussion.id) : undefined,
            })}
          />
        </>
      )}
      {floating && onDock && (
        <ChatHeaderAction
          onClick={onDock}
          icon="ph-bold ph-arrow-square-in"
          label={uiText("dock")}
          data-ui-surface="nova:floating-chat"
          data-ui-action="dock"
          title={uiText("dockInRedleaf")}
        />
      )}
      {floating && (
        <SessionInfoButton {...sessionInfoProps} {...sessionBehaviourProps} />
      )}
    </PanelHeader>
    </div>
      <SkillChips
        discussionId={activeDiscussion.id}
        skills={activeDiscussion.skills}
        requests={activeDiscussion.skillRequests}
        mcpServers={activeDiscussion.mcpServers}
        mcpRequests={activeDiscussion.mcpServerRequests}
        agentName={activeAgent?.name}
        disabled={!canAttachSkills}
      />
      {canAttachSkills && (
        <AttachSkillDialog
          discussionId={activeDiscussion.id}
          agentName={activeAgent?.name}
          open={attachSkillOpen}
          onOpenChange={setAttachSkillOpen}
          onError={message => toast({ variant: "error", title: uiText("skillNotAttached"), description: message })}
        />
      )}
      {canAttachSkills && (
        <AttachSkillDialog
          discussionId={activeDiscussion.id}
          kind="mcp"
          agentName={activeAgent?.name}
          open={attachMcpOpen}
          onOpenChange={setAttachMcpOpen}
          onError={message => toast({ variant: "error", title: uiText("mcpServerNotAttached"), description: message })}
        />
      )}
      {earlierHistoryLoadFailure && (
        <div
          role="alert"
          data-slot="history-earlier-error"
          className="shrink-0 border-b border-destructive-a20 bg-destructive-a10 px-4 py-2 text-destructive"
        >
          <div className="mx-auto flex max-w-3xl items-center justify-center gap-2 text-xs">
            <i aria-hidden="true" className="ph-bold ph-warning-circle shrink-0 text-sm" />
            <span className="min-w-0">{uiText("couldntLoadEarlierMessages")}</span>
            <button
              type="button"
              onClick={handleLoadEarlier}
              disabled={isLoadingEarlier}
              className="shrink-0 rounded-md px-2 py-1 font-semibold text-destructive transition-colors hover:bg-destructive-a10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive-a40 disabled:opacity-50"
            >
              {isLoadingEarlier ? uiText("retrying") : uiText("retry")}
            </button>
          </div>
        </div>
      )}
      {historyLoadFailure && activeMessages.length > 0 && (
        <div
          role="alert"
          data-slot="history-partial-error"
          className="shrink-0 border-b border-destructive-a20 bg-destructive-a10 px-4 py-2 text-destructive"
        >
          <div className="mx-auto flex max-w-3xl items-center justify-center gap-2 text-xs">
            <i aria-hidden="true" className="ph-bold ph-warning-circle shrink-0 text-sm" />
            <span className="min-w-0">{uiText("couldntLoadThisDiscussionsHistory")} {historyLoadFailure.message}</span>
            <button
              type="button"
              onClick={handleRetryHistory}
              disabled={isLoadingMessages}
              className="shrink-0 rounded-md px-2 py-1 font-semibold text-destructive transition-colors hover:bg-destructive-a10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive-a40 disabled:opacity-50"
            >
              {isLoadingMessages ? uiText("retrying") : uiText("retry")}
            </button>
          </div>
        </div>
      )}
    </>
  )

  // Compact action labels leave room for the list title in the default dock.
  const sidebarTitle = (
    <span data-slot="nova-sidebar-title" className="min-w-max flex-1 whitespace-nowrap text-[14px] font-medium text-contrast">
      {archiveMode ? uiText("archives") : uiText("discussions")}
    </span>
  )
  const sidebarHeader = (
    <PanelHeader
      className="nova-discussions-header max-md:h-auto max-md:min-h-12 max-md:flex-wrap max-md:gap-y-1 max-md:py-1.5"
      // Back is its own slot, so it stays in the row when the dock tabs this list.
      back={archiveMode ? (
        <button
          type="button"
          onClick={handleExitArchiveMode}
          aria-label={uiText("backToDiscussions")}
          title={uiText("backToDiscussions")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-overlay-10 hover:text-contrast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-a50"
        >
          <i aria-hidden="true" className="ph-bold ph-arrow-left text-base" />
        </button>
      ) : undefined}
      leading={sidebarTitle}
    >
      <div className="contents max-md:ml-auto max-md:flex max-md:shrink-0 max-md:items-center max-md:gap-2">
        {multiAgent && (
          <AgentPicker
            agents={agents}
            selectedId={agentFilter}
            onSelect={(id) => setSettings({ agentFilter: id })}
            showAll
            collapsible
          />
        )}
        <button type="button" onClick={openSearch} aria-label={uiText("searchDiscussions")}
          aria-keyshortcuts="Control+Shift+F" title={uiText("searchDiscussionsCtrlShiftF")}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-muted transition-colors hover:bg-overlay-10 hover:text-contrast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring-a50 @max-[229px]/dock-header:w-6">
          <i aria-hidden="true" className="ph-bold ph-magnifying-glass text-base" />
        </button>
        {!archiveMode && (
          <button
            type="button"
            onClick={openNewDiscussion}
            className="flex items-center gap-1 text-text-muted text-[12px] hover:text-contrast transition-colors px-2 py-1 rounded hover:bg-overlay-10 @min-[0px]/dock-header:shrink-0 @min-[0px]/dock-header:whitespace-nowrap @max-[229px]/dock-header:px-1.5"
            title={uiText("newDiscussion3", { v0: floating ? "Alt+N" : "Ctrl+N" })}
            aria-label={uiText("newDiscussion2")}
          >
            <i className="ph-bold ph-plus text-xs" />
            <span className="@max-[320px]/dock-header:hidden">{uiText("new")}</span>
          </button>
        )}
        <DiscussionListMenu archiveMode={archiveMode} onToggleArchive={handleToggleArchiveMode} />
      </div>
    </PanelHeader>
  )

  const stateActionBusy = !!activeDiscussion && (actionBusyFor === activeDiscussion.id || wrapUp?.id === activeDiscussion.id)

  const renderWhatISeeAction = useCallback(({ disabled }: { disabled: boolean }) => {
    if (mobileClient) {
      return (
        <button
          type="button"
          onClick={() => { void captureWhatISee() }}
          disabled={disabled || capturingContext}
          className="w-7 h-7 flex items-center justify-center rounded text-muted-a50 hover:text-text-muted hover:bg-overlay-6 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          title={translateUi("attachWhatISee")}
          aria-label={translateUi("attachWhatISee")}
          data-slot="what-i-see-trigger"
          data-mobile-direct-capture="true"
        >
          <i className={`ph-bold ${capturingContext ? "ph-spinner animate-spin" : "ph-eye"} text-xs`} aria-hidden="true" />
        </button>
      )
    }

    return (
      <Popover open={contextPickerOpen} onOpenChange={setContextPickerOpen}>
        <PopoverTrigger
          disabled={disabled || capturingContext}
          className="w-7 h-7 flex items-center justify-center rounded text-muted-a50 hover:text-text-muted hover:bg-overlay-6 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
          title={translateUi("attachWhatISee")}
          aria-label={translateUi("attachWhatISee")}
          data-slot="what-i-see-trigger"
          data-ui-surface={floating ? "nova:floating-chat" : undefined}
          data-ui-action="capture-context"
        >
          <i className={`ph-bold ${capturingContext ? "ph-spinner animate-spin" : "ph-eye"} text-xs`} aria-hidden="true" />
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          className="w-[min(22rem,calc(100vw-1rem))] gap-2 p-3"
          data-slot="what-i-see-source-picker"
        >
          <PopoverHeader>
            <PopoverTitle>{translateUi("shareWhatISee")}</PopoverTitle>
            <p className="text-[11px] leading-snug text-text-muted">{translateUi("chooseExactlyWhatNovaCanSeeIn")}</p>
          </PopoverHeader>

          <div className="grid max-h-[22rem] grid-cols-2 gap-2 overflow-y-auto pr-0.5">
            <button
              type="button"
              onClick={() => { void captureWhatISee() }}
              disabled={capturingContext}
              className="group overflow-hidden rounded-lg border border-overlay-10 bg-overlay-4 text-left transition-colors hover:border-accent-a40 hover:bg-overlay-6 disabled:opacity-50"
              data-slot="what-i-see-source-option"
              data-source-kind="redleaf"
            >
              <div className="aspect-video overflow-hidden bg-overlay-8">
                {redLeafPreview?.screenshot ? (
                  <img
                    src={`data:${redLeafPreview.screenshot.mediaType};base64,${redLeafPreview.screenshot.base64}`}
                    alt={translateUi("currentRedleafView")}
                    className="h-full w-full object-cover object-top"
                  />
                ) : (
                  <div className="flex h-full items-center justify-center"><i className="ph-bold ph-leaf text-lg text-accent" aria-hidden="true" /></div>
                )}
              </div>
              <div className="px-2 py-1.5">
                <div className="truncate text-xs font-medium text-text-secondary">RedLeaf</div>
                <div className="truncate text-[10px] text-text-muted">{translateUi("currentPageOnly")}</div>
              </div>
            </button>

            {monitorSources.map(source => (
              <button
                key={source.id}
                type="button"
                onClick={() => { void captureMonitor(source.id) }}
                disabled={capturingContext}
                className="group overflow-hidden rounded-lg border border-overlay-10 bg-overlay-4 text-left transition-colors hover:border-accent-a40 hover:bg-overlay-6 disabled:opacity-50"
                data-slot="what-i-see-source-option"
                data-source-kind="monitor"
                data-source-id={source.id}
              >
                <div className="relative aspect-video overflow-hidden bg-overlay-8">
                  <img
                    src={`data:${source.previewMediaType};base64,${source.previewBase64}`}
                    alt={translateUi("previewOf", { v0: source.name })}
                    className="h-full w-full object-cover"
                  />
                  {source.primary && <span className="absolute right-1 top-1 rounded bg-background/80 px-1 py-0.5 text-[8px] font-medium text-text-secondary">{translateUi("primary")}</span>}
                </div>
                <div className="px-2 py-1.5">
                  <div className="truncate text-xs font-medium text-text-secondary">{source.name}</div>
                  <div className="truncate text-[10px] text-text-muted">
                    {source.bounds.width}×{source.bounds.height}
                    {source.applications.length > 0 ? ` · ${source.applications.join(", ")}` : ""}
                  </div>
                </div>
              </button>
            ))}

            {monitorSourcesLoading && monitorSources.length === 0 && (
              <div className="flex aspect-video items-center justify-center rounded-lg border border-overlay-10 bg-overlay-4 text-[10px] text-text-muted" data-slot="what-i-see-sources-loading">
                <i className="ph-bold ph-spinner mr-1.5 animate-spin" aria-hidden="true" /> {translateUi("loadingMonitors")}
              </div>
            )}
          </div>

          {monitorSourcesError && (
            <p className="text-[10px] leading-snug text-text-muted" data-slot="what-i-see-monitors-unavailable">
              {translateUi("physicalMonitorsAreAvailableOnlyInThe")}
            </p>
          )}
        </PopoverContent>
      </Popover>
    )
  }, [captureMonitor, captureWhatISee, capturingContext, contextPickerOpen, floating, mobileClient, monitorSources, monitorSourcesError, monitorSourcesLoading, redLeafPreview])

  const { opacity: avatarOpacity } = useAvatarStyle()
  const { showAvatar: avatarEnabled } = settings
  const showAvatar = !floating && avatarEnabled && !!activeDiscussion
  const showFloatingTabAvatar = floating && avatarEnabled && !!activeDiscussion
  const voiceOrigin = voiceSession?.origin
  const mountVoicePanel = voiceSurface?.mountPanel
  const showVoicePanel = Boolean(!floating && voiceSurface?.showPanel && voiceOrigin
    && activeDiscussion?.id === voiceOrigin.discussionId && !discussionSelectionPending && !journalOpen)
  useLayoutEffect(() => {
    if (!showVoicePanel) return
    setMobileTab(1)
    return mountVoicePanel?.()
  }, [mountVoicePanel, showVoicePanel])

  const voicePane = showVoicePanel && voiceSurface && voiceSession && voiceOrigin && (
    <VoiceSessionPanel
      {...voiceSessionPanelProps(voiceSession)}
      toolDetails={toolDetails}
      loadTranscriptPayload={loadTranscriptPayload}
      getTranscriptPayloadDownloadUrl={getTranscriptPayloadDownloadUrl}
      returnFocusRef={voiceSessionTriggerRef}
      onMinimize={voiceSession.phase === "ready" || voiceSession.phase === "closing" ? undefined : voiceSurface.minimize}
      onFloat={voiceSurface.canFloat ? voiceSurface.popOut : undefined}
    />
  )
  const chatPlaceholder = (
    <div
      data-slot={discussionSelectionPending || isResolvingDiscussion ? "chat-panel" : undefined}
      className="flex flex-1 min-h-0 min-w-0 items-center justify-center text-text-muted"
    >
      {isSpawning || discussionSelectionPending || isResolvingDiscussion || discussionListLoadState === "loading" ? (
        <div role="status" className="text-center">
          <i aria-hidden="true" className="ph-bold ph-spinner animate-spin text-2xl mx-auto mb-3 opacity-40" />
          <p className="text-sm">{isSpawning ? uiText("startingDiscussion") : discussionSelectionPending || isResolvingDiscussion ? uiText("loadingDiscussion2") : uiText("loadingDiscussions")}</p>
        </div>
      ) : (
        <div className="text-center">
          <i className="ph-bold ph-star text-3xl mx-auto mb-3 opacity-30" />
          <p className="text-sm mb-4">{uiText("startAConversation")}</p>
          <button
            onClick={openNewDiscussion}
            className="text-xs px-3 py-1.5 rounded bg-overlay-10 hover:bg-overlay-15 text-contrast transition-colors"
          >
            <i className="ph-bold ph-plus mr-1.5" />
            {uiText("newDiscussion")}
          </button>
        </div>
      )}
    </div>
  )
  // What an anchored pane shares with the centre.
  const anchoredShared: AnchoredPaneShared = {
    discussions,
    archivedDiscussions,
    titleOf,
    groupingView: grouping.view,
    projectGrouping,
    delegationActivity,
    backgroundTasksByDiscussion,
    awaitingAnswerByDiscussion,
    summaryViews: disc.summaryViews,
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
    retryHistoryLoad,
    rollbackDiscussion,
    reopenDiscussion,
    onOpenDiscussion: handleSelectDiscussion,
    resolveEventLink,
    speechBackend: voiceSurface?.microphoneReserved ? undefined : speechBackend,
  }
  const anchorPlaceholder = (
    <div role="status" aria-label={uiText("loadingDiscussion2")} className="flex flex-1 min-h-0 items-center justify-center text-text-muted">
      <i aria-hidden="true" className="ph-bold ph-spinner animate-spin text-2xl opacity-40" />
    </div>
  )

  const chatArea = (
    <DiscussionPane
      discussionId={activeDiscussionId}
      focused={centreFocused}
      view={activeView}
      ready={!!activeDiscussion && !discussionSelectionPending}
      placeholder={chatPlaceholder}
      header={chatHeader}
      historyRenderPending={historyRenderPending}
      coveredByJournal={journalOpen}
      discussions={discussions}
      archivedDiscussions={archivedDiscussions}
      titleOf={titleOf}
      groupingView={grouping.view}
      projectGrouping={projectGrouping}
      delegationActivity={delegationActivity}
      backgroundTasksByDiscussion={backgroundTasksByDiscussion}
      awaitingAnswerByDiscussion={awaitingAnswerByDiscussion}
      summaryViews={disc.summaryViews}
      heartbeatAgents={heartbeatAgents}
      offlineSessionNodes={offlineSessionNodes}
      thumbnails={thumbnails}
      agents={agents}
      getAgent={getAgent}
      avatarRevision={avatarRevision}
      upstreamConnected={upstreamConnected}
      maintenance={maintenance}
      providers={providers}
      pendingContext={pendingContext}
      sendMessage={sendMessage}
      sendInput={sendInput}
      interruptDiscussion={interruptDiscussion}
      answerQuestion={answerQuestion}
      decidePermission={decidePermission}
      stopBackgroundTask={stopBackgroundTask}
      loadEarlierMessages={loadEarlierMessages}
      retryHistoryLoad={retryHistoryLoad}
      rollbackDiscussion={rollbackDiscussion}
      reopenDiscussion={reopenDiscussion}
      sessionStats={sessionStats}
      openSessionDetails={openSessionDetails}
      onOpenDiscussion={handleSelectDiscussion}
      resolveEventLink={resolveEventLink}
      resolveFileLink={resolveFileLink}
      focusMessageRequest={focusRequest}
      onFocusMessageResult={handleFocusMessageResult}
      renderAttachmentActions={renderWhatISeeAction}
      speechBackend={voiceSurface?.microphoneReserved ? undefined : speechBackend}
      pushToTalkKey={centreInput.pushToTalkKey}
      autoFocusMode={centreInput.autoFocusMode}
      globalPushToTalk={floating && !voiceSurface?.microphoneReserved}
      stateActionBusy={stateActionBusy}
      onStateAction={handleStateAction}
    />
  )

  return (
    <div
      className="relative h-full w-full"
      data-slot={floating ? "floating-surface-root" : undefined}
      data-ui-surface={floating ? "nova:floating-chat" : undefined}
      data-surface-state={floating ? "open" : undefined}
      data-view={floating ? (mobileTab === 0 ? "discussions" : "chat") : undefined}
      data-discussion-id={floating ? (activeDiscussionId ?? undefined) : undefined}
      data-streaming={floating ? (isStreaming || undefined) : undefined}
      data-ui-shortcuts={floating ? FLOATING_NOVA_SHORTCUT_LIST : undefined}
    >
      {floating && floatingSearchOpen && (
        <SearchOverlay agents={agents} onClose={() => setFloatingSearchOpen(false)} onNavigate={id => {
          setFloatingSearchOpen(false)
          handleSelectDiscussion(id)
        }} />
      )}
      {!floating && activeDiscussion && (
        <DiscussionShortcuts
          discussionId={activeDiscussion.id}
          voiceAvailable={voiceAvailable}
          canManage={canManageDiscussion}
          canShare={!discussionClosed && !owningApp && !activeDiscussion.confidential}
          isLive={activeDiscussion.type === "live"}
          openVoice={openVoice}
          openSessionInfo={openSessionInfo}
          toggleArtifacts={toggleArtifacts}
          startRename={() => setTitleEditing(true)}
          updateTitle={handleUpdateTitle}
          share={handleShare}
          rotate={handleRotateDiscussion}
        />
      )}
      {showAvatar && (
        <div
          data-avatar-bounce-frame
          className="absolute top-4 left-4 w-[80px] h-[80px] z-20 rounded-full overflow-hidden md:hidden p-1.5"
          style={{ backgroundColor: "var(--background)" }}
        >
          <TransitioningAgentAvatar
            src={avatarSrc}
            agentId={activeDiscussion?.agentId ?? null}
            discussionId={activeDiscussionId}
            variant="mobile"
            imageOpacity={avatarOpacity}
          />
        </div>
      )}
      {showFloatingTabAvatar && (
        <div
          role="presentation"
          aria-hidden="true"
          data-slot="floating-surface-avatar"
          data-avatar-bounce-frame
          className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 w-[80px] h-[80px] z-30 rounded-full overflow-hidden p-1.5"
          style={{ backgroundColor: "var(--background)" }}
        >
          <TransitioningAgentAvatar
            src={avatarSrc}
            agentId={activeDiscussion?.agentId ?? null}
            discussionId={activeDiscussionId}
            variant="mobile"
            imageOpacity={avatarOpacity}
          />
        </div>
      )}
      <MasterDetailLayout
        layoutKey={floating ? undefined : "nova-discussions"}
        presentation={floating ? "compact" : "responsive"}
        className={!floating ? `nova-chat-layout${showAvatar ? " nova-chat-layout--mobile-avatar" : ""}` : undefined}
        mobileLabels={[uiText("discussions"), uiText("nav.chat")]}
        mobileTab={mobileTab}
        onMobileTabChange={setMobileTab}
        sidebar={
        <>
          {sidebarHeader}
          <div className="flex-1 overflow-hidden" onMouseDownCapture={keepComposerFocus}>
            <DiscussionThumbnailCacheContext.Provider value={thumbnails}>
              <LiveQuotaContext.Provider value={liveQuota}>
                <DiscussionSidebar
                  discussions={archiveMode ? filteredArchivedDiscussions : filteredDiscussions}
                  offlineSessionNodes={offlineSessionNodes}
                  loadState={archiveMode ? archiveListLoadState : discussionListLoadState}
                  onRetryLoad={handleRetryDiscussionList}
                  delegationActivity={delegationActivity}
                  backgroundTasks={backgroundTasksByDiscussion}
                  awaitingAnswer={awaitingAnswerByDiscussion}
                  summaryViews={disc.summaryViews}
                  activeDiscussionId={synchronizedDiscussionId ?? activeDiscussionId}
                  onSelect={handleSelectDiscussion}
                  onArchive={handleCloseDiscussion}
                  onRotate={handleRotateDiscussion}
                  onDismiss={dismissDiscussion}
                  onRowAction={handleRowAction}
                  onUpdateTitle={handleUpdateTitle}
                  onFloat={floatingSurface?.supported && !floating ? handleFloatDiscussion : undefined}
                  onStop={stopDiscussion}
                  anchorFor={anchorFor}
                  onRowPointerDown={anchorsDocked ? handleRowPointerDown : undefined}
                  getAgent={getAgent}
                  heartbeatAgents={heartbeatAgents}
                  iconMode={discussionIconMode(settings)}
                  grouping={grouping.view}
                  groupingEnabled={groupingEnabled}
                  refineTitles={settings.refineDiscussionTitles}
                  groupingLoading={grouping.loading}
                  groupingUnavailable={grouping.unavailable}
                  groupingRetryPending={grouping.retryPending}
                  onRetryGrouping={grouping.retry}
                  collapsedGroups={collapsedGroups}
                  onToggleGroup={toggleDiscussionGroup}
                  groupSort={groupSort}
                  onReorderGroups={reorderDiscussionGroups}
                  archiveMode={archiveMode}
                  archiveQuery={archiveQuery}
                  archiveHasMore={archiveHasMore}
                  onArchiveQueryChange={setArchiveQuery}
                  onExitArchiveMode={handleExitArchiveMode}
                  onLoadMoreArchived={handleLoadMoreArchived}
                />
              </LiveQuotaContext.Provider>
            </DiscussionThumbnailCacheContext.Provider>
          </div>
          {showAvatar && (
            <div
              className="flex justify-center px-3 pb-5 pt-2 w-full"
              style={{ opacity: avatarOpacity }}
            >
              <div data-avatar-bounce-frame className="relative w-full max-w-[256px] aspect-square rounded-full overflow-hidden" style={{ backgroundColor: "var(--background)" }}>
                <TransitioningAgentAvatar
                  src={avatarSrc}
                  agentId={activeDiscussion?.agentId ?? null}
                  discussionId={activeDiscussionId}
                  variant="sidebar"
                />
              </div>
            </div>
          )}
        </>
      }
      detail={
        // The chat stays mounted and in its place under the Journal, so its scroll anchor and its
        // draft are as it left them. `invisible` keeps its layout, unlike taking it off the page.
        <div className="relative flex min-h-0 min-w-0 flex-1" data-slot="nova-voice-layout">
          <div
            ref={discussionPaneRef}
            data-slot="nova-discussion-pane"
            data-pane-focused={(showFocusRing && centreFocused) || undefined}
            onPointerDownCapture={focusCentre}
            onFocusCapture={focusCentre}
            className={`relative flex min-h-0 min-w-0 flex-1 flex-col${journalOpen ? " invisible" : ""}`}
          >
            {chatArea}
            <div ref={transcriptFadeRef} inert aria-hidden="true" className="pointer-events-none absolute inset-0 z-10 overflow-hidden" />
          </div>
          {voicePane}
          {journalOpen && (
            <div data-slot="journal-surface" data-cozy-reading-panel="" className="absolute inset-0 z-20 flex min-h-0 flex-col">
              <PanelHeader
                leading={liveHeartbeatTabs
                  ? <div className="flex flex-1 min-w-0 self-stretch">{liveHeartbeatTabs}</div>
                  : <span className="truncate text-sm font-medium text-contrast">{uiText("journal")}</span>}
              />
              <JournalView agent={journalAgent} date={journalDate ?? null} resolveImageSrc={resolveImageSrc} />
            </div>
          )}
        </div>
      }
    />
    <ArtifactsSurface
      discussionId={activeDiscussionId}
      open={artifactsOpen && !!activeDiscussion && !journalOpen}
      onClose={closeArtifacts}
      isStreaming={isStreaming}
      resolveImageSrc={resolveImageSrc}
      resolveFileLink={resolveFileLink}
      onJumpToMessage={jumpToMessage}
    />
    {!floating && anchors.slots.map((id, slot) => {
      if (!id) return null
      const view = viewOf(id)
      return (
        <AnchoredPane
          key={slot}
          slot={slot}
          discussionId={id}
          title={(view.discussion && titleOf(view.discussion)) || uiText("discussion")}
          view={view}
          shared={anchoredShared}
          focused={focusedId === id}
          showFocusRing={showFocusRing}
          pushToTalkKey={pushToTalk.key}
          placeholder={anchorPlaceholder}
          stateActionBusy={stateActionBusyFor(id)}
          onClose={anchors.free}
          onFocusPane={setFocusedDiscussionId}
          openDiscussion={openDiscussion}
          openFile={openFileFor}
          runStateAction={runStateAction}
        />
      )
    })}
    {seekingEarlier && (
      <div
        role="status"
        data-slot="go-to-message-status"
        className="pointer-events-none absolute left-1/2 top-16 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-overlay-10 bg-popover px-3 py-1.5 text-xs text-text-muted shadow-md"
      >
        <i aria-hidden="true" className="ph-bold ph-spinner animate-spin" />
        {uiText("loadingEarlierMessages")}
      </div>
    )}
    <ShareDialog
      open={shareDialogOpen}
      onOpenChange={setShareDialogOpen}
      shareUrl={share.shareUrl}
      loading={share.loading}
      error={share.error}
    />
    </div>
  )
}
