import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react"
import { useNavigate } from "react-router-dom"
import { usePushToTalkSettings } from "@redbamboo/chat"
import { useDockController, useUiEnvironment } from "@redbamboo/ui"
import { NovaRuntimeProvider, useDisc, useNovaAgents, useNovaPendingContext, useSidebarGrouping } from "../App"
import { useUiText } from "../localization"
import { AnchoredPane, type AnchoredPaneActions } from "../panels/AnchoredPane"
import { useAnchorSlots } from "../hooks/use-anchor-slots"
import { anchorsAvailable } from "../hooks/anchor-drag-source"
import { useFocusOwner, useReleaseFocusOutsidePanes } from "../hooks/use-focus-owner"
import { useAnchoredShared } from "../hooks/use-anchored-shared"
import { useDiscussionTitleOf, usePaneActions, usePaneEnvironment } from "../hooks/use-pane-services"
import { DISCUSSION_ARCHIVED_EVENT } from "../hooks/use-discussions"
import { anchorStillOpen, anchorsOnScreen, focusedPane } from "../lib/anchor-slots"
import { agentsWithHeartbeat } from "../lib/discussion-behaviours"
import { focusAnchoredPane, focusOwnerStore } from "../lib/focus-owner"
import { anchorsHostStore, AnchorsHostStore } from "../lib/anchors-host"
import { OPEN_CHAT_STATE } from "../lib/new-discussion-draft"
import { useOfflineSessionNodes } from "@redbamboo/chat"
import { runUiSurfaceAction, useUiSurface } from "@redbamboo/utility"
import { api } from "../lib/api"

/**
 * Nova's shell service for anchored panes. Where the shell renders its services inside the dock host it
 * renders the panes, so they live in every app. Where it does not (the dock host is the page's own), it
 * only says so, and the page renders the same panes through `PageAnchorPanes`.
 */
export function NovaAnchorsService() {
  const dock = useDockController()
  const { document } = useUiEnvironment()
  const inDock = dock !== null && document.documentElement.dataset.leafWindow !== "secondary"
  useLayoutEffect(() => anchorsHostStore.publish(inDock), [inDock])
  return inDock ? <NovaAnchorsHost /> : null
}

/** The page's fallback: the panes render in Nova only, as they always did, when the service cannot host them. */
export function PageAnchorPanes() {
  const state = useSyncExternalStore(anchorsHostStore.subscribe, anchorsHostStore.getSnapshot, anchorsHostStore.getSnapshot)
  return AnchorsHostStore.pageRendersPanes(state) ? <NovaAnchorsHost /> : null
}

/**
 * The panes' own runtime, mounted only while a slot is anchored and docked. It never selects a centre: its
 * viewed set is the anchored discussions, and everything on screen for them (loading, catching up, question
 * re-reads, reconnect reloads, read acknowledgement) is its work alone.
 */
function NovaAnchorsHost() {
  const { slots } = useAnchorSlots(true)
  const dock = useDockController()
  const docked = anchorsAvailable && (dock?.enabled ?? false)
  const anchoredIds = useMemo(() => anchorsOnScreen(slots, docked), [slots, docked])
  if (anchoredIds.length === 0) return null
  return (
    <NovaRuntimeProvider>
      <AnchoredPanes anchoredIds={anchoredIds} />
    </NovaRuntimeProvider>
  )
}

