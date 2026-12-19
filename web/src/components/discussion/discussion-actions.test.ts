import assert from "node:assert/strict"
import test from "node:test"
import { DISCUSSION_SHORTCUTS, anchoredPaneActionHandlers, discussionActionEntries, type PaneActionCallbacks, type PaneActionDiscussion } from "./discussion-actions.ts"

const noop = () => {}
type Entries = ReturnType<typeof discussionActionEntries>
type Action = Exclude<Entries[number], { separator: true }>

const ids = (entries: Entries) => entries.map((entry) => entry.id)
const actions = (entries: Entries): Action[] => entries.flatMap((entry) => {
  if ("separator" in entry) return []
  return entry.group ? actions(entry.children ?? []) : [entry]
})

test("the header groups discussion and session actions, then separates Float and the footer", () => {
  const entries = discussionActionEntries({
    onVoice: noop, onAttachSkill: noop, onAttachMcpServer: noop,
    onInfo: noop, onArtifacts: noop, onRename: noop, onUpdateTitle: noop,
    onShare: noop, onFloat: noop, onStop: noop, onClose: noop,
  })
  assert.deepEqual(ids(entries), [
    "discussion-actions", "session-separator", "session-actions", "window-separator", "float", "footer-separator", "stop", "close",
  ])
  const discussion = entries[0]
  assert.ok(!("separator" in discussion) && discussion.group && discussion.children)
  assert.equal(discussion.label, "Discussion")
  assert.deepEqual(ids(discussion.children), ["info", "artifacts", "share", "rename", "update-title"])

  const session = entries[2]
  assert.ok(!("separator" in session) && session.group && session.children)
  assert.equal(session.label, "Session")
  assert.deepEqual(ids(session.children), ["voice", "attach-skill", "attach-mcp-server"])

  assert.deepEqual(actions(entries).filter((entry) => entry.danger).map((entry) => entry.id), ["close"])
})

test("only handlers that exist become items; Info is always there", () => {
  const infoOnly = discussionActionEntries({ onInfo: noop })
  assert.deepEqual(ids(infoOnly), ["discussion-actions"])
  assert.deepEqual(ids(actions(infoOnly)), ["info"])
  const restricted = discussionActionEntries({ onInfo: noop, onArtifacts: noop, onFloat: noop })
  assert.deepEqual(ids(restricted), ["discussion-actions", "window-separator", "float"])
  assert.deepEqual(ids(actions(restricted)), ["info", "artifacts", "float"])
})

test("shortcuts are advertised only for the open discussion", () => {
  const shortcuts = (showShortcuts: boolean) => actions(discussionActionEntries({ onInfo: noop, onClose: noop, showShortcuts }))
    .map((entry) => entry.shortcut)
  assert.deepEqual(shortcuts(false), [undefined, undefined])
  assert.deepEqual(shortcuts(true), [DISCUSSION_SHORTCUTS.info, DISCUSSION_SHORTCUTS.close])
})

test("Float keeps its floating-surface hooks and runs its handler synchronously", () => {
  const ran: string[] = []
  const [float] = discussionActionEntries({ onInfo: noop, onFloat: () => { ran.push("float") } }).filter((entry) => entry.id === "float")
  assert.ok(!("separator" in float))
  assert.equal(float.className, "nova-chat-menu-float")
  assert.deepEqual(float.attributes, { "data-slot": "floating-surface-trigger", "data-ui-surface": "nova:floating-chat", "data-ui-action": "open" })
  const result = float.run?.({} as never)
  assert.equal(result, undefined)
  assert.deepEqual(ran, ["float"])
})

test("a pending title update disables the item and spins its icon", () => {
  const [item] = actions(discussionActionEntries({ onInfo: noop, onUpdateTitle: noop, updateTitlePending: true })).filter((entry) => entry.id === "update-title")
  assert.equal(item.disabled, true)
  assert.match(item.icon ?? "", /animate-spin/)
  assert.deepEqual(item.attributes, { "aria-busy": true })
})

test("existing menu actions retain their metadata after reordering and grouping", async () => {
  const { readFile } = await import("node:fs/promises")
  const before = JSON.parse(await readFile(new URL("./discussion-actions.snapshot.json", import.meta.url), "utf8"))
  const combos: Record<string, Parameters<typeof discussionActionEntries>[0]> = {
    headerFull: { showShortcuts: true, onVoice: noop, voiceDisabled: false, onInfo: noop, onArtifacts: noop, onRename: noop, onUpdateTitle: noop, updateTitlePending: false, onShare: noop, onFloat: noop, onReset: noop, onStop: noop, onClose: noop },
    headerPending: { showShortcuts: true, onVoice: noop, voiceDisabled: true, onInfo: noop, onArtifacts: noop, onUpdateTitle: noop, updateTitlePending: true },
    liveRow: { showShortcuts: false, onVoice: noop, voiceDisabled: false, onInfo: noop, onArtifacts: noop, onShare: noop, onFloat: noop, onReset: noop },
    ownedRow: { showShortcuts: true, onInfo: noop, onArtifacts: noop, onFloat: noop },
    chatRow: { showShortcuts: false, onVoice: noop, voiceDisabled: true, onInfo: noop, onArtifacts: noop, onRename: noop, onUpdateTitle: noop, onShare: noop, onFloat: noop, onStop: noop, onClose: noop },
  }
  for (const [name, handlers] of Object.entries(combos)) {
    const actual = actions(discussionActionEntries(handlers))
    const expected = before[name].filter((entry: { separator?: boolean }) => !entry.separator)
    assert.deepEqual(
      JSON.parse(JSON.stringify(Object.fromEntries(actual.map((entry) => [entry.id, entry])))),
      Object.fromEntries(expected.map((entry: { id: string }) => [entry.id, entry])),
      name,
    )
  }
})

