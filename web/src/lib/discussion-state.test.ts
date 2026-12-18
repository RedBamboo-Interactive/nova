import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  STATE_COLOURS, STATE_PRESENTATION, discussionState, discussionStateResolver, strongestState,
  type DiscussionColour, type DiscussionStateInput, type DiscussionStateKind,
} from "./discussion-state.ts"
import type { DiscussionSummary, DiscussionSummaryView, SummaryStatus } from "./discussion-summaries.ts"
import type { DiscussionDelegationActivity, DiscussionInfo } from "./types.ts"

const BASIS = "2026-11-28T09:00:00.000Z"

function discussion(overrides: Partial<DiscussionInfo> = {}): DiscussionInfo {
  return {
    id: "a", entityId: "a-entity", title: "Orbit", titleSource: "manual", sessionId: "s-a", status: "idle", type: "chat",
    createdAt: BASIS, lastActivity: BASIS, messageCount: 4, lastReadAt: BASIS, conversationRevision: 1,
    readConversationRevision: 1, agentId: "nova",
    ...overrides,
  }
}

function view(status: SummaryStatus, userAction: string | null = null, extra: Partial<DiscussionSummaryView> = {}): DiscussionSummaryView {
  const summary: DiscussionSummary = {
    version: "v1",
    text: { status, label: "Sandbox launch", overview: "Ready to launch.", nextStep: null, userAction, waitingOn: null },
    source: "fast", updatedAt: "2026-11-28T09:01:00.000Z", sessionId: "s-a", basisActivity: BASIS,
  }
  return { discussionId: "a", enabled: true, version: "x", stale: false, summary, ...extra }
}

/** The same view as the Heartbeat's decision: authored by the Agent, so its action already says where. */
const agent = (v: DiscussionSummaryView): DiscussionSummaryView => ({ ...v, summary: { ...v.summary!, source: "agent" } })

const delegating: DiscussionDelegationActivity = {
  ongoingCount: 1, available: true, unknownCount: 0, linkedSessionIds: ["c1"],
  sessions: [{ sessionId: "c1", title: "Fix", repositoryId: null, repository: null, status: "running", available: true }],
}
const failedDelegation: DiscussionDelegationActivity = {
  ongoingCount: 1, available: true, unknownCount: 0, linkedSessionIds: ["c3"],
  sessions: [{ sessionId: "c3", title: "Fix", repositoryId: null, repository: null, status: "failed", available: true, errorCode: "deployment_target_failed" }],
}
const unknownOnly: DiscussionDelegationActivity = { ongoingCount: 0, available: true, unknownCount: 1, linkedSessionIds: ["c2"], sessions: [] }
const task = [{ taskId: "t1", kind: "shell", status: "running" }] as unknown as DiscussionStateInput["backgroundTasks"]
const finishedTask = [{ taskId: "t2", kind: "shell", status: "completed" }] as unknown as DiscussionStateInput["backgroundTasks"]
const ongoing = { orchestrated: true, orchestration: { state: "ongoing" as const, dueAt: null, chain: 1 } }
const settled = { orchestrated: true, orchestration: { state: "settled" as const, dueAt: null, chain: 1, settledReason: "complete" as const } }

type Row = [name: string, input: DiscussionStateInput, colour: DiscussionColour, kind: DiscussionStateKind, words: string]

