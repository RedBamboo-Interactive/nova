import { useUiText } from "../localization"
import { useState, useCallback, useContext, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, type ButtonHTMLAttributes, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type Ref } from "react"
import { useParams, useNavigate, useLocation } from "react-router-dom"
import { JournalView } from "../components/journal/journal-view"
import { JOURNAL_ROUTE, isJournalPath, journalPath } from "../lib/journal"
import { DockTransferGrip, MasterDetailLayout, PanelHeader, Tabs, TabsList, TabsTrigger, useDockController, useDockPanelReceiver, useDockWindowClaimPending, useToast, useUiEnvironment, type DockPanelReceiver } from "@redbamboo/ui"
import { shouldAutoFocusComposer, useComposerFocusSettings, useOfflineSessionNodes } from "@redbamboo/chat"
import { ConversationActionsMenu, EditableTitle, MESSAGE_PARAM, SessionInfoButton, ShareDialog, discussionShareSource, messageDeepLinkStep, useConversationShortcuts, useGoToMessage, useShare, useTitleUpdate, withoutMessageParam, usePushToTalkSettings } from "@redbamboo/chat"
import { useBreadcrumbLabel, runUiSurfaceAction, useCommand, useUiSurface } from "@redbamboo/utility"
import { DiscussionSidebar, type DiscussionRowAction } from "../components/discussion/discussion-sidebar"
import { DiscussionSearchOpenContext, SearchOverlay } from "../components/discussion/search-overlay"
import { DiscussionThumbnailCacheContext } from "../components/discussion/discussion-thumbnail"
import { discussionGroupingMode, discussionSections, moveDiscussionGroup } from "../lib/discussion-grouping"
import { DISCUSSION_SHORTCUTS, discussionActionEntries, discussionCapabilities, discussionMenuHandlers } from "../components/discussion/discussion-actions"
import { useWhatISee } from "../components/discussion/what-i-see"
import { DiscussionVoicePanel, useVoicePanelShown, voiceCallOrigin } from "../components/discussion-voice-panel"
import { loadProviderUsage, useDiscussionSessionInfo } from "../hooks/use-discussion-session-info"
import { useDiscussionSurfaces } from "../hooks/use-discussion-surfaces"
import { discussionSurfaces, floatingDiscussionSurfaces, type AttachKind, type SessionInfoTab } from "../lib/discussion-surfaces"
import { ArtifactsSurface } from "../components/discussion/artifacts-surface"
import { AgentPicker } from "../components/agent-picker"
import { TransitioningAgentAvatar } from "../components/transitioning-agent-avatar"
import { agentsWithHeartbeat } from "../lib/discussion-behaviours"
import { AttachSkillDialog, SkillChips } from "../components/discussion/skill-chips"
import { useLocalSettings } from "../hooks/use-local-settings"
import { versionedAvatarSrc } from "../lib/agent-directory-sync"
import { resolveLiveProvider } from "../lib/provider-usage-store"
import { LiveQuotaContext, type LiveQuotaContextValue } from "../components/discussion/live-quota-ring"
import { useDisc, useNovaAgents, useNovaPendingContext, useSidebarGrouping } from "../App"
import { useSessionStats } from "../hooks/use-session-stats"
import type { StateAction } from "../lib/discussion-state"
import { openSettingsFromLink } from "../lib/session-access"
import { DiscussionListMenu } from "../components/discussion/discussion-list-menu"
import { discussionGroupPreferences, discussionIconMode, getSettings, saveDiscussionGroupPreferences, setSettings } from "../lib/settings-store"
import { api } from "../lib/api"
import { findCurrentLive, findLiveHeartbeatPair } from "../lib/live-heartbeat"
import { getAdjacentSidebarDiscussion, getSidebarDiscussionOrder } from "../lib/discussion-navigation"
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
import { formatOwningApp } from "../lib/discussion-owner"
import { useVoiceCallSurface } from "../lib/voice-call-surface"
import { DiscussionPane, resolveImageSrc } from "./DiscussionPane"
import { PageAnchorPanes } from "../components/nova-anchors"
import { useAnchorSlots } from "../hooks/use-anchor-slots"
import { useDiscussionPaneHover } from "../hooks/use-discussion-pane-hover"
import { navigateCodeRed, useDiscussionTitleOf, usePaneActions, usePaneEnvironment } from "../hooks/use-pane-services"
import { useCentreMounted, useFocusOwner } from "../hooks/use-focus-owner"
import { focusAnchoredPane as focusPane, focusOwnerStore } from "../lib/focus-owner"
import { anchorsAvailable, useAnchorDragSource } from "../hooks/anchor-drag-source"
import { ANCHOR_ICON, anchorStillOpen, anchorMenuState, anchorPanelId, anchorsOnScreen, firstFreeSlot, focusedPane, CENTRE_TRANSFER_ID, isDiscussionTransferId, paneInputProps, pressOnSurface, routeCentre, slotOf, transferredDiscussionId } from "../lib/anchor-slots"
import type { DiscussionInfo } from "../lib/types"
import { useLeafBootHold } from "../lib/leaf-boot-hold"
import { isNovaChatBootPending } from "../lib/nova-boot"

