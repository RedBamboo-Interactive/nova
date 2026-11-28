import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  STATE_COLOURS, STOPPED_BEFORE_FINISHED, discussionState, discussionStateResolver, strongestState,
  type DiscussionColour, type DiscussionStateInput,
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

const delegating: DiscussionDelegationActivity = {
  ongoingCount: 1, available: true, unknownCount: 0, linkedSessionIds: ["c1"],
  sessions: [{ sessionId: "c1", title: "Fix", repositoryId: null, repository: null, status: "running", available: true }],
}
const unknownOnly: DiscussionDelegationActivity = { ongoingCount: 0, available: true, unknownCount: 1, linkedSessionIds: ["c2"], sessions: [] }
const task = [{ taskId: "t1", kind: "shell", status: "running" }] as unknown as DiscussionStateInput["backgroundTasks"]
const finishedTask = [{ taskId: "t2", kind: "shell", status: "completed" }] as unknown as DiscussionStateInput["backgroundTasks"]
const ongoing = { orchestrated: true, orchestration: { state: "ongoing" as const, dueAt: null, chain: 1 } }
const settled = { orchestrated: true, orchestration: { state: "settled" as const, dueAt: null, chain: 1, settledReason: "complete" as const } }

type Row = [name: string, input: DiscussionStateInput, colour: DiscussionColour, moving: boolean, label: string, word: string]

const RED_STOPPED = `Needs you: ${STOPPED_BEFORE_FINISHED}`

