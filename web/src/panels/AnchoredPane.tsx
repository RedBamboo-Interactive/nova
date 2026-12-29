import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react"
import { Button, DockPanel, PanelHeader, useToast, useUiEnvironment } from "@redbamboo/ui"
import { ConversationActionsMenu, EditableTitle, SessionInfoButton, ShareDialog, discussionShareSource, useGoToMessage, useShare, useTitleUpdate, type MessageBlock } from "@redbamboo/chat"
import { useUiText } from "../localization"
import { DiscussionPane, type DiscussionPaneProps } from "./DiscussionPane"
import { useSessionStats, type SessionStatsState } from "../hooks/use-session-stats"
import { useDiscussionSessionInfo } from "../hooks/use-discussion-session-info"
import { useDiscussionSurfaces } from "../hooks/use-discussion-surfaces"
import { OWN_MESSAGE_JUMP } from "../lib/discussion-outline"
import { GoToMessageStatus } from "../components/discussion/go-to-message-status"
import { anchorStoreFor } from "../lib/anchor-slot-store"
import { ANCHOR_ICON, anchorPanelId, paneInputProps } from "../lib/anchor-slots"
import { discussionSurfaces, messageJumps, type AttachKind, type SessionInfoTab } from "../lib/discussion-surfaces"
import { openSettingsFromLink } from "../lib/session-access"
import { useVoiceCallSurface } from "../lib/voice-call-surface"
import type { DiscussionView } from "../hooks/use-discussions"
import type { ProviderInfo } from "../hooks/use-pane-services"
import type { AgentInfo, DiscussionInfo } from "../lib/types"
import type { StateAction } from "../lib/discussion-state"
import { discussionActionEntries, discussionCapabilities, discussionMenuHandlers } from "../components/discussion/discussion-actions"
import { AttachSkillDialog, SkillChips } from "../components/discussion/skill-chips"
import { useWhatISee } from "../components/discussion/what-i-see"
import { DiscussionVoicePanel, useVoicePanelShown, voiceCallOrigin } from "../components/discussion-voice-panel"
import { api } from "../lib/api"

/** The share of the dock frame an anchored pane takes when it first sizes its zone, as Artifacts does. */
const ANCHOR_PANEL_SHARE = "26.3259%"
/** A chat pane's first overlay, Float's old chat size (a size the user saves wins). */
const ANCHOR_OVERLAY_SIZE = { width: 420, height: 700 }

/**
 * What an anchored pane shares with the centre: the list, its live state, the actions and the app-level links.
 * The providers are the full records, as Session Info lists them.
 */
export type AnchoredPaneShared = { providers: readonly ProviderInfo[]; openMessage: (id: string, uid: string) => Promise<boolean> } & Pick<DiscussionPaneProps,
  | "discussions" | "archivedDiscussions" | "titleOf" | "groupingView" | "projectGrouping" | "delegationActivity"
  | "backgroundTasksByDiscussion" | "awaitingAnswerByDiscussion" | "summaryViews" | "heartbeatAgents" | "offlineSessionNodes"
  | "thumbnails" | "agents" | "getAgent" | "avatarRevision" | "upstreamConnected" | "maintenance" | "pendingContext"
  | "sendMessage" | "sendInput" | "interruptDiscussion" | "answerQuestion" | "decidePermission" | "stopBackgroundTask"
  | "loadEarlierMessages" | "readOnFromMessage" | "closeReadingWindow" | "retryHistoryLoad" | "rollbackDiscussion" | "reopenDiscussion"
  | "onOpenDiscussion" | "resolveEventLink" | "speechBackend">

/**
 * What a pane's header menu does that needs the panes runtime, each to the discussion id it is given: the
 * runtime's own handlers, the same the centre header runs, held in one object that keeps its identity so the
 * memoised panes stay put. Session Info, the pickers, Artifacts and Voice go through the shared surfaces.
 */
