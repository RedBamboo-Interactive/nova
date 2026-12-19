import { memo, useCallback, useEffect, useMemo, useRef } from "react"
import { DockPanel } from "@redbamboo/ui"
import type { MessageBlock } from "@redbamboo/chat"
import { useUiText } from "../localization"
import { DiscussionPane, type DiscussionPaneProps } from "./DiscussionPane"
import { useSessionStats } from "../hooks/use-session-stats"
import { anchorPanelId, paneInputProps } from "../lib/anchor-slots"
import type { DiscussionView } from "../hooks/use-discussions"
import type { AgentInfo } from "../lib/types"
import type { StateAction } from "../lib/discussion-state"

export const ANCHOR_ICON = "ph-fill ph-push-pin"
/** The share of the dock frame an anchored pane takes when it first sizes its zone, as Artifacts does. */
const ANCHOR_PANEL_SHARE = "26.3259%"

/** What an anchored pane shares with the centre: the list, its live state, the actions and the app-level links. */
export type AnchoredPaneShared = Pick<DiscussionPaneProps,
  | "discussions" | "archivedDiscussions" | "titleOf" | "groupingView" | "projectGrouping" | "delegationActivity"
  | "backgroundTasksByDiscussion" | "awaitingAnswerByDiscussion" | "summaryViews" | "heartbeatAgents" | "offlineSessionNodes"
  | "thumbnails" | "agents" | "getAgent" | "avatarRevision" | "upstreamConnected" | "maintenance" | "providers" | "pendingContext"
  | "sendMessage" | "sendInput" | "interruptDiscussion" | "answerQuestion" | "decidePermission" | "stopBackgroundTask"
  | "loadEarlierMessages" | "retryHistoryLoad" | "rollbackDiscussion" | "reopenDiscussion"
  | "onOpenDiscussion" | "resolveEventLink" | "speechBackend">

export interface AnchoredPaneProps {
  slot: number
  discussionId: string
  title: string
  view: DiscussionView
  shared: AnchoredPaneShared
  /** This pane owns the keyboard. */
  focused: boolean
  /** More than one chat is on screen: the focused one shows the ring. */
  showFocusRing: boolean
  pushToTalkKey: DiscussionPaneProps["pushToTalkKey"]
  stateActionBusy: boolean
  onClose: (slot: number) => void
  onFocusPane: (id: string) => void
  /** Brings the discussion on screen: loads or catches up its transcript and acknowledges what it shows. */
  openDiscussion: (id: string) => void
  openFile: (agent: AgentInfo | undefined, filePath: string, opts?: { line?: number }) => Promise<void> | void
  runStateAction: (id: string, messages: MessageBlock[], action: StateAction, root: ParentNode) => Promise<void> | void
}

/**
 * One anchored slot: a dock panel holding the discussion's own pane. Docking
 * off (narrow screens), the panel and its pane unmount; the slot is kept.
 */
export const AnchoredPane = memo(function AnchoredPane({ slot, discussionId, title, onClose, ...body }: AnchoredPaneProps) {
  const close = useCallback(() => onClose(slot), [onClose, slot])
  return (
    <DockPanel
      id={anchorPanelId(slot)}
      title={title}
      icon={ANCHOR_ICON}
      tabs={false}
      defaultZone="right"
      defaultSize={ANCHOR_PANEL_SHARE}
      minSize={320}
      onClose={close}
    >
      <AnchoredPaneBody key={discussionId} discussionId={discussionId} {...body} />
    </DockPanel>
  )
})

function AnchorPlaceholder() {
  const { t: uiText } = useUiText()
  return (
    <div role="status" aria-label={uiText("loadingDiscussion2")} className="flex flex-1 min-h-0 items-center justify-center text-text-muted">
      <i aria-hidden="true" className="ph-bold ph-spinner animate-spin text-2xl opacity-40" />
    </div>
  )
}
/** One element for every pane: a pane that waits for its discussion hands the chat the same prop each render. */
const ANCHOR_PLACEHOLDER = <AnchorPlaceholder />

/**
 * What I see, go-to-message and the Session Info dialog stay with the centre. Session Info is built from the
 * centre's state (cost, sharing, Skills, access), so an anchored pane passes no opener: its health pill keeps
 * its signals and shows no details button, rather than one that does nothing.
 */
const noAttachmentActions = () => null

const AnchoredPaneBody = memo(function AnchoredPaneBody({
  discussionId, view, shared, focused, showFocusRing, pushToTalkKey, stateActionBusy,
  onFocusPane, openDiscussion, openFile, runStateAction,
}: Omit<AnchoredPaneProps, "slot" | "title" | "onClose">) {
  const rootRef = useRef<HTMLDivElement>(null)

  // Mounting is opening: the runtime loads it, keeps it current and acknowledges it like the centre.
  useEffect(() => { openDiscussion(discussionId) }, [discussionId, openDiscussion])

  const discussion = view.discussion
  const { titleOf, getAgent } = shared
  const statsDiscussion = useMemo(() => discussion && { ...discussion, title: titleOf(discussion) }, [discussion, titleOf])
  const { stats: sessionStats } = useSessionStats(discussion?.sessionId, view.isStreaming, statsDiscussion)

  const agent = discussion ? getAgent(discussion.agentId) : undefined
  const resolveFileLink = useCallback((filePath: string, opts?: { line?: number }) => (
    () => { void openFile(agent, filePath, opts) }
  ), [agent, openFile])

  const messagesRef = useRef(view.messages)
  messagesRef.current = view.messages
  const onStateAction = useCallback((action: StateAction) => (
    runStateAction(discussionId, messagesRef.current, action, rootRef.current ?? document)
  ), [discussionId, runStateAction])

  const claimFocus = useCallback(() => onFocusPane(discussionId), [discussionId, onFocusPane])
  const input = paneInputProps(focused, pushToTalkKey)

  return (
    <div
      ref={rootRef}
      data-slot="nova-anchored-pane"
      data-discussion-id={discussionId}
      data-pane-focused={(showFocusRing && focused) || undefined}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
      onPointerDownCapture={claimFocus}
      onFocusCapture={claimFocus}
    >
      <DiscussionPane
        discussionId={discussionId}
        focused={focused}
        view={view}
        ready={!!discussion}
        placeholder={ANCHOR_PLACEHOLDER}
        historyRenderPending={false}
        coveredByJournal={false}
        {...shared}
        sessionStats={sessionStats}
        resolveFileLink={resolveFileLink}
        focusMessageRequest={null}
        onFocusMessageResult={undefined}
        renderAttachmentActions={noAttachmentActions}
        pushToTalkKey={input.pushToTalkKey}
        autoFocusMode={input.autoFocusMode}
        globalPushToTalk={false}
        stateActionBusy={stateActionBusy}
        onStateAction={onStateAction}
      />
    </div>
  )
})