function AnchoredPanes({ anchoredIds }: { anchoredIds: string[] }) {
  const { t: uiText } = useUiText()
  const navigate = useNavigate()
  const environment = useUiEnvironment()
  const disc = useDisc()
  const {
    discussions, archivedDiscussions, discussionListLoadState, delegationActivity, backgroundTasksByDiscussion,
    awaitingAnswerByDiscussion, summaryViews, upstreamConnected, viewOf, openDiscussion, setViewedDiscussionIds,
    sendMessage, sendInput, interruptDiscussion, answerQuestion, decidePermission, stopBackgroundTask,
    loadEarlierMessages, retryHistoryLoad, rollbackDiscussion, reopenDiscussion, archiveDiscussion,
    renameDiscussion, updateDiscussionTitle, stopDiscussion,
  } = disc
  const { agents, getAgent, avatarRevision } = useNovaAgents()
  const { grouping, groupingMode } = useSidebarGrouping()
  const pendingContext = useNovaPendingContext()
  const anchors = useAnchorSlots(true)
  const pushToTalk = usePushToTalkSettings()
  const { owner, centreMounted, centreId, centreOnScreen } = useFocusOwner()
  useReleaseFocusOutsidePanes()

  // These panes are on screen: the runtime keeps them current and reads them.
  useEffect(() => { setViewedDiscussionIds(anchoredIds) }, [anchoredIds, setViewedDiscussionIds])
  useEffect(() => () => setViewedDiscussionIds([]), [setViewedDiscussionIds])

  // Once the list is loaded, a slot whose discussion is gone (deleted, rotated away) or archived frees itself.
  const releaseAnchors = anchors.keep
  useEffect(() => {
    if (discussionListLoadState !== "ready") return
    const listed = new Map(discussions.map(discussion => [discussion.id, discussion] as const))
    releaseAnchors(id => anchorStillOpen(listed, id))
  }, [discussionListLoadState, discussions, releaseAnchors])
  // A close frees its slot when it commits, after the Undo window.
  useEffect(() => {
    const onArchived = (event: Event) => {
      const id = (event as CustomEvent<{ discussionId?: string }>).detail?.discussionId
      if (id) releaseAnchors(other => other !== id)
    }
    environment.window.addEventListener(DISCUSSION_ARCHIVED_EVENT, onArchived)
    return () => environment.window.removeEventListener(DISCUSSION_ARCHIVED_EVENT, onArchived)
  }, [environment.window, releaseAnchors])

  const { titleOf } = useDiscussionTitleOf(discussions, archivedDiscussions)
  const heartbeatAgents = useMemo(() => agentsWithHeartbeat(discussions), [discussions])
  const offlineSessionNodes = useOfflineSessionNodes(discussions.map(discussion => discussion.sessionId), api.get, upstreamConnected)
  const environmentServices = usePaneEnvironment(discussions)

  // An anchored discussion already has its pane: focus it. Any other opens in Nova's centre.
  const anchoredRef = useMemo(() => ({ ids: new Set(anchoredIds) }), [anchoredIds])
  const selectDiscussion = useMemo(() => (id: string) => {
    if (anchoredRef.ids.has(id)) focusAnchoredPane(environment.document, id)
    else void navigate(`/apps/nova/chat/${id}`, { state: OPEN_CHAT_STATE })
  }, [anchoredRef, environment.document, navigate])
  const closeDiscussion = useMemo(() => (id: string) => archiveDiscussion(id), [archiveDiscussion])
  const actions = usePaneActions({ discussions, sendMessage, selectDiscussion, closeDiscussion })

  // The header menu's actions, by discussion id: the runtime's handlers the centre header runs too. Closing
  // archives (the slot frees itself when the close commits); Open in main chat takes the keyboard with it.
  const floatSupported = useUiSurface("nova:floating-chat")?.supported ?? false
  const paneActions = useMemo<AnchoredPaneActions>(() => ({
    rename: renameDiscussion,
    updateTitle: updateDiscussionTitle,
    stop: (id) => { void stopDiscussion(id) },
    close: closeDiscussion,
    float: floatSupported ? (id) => { void runUiSurfaceAction("nova:floating-chat", "open", { discussionId: id }) } : undefined,
    openInCentre: (id) => {
      focusOwnerStore.claim(id)
      void navigate(`/apps/nova/chat/${id}`, { state: OPEN_CHAT_STATE })
    },
  }), [closeDiscussion, floatSupported, navigate, renameDiscussion, stopDiscussion, updateDiscussionTitle])

  const shared = useAnchoredShared({
    discussions,
    archivedDiscussions,
    titleOf,
    groupingView: grouping.view,
    projectGrouping: groupingMode === "project",
    delegationActivity,
    backgroundTasksByDiscussion,
    awaitingAnswerByDiscussion,
    summaryViews,
    heartbeatAgents,
    offlineSessionNodes,
    thumbnails: environmentServices.thumbnails,
    agents,
    getAgent,
    avatarRevision,
    upstreamConnected,
    maintenance: environmentServices.maintenance,
    providers: environmentServices.providers,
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
    onOpenDiscussion: selectDiscussion,
    resolveEventLink: actions.resolveEventLink,
    speechBackend: environmentServices.speechBackend,
  })

  // One chat listens: the pane last pressed or focused; in Nova the centre otherwise, away from Nova none.
  const focusedId = focusedPane(owner, centreId, anchoredIds, !centreMounted)
  const showFocusRing = (centreOnScreen ? 1 : 0) + anchoredIds.length > 1

  return (
    <>
      {slots(anchors.slots).map(([id, slot]) => {
        const view = viewOf(id)
        return (
          <AnchoredPane
            key={slot}
            slot={slot}
            discussionId={id}
            title={(view.discussion && titleOf(view.discussion)) || uiText("discussion")}
            view={view}
            shared={shared}
            focused={focusedId === id}
            showFocusRing={showFocusRing}
            pushToTalkKey={pushToTalk.key}
            stateActionBusy={actions.stateActionBusyFor(id)}
            actions={paneActions}
            onClose={anchors.free}
            onFocusPane={focusOwnerStore.claim}
            openDiscussion={openDiscussion}
            openFile={environmentServices.openFile}
            runStateAction={actions.runStateAction}
          />
        )
      })}
    </>
  )
}

function slots(assigned: readonly (string | null)[]): [string, number][] {
  return assigned.flatMap((id, slot) => (id ? [[id, slot] as [string, number]] : []))
}
