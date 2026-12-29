import { readFileSync } from "node:fs"
import assert from "node:assert/strict"
import { test } from "node:test"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const chatView = read("./ChatView.tsx")
const anchored = read("./AnchoredPane.tsx")
const runtime = read("../hooks/use-discussions.ts")
const service = read("../components/nova-anchors.tsx")
const plugin = read("../plugin.ts")

test("anchors are scoped to their own Nova window and count as viewed only while docked", () => {
  assert.match(chatView, /const anchors = useAnchorSlots\(\)/)
  assert.match(chatView, /const dockEnabled = dockController\?\.enabled \?\? false\n  const anchorsDocked = anchorsAvailable && dockEnabled/)
  assert.match(chatView, /anchorsOnScreen\(anchors\.slots, anchorsDocked\)/)
  assert.match(service, /const docked = anchorsAvailable && \(dock\?\.enabled \?\? false\)\n  const anchoredIds = useMemo\(\(\) => anchorsOnScreen\(slots, docked\), \[slots, docked\]\)/)
  assert.match(chatView, /detailOnly=\{secondaryWindow\}/)
  assert.match(service, /const inDock = dock !== null && document\.documentElement\.dataset\.leafWindow !== "secondary"/)
  // The panes are the panes runtime's, not the page's: the page views its centre only and renders no pane itself.
  assert.doesNotMatch(chatView, /setViewedDiscussionIds/)
  assert.doesNotMatch(chatView, /<AnchoredPane\b/)
  assert.match(chatView, /\n    <PageAnchorPanes \/>\n/)
  // The row menu item exists while the dock is on (disabled on a host too old to anchor); the drags only while panes can dock.
  assert.match(chatView, /if \(!dockEnabled\) return undefined/)
  assert.match(chatView, /onRowPointerDown=\{anchorsDocked \? handleRowPointerDown : undefined\}/)
  assert.match(chatView, /onPointerDown=\{anchorsDocked \? handleHeaderPointerDown : undefined\}/)
})

test("each slot is a dock panel with its own pane, session stats and file links, opened on mount", () => {
  assert.match(anchored, /<DockPanel\s+id=\{anchorPanelId\(slot\)\}\s+title=\{title\}\s+icon=\{ANCHOR_ICON\}\s+tabs=\{false\}\s+defaultZone="right"/)
  assert.match(read("../lib/anchor-slots.ts"), /export const ANCHOR_ICON = "ph-fill ph-push-pin"/)
  assert.match(anchored, /onClose=\{close\}/)
  assert.match(anchored, /useEffect\(\(\) => \{ openDiscussion\(discussionId\) \}, \[discussionId, openDiscussion\]\)/)
  assert.match(anchored, /useSessionStats\(discussion\?\.sessionId, view\.isStreaming, statsDiscussion\)/)
  assert.match(anchored, /openFile\(agent, filePath, opts\)/)
  // Only the focused pane listens for push-to-talk; the others never take focus on their own.
  assert.match(anchored, /const input = paneInputProps\(focused, pushToTalkKey\)/)
  assert.match(anchored, /pushToTalkKey=\{input\.pushToTalkKey\}\s+autoFocusMode=\{input\.autoFocusMode\}\s+stateActionBusy/)
  assert.match(chatView, /pushToTalkKey=\{centreInput\.pushToTalkKey\}\s+autoFocusMode=\{centreInput\.autoFocusMode\}/)
})

test("anchored panes render outside the centre's wrapper, so a press in one never focuses the centre", () => {
  const centre = chatView.indexOf('data-slot="nova-discussion-pane"')
  const centreEnd = chatView.indexOf("{voicePane}", centre)
  const panes = chatView.indexOf("<PageAnchorPanes />")
  assert.ok(centre !== -1 && centreEnd !== -1 && panes !== -1)
  assert.ok(panes < centre || panes > centreEnd)
  assert.match(chatView.slice(centre, centreEnd), /onPointerDownCapture=\{focusCentre\}\s+onFocusCapture=\{focusCentre\}/)
  assert.match(anchored, /onPointerDownCapture=\{claimFocus\}\s+onFocusCapture=\{claimFocus\}/)
})