const COMPOSER_INPUT = '[data-slot="composer"] textarea'
const NO_ANCHORED: ReadonlySet<string> = new Set()

function keepComposerFocus(event: ReactMouseEvent<HTMLDivElement>) {
  const row = (event.target as Element).closest?.('[data-discussion-id] [data-slot="item-list-row"]')
  if (event.button !== 0 || !row) return

  const focused = event.currentTarget.ownerDocument.activeElement
  if (focused?.matches(`[data-slot="nova-discussion-pane"] ${COMPOSER_INPUT}`)) {
    event.preventDefault()
  }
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

// Three tabs and the menu share the phone's row beside the avatar, so each gives up some air there.
const LIVE_TAB_CLASS = "after:rounded-full after:bg-primary group-data-[orientation=horizontal]/tabs:after:inset-x-1 group-data-[orientation=horizontal]/tabs:after:bottom-[-2px] max-md:gap-1 max-md:px-1 max-md:text-[13px]"

export interface ChatViewProps {
  presentation?: "standard" | "floating"
  selectedDiscussionId?: string | null
  onSelectDiscussion?: (id: string) => void
  onNewDiscussion?: () => void
  onDock?: () => void
}

/** A shell older than the dock's panel transfer has no exports for it: discussions then simply do not travel. */
const useDiscussionReceiver: (receiver: DockPanelReceiver | null) => void =
  typeof useDockPanelReceiver === "function" ? useDockPanelReceiver : () => {}
const CentreWindowGrip: typeof DockTransferGrip = typeof DockTransferGrip === "function" ? DockTransferGrip : () => null
const useWindowClaimPending: () => boolean = typeof useDockWindowClaimPending === "function" ? useDockWindowClaimPending : () => false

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
  const secondaryWindow = !floating && environment.document.documentElement.dataset.leafWindow === "secondary"
  const openAppSearch = useContext(DiscussionSearchOpenContext)
  const [floatingSearchOpen, setFloatingSearchOpen] = useState(false)
  const openSearch = openAppSearch ?? (() => setFloatingSearchOpen(true))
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
    reopenDiscussion,
    loadEarlierMessages,
    retryHistoryLoad,
    isLoadingMessages,
    activeHistorySettled,
    isResolvingDiscussion,
    hasEarlierMessages,
    isLoadingEarlier,
    historyLoadFailure,
    earlierHistoryLoadFailure,
    upstreamConnected,
    delegationActivity,
    syncAndRefresh,
    viewOf,
  } = disc
  // The centre's discussion, as DiscussionPane renders it.
  const activeView = viewOf(activeDiscussionId)
  const centreForTransfer = useRef(activeDiscussionId)
  useLayoutEffect(() => {
    centreForTransfer.current = activeDiscussionId
    return () => { centreForTransfer.current = null }
  }, [activeDiscussionId])
  const closeMovedCentre = useCallback((id: string) => {
    if (centreForTransfer.current !== id) return
    setCentreCleared(true)
    navigate("/apps/nova/chat", { replace: true, state: { novaEmptyAfterPanelMove: true } })
  }, [navigate])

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
  // A discussion moved by the dock (an anchored pane of another Nova window by its grip or header, a centre by its
  // grip, this window's own included). Dragged into this window, it lands as a pane in the first free slot, where it
  // was dropped. In a window
  // opened for it (Open in new window) it is this window's centre discussion instead: the window opens at Nova's
  // root, holds its centre empty while the claim is pending, then routes the centre to it.
  const claimPending = useWindowClaimPending() && !floating
  const freeSlot = anchorsDocked && discussionListLoadState === "ready" ? firstFreeSlot(anchors.slots) : null
  const discussionReceiver = useMemo<DockPanelReceiver | null>(() => floating || discussionListLoadState !== "ready" ? null : {
    match: panelId => freeSlot !== null && isDiscussionTransferId(panelId) ? anchorPanelId(freeSlot) : null,
    accept: (_panelId, payload, localId) => {
      const id = transferredDiscussionId(payload)
      if (!id || freeSlot === null || localId !== anchorPanelId(freeSlot)) return false
      const listed = new Map(discussions.map(discussion => [discussion.id, discussion] as const))
      return anchorStillOpen(listed, id) && anchors.assign(freeSlot, id)
    },
    claim: (panelId, payload) => {
      const id = transferredDiscussionId(payload)
      if (!id || !isDiscussionTransferId(panelId)) return false
      const listed = new Map(discussions.map(discussion => [discussion.id, discussion] as const))
      if (!anchorStillOpen(listed, id)) return false
      navigate(`/apps/nova/chat/${id}`, { replace: true })
      return true
    },
  }, [anchors, discussionListLoadState, discussions, floating, freeSlot, navigate])
  useDiscussionReceiver(discussionReceiver)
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
    cleared: centreCleared || (!requestedDiscussionId && (location.state?.novaEmptyAfterPanelMove === true || claimPending)),
  })
  const defaultDiscussionId = centreRoute.fallback
  const synchronizedDiscussionId = resolveRequestedDiscussionId(
    centreRoute.requested,
    pendingDiscussionId,
    defaultDiscussionId,
  )
  const discussionSelectionPending = !isDiscussionSelectionCurrent(synchronizedDiscussionId, activeDiscussionId)
  // On a cold load of Nova, reveal the composed chat rather than its spinners.
  useLeafBootHold("nova:app-discussion", !floating && isNovaChatBootPending({
    listLoadState: discussionListLoadState, selectionPending: discussionSelectionPending,
    resolvingDiscussion: isResolvingDiscussion, journalOpen, activeDiscussionId, historySettled: activeHistorySettled,
  }))
  const onDiscussionRowHover = useDiscussionPaneHover(
    discussionPaneRef,
    journalOpen || discussionSelectionPending ? null : activeDiscussionId,
    anchoredSet,
  )
  // Give the selected row and chat frame a paint before mounting a large cached transcript.
  const renderedDiscussionId = useDeferredValue(synchronizedDiscussionId)
  const historyRenderPending = renderedDiscussionId !== synchronizedDiscussionId

  const { maintenance, providers, thumbnails, speechBackend: paneSpeechBackend, openFile: openFileFor } = usePaneEnvironment(discussions)
  const voiceSurface = useVoiceCallSurface()
  const voiceSession = voiceSurface?.call
  const voiceSessionTriggerRef = useRef<HTMLButtonElement>(null)
  // Session Info, the Skill and MCP pickers and Artifacts, by discussion: shared with the anchored panes.
  // Each app window has its own module instance, shared with its own anchored panes.
  const surfaces = floating ? floatingDiscussionSurfaces : discussionSurfaces
  const surfaceState = useDiscussionSurfaces(surfaces)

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
  useCentreMounted(!floating, activeDiscussionId, !journalOpen)
  const focusedDiscussionId = floating ? floatFocusedId : ownerId
  const setFocusedDiscussionId = floating ? setFloatFocusedId : focusOwnerStore.claim
  const focusAnchoredPane = useCallback((id: string) => focusPane(environment.document, id), [environment.document])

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

  // Keep the existing conversation remount, but transfer input focus before paint.
  useLayoutEffect(() => {
    if (!activeDiscussion || discussionSelectionPending || restoreComposerFocusRef.current !== activeDiscussion.id) return
    restoreComposerFocusRef.current = null
    discussionPaneRef.current?.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT)?.focus({ preventScroll: true })
  }, [activeDiscussion, discussionSelectionPending])

  const { titleOf, dailyLabel } = useDiscussionTitleOf(discussions, archivedDiscussions)
  const activeDisplayTitle = activeDiscussion ? titleOf(activeDiscussion) : null
  const discussionClosed = activeDiscussion?.status === "archived" || activeDiscussion?.status === "archiving"

  // The route's segment would read "journal"; a dated day has its own crumb under it.
  useBreadcrumbLabel(journalOpen ? JOURNAL_ROUTE : undefined, "Journal")
  useBreadcrumbLabel(journalOpen && journalDate ? journalPath({ day: journalDate }) : undefined, "Journal")
  const multiAgent = agents.length > 1
  const settings = useLocalSettings()
  const pushToTalk = usePushToTalkSettings()
  const { autoFocusMode: composerAutoFocusMode } = useComposerFocusSettings()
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

  const resolveFileLink = useCallback((filePath: string, opts?: { line?: number }) => (
    () => { void openFileFor(activeAgent, filePath, opts) }
  ), [activeAgent, openFileFor])

  const sessionStatsDiscussion = useMemo(() => activeDiscussion && { ...activeDiscussion, title: activeDisplayTitle },
    [activeDiscussion, activeDisplayTitle])
  const offlineSessionNodes = useOfflineSessionNodes(
    [...discussions.map(discussion => discussion.sessionId), activeDiscussion?.sessionId], api.get, upstreamConnected,
  )
  const centreSession = useSessionStats(activeDiscussion?.sessionId, isStreaming, sessionStatsDiscussion)
  const sessionStats = centreSession.stats
  const shareEntityId = activeDiscussion?.entityId
  const shareSource = useMemo(() => shareEntityId ? discussionShareSource(api, shareEntityId) : null, [shareEntityId])
  const share = useShare(shareSource)
  const [shareDialogOpen, setShareDialogOpen] = useState(false)
  // The centre's own surfaces: open while they are open for its discussion.
  const sessionInfoTab = activeDiscussionId && surfaceState.info?.id === activeDiscussionId ? surfaceState.info.tab : null
  const attachKind = activeDiscussionId && surfaceState.attach?.id === activeDiscussionId ? surfaceState.attach.kind : null
  const [titleEditing, setTitleEditing] = useState(false)
  const liveQuota = useMemo<LiveQuotaContextValue>(() => ({
    providers,
    load: loadProviderUsage,
    providerFor: live => resolveLiveProvider(
      live,
      getAgent(live.agentId)?.provider,
      live.id === activeDiscussion?.id ? sessionStats?.provider : null,
    ),
  }), [activeDiscussion?.id, getAgent, providers, sessionStats?.provider])

  // When the centre moves on, its Session Info and pickers close and its Artifacts follow it.
  const centreSurfaceId = useRef(activeDiscussionId)
  useEffect(() => {
    setTitleEditing(false)
    surfaces.centreMoved(centreSurfaceId.current, activeDiscussionId)
    centreSurfaceId.current = activeDiscussionId
  }, [activeDiscussionId, surfaces])
  // Leaving Nova closes the centre's surfaces, as its own state used to.
  useEffect(() => () => { if (centreSurfaceId.current) surfaces.release(centreSurfaceId.current) }, [surfaces])

  // "What I see" for the centre's discussion; an anchored pane has its own for its discussion.
  const whatISee = useWhatISee(activeDiscussion, floating)
  const captureWhatISee = whatISee.capture
  useEffect(() => {
    if (!floating) return
    const handleCaptureRequest = (event: Event) => {
      const request = (event as CustomEvent<FloatingNovaCaptureContextRequest>).detail
      void captureWhatISee().then(result => request?.respond?.(result))
    }
    environment.document.addEventListener(FLOATING_NOVA_CAPTURE_CONTEXT_EVENT, handleCaptureRequest)
    return () => environment.document.removeEventListener(FLOATING_NOVA_CAPTURE_CONTEXT_EVENT, handleCaptureRequest)
  }, [captureWhatISee, environment.document, floating])

  const handleLoadEarlier = useCallback(() => {
    if (!activeDiscussionId) return
    return loadEarlierMessages(activeDiscussionId)
  }, [activeDiscussionId, loadEarlierMessages])

  // Artifacts: one panel per window, open for one discussion; open for the centre's, it follows the open
  // discussion. "Go to message" asks the chat to centre a message and, while it is not loaded, reads
  // earlier history through the same pager that scrolling up uses.
  const artifactsOpen = !!activeDiscussionId && surfaceState.artifacts === activeDiscussionId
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
  const closeArtifacts = useCallback(() => { if (activeDiscussionId) surfaces.closeArtifacts(activeDiscussionId) }, [activeDiscussionId, surfaces])
  const openArtifacts = useCallback(() => { if (activeDiscussionId) surfaces.openArtifacts(activeDiscussionId) }, [activeDiscussionId, surfaces])
  const toggleArtifacts = useCallback(() => { if (activeDiscussionId) surfaces.toggleArtifacts(activeDiscussionId) }, [activeDiscussionId, surfaces])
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
    // Picking a discussion for the centre hands it the keyboard: a pane that last owned it would otherwise
    // keep the centre's composer from taking the focus its autofocus setting asks for.
    setFocusedDiscussionId(id)
    if (id !== activeDiscussionId && !journalOpen) {
      const pane = discussionPaneRef.current
      const fadeLayer = transcriptFadeRef.current
      const input = pane?.querySelector(COMPOSER_INPUT)
      restoreComposerFocusRef.current = input && input === pane?.ownerDocument.activeElement ? id : null
      if (pane && fadeLayer && !environment.window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
        fadeOutgoingTranscript(pane, fadeLayer)
      }
    } else if (id === activeDiscussionId && !journalOpen && shouldAutoFocusComposer(environment.window, composerAutoFocusMode)) {
      // The centre already shows it, so its composer sees no discussion change and would not autofocus:
      // move the caret here, as a pick of any other discussion would.
      discussionPaneRef.current?.querySelector<HTMLTextAreaElement>(COMPOSER_INPUT)?.focus({ preventScroll: true })
    }

    // The pending ID masks the previous route until the router or Float host catches up.
    setPendingDiscussionId(id)
    if (floating) onSelectDiscussion?.(id)
    else navigate(`/apps/nova/chat/${id}`)
    setMobileTab(1)
  }, [activeDiscussionId, anchoredSet, environment.window, floating, focusAnchoredPane, journalOpen, navigate, onSelectDiscussion, setFocusedDiscussionId, composerAutoFocusMode])

  const handleRotateDiscussion = useCallback(async (id: string) => {
    const followReplacement = activeDiscussionId === id
    const newDiscussionId = await rotateDiscussion(id)
    if (followReplacement && newDiscussionId) handleSelectDiscussion(newDiscussionId)
  }, [activeDiscussionId, handleSelectDiscussion, rotateDiscussion])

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

  const { resolveEventLink, runStateAction, stateActionBusyFor } = usePaneActions({
    discussions, sendMessage, selectDiscussion: handleSelectDiscussion, closeDiscussion: handleCloseDiscussion,
  })
  const handleStateAction = useCallback(async (action: StateAction) => {
    if (!activeDiscussionId) return
    await runStateAction(activeDiscussionId, activeMessages, action)
  }, [activeDiscussionId, activeMessages, runStateAction])

  const handleFloatDiscussion = useCallback((id: string) => {
    void runUiSurfaceAction("nova:floating-chat", "open", { discussionId: id })
  }, [])

  // Sidebar row actions that drive the open discussion's header (rename, Info,
  // share) open that discussion first and run once it is the active one.
  // Another app owns this discussion (a Storyboard campaign Agent thread): Nova shows
  // its transcript but never writes to it or sends into its session.
  const owningApp = activeDiscussion?.ownedBy ? formatOwningApp(activeDiscussion.ownedBy.app) : null
  // What the centre's menu, shortcuts and row actions may do: the same rules as an anchored pane's menu.
  const capabilities = activeDiscussion ? discussionCapabilities(activeDiscussion, { ready: !!voiceSurface, busy: !!voiceSession?.origin }) : null
  const voiceAvailable = !!capabilities?.voiceAvailable
  const avatarBase = activeAgent ? activeAgent.avatarUrl : "/api/apps/nova/avatar"
  const avatarSrc = versionedAvatarSrc(avatarBase, avatarRevision)
  const openVoice = useCallback(() => {
    if (!activeDiscussion || !voiceAvailable) return
    setMobileTab(1)
    voiceSurface?.open(voiceCallOrigin(activeDiscussion, activeDisplayTitle, activeAgent, avatarRevision))
  }, [activeAgent, activeDiscussion, activeDisplayTitle, avatarRevision, voiceAvailable, voiceSurface])
  const openSessionInfo = useCallback((tab: SessionInfoTab = "overview") => {
    if (activeDiscussionId) surfaces.openInfo(activeDiscussionId, tab)
  }, [activeDiscussionId, surfaces])
  // The composer's health pill: its "Session details" opens Info on the overview, as the Info button does.
  // No onStartFresh / onCompact: RedCompute has no route for either, so those buttons stay hidden.
  const openSessionDetails = useCallback(() => openSessionInfo("overview"), [openSessionInfo])

  const openAttach = useCallback((kind: AttachKind) => {
    if (activeDiscussionId) surfaces.openAttach(activeDiscussionId, kind)
  }, [activeDiscussionId, surfaces])
  const closeAttach = useCallback((open: boolean) => {
    if (!open && activeDiscussionId) surfaces.closeAttach(activeDiscussionId)
  }, [activeDiscussionId, surfaces])
  const onSessionInfoTab = useCallback((tab: SessionInfoTab | null) => {
    if (!activeDiscussionId) return
    if (tab) surfaces.openInfo(activeDiscussionId, tab)
    else surfaces.closeInfo(activeDiscussionId)
  }, [activeDiscussionId, surfaces])
  // Session Info for the centre's discussion: the same hook an anchored pane uses for its own.
  const { sessionInfoProps, sessionBehaviourProps } = useDiscussionSessionInfo({
    discussion: activeDiscussion,
    messages: activeMessages,
    hasEarlierMessages,
    session: centreSession,
    tab: sessionInfoTab,
    onTabChange: onSessionInfoTab,
    onAttach: openAttach,
    providers,
    floating,
  })
  const canAttachSkills = !!capabilities?.canAttach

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
  const canManageDiscussion = !!capabilities?.canManage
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
      leading={<>
        {/* The dock's own grip, left of the title. Dragged within this window it anchors the discussion where
            dropped, as the title's drag does (the centre then empties by the route rule); dragged to another
            window or Open in new window, it moves there and this centre empties once that window confirmed. */}
        {!floating && !journalOpen && !discussionClosed && !discussionSelectionPending && (
          <CentreWindowGrip
            panelId={CENTRE_TRANSFER_ID}
            title={activeDisplayTitle || uiText("discussion")}
            icon={ANCHOR_ICON}
            tabs={false}
            payload={{ discussionId: activeDiscussion.id }}
            onMoved={() => closeMovedCentre(activeDiscussion.id)}
            className="-ml-1"
          />
        )}
        {liveHeartbeatTabs ? <div className="flex flex-1 min-w-0 self-stretch">{liveHeartbeatTabs}</div> : discussionClosed || owningApp ? (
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
        )}
      </>}
    >
      {secondaryWindow && (
        <ChatHeaderAction
          icon="ph-bold ph-chat-circle-dots"
          label={uiText("searchDiscussions")}
          title={uiText("searchDiscussionsCtrlShiftF")}
          iconOnly
          aria-haspopup="dialog"
          onClick={openSearch}
        />
      )}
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
            entries={discussionActionEntries(discussionMenuHandlers(activeDiscussion, capabilities, {
              showShortcuts: true,
              voice: openVoice,
              attach: openAttach,
              info: openSessionInfo,
              artifacts: openArtifacts,
              rename: () => setTitleEditing(true),
              updateTitle: () => void handleUpdateTitle(activeDiscussion.id),
              updateTitlePending: titleUpdatePending,
              share: handleShare,
              float: floatingSurface?.supported ? () => handleFloatDiscussion(activeDiscussion.id) : undefined,
              reset: () => void handleRotateDiscussion(activeDiscussion.id),
              stop: () => void stopDiscussion(activeDiscussion.id),
              close: () => handleCloseDiscussion(activeDiscussion.id),
            }))}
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
          open={attachKind === "skill"}
          onOpenChange={closeAttach}
          onError={message => toast({ variant: "error", title: uiText("skillNotAttached"), description: message })}
        />
      )}
      {canAttachSkills && (
        <AttachSkillDialog
          discussionId={activeDiscussion.id}
          kind="mcp"
          agentName={activeAgent?.name}
          open={attachKind === "mcp"}
          onOpenChange={closeAttach}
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

  const stateActionBusy = !!activeDiscussion && stateActionBusyFor(activeDiscussion.id)

  const { opacity: avatarOpacity } = useAvatarStyle()
  const { showAvatar: avatarEnabled } = settings
  const showAvatar = !floating && avatarEnabled && !!activeDiscussion
  const showFloatingTabAvatar = floating && avatarEnabled && !!activeDiscussion
  // The call's panel, beside the centre's chat while the call is the centre's discussion's; an anchored
  // pane shows the panel for a call on its own discussion.
  const showVoicePanel = useVoicePanelShown(activeDiscussionId, !floating && !discussionSelectionPending && !journalOpen)
  const showChatTab = useCallback(() => setMobileTab(1), [])
  const voicePane = showVoicePanel && activeDiscussionId && (
    <DiscussionVoicePanel
      discussionId={activeDiscussionId}
      sessionId={activeDiscussion?.sessionId ?? null}
      toolDetailView={historyRenderPending ? undefined : activeToolDetailView}
      returnFocusRef={voiceSessionTriggerRef}
      onMount={showChatTab}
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
          {secondaryWindow && (
            <button type="button" onClick={openSearch} className="mr-2 rounded bg-overlay-10 px-3 py-1.5 text-xs text-contrast hover:bg-overlay-15">
              {uiText("searchDiscussions")}
            </button>
          )}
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
      renderAttachmentActions={whatISee.renderAction}
      speechBackend={paneSpeechBackend}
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
      data-slot={floating ? "floating-surface-root" : "nova-discussion-window"}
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
          canShare={!!capabilities?.canShare}
          isLive={!!capabilities?.isLive}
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
        detailOnly={secondaryWindow}
        layoutKey={floating || secondaryWindow ? undefined : "nova-discussions"}
        presentation={floating ? "compact" : "responsive"}
        className={!floating ? `nova-chat-layout${showAvatar ? " nova-chat-layout--mobile-avatar" : ""}` : undefined}
        mobileLabels={[uiText("discussions"), uiText("nav.chat")]}
        mobileTab={mobileTab}
        onMobileTabChange={setMobileTab}
        sidebar={
        <>
          {sidebarHeader}
          <div className="flex-1 overflow-hidden" onMouseDownCapture={keepComposerFocus}
            onPointerOver={floating ? undefined : onDiscussionRowHover}
            onPointerOut={floating ? undefined : onDiscussionRowHover}>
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
                  anchoredDiscussionIds={anchoredSet}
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
    {!floating && <PageAnchorPanes />}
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