const table: Row[] = [
  // ── red: stopped and needs the person ──
  ["a pending question or approval", { discussion: discussion(), awaitingAnswer: true }, "red", false, "Needs you: waiting for your answer", "Needs you"],
  ["a pending answer beats a working session", { discussion: discussion({ status: "thinking" }), awaitingAnswer: true }, "red", false, "Needs you: waiting for your answer", "Needs you"],
  ["a pending answer beats delegations, tasks and an ongoing orchestration",
    { discussion: discussion(ongoing), awaitingAnswer: true, delegations: delegating, backgroundTasks: task, agentHasHeartbeat: true }, "red", false, "Needs you: waiting for your answer", "Needs you"],
  ["a needs_you summary, with its action", { discussion: discussion(), summaryView: view("needs_you", "Approve the Sandbox launch") }, "red", false, "Needs you: approve the Sandbox launch", "Needs you"],
  ["a needs_you summary keeps an acronym's case", { discussion: discussion(), summaryView: view("needs_you", "SSH into the box") }, "red", false, "Needs you: SSH into the box", "Needs you"],
  ["a needs_you summary without an action uses its label", { discussion: discussion(), summaryView: view("needs_you") }, "red", false, "Needs you: sandbox launch", "Needs you"],
  ["a needs_you summary beats its own background task and an ongoing orchestration",
    { discussion: discussion(ongoing), summaryView: view("needs_you", "Approve it"), backgroundTasks: task, agentHasHeartbeat: true }, "red", false, "Needs you: approve it", "Needs you"],
  ["needs_you holds once the idle session is parked (stopped)", { discussion: discussion({ status: "stopped" }), summaryView: view("needs_you", "Approve it") }, "red", false, "Needs you: approve it", "Needs you"],
  ["in_progress with nothing driving it", { discussion: discussion(), summaryView: view("in_progress") }, "red", false, RED_STOPPED, "Needs you"],
  ["waiting with nothing driving it", { discussion: discussion(), summaryView: view("waiting") }, "red", false, RED_STOPPED, "Needs you"],
  ["in_progress, parked, with nothing driving it", { discussion: discussion({ status: "stopped" }), summaryView: view("in_progress") }, "red", false, RED_STOPPED, "Needs you"],
  ["in_progress under a settled orchestration", { discussion: discussion(settled), summaryView: view("in_progress"), agentHasHeartbeat: true }, "red", false, RED_STOPPED, "Needs you"],
  // The Heartbeat's decision is the summary: a settle for its person, or no decision at all, reads as its line.
  ["the Heartbeat settled it for its person: its action is the label",
    { discussion: discussion({ orchestrated: true, orchestration: { state: "settled", dueAt: null, chain: 2, settledReason: "needs_you" } }),
      summaryView: view("needs_you", "Approve the PR 42 merge in GitHub"), agentHasHeartbeat: true }, "red", false, "Needs you: approve the PR 42 merge in GitHub", "Needs you"],
  ["the Heartbeat gave no decision: red, with what to do",
    { discussion: discussion({ orchestrated: true, orchestration: { state: "settled", dueAt: null, chain: 2, settledReason: "no_decision" } }),
      summaryView: view("needs_you", "Tell it what to do next, or close it, in this discussion"), agentHasHeartbeat: true },
    "red", false, "Needs you: tell it what to do next, or close it, in this discussion", "Needs you"],
  ["waiting on a driven discussion, by the Heartbeat's decision: magenta, not red",
    { discussion: discussion(ongoing), summaryView: view("waiting"), agentHasHeartbeat: true }, "magenta", true, "Orchestrated · in progress", "In progress"],
  ["in_progress, Orchestrated but no Heartbeat to drive it", { discussion: discussion(ongoing), summaryView: view("in_progress"), agentHasHeartbeat: false }, "red", false, RED_STOPPED, "Needs you"],
  ["in_progress, with only unknown delegations", { discussion: discussion(), summaryView: view("in_progress"), delegations: unknownOnly }, "red", false, RED_STOPPED, "Needs you"],

  // ── gold: doing stuff, animated ──
  ["the session working", { discussion: discussion({ status: "thinking" }) }, "gold", true, "Working", "Working"],
  ["the session working beats delegations and orchestration",
    { discussion: discussion({ status: "thinking", ...ongoing }), delegations: delegating, agentHasHeartbeat: true }, "gold", true, "Working", "Working"],
  ["a working session hides its summary (the gating)", { discussion: discussion({ status: "thinking" }), summaryView: view("needs_you", "Approve it") }, "gold", true, "Working", "Working"],
  ["its own background task", { discussion: discussion(), backgroundTasks: task }, "gold", true, "Working · 1 background task running", "Working"],
  ["its own background task drives an in_progress summary", { discussion: discussion(), backgroundTasks: task, summaryView: view("in_progress") }, "gold", true, "Working · 1 background task running", "Working"],
  ["its own background task beats a delegation", { discussion: discussion(), backgroundTasks: task, delegations: delegating }, "gold", true, "Working · 1 background task running", "Working"],

  // ── magenta: progressing without the person, animated ──
  ["a running delegation", { discussion: discussion(), delegations: delegating }, "magenta", true, "Delegated work running", "In progress"],
  ["a running delegation of a parked session", { discussion: discussion({ status: "stopped" }), delegations: delegating }, "magenta", true, "Delegated work running", "In progress"],
  ["a delegation drives an in_progress summary", { discussion: discussion(), delegations: delegating, summaryView: view("in_progress") }, "magenta", true, "Delegated work running", "In progress"],
  ["a delegation beats an ongoing orchestration", { discussion: discussion(ongoing), delegations: delegating, agentHasHeartbeat: true }, "magenta", true, "Delegated work running", "In progress"],
  ["an ongoing orchestration", { discussion: discussion(ongoing), agentHasHeartbeat: true }, "magenta", true, "Orchestrated · in progress", "In progress"],
  ["an ongoing orchestration whose session is parked", { discussion: discussion({ status: "stopped", ...ongoing }), agentHasHeartbeat: true }, "magenta", true, "Orchestrated · in progress", "In progress"],
  ["an ongoing orchestration drives a waiting summary", { discussion: discussion(ongoing), summaryView: view("waiting"), agentHasHeartbeat: true }, "magenta", true, "Orchestrated · in progress", "In progress"],
  ["an older server's orchestration, no state: ongoing", { discussion: discussion({ orchestrated: true, orchestration: { dueAt: null, chain: 0 } }), agentHasHeartbeat: true }, "magenta", true, "Orchestrated · in progress", "In progress"],

  // ── teal: idle, session alive ──
  ["idle, nothing pending", { discussion: discussion() }, "teal", false, "Idle", "Idle"],
  ["idle with a complete summary", { discussion: discussion(), summaryView: view("complete") }, "teal", false, "Done · idle", "Done"],
  ["idle with an unclear summary", { discussion: discussion(), summaryView: view("unclear") }, "teal", false, "Idle", "Idle"],
  ["idle under a settled orchestration", { discussion: discussion(settled), agentHasHeartbeat: true }, "teal", false, "Idle", "Idle"],
  ["Orchestrated without a Heartbeat is not driven", { discussion: discussion(ongoing), agentHasHeartbeat: false }, "teal", false, "Idle", "Idle"],
  ["a Confidential discussion is never orchestrated", { discussion: discussion({ confidential: true, ...ongoing }), agentHasHeartbeat: true }, "teal", false, "Idle", "Idle"],
  ["a Confidential discussion's summary is never read", { discussion: discussion({ confidential: true }), summaryView: view("needs_you", "Approve it") }, "teal", false, "Idle", "Idle"],
  ["a stale summary is not read", { discussion: discussion(), summaryView: view("needs_you", "Approve it", { stale: true }) }, "teal", false, "Idle", "Idle"],
  ["a disabled summary is not read", { discussion: discussion(), summaryView: view("in_progress", null, { enabled: false }) }, "teal", false, "Idle", "Idle"],
  ["a summary of an older session is not read", { discussion: discussion({ sessionId: "s-b" }), summaryView: view("needs_you", "Approve it") }, "teal", false, "Idle", "Idle"],
  ["a summary older than the last activity is not read", { discussion: discussion({ lastActivity: "2026-11-28T09:30:00.000Z" }), summaryView: view("in_progress") }, "teal", false, "Idle", "Idle"],
  ["a finished background task is not work", { discussion: discussion(), backgroundTasks: finishedTask }, "teal", false, "Idle", "Idle"],
  ["only unknown delegations are not known to run", { discussion: discussion(), delegations: unknownOnly }, "teal", false, "Idle", "Idle"],

  // ── grey: sleeping ──
  ["stopped, nothing pending", { discussion: discussion({ status: "stopped" }) }, "grey", false, "Sleeping", "Sleeping"],
  ["stopped with a complete summary", { discussion: discussion({ status: "stopped" }), summaryView: view("complete") }, "grey", false, "Done · sleeping", "Done"],
  ["stopped under a settled orchestration", { discussion: discussion({ status: "stopped", ...settled }), agentHasHeartbeat: true }, "grey", false, "Sleeping", "Sleeping"],
  ["stopped with no summary at all", { discussion: discussion({ status: "stopped" }), summaryView: undefined }, "grey", false, "Sleeping", "Sleeping"],
  ["archived, whatever is pending", { discussion: discussion({ status: "archived", ...ongoing }), awaitingAnswer: true, delegations: delegating, agentHasHeartbeat: true }, "grey", false, "Closed", "Closed"],
  ["archiving, whatever is pending", { discussion: discussion({ status: "archiving" }), summaryView: view("needs_you", "Approve it") }, "grey", false, "Closed", "Closed"],
]