const table: Row[] = [
  // ── teal: the person's turn ──
  ["a pending question or approval", { discussion: discussion(), awaitingAnswer: true }, "teal", "needs_you", "Waiting for your response"],
  ["a pending answer beats a working session", { discussion: discussion({ status: "thinking" }), awaitingAnswer: true }, "teal", "needs_you", "Waiting for your response"],
  ["a pending answer beats delegations, tasks and an ongoing orchestration",
    { discussion: discussion(ongoing), awaitingAnswer: true, delegations: delegating, backgroundTasks: task, agentHasHeartbeat: true }, "teal", "needs_you", "Waiting for your response"],
  ["a needs_you summary, with its action", { discussion: discussion(), summaryView: view("needs_you", "Approve the Sandbox launch") }, "teal", "needs_you", "Approve the Sandbox launch"],
  ["a needs_you summary keeps an acronym's case", { discussion: discussion(), summaryView: view("needs_you", "SSH into the box") }, "teal", "needs_you", "SSH into the box"],
  ["a needs_you summary without an action uses its label", { discussion: discussion(), summaryView: view("needs_you") }, "teal", "needs_you", "Sandbox launch"],
  ["a needs_you summary beats its own background task and an ongoing orchestration",
    { discussion: discussion(ongoing), summaryView: view("needs_you", "Approve it"), backgroundTasks: task, agentHasHeartbeat: true }, "teal", "needs_you", "Approve it"],
  ["needs_you holds once the idle session is parked (stopped)", { discussion: discussion({ status: "stopped" }), summaryView: view("needs_you", "Approve it") }, "teal", "needs_you", "Approve it"],
  ["in_progress with nothing driving it", { discussion: discussion(), summaryView: view("in_progress") }, "teal", "needs_you", "Paused · Sandbox launch"],
  ["waiting with nothing driving it", { discussion: discussion(), summaryView: view("waiting") }, "teal", "needs_you", "Waiting · Sandbox launch"],
  ["in_progress, parked, with nothing driving it", { discussion: discussion({ status: "stopped" }), summaryView: view("in_progress") }, "teal", "needs_you", "Paused · Sandbox launch"],
  ["in_progress under a settled orchestration", { discussion: discussion(settled), summaryView: view("in_progress"), agentHasHeartbeat: true }, "teal", "needs_you", "Paused · Sandbox launch"],
  // The Heartbeat's decision is the summary: a settle for its person, or no decision at all, reads as its line.
  ["the Heartbeat settled it for its person: its action is the label",
    { discussion: discussion({ orchestrated: true, orchestration: { state: "settled", dueAt: null, chain: 2, settledReason: "needs_you" } }),
      summaryView: agent(view("needs_you", "Approve the PR 42 merge in GitHub")), agentHasHeartbeat: true }, "teal", "needs_you", "Approve the PR 42 merge in GitHub"],
  ["the Heartbeat gave no decision: teal, with what to do",
    { discussion: discussion({ orchestrated: true, orchestration: { state: "settled", dueAt: null, chain: 2, settledReason: "no_decision" } }),
      summaryView: agent(view("needs_you", "Tell it what to do next, or close it")), agentHasHeartbeat: true },
    "teal", "needs_you", "Tell it what to do next, or close it"],
  ["waiting on a driven discussion, by the Heartbeat's decision: magenta, not teal",
    { discussion: discussion(ongoing), summaryView: view("waiting"), agentHasHeartbeat: true }, "magenta", "orchestrated", "Waiting on delegated work"],
  ["in_progress, Orchestrated but no Heartbeat to drive it", { discussion: discussion(ongoing), summaryView: view("in_progress"), agentHasHeartbeat: false }, "teal", "needs_you", "Paused · Sandbox launch"],
  ["waiting on a discussion nothing resolved for the reader", { discussion: discussion(), summaryView: view("waiting", null, { summary: { ...view("waiting").summary!, text: { ...view("waiting").summary!.text, waitingOn: "discussion:other" } } }) }, "magenta", "waiting_on", "Waiting on another discussion"],
  ["the last turn ended in an error", { discussion: discussion({ lastTurnError: { reason: "Provider returned 529", at: BASIS } }) }, "red", "turn_failed", "Turn failed · Provider returned 529"],
  ["a failed delegated session", { discussion: discussion(), delegations: failedDelegation }, "red", "delegation_failed", "Delegated work failed · Fix: deployment target failed"],
  ["its node is offline", { discussion: discussion(), offlineNode: { name: "Studio PC" } }, "grey", "offline", "Offline · Studio PC is unreachable; messages wait in the queue"],
  ["in_progress, with only unknown delegations", { discussion: discussion(), summaryView: view("in_progress"), delegations: unknownOnly }, "teal", "needs_you", "Paused · Sandbox launch"],

  // ── gold: doing stuff, animated ──
  ["the session working", { discussion: discussion({ status: "thinking" }) }, "gold", "working", "Working"],
  ["the session working beats delegations and orchestration",
    { discussion: discussion({ status: "thinking", ...ongoing }), delegations: delegating, agentHasHeartbeat: true }, "gold", "working", "Working"],
  ["a working session hides its summary (the gating)", { discussion: discussion({ status: "thinking" }), summaryView: view("needs_you", "Approve it") }, "gold", "working", "Working"],
  ["its own background task", { discussion: discussion(), backgroundTasks: task }, "gold", "working", "Working · 1 background task running"],
  ["its own background task drives an in_progress summary", { discussion: discussion(), backgroundTasks: task, summaryView: view("in_progress") }, "gold", "working", "Working · 1 background task running"],
  ["its own background task beats a delegation", { discussion: discussion(), backgroundTasks: task, delegations: delegating }, "gold", "working", "Working · 1 background task running"],

  // ── magenta: progressing without the person, animated ──
  ["a running delegation", { discussion: discussion(), delegations: delegating }, "magenta", "delegated", "1 delegation running…"],
  ["a running delegation of a parked session", { discussion: discussion({ status: "stopped" }), delegations: delegating }, "magenta", "delegated", "1 delegation running…"],
  ["a delegation drives an in_progress summary", { discussion: discussion(), delegations: delegating, summaryView: view("in_progress") }, "magenta", "delegated", "1 delegation running…"],
  ["a delegation beats an ongoing orchestration", { discussion: discussion(ongoing), delegations: delegating, agentHasHeartbeat: true }, "magenta", "delegated", "1 delegation running…"],
  ["an ongoing orchestration", { discussion: discussion(ongoing), agentHasHeartbeat: true }, "magenta", "orchestrated", "The Heartbeat keeps it moving"],
  ["an ongoing orchestration whose session is parked", { discussion: discussion({ status: "stopped", ...ongoing }), agentHasHeartbeat: true }, "magenta", "orchestrated", "The Heartbeat keeps it moving"],
  ["an ongoing orchestration drives a waiting summary", { discussion: discussion(ongoing), summaryView: view("waiting"), agentHasHeartbeat: true }, "magenta", "orchestrated", "Waiting on delegated work"],
  ["an older server's orchestration, no state: ongoing", { discussion: discussion({ orchestrated: true, orchestration: { dueAt: null, chain: 0 } }), agentHasHeartbeat: true }, "magenta", "orchestrated", "The Heartbeat keeps it moving"],

  // ── resting (grey) and done (a teal check) ──
  ["idle, nothing pending", { discussion: discussion() }, "grey", "idle", "Idle"],
  ["idle with a complete summary", { discussion: discussion(), summaryView: view("complete") }, "teal", "done", "Done · Sandbox launch"],
  ["idle with an unclear summary", { discussion: discussion(), summaryView: view("unclear") }, "grey", "idle", "Idle"],
  ["idle under a settled orchestration", { discussion: discussion(settled), agentHasHeartbeat: true }, "grey", "idle", "Idle"],
  ["Orchestrated without a Heartbeat is not driven", { discussion: discussion(ongoing), agentHasHeartbeat: false }, "grey", "idle", "Idle"],
  ["a Confidential discussion is never orchestrated", { discussion: discussion({ confidential: true, ...ongoing }), agentHasHeartbeat: true }, "grey", "idle", "Idle"],
  ["a Confidential discussion's summary is never read", { discussion: discussion({ confidential: true }), summaryView: view("needs_you", "Approve it") }, "grey", "idle", "Idle"],
  ["a stale summary is not read", { discussion: discussion(), summaryView: view("needs_you", "Approve it", { stale: true }) }, "grey", "idle", "Idle"],
  ["a disabled summary is not read", { discussion: discussion(), summaryView: view("in_progress", null, { enabled: false }) }, "grey", "idle", "Idle"],
  ["a summary of an older session is not read", { discussion: discussion({ sessionId: "s-b" }), summaryView: view("needs_you", "Approve it") }, "grey", "idle", "Idle"],
  ["a summary older than the last activity is not read", { discussion: discussion({ lastActivity: "2026-11-28T09:30:00.000Z" }), summaryView: view("in_progress") }, "grey", "idle", "Idle"],
  ["a finished background task is not work", { discussion: discussion(), backgroundTasks: finishedTask }, "grey", "idle", "Idle"],
  ["only unknown delegations are not known to run", { discussion: discussion(), delegations: unknownOnly }, "grey", "idle", "Idle"],

  // ── grey: sleeping ──
  ["stopped, nothing pending", { discussion: discussion({ status: "stopped" }) }, "grey", "sleeping", "Sleeping"],
  ["stopped with a complete summary", { discussion: discussion({ status: "stopped" }), summaryView: view("complete") }, "teal", "done", "Done · Sandbox launch"],
  ["stopped under a settled orchestration", { discussion: discussion({ status: "stopped", ...settled }), agentHasHeartbeat: true }, "grey", "sleeping", "Sleeping"],
  ["stopped with no summary at all", { discussion: discussion({ status: "stopped" }), summaryView: undefined }, "grey", "sleeping", "Sleeping"],
  ["archived, whatever is pending", { discussion: discussion({ status: "archived", ...ongoing }), awaitingAnswer: true, delegations: delegating, agentHasHeartbeat: true }, "grey", "closed", "Closed"],
  ["archiving, whatever is pending", { discussion: discussion({ status: "archiving" }), summaryView: view("needs_you", "Approve it") }, "grey", "closed", "Closed"],
]