export interface AnchoredPaneActions {
  rename: (id: string, title: string) => Promise<void> | void
  updateTitle: (id: string) => Promise<{ title?: string | null }>
  stop: (id: string) => void
  /** Closes (archives) the discussion; its slot frees itself when the close commits. */
  close: (id: string) => void
  /** Reset timeline (LIVE): the pane follows the new day's discussion. */
  reset: (id: string) => void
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
  const { document } = useUiEnvironment()
  const close = useCallback(() => onClose(slot), [onClose, slot])
  // Moving to another window (the dock's grip or header dragged across, or Open in new window): the other
  // window gets the discussion id and anchors it; this slot frees itself only once that window has docked it.
  const transfer = useMemo(() => ({
    payload: { discussionId },
    onMoved: () => {
      if (anchorStoreFor(document).read()[slot] === discussionId) close()
    },
  }), [close, discussionId, document, slot])
  return (
    <DockPanel
      id={anchorPanelId(slot)}
      title={title}
      icon={ANCHOR_ICON}
      tabs={false}
      defaultZone="right"
      defaultSize={ANCHOR_PANEL_SHARE}
      minSize={320}
      overlaySize={ANCHOR_OVERLAY_SIZE}
      onClose={close}
      transfer={transfer}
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
 * The pane's own header, which the dock shows as the panel's header row (after its grip): the pin, the title,
 * the discussion's menu and the unpin X. The menu is the centre's (`discussionMenuHandlers`, same rules, same
 * order) for this pane's discussion, plus Open in main chat and Unpin. The title is plain text so a press on it
 * still drags the panel; Rename in the menu, or a double-click, turns it into the input.
 */
function AnchoredPaneHeader({ discussionId, discussion, title, actions, onUnpin, getAgent, avatarRevision, menuTriggerRef }: {
  discussionId: string
  discussion: DiscussionInfo | null | undefined
  title: string
  actions: AnchoredPaneActions
  onUnpin: () => void
  getAgent: AnchoredPaneShared["getAgent"]
  avatarRevision: number
  menuTriggerRef: RefObject<HTMLButtonElement | null>
}) {
  const { t: uiText } = useUiText()
  const [editing, setEditing] = useState(false)
  const titleUpdate = useTitleUpdate(actions.updateTitle, "New discussion", discussionId)
  const entityId = discussion?.entityId
  const shareSource = useMemo(() => entityId ? discussionShareSource(api, entityId) : null, [entityId])
  const share = useShare(shareSource)
  const [shareOpen, setShareOpen] = useState(false)
  const voiceSurface = useVoiceCallSurface()

  const capabilities = discussion ? discussionCapabilities(discussion, { ready: !!voiceSurface, busy: !!voiceSurface?.call.origin }) : null
  const { openInCentre } = actions
  const handlers = discussionMenuHandlers(discussion, capabilities, {
    voice: () => {
      if (!discussion || !capabilities?.voiceAvailable) return
      voiceSurface?.open(voiceCallOrigin(discussion, title, getAgent(discussion.agentId), avatarRevision))
    },
    attach: (kind) => discussionSurfaces.openAttach(discussionId, kind),
    info: () => discussionSurfaces.openInfo(discussionId),
    artifacts: () => discussionSurfaces.openArtifacts(discussionId),
    rename: () => setEditing(true),
    updateTitle: () => void titleUpdate.run(discussionId),
    updateTitlePending: titleUpdate.pending,
    share: () => {
      share.reset()
      void share.createShare()
      setShareOpen(true)
    },
    reset: () => actions.reset(discussionId),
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
        <ConversationActionsMenu triggerRef={menuTriggerRef} entries={discussionActionEntries(handlers)} />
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

/**
 * Session Info and the Skill and MCP pickers for the pane's discussion, mounted while they are open for it:
 * the same hook and dialogs as the centre's, fed by this pane's runtime, messages and session.
 */
function PaneDialogs({ discussion, view, session, providers, agentName }: {
  discussion: DiscussionInfo
  view: DiscussionView
  session: SessionStatsState
  providers: AnchoredPaneShared["providers"]
  agentName: string | undefined
}) {
  const state = useDiscussionSurfaces(discussionSurfaces)
  const id = discussion.id
  const tab = state.info?.id === id ? state.info.tab : null
  const attachKind = state.attach?.id === id ? state.attach.kind : null
  return (
    <>
      {tab && <PaneSessionInfo discussion={discussion} view={view} session={session} providers={providers} tab={tab} />}
      {attachKind && <PaneAttachDialog discussionId={id} kind={attachKind} agentName={agentName} />}
    </>
  )
}

function PaneSessionInfo({ discussion, view, session, providers, tab }: {
  discussion: DiscussionInfo
  view: DiscussionView
  session: SessionStatsState
  providers: AnchoredPaneShared["providers"]
  tab: SessionInfoTab
}) {
  const id = discussion.id
  const onTabChange = useCallback((next: SessionInfoTab | null) => {
    if (next) discussionSurfaces.openInfo(id, next)
    else discussionSurfaces.closeInfo(id)
  }, [id])
  const onAttach = useCallback((kind: AttachKind) => discussionSurfaces.openAttach(id, kind), [id])
  const { sessionInfoProps, sessionBehaviourProps } = useDiscussionSessionInfo({
    discussion,
    messages: view.messages,
    hasEarlierMessages: view.hasEarlierMessages,
    session,
    tab,
    onTabChange,
    onAttach,
    providers,
  })
  // The modal portals outside this hidden trigger, as the centre's does; capture sees its Settings links.
  return (
    <div className="hidden" onClickCapture={openSettingsFromLink} data-slot="nova-anchored-session-info">
      <SessionInfoButton {...sessionInfoProps} {...sessionBehaviourProps} />
    </div>
  )
}

function PaneAttachDialog({ discussionId, kind, agentName }: { discussionId: string; kind: AttachKind; agentName: string | undefined }) {
  const { t: uiText } = useUiText()
  const { toast } = useToast()
  const onOpenChange = useCallback((open: boolean) => { if (!open) discussionSurfaces.closeAttach(discussionId) }, [discussionId])
  return (
    <AttachSkillDialog
      discussionId={discussionId}
      kind={kind}
      agentName={agentName}
      open
      onOpenChange={onOpenChange}
      onError={message => toast({ variant: "error", title: uiText(kind === "mcp" ? "mcpServerNotAttached" : "skillNotAttached"), description: message })}
    />
  )
}

/**
 * The Voice panel over the pane's chat while a call on its discussion shows here, on a shell whose services
 * render outside its dock (the call then has no dock panel of its own): the pane is too narrow for the side stage.
 */
function PaneVoicePanel({ discussionId, sessionId, toolDetailView, returnFocusRef }: {
  discussionId: string
  sessionId: string | null
  toolDetailView: DiscussionView["toolDetailView"]
  returnFocusRef: RefObject<HTMLButtonElement | null>
}) {
  const shown = useVoicePanelShown(discussionId, true)
  if (!shown) return null
  return (
    <div className="absolute inset-0 z-20 flex min-h-0 min-w-0 bg-background" data-slot="nova-anchored-voice">
      <DiscussionVoicePanel discussionId={discussionId} sessionId={sessionId} toolDetailView={toolDetailView} returnFocusRef={returnFocusRef} fill />
    </div>
  )
}

const AnchoredPaneBody = memo(function AnchoredPaneBody({
  discussionId, title, view, shared, focused, showFocusRing, pushToTalkKey, stateActionBusy, actions,
  onUnpin, onFocusPane, openDiscussion, openFile, runStateAction,
}: Omit<AnchoredPaneProps, "slot" | "onClose"> & { onUnpin: () => void }) {
  const { t: uiText } = useUiText()
  const { toast } = useToast()
  const rootRef = useRef<HTMLDivElement>(null)
  const menuTriggerRef = useRef<HTMLButtonElement>(null)

  // Mounting is opening: the runtime loads it, keeps it current and acknowledges it like the centre.
  useEffect(() => { openDiscussion(discussionId) }, [discussionId, openDiscussion])
  // A pane that goes (unpinned, closed, narrow screen) takes the surfaces open for its discussion with it.
  useEffect(() => () => discussionSurfaces.release(discussionId), [discussionId])

  const discussion = view.discussion
  const { titleOf, getAgent, loadEarlierMessages, openMessage } = shared
  const statsDiscussion = useMemo(() => discussion && { ...discussion, title: titleOf(discussion) }, [discussion, titleOf])
  const session = useSessionStats(discussion?.sessionId, view.isStreaming, statsDiscussion)

  const agent = discussion ? getAgent(discussion.agentId) : undefined
  const resolveFileLink = useCallback((filePath: string, opts?: { line?: number }) => (
    () => { void openFile(agent, filePath, opts) }
  ), [agent, openFile])

  const messagesRef = useRef(view.messages)
  messagesRef.current = view.messages
  const onStateAction = useCallback((action: StateAction) => (
    runStateAction(discussionId, messagesRef.current, action, rootRef.current ?? document)
  ), [discussionId, runStateAction])

  // Go to message, for this pane's chat: Artifacts for this discussion (in the dock beside the pane) sends it here.
  const loadEarlier = useCallback(() => loadEarlierMessages(discussionId), [discussionId, loadEarlierMessages])
  const openAt = useCallback((uid: string) => openMessage(discussionId, uid), [discussionId, openMessage])
  const goToMessage = useGoToMessage({
    conversationId: discussionId,
    hasEarlier: view.hasEarlierMessages && !view.earlierHistoryLoadFailure,
    isLoadingEarlier: view.isLoadingEarlier,
    loadEarlier,
    openAt,
    onMissing: () => toast({ variant: "error", title: uiText("thatMessageIsNoLongerInThis") }),
  })
  const jump = goToMessage.go
  const goToMine = useCallback((uid: string) => jump(uid, OWN_MESSAGE_JUMP), [jump])
  useEffect(() => messageJumps.register(discussionId, jump), [discussionId, jump])

  // The composer's health pill opens this discussion's Session Info, as the centre's opens its own.
  const openSessionDetails = useCallback(() => discussionSurfaces.openInfo(discussionId), [discussionId])
  // What I see attaches to this pane's discussion.
  const whatISee = useWhatISee(discussion)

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
      <AnchoredPaneHeader discussionId={discussionId} discussion={discussion} title={title} actions={actions} onUnpin={onUnpin}
        getAgent={getAgent} avatarRevision={shared.avatarRevision} menuTriggerRef={menuTriggerRef} />
      {discussion && (
        <SkillChips
          discussionId={discussionId}
          skills={discussion.skills}
          requests={discussion.skillRequests}
          mcpServers={discussion.mcpServers}
          mcpRequests={discussion.mcpServerRequests}
          agentName={agent?.name}
          disabled={!discussionCapabilities(discussion, { ready: false, busy: false }).canAttach}
        />
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <DiscussionPane
            discussionId={discussionId}
            focused={focused}
            view={view}
            ready={!!discussion}
            placeholder={ANCHOR_PLACEHOLDER}
            historyRenderPending={false}
            coveredByJournal={false}
            {...shared}
            sessionStats={session.stats}
            openSessionDetails={openSessionDetails}
            resolveFileLink={resolveFileLink}
            focusMessageRequest={goToMessage.focusRequest}
            onFocusMessageResult={goToMessage.onFocusMessageResult}
            onGoToMessage={goToMine}
            renderAttachmentActions={whatISee.renderAction}
            pushToTalkKey={input.pushToTalkKey}
            autoFocusMode={input.autoFocusMode}
            stateActionBusy={stateActionBusy}
            onStateAction={onStateAction}
          />
          {goToMessage.seeking && <GoToMessageStatus className="top-3" />}
        </div>
        <PaneVoicePanel discussionId={discussionId} sessionId={discussion?.sessionId ?? null} toolDetailView={view.toolDetailView} returnFocusRef={menuTriggerRef} />
      </div>
      {discussion && <PaneDialogs discussion={discussion} view={view} session={session} providers={shared.providers} agentName={agent?.name} />}
    </div>
  )
})