test("a slot frees itself when its discussion's close commits or it leaves the loaded list: in the panes service", () => {
  const commit = runtime.slice(runtime.indexOf("const commitArchive = useCallback("), runtime.indexOf("} catch (err) {", runtime.indexOf("const commitArchive = useCallback(")))
  assert.match(commit, /await api\.delete\(`\/api\/apps\/nova\/discussions\/\$\{id\}`\)[\s\S]*dispatchEvent\(new CustomEvent\(DISCUSSION_ARCHIVED_EVENT, \{ detail: \{ discussionId: id \} \}\)\)/)
  // Nothing fires while the Undo window is open: archiveDiscussion itself never dispatches it.
  const archive = runtime.slice(runtime.indexOf("const archiveDiscussion = useCallback("), runtime.indexOf("const dismissDiscussion = useCallback("))
  assert.doesNotMatch(archive, /DISCUSSION_ARCHIVED_EVENT/)
  assert.match(service, /environment\.window\.addEventListener\(DISCUSSION_ARCHIVED_EVENT, onArchived\)/)
  assert.match(service, /if \(id\) releaseAnchors\(other => other !== id\)/)
  assert.match(service, /if \(discussionListLoadState !== "ready"\) return\s+const listed = [^\n]+\s+releaseAnchors\(id => anchorStillOpen\(listed, id\)\)/)
  // The page no longer runs either.
  assert.doesNotMatch(chatView, /releaseAnchors|DISCUSSION_ARCHIVED_EVENT/)
})