for (const [name, input, colour, kind, words] of table) {
  test(`discussionState: ${name} → ${colour}`, () => {
    const { heading, icon } = STATE_PRESENTATION[kind]
    const { action: _action, priority: _priority, ...state } = discussionState(input)
    assert.deepEqual(state, {
      kind, colour, moving: colour === "gold" || colour === "magenta", mark: kind === "done" ? "check" : "square", icon, words,
      label: words === heading || words.startsWith(`${heading} · `) ? words : `${heading}: ${words}`,
    })
  })
}

test("the presentation table covers every state, with the product's own glyphs, and a row only where there is something to say", () => {
  assert.deepEqual(STATE_PRESENTATION, {
    needs_you: { heading: "Needs you", icon: "ph-bold ph-hand-palm", row: true },
    turn_failed: { heading: "Turn failed", icon: "ph-bold ph-warning-circle", row: true },
    delegation_failed: { heading: "Delegated work failed", icon: "ph-bold ph-warning-circle", row: true },
    offline: { heading: "Offline", icon: "ph-bold ph-plugs", row: true },
    working: { heading: "Working", icon: null, row: false },
    orchestrated: { heading: "Orchestrated", icon: "ph-bold ph-heartbeat", row: true },
    delegated: { heading: "Delegated work", icon: "ph-bold ph-code", row: true },
    waiting_on: { heading: "Waiting", icon: "ph-bold ph-hourglass-medium", row: true },
    done: { heading: "Done", icon: "ph-bold ph-check", row: true },
    idle: { heading: "Idle", icon: null, row: false },
    sleeping: { heading: "Sleeping", icon: null, row: false },
    closed: { heading: "Closed", icon: null, row: false },
  })
  // Every kind is reached by the table above, and every kind with a row has an icon.
  assert.deepEqual(new Set(table.map(row => row[3])), new Set(Object.keys(STATE_PRESENTATION)))
  for (const entry of Object.values(STATE_PRESENTATION)) if (entry.row) assert.ok(entry.icon)
})

