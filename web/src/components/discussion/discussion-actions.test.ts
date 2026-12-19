import assert from "node:assert/strict"
import test from "node:test"
import { DISCUSSION_SHORTCUTS, discussionActionEntries, discussionCapabilities, discussionMenuHandlers, type DiscussionMenuCallbacks, type MenuDiscussion } from "./discussion-actions.ts"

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

// One menu for the centre and every anchored pane (19 Dec: pinned discussions had no menu, then a partial one).
const ran: string[] = []
const callbacks = (overrides: Partial<DiscussionMenuCallbacks> = {}): DiscussionMenuCallbacks => ({
  info: () => { ran.push("info") },
  artifacts: () => { ran.push("artifacts") },
  voice: () => { ran.push("voice") },
  attach: (kind) => { ran.push(`attach-${kind}`) },
  rename: () => { ran.push("rename") },
  updateTitle: () => { ran.push("update-title") },
  updateTitlePending: false,
  share: () => { ran.push("share") },
  float: () => { ran.push("float") },
  reset: () => { ran.push("reset") },
  stop: () => { ran.push("stop") },
  close: () => { ran.push("close") },
  ...overrides,
})
const pane = { openInCentre: { label: "Open in main chat", run: () => { ran.push("open-in-centre") } }, unanchor: { label: "Unpin", run: () => { ran.push("unanchor") } } }
const chat: MenuDiscussion = { type: "chat", status: "idle", sessionId: "s1", confidential: false, ownedBy: null }
const voiceUp = { ready: true, busy: false }
const menu = (discussion: MenuDiscussion | null, overrides: Partial<DiscussionMenuCallbacks> = {}, voice = voiceUp) =>
  discussionActionEntries(discussionMenuHandlers(discussion, discussion && discussionCapabilities(discussion, voice), callbacks(overrides)))
const strip = (entries: Entries) => JSON.parse(JSON.stringify(entries)) as unknown

test("an anchored pane's menu is the centre's menu plus Open in main chat and Unpin", () => {
  const centre = menu(chat)
  const pinned = menu(chat, pane)
  assert.deepEqual(ids(actions(centre)), ["info", "artifacts", "share", "rename", "update-title", "voice", "attach-skill", "attach-mcp-server", "float", "stop", "close"])
  assert.deepEqual(ids(actions(pinned)), ["info", "artifacts", "share", "rename", "update-title", "voice", "attach-skill", "attach-mcp-server", "open-in-centre", "unanchor", "float", "stop", "close"])
  // Nothing else differs: same groups, labels, icons and order.
  const withoutPaneItems = pinned.filter((entry) => entry.id !== "open-in-centre" && entry.id !== "unanchor")
  assert.deepEqual(strip(withoutPaneItems), strip(centre))
  ran.length = 0
  for (const entry of actions(pinned)) entry.run?.({} as never)
  assert.deepEqual(ran, ["info", "artifacts", "share", "rename", "update-title", "voice", "attach-skill", "attach-mcp", "open-in-centre", "unanchor", "float", "stop", "close"])
  const labels = Object.fromEntries(actions(pinned).map((entry) => [entry.id, entry.label]))
  assert.equal(labels["unanchor"], "Unpin")
  assert.equal(labels["open-in-centre"], "Open in main chat")
})

test("the menu's rules: who may manage, share, attach, stop, reset and start Voice", () => {
  const present = (discussion: MenuDiscussion, voice = voiceUp) => ids(actions(menu(discussion, {}, voice)))
  assert.ok(!present({ ...chat, status: "stopped" }).includes("stop"))
  assert.ok(!present({ ...chat, sessionId: null }).includes("stop"))
  assert.ok(!present({ ...chat, confidential: true }).includes("share"))
  // LIVE: Reset timeline, Skills, Voice and Share; no Rename, Stop or Close.
  assert.deepEqual(present({ ...chat, type: "live" }), ["info", "artifacts", "share", "voice", "attach-skill", "attach-mcp-server", "float", "reset"])
  // Heartbeat: no Skills.
  assert.ok(!present({ ...chat, type: "heartbeat" }).includes("attach-skill"))
  // Another app's: read-only, no Voice.
  assert.deepEqual(present({ ...chat, ownedBy: { app: "storyboard" } }), ["info", "artifacts", "float"])
  // Voice is listed but disabled while another call is open, or for a closed or stopped discussion.
  const voiceItem = (discussion: MenuDiscussion, voice = voiceUp) => actions(menu(discussion, {}, voice)).find((entry) => entry.id === "voice")
  assert.equal(voiceItem(chat)?.disabled, false)
  assert.equal(voiceItem(chat, { ready: true, busy: true })?.disabled, true)
  assert.equal(voiceItem(chat, { ready: false, busy: false })?.disabled, true)
  assert.equal(voiceItem({ ...chat, status: "stopped" })?.disabled, true)
  // No floating chat: no Float.
  assert.ok(!present(chat).includes("open-in-centre"))
  assert.ok(!ids(actions(menu(chat, { float: undefined }))).includes("float"))
})

test("a pane whose discussion has not loaded offers only its window actions, with no empty group", () => {
  assert.deepEqual(ids(discussionActionEntries(discussionMenuHandlers(null, null, callbacks(pane)))), ["open-in-centre", "unanchor", "float"])
})

test("capabilities match the rules the centre always had", () => {
  const can = discussionCapabilities(chat, voiceUp)
  assert.deepEqual(can, { closed: false, owned: false, canManage: true, canShare: true, canAttach: true, offersVoice: true, voiceAvailable: true, canStop: true, isLive: false })
  const archived = discussionCapabilities({ ...chat, status: "archiving" }, voiceUp)
  assert.equal(archived.closed, true)
  assert.equal(archived.canManage || archived.canShare || archived.canAttach || archived.voiceAvailable || archived.canStop, false)
})

test("a pending title update disables the item in either header", () => {
  const [item] = actions(menu(chat, { ...pane, updateTitlePending: true })).filter((entry) => entry.id === "update-title")
  assert.equal(item.disabled, true)
})
