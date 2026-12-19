import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Button, DockPanel, PanelHeader } from "@redbamboo/ui"
import { ConversationActionsMenu, EditableTitle, ShareDialog, discussionShareSource, useShare, useTitleUpdate, type MessageBlock } from "@redbamboo/chat"
import { useUiText } from "../localization"
import { DiscussionPane, type DiscussionPaneProps } from "./DiscussionPane"
import { useSessionStats } from "../hooks/use-session-stats"
import { ANCHOR_ICON, anchorPanelId, paneInputProps } from "../lib/anchor-slots"
import type { DiscussionView } from "../hooks/use-discussions"
import type { AgentInfo, DiscussionInfo } from "../lib/types"
import type { StateAction } from "../lib/discussion-state"
import { anchoredPaneActionHandlers, discussionActionEntries } from "../components/discussion/discussion-actions"
import { api } from "../lib/api"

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

/**
 * What a pane's header menu does, each to the discussion id it is given: the runtime's own handlers, the
 * same the centre header runs, held in one object that keeps its identity so the memoised panes stay put.
 */
export interface AnchoredPaneActions {
  rename: (id: string, title: string) => Promise<void> | void
  updateTitle: (id: string) => Promise<{ title?: string | null }>
  stop: (id: string) => void
  /** Closes (archives) the discussion; its slot frees itself when the close commits. */
  close: (id: string) => void
  /** Absent while the floating chat cannot open. */
  float?: (id: string) => void
  /** Shows the discussion in Nova's centre. The pane frees its slot first. */
  openInCentre: (id: string) => void
}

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
  actions: AnchoredPaneActions
  /** Unpins the slot: the pane goes, the discussion stays open. */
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
      <AnchoredPaneBody key={discussionId} discussionId={discussionId} title={title} onUnpin={close} {...body} />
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

/**
 * The pane's own header, which the dock shows as the panel's header row (after its grip): the pin, the title,
 * the discussion's menu and the unpin X. The menu acts on this pane's discussion only; see
 * `anchoredPaneActionHandlers` for what stays with the centre. The title is plain text so a press on it still
 * drags the panel; Rename in the menu, or a double-click, turns it into the input.
 */
function AnchoredPaneHeader({ discussionId, discussion, title, actions, onUnpin }: {
  discussionId: string
  discussion: DiscussionInfo | null | undefined
  title: string
  actions: AnchoredPaneActions
  onUnpin: () => void
}) {
  const { t: uiText } = useUiText()
  const [editing, setEditing] = useState(false)
  const titleUpdate = useTitleUpdate(actions.updateTitle, "New discussion", discussionId)
  const entityId = discussion?.entityId
  const shareSource = useMemo(() => entityId ? discussionShareSource(api, entityId) : null, [entityId])
  const share = useShare(shareSource)
  const [shareOpen, setShareOpen] = useState(false)

  const { float, openInCentre } = actions
  const handlers = anchoredPaneActionHandlers(discussion, {
    startRename: () => setEditing(true),
    updateTitle: () => void titleUpdate.run(discussionId),
    updateTitlePending: titleUpdate.pending,
    share: () => {
      share.reset()
      void share.createShare()
      setShareOpen(true)
    },
    float: float && (() => float(discussionId)),
    stop: () => actions.stop(discussionId),
    close: () => actions.close(discussionId),
    openInCentre: { label: uiText("openAnchoredInMain"), run: () => { onUnpin(); openInCentre(discussionId) } },
    unanchor: { label: uiText("unanchorDiscussion"), run: onUnpin },
  })
  const startRename = handlers.onRename

  return (
    <>
      <PanelHeader
        leading={
          <>
            <i aria-hidden="true" className={`${ANCHOR_ICON} shrink-0 text-sm text-text-muted`} />
            {editing && startRename ? (
              <EditableTitle
                title={title}
                onRename={(next) => actions.rename(discussionId, next)}
                editing
                onEditingChange={setEditing}
                inputLabel="Discussion title"
                buttonTitle="Rename discussion"
                name="anchored-discussion-title"
              />
            ) : (
              <span
                data-slot="nova-anchored-pane-title"
                className="min-w-0 flex-1 truncate text-[14px] font-medium text-contrast"
                onDoubleClick={startRename}
              >
                {title}
              </span>
            )}
          </>
        }
      >
        <ConversationActionsMenu entries={discussionActionEntries(handlers)} />
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={onUnpin}
          aria-label={uiText("unanchorDiscussion")}
          title={uiText("unanchorDiscussion")}
          data-slot="nova-anchored-pane-unpin"
        >
          <i aria-hidden="true" className="ph-bold ph-x" />
        </Button>
      </PanelHeader>
      <ShareDialog open={shareOpen} onOpenChange={setShareOpen} shareUrl={share.shareUrl} loading={share.loading} error={share.error} />
    </>
  )
}

const AnchoredPaneBody = memo(function AnchoredPaneBody({
  discussionId, title, view, shared, focused, showFocusRing, pushToTalkKey, stateActionBusy, actions,
  onUnpin, onFocusPane, openDiscussion, openFile, runStateAction,
}: Omit<AnchoredPaneProps, "slot" | "onClose"> & { onUnpin: () => void }) {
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
      <AnchoredPaneHeader discussionId={discussionId} discussion={discussion} title={title} actions={actions} onUnpin={onUnpin} />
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