test("no taxonomy prefix: the words are the useful line", () => {
  for (const [, input] of table) {
    const { words } = discussionState(input)
    assert.doesNotMatch(words, /^(In progress|Orchestrated|Needs you)\b|In progress · Orchestrated|·\s*Orchestrated/, words)
  }
})

test("the words: a pending approval, a resolved wait, and an orchestration that names what it waits on", () => {
  assert.equal(discussionState({ discussion: discussion(), awaitingAnswer: "permission" }).words, "Approve or deny the request")
  assert.equal(discussionState({ discussion: discussion(), awaitingAnswer: "question" }).words, "Answer the question")
  const via = view("needs_you", "Approve the Sandbox launch", { via: { discussionId: "b", title: "Orbit B", label: "x", userAction: "Approve the Sandbox launch", updatedAt: BASIS } })
  assert.equal(discussionState({ discussion: discussion(), summaryView: via }).words, "Approve the Sandbox launch")
  const waiting = agent(view("waiting"))
  waiting.summary = { ...waiting.summary!, text: { ...waiting.summary!.text, waitingOn: "discussion:profiling" } }
  const titleOf = (id: string) => id === "profiling" ? "Profiling RedLeaf for CPU, RAM, disk, latency" : null
  const orchestrated = discussionState({ discussion: discussion(ongoing), summaryView: waiting, agentHasHeartbeat: true, titleOf })
  assert.deepEqual([orchestrated.kind, orchestrated.icon, orchestrated.words, orchestrated.label],
    ["orchestrated", "ph-bold ph-heartbeat", "Waiting on Profiling RedLeaf for CPU, RAM, disk, latency", "Orchestrated: Waiting on Profiling RedLeaf for CPU, RAM, disk, latency"])
  assert.equal(discussionState({ discussion: discussion(ongoing), summaryView: waiting, agentHasHeartbeat: true }).words, "Waiting on another discussion")
  const continued = agent(view("in_progress"))
  continued.summary = { ...continued.summary!, text: { ...continued.summary!.text, label: "Migrating staging" } }
  assert.equal(discussionState({ discussion: discussion(ongoing), summaryView: continued, agentHasHeartbeat: true }).words, "Migrating staging")
  // The resolver passes the list's titles through.
  assert.equal(discussionStateResolver({ summaryViews: { a: waiting }, heartbeatAgents: new Set(["nova"]), titleOf })(discussion(ongoing)).words,
    "Waiting on Profiling RedLeaf for CPU, RAM, disk, latency")
})