test("Anchor sits with Float, runs its handler, and carries its reason when disabled", () => {
  const ran: string[] = []
  const entries = (disabledReason: string | null) => discussionActionEntries({
    onInfo: noop, onFloat: noop, anchor: { label: "Anchor", disabledReason, run: () => { ran.push("anchor") } },
  })
  assert.deepEqual(ids(entries(null)), ["discussion-actions", "window-separator", "anchor", "float"])
  const [free] = actions(entries(null)).filter((entry) => entry.id === "anchor")
  assert.equal(free.label, "Anchor")
  assert.equal(free.icon, "ph-bold ph-push-pin")
  assert.equal(free.disabled, false)
  assert.equal(free.attributes, undefined)
  free.run?.({} as never)
  assert.deepEqual(ran, ["anchor"])
  const [full] = actions(entries("All three anchors are in use.")).filter((entry) => entry.id === "anchor")
  assert.equal(full.disabled, true)
  assert.deepEqual(full.attributes, { title: "All three anchors are in use.", "aria-description": "All three anchors are in use." })
  // Without the handler (Float, phones) there is no item.
  assert.ok(!ids(actions(discussionActionEntries({ onInfo: noop, onFloat: noop }))).includes("anchor"))
})

// An anchored pane's header menu (19 Dec: pinned discussions had no menu at all).
const paneCallbacks = (ran: string[] = []): PaneActionCallbacks => ({
  startRename: () => { ran.push("rename") },
  updateTitle: () => { ran.push("update-title") },
  updateTitlePending: false,
  share: () => { ran.push("share") },
  float: () => { ran.push("float") },
  stop: () => { ran.push("stop") },
  close: () => { ran.push("close") },
  openInCentre: { label: "Open in main chat", run: () => { ran.push("open-in-centre") } },
  unanchor: { label: "Unpin", run: () => { ran.push("unanchor") } },
})
const chat: PaneActionDiscussion = { type: "chat", status: "idle", sessionId: "s1", confidential: false, ownedBy: null }
const paneEntries = (discussion: PaneActionDiscussion | null, callbacks = paneCallbacks()) =>
  discussionActionEntries(anchoredPaneActionHandlers(discussion, callbacks))

test("an anchored pane's menu acts on its own discussion and leaves the centre's dialogs out", () => {
  const ran: string[] = []
  const entries = paneEntries(chat, paneCallbacks(ran))
  assert.deepEqual(ids(entries), [
    "discussion-actions", "window-separator", "open-in-centre", "unanchor", "float", "footer-separator", "stop", "close",
  ])
  assert.deepEqual(ids(actions(entries)), ["share", "rename", "update-title", "open-in-centre", "unanchor", "float", "stop", "close"])
  // Session Info, Artifacts, Voice, the Skill and MCP pickers and Reset timeline read the centre's state.
  for (const id of ["info", "artifacts", "voice", "attach-skill", "attach-mcp-server", "reset"]) assert.ok(!ids(actions(entries)).includes(id), id)
  for (const entry of actions(entries)) entry.run?.({} as never)
  assert.deepEqual(ran, ["share", "rename", "update-title", "open-in-centre", "unanchor", "float", "stop", "close"])
  const labels = Object.fromEntries(actions(entries).map((entry) => [entry.id, entry.label]))
  assert.equal(labels["unanchor"], "Unpin")
  assert.equal(labels["open-in-centre"], "Open in main chat")
  assert.deepEqual(actions(entries).filter((entry) => entry.danger).map((entry) => entry.id), ["close"])
})

test("the pane's menu follows the centre's rules for who may manage, share and stop", () => {
  const present = (discussion: PaneActionDiscussion | null, callbacks?: PaneActionCallbacks) => ids(actions(paneEntries(discussion, callbacks)))
  // Stopped or session-less: no Stop.
  assert.ok(!present({ ...chat, status: "stopped" }).includes("stop"))
  assert.ok(!present({ ...chat, sessionId: null }).includes("stop"))
  // Confidential: no Share; the rest stays.
  assert.deepEqual(present({ ...chat, confidential: true }), ["rename", "update-title", "open-in-centre", "unanchor", "float", "stop", "close"])
  // Live and Heartbeat discussions are not renamed, stopped or closed from a menu, but can be shared.
  assert.deepEqual(present({ ...chat, type: "live" }), ["share", "open-in-centre", "unanchor", "float"])
  // Owned by another app or closing: read-only, only the window actions.
  assert.deepEqual(present({ ...chat, ownedBy: { app: "storyboard" } }), ["open-in-centre", "unanchor", "float"])
  assert.deepEqual(present({ ...chat, status: "archiving" }), ["open-in-centre", "unanchor", "float"])
  // Not loaded yet: only the window actions, with no empty Discussion group or leading separator.
  assert.deepEqual(ids(paneEntries(null)), ["open-in-centre", "unanchor", "float"])
  // No floating chat: no Float.
  assert.ok(!present(chat, { ...paneCallbacks(), float: undefined }).includes("float"))
})

test("a pending title update in a pane disables its item", () => {
  const [item] = actions(paneEntries(chat, { ...paneCallbacks(), updateTitlePending: true })).filter((entry) => entry.id === "update-title")
  assert.equal(item.disabled, true)
})