test("routes to an anchored discussion focus its pane and keep the centre", () => {
  assert.match(chatView, /const centreRoute = routeCentre\(\{/)
  assert.match(chatView, /resolveRequestedDiscussionId\(\s*centreRoute\.requested,\s*pendingDiscussionId,\s*defaultDiscussionId,\s*\)/)
  assert.match(chatView, /focusAnchoredPane\(locked\)\s+navigate\(synchronizedDiscussionId \? `\/apps\/nova\/chat\/\$\{synchronizedDiscussionId\}` : "\/apps\/nova\/chat", \{ replace: true \}\)/)
  // A list click (and every caller of the selection handler) goes to the pane before any navigation.
  const select = chatView.slice(chatView.indexOf("const handleSelectDiscussion = useCallback("), chatView.indexOf("const handleRotateDiscussion"))
  assert.ok(select.indexOf("if (anchoredSet.has(id))") < select.indexOf("navigate("))
  assert.ok(select.indexOf("if (anchoredSet.has(id))") < select.indexOf("setPendingDiscussionId(id)"))
})

test("picking a discussion for the centre takes the keyboard back from a pane", () => {
  // Regression (19 Dec): after typing in an anchored pane, a list pick left the pane owning the keyboard, so the
  // centre's composer got autoFocusMode "never" and the caret stayed on the list row.
  const select = chatView.slice(chatView.indexOf("const handleSelectDiscussion = useCallback("), chatView.indexOf("const handleRotateDiscussion"))
  assert.ok(select.includes("setFocusedDiscussionId(id)"))
  assert.ok(select.indexOf("if (anchoredSet.has(id))") < select.indexOf("setFocusedDiscussionId(id)"))
  assert.ok(select.indexOf("setFocusedDiscussionId(id)") < select.indexOf("navigate("))
  // Re-picking the discussion already in the centre changes no session, so the composer's own autofocus never
  // runs: the handler moves the caret itself, under the same autofocus rule.
  assert.match(select, /else if \(id === activeDiscussionId && !journalOpen && shouldAutoFocusComposer\(environment\.window, composerAutoFocusMode\)\) \{[^}]*querySelector<HTMLTextAreaElement>\(COMPOSER_INPUT\)\?\.focus\(\{ preventScroll: true \}\)/)
  assert.match(chatView, /const \{ autoFocusMode: composerAutoFocusMode \} = useComposerFocusSettings\(\)/)
})

test("Alt+Up/Down opens a discussion the way a click does", () => {
  // Regression (29 Dec): the shortcuts called navigate() alone. The router commits that as a transition, so the
  // selected row waited for the whole destination transcript to render.
  const shell = read("../components/layout/app-shell.tsx")
  const commands = shell.slice(shell.indexOf('useCommand("nova-switch-discussion"'), shell.indexOf('useCommand("nova-close-discussion"'))
  assert.match(commands, /if \(next\) openDiscussion\(next\.id\)/)
  assert.match(commands, /if \(prev\) openDiscussion\(prev\.id\)/)
  assert.doesNotMatch(commands, /navigate\(/)
  // Nova's routes without a chat still switch, through the router.
  assert.match(shell, /if \(chatSelector\.current\) chatSelector\.current\(id\)\s+else void navigate\(/)
  assert.match(chatView, /chatSelector\.current = handleSelectDiscussion\s+return \(\) => \{ if \(chatSelector\.current === handleSelectDiscussion\) chatSelector\.current = null \}/)
})

test("no pane draws a focus ring: the keyboard owner is a state hook, not a frame", () => {
  // Laurent found any ring around the focused chat weird (19 Dec, twice). The attribute stays for focus logic and tests.
  const css = read("../plugin.css")
  assert.doesNotMatch(css, /\[data-pane-focused\][^{]*\{[^}]*outline/)
  assert.doesNotMatch(css, /\[data-pane-focused\]::after/)
  assert.match(chatView, /data-pane-focused=\{\(showFocusRing && centreFocused\) \|\| undefined\}/)
  assert.match(anchored, /data-pane-focused=\{\(showFocusRing && focused\) \|\| undefined\}/)
})

test("an anchored pane's health pill opens Session Info for the pane's own discussion", () => {
  // 19 Dec: Session Info was built from the centre's state, so panes passed no opener. It is now built per
  // discussion (useDiscussionSessionInfo) and opened through the shared surfaces with the pane's id.
  assert.match(anchored, /const openSessionDetails = useCallback\(\(\) => discussionSurfaces\.openInfo\(discussionId\), \[discussionId\]\)/)
  assert.match(anchored, /openSessionDetails=\{openSessionDetails\}/)
  assert.match(chatView, /openSessionDetails=\{openSessionDetails\}/)
  assert.doesNotMatch(anchored, /noAttachmentActions/)
})

test("an anchored pane and its body are memoised, so a render of the host for another discussion leaves them alone", () => {
  assert.match(anchored, /export const AnchoredPane = memo\(function AnchoredPane\(/)
  assert.match(anchored, /const AnchoredPaneBody = memo\(function AnchoredPaneBody\(/)
  // The placeholder is one element, not a new one per render.
  assert.match(anchored, /const ANCHOR_PLACEHOLDER = <AnchorPlaceholder \/>/)
  assert.match(anchored, /placeholder=\{ANCHOR_PLACEHOLDER\}/)
  assert.match(service, /const shared = useAnchoredShared\(\{/)
})

test("the panes service mounts a panes-only runtime while a slot is docked, and never selects a centre", () => {
  assert.match(plugin, /createElement\(NovaAnchorsService\)/)
  // No runtime without an anchored, docked slot; its own provider otherwise.
  assert.match(service, /if \(anchoredIds\.length === 0\) return null\s+return \(\s+<NovaRuntimeProvider>\s+<AnchoredPanes anchoredIds=\{anchoredIds\} \/>/)
  // It views exactly the anchored ids, and clears them on unmount.
  assert.match(service, /setViewedDiscussionIds\(anchoredIds\)/)
  assert.match(service, /useEffect\(\(\) => \(\) => setViewedDiscussionIds\(\[\]\), \[setViewedDiscussionIds\]\)/)
  // Nothing in it selects, clears or reads a centre from the runtime.
  assert.doesNotMatch(service, /\bselectDiscussion\(|clearDiscussionSelection|activeDiscussion|setReadAcknowledgementPaused/)
})

test("each runtime acknowledges reads only for what it has on screen", () => {
  // Every acknowledgement outside openDiscussion is gated on the runtime's own viewed set.
  assert.match(runtime, /if \(isViewing && typeof conversationRevision === "number"\)\s+void acknowledgeRead\(discussionId, conversationRevision\)/)
  assert.match(runtime, /if \(invalidationAction\(isOnScreen\(discId\)\) === "mark-stale"\) return\s+await catchUpMessages\(discId\)\s+if \(conversationRevision !== undefined\)\s+await acknowledgeRead\(discId, conversationRevision\)/)
  // openDiscussion is called by the page for its centre and by a pane for its own discussion, each in its own runtime.
  assert.match(anchored, /useEffect\(\(\) => \{ openDiscussion\(discussionId\) \}/)
  assert.doesNotMatch(chatView, /openDiscussion\(/)
})

test("an anchored pane brings its own header: pin, title, the discussion's menu and the unpin X", () => {
  // Regression (19 Dec): a pinned pane showed only the dock's default header, with no ⋮ menu.
  const header = anchored.slice(anchored.indexOf("function AnchoredPaneHeader("), anchored.indexOf("function PaneDialogs("))
  assert.match(header, /<PanelHeader\s+leading=/)
  assert.match(header, /className=\{`\$\{ANCHOR_ICON\} /)
  // The centre's menu builder, with this pane's discussion and capabilities.
  assert.match(header, /<ConversationActionsMenu triggerRef=\{menuTriggerRef\} entries=\{discussionActionEntries\(handlers\)\} \/>/)
  assert.match(header, /discussionMenuHandlers\(discussion, capabilities, \{/)
  assert.match(chatView, /discussionActionEntries\(discussionMenuHandlers\(activeDiscussion, capabilities, \{/)
  // The X unpins (frees the slot); closing the discussion is the menu's Close, which archives.
  assert.match(header, /onClick=\{onUnpin\}\s+aria-label=\{uiText\("unanchorDiscussion"\)\}/)
  assert.match(header, /close: \(\) => actions\.close\(discussionId\)/)
  assert.match(header, /run: \(\) => \{ onUnpin\(\); openInCentre\(discussionId\) \}/)
  // Session Info, the pickers and Artifacts open for this pane's discussion id, never the centre's.
  assert.match(header, /info: \(\) => discussionSurfaces\.openInfo\(discussionId\)/)
  assert.match(header, /attach: \(kind\) => discussionSurfaces\.openAttach\(discussionId, kind\)/)
  assert.match(header, /artifacts: \(\) => discussionSurfaces\.openArtifacts\(discussionId\)/)
  assert.match(header, /voiceSurface\?\.open\(voiceCallOrigin\(discussion, title, /)
  assert.doesNotMatch(header, /activeDiscussion/)
  // The title stays plain text (a press on it drags the panel) until Rename or a double-click edits it.
  assert.match(header, /editing && startRename \? \(\s+<EditableTitle/)
  assert.match(header, /onDoubleClick=\{startRename\}/)
  // Inside the body, so a press on the header claims the pane like any press in it.
  assert.match(anchored, /onFocusCapture=\{claimFocus\}\s+>\s+<AnchoredPaneHeader /)
  assert.match(anchored, /title=\{title\} onUnpin=\{close\}/)
})

test("a pane's Session Info, pickers, Voice, What I see and Go to message are its own discussion's", () => {
  // The same hook as the centre, fed by the pane's view and session, mounted only while open for this pane.
  assert.match(anchored, /useDiscussionSessionInfo\(\{\s+discussion,\s+messages: view\.messages,/)
  assert.match(chatView, /useDiscussionSessionInfo\(\{\s+discussion: activeDiscussion,/)
  assert.match(anchored, /const tab = state\.info\?\.id === id \? state\.info\.tab : null/)
  assert.match(anchored, /<AttachSkillDialog\s+discussionId=\{discussionId\}\s+kind=\{kind\}/)
  assert.match(anchored, /const whatISee = useWhatISee\(discussion\)/)
  assert.match(anchored, /renderAttachmentActions=\{whatISee\.renderAction\}/)
  assert.match(anchored, /useEffect\(\(\) => messageJumps\.register\(discussionId, jump\), \[discussionId, jump\]\)/)
  assert.match(anchored, /focusMessageRequest=\{goToMessage\.focusRequest\}/)
  assert.match(anchored, /const shown = useVoicePanelShown\(discussionId, true\)/)
  // The pane is too narrow for the side stage: its call fills the pane over the chat, which stays mounted.
  assert.match(anchored, /returnFocusRef=\{returnFocusRef\} fill \/>/)
  // The centre's surfaces close when the centre moves on or Nova's page goes; a pane's when the pane goes.
  assert.match(chatView, /surfaces\.centreMoved\(centreSurfaceId\.current, activeDiscussionId\)/)
  assert.match(chatView, /useEffect\(\(\) => \(\) => \{ if \(centreSurfaceId\.current\) surfaces\.release\(centreSurfaceId\.current\) \}, \[surfaces\]\)/)
  // A pane that goes closes what was open for it.
  assert.match(anchored, /useEffect\(\(\) => \(\) => discussionSurfaces\.release\(discussionId\), \[discussionId\]\)/)
  // Artifacts cannot dock from inside the pane's own panel: the panes service mounts it, under its own id.
  assert.doesNotMatch(anchored, /<ArtifactsSurface/)
  assert.match(service, /<ArtifactsSurface\s+dockId=\{ANCHORED_ARTIFACTS_DOCK_ID\}/)
  assert.match(service, /messageJumps\.jump\(discussionId, uid\)/)
})

test("the panes service hands every pane one actions object, built from the runtime's handlers", () => {
  assert.match(service, /const paneActions = useMemo<AnchoredPaneActions>\(\(\) => \(\{/)
  assert.match(service, /rename: renameDiscussion,\s+updateTitle: updateDiscussionTitle,/)
  assert.match(service, /close: closeDiscussion,/)
  assert.match(service, /actions=\{paneActions\}/)
  // Open in main chat takes the keyboard with it, so the centre's composer may take focus.
  assert.match(service, /focusOwnerStore\.claim\(id\)\s+void navigate\(`\/apps\/nova\/chat\/\$\{id\}`/)
})

test("an anchored pane moves between windows through the dock: one grip, the dock's, and the receiver here", () => {
  // Regression (20 Dec): a second, right-side grip moved panes between windows; the dock's left grip does it now.
  assert.doesNotMatch(anchored + chatView, /DiscussionWindowGrip|DiscussionWindowDropPreview|useDiscussionWindowDrop|discussion-window-grip/)
  assert.doesNotMatch(chatView, /onDropCapture|onDragOverCapture/)
  // The pane travels with its discussion id; its slot frees only once the other window docked it.
  assert.match(anchored, /payload: \{ discussionId \},\s+onMoved: \(\) => \{\s+if \(anchorStoreFor\(document\)\.read\(\)\[slot\] === discussionId\) close\(\)/)
  assert.match(anchored, /onClose=\{close\}\s+transfer=\{transfer\}/)
  // A pane moving in lands in this window's first free slot, only while the list is loaded and the dock is on.
  assert.match(chatView, /const freeSlot = anchorsDocked && discussionListLoadState === "ready" \? firstFreeSlot\(anchors\.slots\) : null/)
  assert.match(chatView, /match: panelId => freeSlot !== null && isDiscussionTransferId\(panelId\) \? anchorPanelId\(freeSlot\) : null/)
  assert.match(chatView, /return anchorStillOpen\(listed, id\) && anchors\.assign\(freeSlot, id\)/)
  assert.match(chatView, /useDiscussionReceiver\(discussionReceiver\)/)
  // An older shell without the receiver export leaves the page working.
  assert.match(chatView, /typeof useDockPanelReceiver === "function" \? useDockPanelReceiver : \(\) => \{\}/)
})

test("the centre discussion moves to another window by the dock's grip, left of its title, and the centre then empties", () => {
  const header = chatView.slice(chatView.indexOf("const chatHeader = activeDiscussion && ("), chatView.indexOf("const chatHeader = activeDiscussion && (") + 3000)
  // The dock's own grip component (no Nova look-alike), first in the header's leading slot, before the title.
  assert.match(header, /leading=\{<>[\s\S]*?<CentreWindowGrip\s+panelId=\{CENTRE_TRANSFER_ID\}[\s\S]*?payload=\{\{ discussionId: activeDiscussion\.id \}\}\s+onMoved=\{\(\) => closeMovedCentre\(activeDiscussion\.id\)\}[\s\S]*?<EditableTitle/)
  assert.match(chatView, /const CentreWindowGrip: typeof DockTransferGrip = typeof DockTransferGrip === "function" \? DockTransferGrip : \(\) => null/)
  assert.doesNotMatch(header, /ph-dots-six-vertical/)
  // f53d2ce: the source centre ends empty once the other window confirmed, and stays empty on its route.
  assert.match(chatView, /navigate\("\/apps\/nova\/chat", \{ replace: true, state: \{ novaEmptyAfterPanelMove: true \} \}\)/)
  assert.match(chatView, /cleared: centreCleared \|\| \(!requestedDiscussionId && \(location\.state\?\.novaEmptyAfterPanelMove === true \|\| claimPending\)\)/)
})

test("a window opened for a moved discussion shows it as its centre, never a copy of the source's centre", () => {
  // Pending from its first render (the shell opens it at Nova's root), the centre picks no fallback meanwhile.
  assert.match(chatView, /const claimPending = useWindowClaimPending\(\)\n/)
  assert.match(chatView, /const useWindowClaimPending: \(\) => boolean = typeof useDockWindowClaimPending === "function" \? useDockWindowClaimPending : \(\) => false/)
  // The claim routes the centre to the discussion (a pane or a centre from the other window), if it is open.
  const receiver = chatView.slice(chatView.indexOf("const discussionReceiver = "), chatView.indexOf("useDiscussionReceiver(discussionReceiver)"))
  assert.match(receiver, /claim: \(panelId, payload\) => \{\s+const id = transferredDiscussionId\(payload\)\s+if \(!id \|\| !isDiscussionTransferId\(panelId\)\) return false/)
  assert.match(receiver, /if \(!anchorStillOpen\(listed, id\)\) return false\s+navigate\(`\/apps\/nova\/chat\/\$\{id\}`, \{ replace: true \}\)\s+return true/)
  // Dropped into an open window it stays a pane where it was dropped.
  assert.match(receiver, /return anchorStillOpen\(listed, id\) && anchors\.assign\(freeSlot, id\)/)
})