test("gold and magenta move, as neither is idling; teal and grey are still", () => {
  for (const [, input] of table) {
    const state = discussionState(input)
    assert.equal(state.moving, state.colour === "gold" || state.colour === "magenta", state.label)
  }
})

test("every colour is reachable from the table", () => {
  assert.deepEqual(new Set(table.map(row => row.at(2))), new Set(["red", "teal", "gold", "magenta", "grey"]))
})

test("priority is teal > gold > magenta > done > grey, one signal added at a time", () => {
  // Start grey and add each signal in turn: the colour only ever rises.
  const steps: [DiscussionStateInput, DiscussionColour][] = [
    [{ discussion: discussion({ status: "stopped" }) }, "grey"],
    [{ discussion: discussion(), summaryView: view("complete") }, "teal"],
    [{ discussion: discussion(ongoing), agentHasHeartbeat: true }, "magenta"],
    [{ discussion: discussion(ongoing), agentHasHeartbeat: true, delegations: delegating }, "magenta"],
    [{ discussion: discussion(ongoing), agentHasHeartbeat: true, delegations: delegating, backgroundTasks: task }, "gold"],
    [{ discussion: discussion({ status: "thinking", ...ongoing }), agentHasHeartbeat: true, delegations: delegating, backgroundTasks: task }, "gold"],
    [{ discussion: discussion({ status: "thinking", ...ongoing }), agentHasHeartbeat: true, delegations: delegating, backgroundTasks: task, awaitingAnswer: true }, "teal"],
  ]
  for (const [input, colour] of steps) assert.equal(discussionState(input).colour, colour)
})

test("a collapsed group takes its strongest state", () => {
  const states = [
    discussionState({ discussion: discussion({ status: "stopped" }) }),
    discussionState({ discussion: discussion() }),
    discussionState({ discussion: discussion({ status: "thinking" }) }),
    discussionState({ discussion: discussion(), delegations: delegating }),
  ]
  assert.equal(strongestState(states)?.colour, "gold")
  assert.equal(strongestState([...states, discussionState({ discussion: discussion(), awaitingAnswer: true })])?.colour, "teal")
  assert.equal(strongestState(states.slice(0, 2))?.colour, "grey")
  // Done is teal but ranks below anything that moves and below a real turn.
  const done = discussionState({ discussion: discussion(), summaryView: view("complete") })
  assert.equal(strongestState([done, states[3]])?.colour, "magenta")
  assert.equal(strongestState([done, discussionState({ discussion: discussion(), awaitingAnswer: true })])?.kind, "needs_you")
  assert.equal(strongestState([done, states[0]])?.kind, "done")
  assert.equal(strongestState([]), null)
})

test("the resolver reads each source by discussion id", () => {
  const stateOf = discussionStateResolver({
    delegationActivity: { b: delegating }, backgroundTasks: { c: task }, awaitingAnswer: { d: true },
    summaryViews: { e: { ...view("needs_you", "Approve it"), discussionId: "e" } }, heartbeatAgents: new Set(["nova"]),
  })
  assert.equal(stateOf(discussion({ id: "a" })).colour, "grey")
  assert.equal(stateOf(discussion({ id: "b" })).colour, "magenta")
  assert.equal(stateOf(discussion({ id: "c" })).colour, "gold")
  assert.equal(stateOf(discussion({ id: "d" })).colour, "teal")
  assert.equal(stateOf(discussion({ id: "e" })).label, "Needs you: Approve it")
  assert.equal(stateOf(discussion({ id: "f", ...ongoing })).colour, "magenta")
  assert.equal(stateOf(discussion({ id: "g", agentId: "ada", ...ongoing })).colour, "grey")
})