for (const [name, input, colour, moving, label, word] of table) {
  test(`discussionState: ${name} → ${colour}`, () => {
    assert.deepEqual(discussionState(input), { colour, moving, label, word })
  })
}

test("gold and magenta move, as neither is idling; red, teal and grey are still", () => {
  for (const [, input] of table) {
    const state = discussionState(input)
    assert.equal(state.moving, state.colour === "gold" || state.colour === "magenta", state.label)
  }
})

test("every colour is reachable from the table", () => {
  assert.deepEqual(new Set(table.map(row => row.at(2))), new Set(["red", "gold", "magenta", "teal", "grey"]))
})

test("priority is red > gold > magenta > teal > grey, one signal added at a time", () => {
  // Start grey and add each signal in turn: the colour only ever rises.
  const steps: [DiscussionStateInput, DiscussionColour][] = [
    [{ discussion: discussion({ status: "stopped" }) }, "grey"],
    [{ discussion: discussion() }, "teal"],
    [{ discussion: discussion(ongoing), agentHasHeartbeat: true }, "magenta"],
    [{ discussion: discussion(ongoing), agentHasHeartbeat: true, delegations: delegating }, "magenta"],
    [{ discussion: discussion(ongoing), agentHasHeartbeat: true, delegations: delegating, backgroundTasks: task }, "gold"],
    [{ discussion: discussion({ status: "thinking", ...ongoing }), agentHasHeartbeat: true, delegations: delegating, backgroundTasks: task }, "gold"],
    [{ discussion: discussion({ status: "thinking", ...ongoing }), agentHasHeartbeat: true, delegations: delegating, backgroundTasks: task, awaitingAnswer: true }, "red"],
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
  assert.equal(strongestState([...states, discussionState({ discussion: discussion(), awaitingAnswer: true })])?.colour, "red")
  assert.equal(strongestState(states.slice(0, 2))?.colour, "teal")
  assert.equal(strongestState([]), null)
})

test("the resolver reads each source by discussion id", () => {
  const stateOf = discussionStateResolver({
    delegationActivity: { b: delegating }, backgroundTasks: { c: task }, awaitingAnswer: { d: true },
    summaryViews: { e: { ...view("needs_you", "Approve it"), discussionId: "e" } }, heartbeatAgents: new Set(["nova"]),
  })
  assert.equal(stateOf(discussion({ id: "a" })).colour, "teal")
  assert.equal(stateOf(discussion({ id: "b" })).colour, "magenta")
  assert.equal(stateOf(discussion({ id: "c" })).colour, "gold")
  assert.equal(stateOf(discussion({ id: "d" })).colour, "red")
  assert.equal(stateOf(discussion({ id: "e" })).label, "Needs you: approve it")
  assert.equal(stateOf(discussion({ id: "f", ...ongoing })).colour, "magenta")
  assert.equal(stateOf(discussion({ id: "g", agentId: "ada", ...ongoing })).colour, "teal")
})

test("the colours: the design system's activity tokens, the same the square always used; nothing ad hoc", () => {
  assert.deepEqual(STATE_COLOURS, {
    red: "var(--color-accent-red)",
    gold: "var(--color-accent-gold)",
    magenta: "var(--color-accent-magenta, rgb(236 72 153))",
    teal: "var(--color-accent-teal)",
    grey: "var(--color-text-disabled)",
  })
  const source = readFileSync(new URL("./discussion-state.ts", import.meta.url), "utf8")
  assert.doesNotMatch(source, /amber|orange|domain-presence|#[0-9a-fA-F]{3,8}/)
})

test("the LIVE report's discussion links take the same state, with no Orchestrated mark of their own", () => {
  const report = readFileSync(new URL("../components/live-report/live-report.tsx", import.meta.url), "utf8")
  assert.match(report, /const state = \(stateOf \?\? \(d => discussionState\(\{ discussion: d \}\)\)\)\(discussion\)/)
  assert.match(report, /style=\{\{ background: STATE_COLOURS\[state\.colour\] \}\}/)
  assert.doesNotMatch(report, /ph-heartbeat|aria-label="Orchestrated"|working \? "bg-accent-gold"/)
  const chatView = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8")
  assert.match(chatView, /stateOf: discussionStateResolver\(\{/)
})