test("the colours: the design system's activity tokens, the same the square always used; nothing ad hoc", () => {
  assert.deepEqual(STATE_COLOURS, {
    red: "var(--color-accent-red)",
    teal: "var(--color-accent-teal)",
    gold: "var(--color-accent-gold)",
    magenta: "var(--color-accent-magenta, rgb(236 72 153))",
    grey: "var(--color-text-disabled)",
  })
  const source = readFileSync(new URL("./discussion-state.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.doesNotMatch(source, /amber|orange|domain-presence|#[0-9a-fA-F]{3,8}/)
})

test("the LIVE report's discussion links take the same state, with no Orchestrated mark of their own", () => {
  const report = readFileSync(new URL("../components/live-report/live-report.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.match(report, /const state = \(stateOf \?\? \(d => discussionState\(\{ discussion: d \}\)\)\)\(discussion\)/)
  assert.match(report, /style=\{\{ background: STATE_COLOURS\[state\.colour\] \}\}/)
  assert.doesNotMatch(report, /ph-heartbeat|aria-label="Orchestrated"|working \? "bg-accent-gold"/)
  const chatView = ["ChatView.tsx", "DiscussionPane.tsx"]
    .map(file => readFileSync(new URL(`../panels/${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n")).join("\n")
  assert.match(chatView, /stateOf: discussionStateResolver\(\{/)
})


// ── the one prepared button, and the honest states ──

const SEND = { kind: "send" as const, label: "Run the Gladstone-to-forest traversal", message: "Run the Gladstone-to-forest traversal now and report the result." }
const WRAP = { kind: "wrap_up" as const, label: "Record the outcome and close", message: "Record the outcome to project memory and list anything left open." }

function withText(v: DiscussionSummaryView, text: Partial<DiscussionSummary["text"]>): DiscussionSummaryView {
  return { ...v, summary: { ...v.summary!, text: { ...v.summary!.text, ...text } } }
}

test("a pending question or approval: teal, its words, and a button to the prompt", () => {
  const question = discussionState({ discussion: discussion(), awaitingAnswer: "question" })
  assert.deepEqual([question.colour, question.words, question.action], ["teal", "Answer the question", { kind: "answer", label: "Go to the question" }])
  const permission = discussionState({ discussion: discussion(), awaitingAnswer: "permission" })
  assert.deepEqual([permission.colour, permission.words, permission.action?.kind], ["teal", "Approve or deny the request", "answer"])
})

test("needs_you: teal with its userAction and no button; resolved through another discussion, the button opens it", () => {
  const own = discussionState({ discussion: discussion(), summaryView: view("needs_you", "Approve the Sandbox launch") })
  assert.deepEqual([own.colour, own.words, own.action], ["teal", "Approve the Sandbox launch", null])
  const via = view("needs_you", "Create the pairing command", { via: { discussionId: "b", title: "Installs Leaf Node", label: "x", userAction: "Create the pairing command", updatedAt: BASIS } })
  const resolved = discussionState({ discussion: discussion(), summaryView: via })
  assert.deepEqual([resolved.colour, resolved.words, resolved.action], ["teal", "Create the pairing command", { kind: "open_discussion", discussionId: "b", label: "Open Installs Leaf Node" }])
})

test("waiting on a discussion the server did not resolve: magenta, its title, no button", () => {
  const waiting = withText(view("waiting"), { waitingOn: "discussion:3de83804" })
  const state = discussionState({ discussion: discussion(), summaryView: waiting, titleOf: id => id === "3de83804" ? "Initiative: Nova automations" : null })
  assert.deepEqual([state.kind, state.colour, state.moving, state.words, state.label, state.action],
    ["waiting_on", "magenta", true, "Waiting on Initiative: Nova automations", "Waiting: Waiting on Initiative: Nova automations", null])
  assert.equal(discussionState({ discussion: discussion(), summaryView: waiting }).words, "Waiting on another discussion")
})

test("waiting on an outside condition, or stalled mid-task: teal with the prepared button; without one, words only", () => {
  const stalled = withText(view("in_progress"), { label: "Paused mid-task", action: SEND })
  const a = discussionState({ discussion: discussion(), summaryView: stalled })
  assert.deepEqual([a.colour, a.words, a.action], ["teal", "Paused · Paused mid-task", SEND])
  const external = withText(view("waiting"), { label: "Kebab Chefs to end", waitingOn: "external", action: SEND })
  const b = discussionState({ discussion: discussion(), summaryView: external })
  assert.deepEqual([b.colour, b.words, b.action], ["teal", "Waiting · Kebab Chefs to end", SEND])
  // An older record, or a broken action: words from its label, no button, never the old vague sentence.
  for (const action of [undefined, null, { kind: "send", label: " ", message: "x" }, { kind: "launch", label: "Go", message: "x" }] as const) {
    const c = discussionState({ discussion: discussion(), summaryView: withText(view("in_progress"), { action: action as never }) })
    assert.deepEqual([c.colour, c.words, c.action], ["teal", "Paused · Sandbox launch", null])
    assert.doesNotMatch(c.words, /Stopped before it finished|tell it to continue/)
  }
})

test("complete: Done, the teal check, with the wrap-up button", () => {
  const done = discussionState({ discussion: discussion(), summaryView: withText(view("complete"), { label: "Forest raider animation accepted", action: WRAP }) })
  assert.deepEqual([done.kind, done.colour, done.mark, done.moving, done.icon, done.words, done.action],
    ["done", "teal", "check", false, "ph-bold ph-check", "Done · Forest raider animation accepted", WRAP])
  assert.equal(discussionState({ discussion: discussion(), summaryView: view("complete") }).action, null)
})

test("resting: grey, no row; every other state is a square", () => {
  const idle = discussionState({ discussion: discussion() })
  assert.deepEqual([idle.colour, idle.mark, idle.action, STATE_PRESENTATION.idle.row], ["grey", "square", null, false])
})

test("a driven discussion keeps its own colour over a stalled summary: no button while it works", () => {
  const stalled = withText(view("in_progress"), { action: SEND })
  for (const input of [{ delegations: delegating }, { backgroundTasks: task }] as const)
    assert.equal(discussionState({ discussion: discussion(), summaryView: stalled, ...input }).action, null)
})


// ── genuine errors (red, its only use), offline, and what outranks what ──

test("an error is red with a retry button naming the request; a delegated failure opens the failed session", () => {
  const turn = discussionState({ discussion: discussion({ lastTurnError: { reason: "Provider returned 529", kind: "other", at: BASIS } }) })
  assert.deepEqual([turn.kind, turn.colour, turn.moving, turn.mark, turn.action, turn.label],
    ["turn_failed", "red", false, "square", { kind: "retry", label: "Retry the last request" }, "Turn failed · Provider returned 529"])
  const delegated = discussionState({ discussion: discussion(), delegations: failedDelegation })
  assert.deepEqual(delegated.action, { kind: "open_session", sessionId: "c3", label: "Open the failed session" })
})

test("an error describes the discussion only until a new turn or message", () => {
  const error = { reason: "Provider returned 529", at: BASIS }
  const running = discussionState({ discussion: discussion({ status: "thinking", lastTurnError: error }) })
  assert.equal(running.colour, "gold")
  // A message sent after the failed turn ended is a new attempt.
  const written = discussionState({ discussion: discussion({ lastActivity: "2026-11-28T09:05:00.000Z", lastTurnError: error }) })
  assert.equal(written.colour, "grey")
  assert.equal(discussionState({ discussion: discussion({ lastTurnError: null }) }).colour, "grey")
  assert.equal(discussionState({ discussion: discussion({ lastTurnError: { reason: "x", at: "not a date" } }) }).colour, "grey")
})

test("red is used by errors alone: nothing else is ever red", () => {
  for (const [, input] of table) {
    const state = discussionState(input)
    assert.equal(state.colour === "red", state.kind === "turn_failed" || state.kind === "delegation_failed", state.label)
  }
})

test("red outranks everything except an open question; an offline node outranks the rest but not red or a question", () => {
  const error = { reason: "Provider returned 529", at: BASIS }
  const loaded = { delegations: delegating, backgroundTasks: task, agentHasHeartbeat: true, summaryView: view("needs_you", "Approve it") }
  assert.equal(discussionState({ discussion: discussion({ lastTurnError: error, ...ongoing }), ...loaded }).kind, "turn_failed")
  assert.equal(discussionState({ discussion: discussion({ lastTurnError: error }), awaitingAnswer: "question" }).words, "Answer the question")
  assert.equal(discussionState({ discussion: discussion(), delegations: failedDelegation, awaitingAnswer: "permission" }).kind, "needs_you")
  assert.equal(discussionState({ discussion: discussion({ lastTurnError: error }), offlineNode: { name: "N" } }).kind, "turn_failed")
  assert.equal(discussionState({ discussion: discussion(), delegations: failedDelegation, offlineNode: { name: "N" } }).kind, "delegation_failed")
  assert.equal(discussionState({ discussion: discussion(), offlineNode: { name: "N" }, awaitingAnswer: true }).kind, "needs_you")
  for (const extra of [
    { discussion: discussion({ status: "thinking" }) }, { discussion: discussion(), delegations: delegating },
    { discussion: discussion(ongoing), agentHasHeartbeat: true }, { discussion: discussion(), summaryView: view("complete") },
    { discussion: discussion(), summaryView: view("in_progress") },
  ] satisfies DiscussionStateInput[])
    assert.deepEqual(discussionState({ ...extra, offlineNode: { name: "N" } }).kind, "offline", JSON.stringify(Object.keys(extra)))
  const offline = discussionState({ discussion: discussion(), offlineNode: { name: "Studio PC" }, summaryView: view("complete") })
  assert.deepEqual([offline.colour, offline.moving, offline.action, offline.icon], ["grey", false, null, "ph-bold ph-plugs"])
})

test("a collapsed group's strongest state: question, red, offline, your turn, gold, magenta, done, grey", () => {
  const question = discussionState({ discussion: discussion(), awaitingAnswer: "question" })
  const red = discussionState({ discussion: discussion({ lastTurnError: { reason: "x", at: BASIS } }) })
  const offline = discussionState({ discussion: discussion(), offlineNode: { name: "N" } })
  const teal = discussionState({ discussion: discussion(), summaryView: view("needs_you", "Approve it") })
  const gold = discussionState({ discussion: discussion({ status: "thinking" }) })
  const magenta = discussionState({ discussion: discussion(), delegations: delegating })
  const done = discussionState({ discussion: discussion(), summaryView: view("complete") })
  const grey = discussionState({ discussion: discussion({ status: "stopped" }) })
  const order = [question, red, offline, teal, gold, magenta, done, grey]
  for (let i = 0; i < order.length - 1; i++) {
    assert.ok(order[i].priority > order[i + 1].priority, `${order[i].kind} > ${order[i + 1].kind}`)
    assert.equal(strongestState([...order].reverse().slice(0, order.length - i))?.kind, order[i].kind)
  }
  assert.equal(strongestState([grey, red, gold])?.colour, "red")
  assert.equal(strongestState([red, question])?.words, "Answer the question")
})

test("closed is grey and says Closed, whatever else is wrong with it", () => {
  for (const status of ["archived", "archiving"] as const) {
    const closed = discussionState({ discussion: discussion({ status, lastTurnError: { reason: "x", at: BASIS } }), delegations: failedDelegation, offlineNode: { name: "N" }, awaitingAnswer: true })
    assert.deepEqual([closed.kind, closed.colour, closed.words, closed.label, closed.action, closed.moving], ["closed", "grey", "Closed", "Closed", null, false])
  }
  assert.deepEqual(STATE_PRESENTATION.closed, { heading: "Closed", icon: null, row: false })
})

test("the resolver hands each discussion its own offline node, by session", () => {
  const stateOf = discussionStateResolver({ offlineSessionNodes: new Map([["s-a", { name: "Studio PC" }]]) })
  assert.equal(stateOf(discussion({ id: "a" })).kind, "offline")
  assert.equal(stateOf(discussion({ id: "b", sessionId: "s-b" })).kind, "idle")
  assert.equal(stateOf(discussion({ id: "c", sessionId: null })).kind, "idle")
})
