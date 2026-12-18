import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { ActivityStatusGroup } from "@redbamboo/chat"
import { DISCUSSION_STATE_ITEM, withDiscussionStateActivity, type DiscussionStateActivityInput } from "./discussion-state-activity.ts"
import { STATE_COLOURS, discussionState, type DiscussionStateInput } from "./discussion-state.ts"
import { currentDiscussionSummary, type DiscussionSummary, type DiscussionSummaryView } from "./discussion-summaries.ts"
import { withWaitingActivity } from "./waiting-activity.ts"
import type { DiscussionDelegationActivity, DiscussionInfo } from "./types.ts"

const BASIS = "2026-11-28T09:00:00.000Z"
const base = {
  id: "a", entityId: "a", title: "Orbit", titleSource: null, sessionId: "s", status: "idle", type: "chat",
  createdAt: BASIS, lastActivity: BASIS, messageCount: 1, lastReadAt: null, conversationRevision: 1, readConversationRevision: 1, agentId: "nova",
} satisfies DiscussionInfo
const ongoing: DiscussionInfo = { ...base, orchestrated: true, orchestration: { state: "ongoing", dueAt: null, chain: 1 } }

const summary = (text: Partial<DiscussionSummary["text"]>, source: DiscussionSummary["source"] = "fast"): DiscussionSummary => ({
  version: "v", source, updatedAt: "2026-11-28T09:01:00.000Z", sessionId: "s", basisActivity: BASIS,
  text: { status: "complete", label: "Shipped the fix", overview: "The fix is merged.", nextStep: null, userAction: null, waitingOn: null, ...text },
})
const viewOf = (s: DiscussionSummary): DiscussionSummaryView => ({ discussionId: "a", enabled: true, version: "x", stale: false, summary: s })

const delegating: DiscussionDelegationActivity = {
  ongoingCount: 1, available: true, unknownCount: 0, linkedSessionIds: ["c1"],
  sessions: [{ sessionId: "c1", title: "Fix", repositoryId: null, repository: null, status: "running", available: true }],
}
const delegationRow: ActivityStatusGroup = {
  label: "1 delegation running…", icon: "ph-bold ph-code",
  items: [{ key: "c1", title: "Delegation", label: "Fix: running", color: "x", shape: "circle", running: true, renderDetails: () => null }],
}
const titleOf = (id: string) => id === "profiling" ? "Profiling RedLeaf for CPU, RAM, disk, latency" : null

/** The row as ChatView composes it: the state over the waiting entry and the delegations. */
function row(stateInput: Omit<DiscussionStateInput, "summaryView"> & { summary?: DiscussionSummary },
  extra: Partial<DiscussionStateActivityInput> & { host?: ActivityStatusGroup | null } = {}) {
  const { summary: s, ...input } = stateInput
  const summaryView = s ? viewOf(s) : undefined
  const state = discussionState({ ...input, summaryView, titleOf })
  const group = withDiscussionStateActivity(extra.host ?? null, {
    discussion: input.discussion, state, summary: currentDiscussionSummary(input.discussion, summaryView),
    renderDetails: () => `details:${state.words}`,
    ...extra,
  })
  return { group, state }
}

/** One marker, one icon, the words: the row's design language, and the text opens the marker's details. */
function assertOneTriplet(group: ActivityStatusGroup | null, colour: string, icon: string, words: string) {
  assert.ok(group, words)
  // The mockup's row is [square] words [button]: no glyph of its own beside the words (the icon only heads the Status
  // dialog), except Done, whose one check (shape "check") stands where its square would.
  const done = icon === "ph-bold ph-check"
  assert.deepEqual(group.items.map(item => [item.key, item.shape, item.color, item.icon]),
    [[DISCUSSION_STATE_ITEM, done ? "check" : "square", colour, icon]], words)
  assert.equal(group.icon, undefined, words)
  assert.equal(group.label, words)
  assert.equal(group.openKey, DISCUSSION_STATE_ITEM, words)
  assert.doesNotMatch(group.label, /In progress · Orchestrated|^Orchestrated ·|^In progress/, words)
}

test("needs you: teal, the hand, the actionable line", () => {
  const { group, state } = row({ discussion: base, summary: summary({ status: "needs_you", label: "Sandbox launch", userAction: "Approve the Sandbox launch" }) })
  assertOneTriplet(group, STATE_COLOURS.teal, "ph-bold ph-hand-palm", "Approve the Sandbox launch")
  assert.deepEqual([group!.items[0].title, group!.items[0].label, group!.items[0].running], ["Needs you", "Needs you: Approve the Sandbox launch", false])
  assert.equal(group!.items[0].renderDetails(() => {}), `details:${state.words}`)
  // A pending question or approval is the same teal row, its words saying which; its old circle is not beside it.
  const asked = row({ discussion: base, awaitingAnswer: "permission" }, { host: withWaitingActivity(null, { kind: "permission" }) })
  assertOneTriplet(asked.group, STATE_COLOURS.teal, "ph-bold ph-hand-palm", "Approve or deny the request")
})

test("orchestrated: magenta, the heartbeat, the decision line alone", () => {
  const waiting = summary({ status: "waiting", label: "Waits on profiling", waitingOn: "discussion:profiling", nextStep: "Profiling must report the p95 latency" }, "agent")
  const { group } = row({ discussion: ongoing, agentHasHeartbeat: true, summary: waiting })
  assertOneTriplet(group, STATE_COLOURS.magenta, "ph-bold ph-heartbeat", "Waiting on Profiling RedLeaf for CPU, RAM, disk, latency")
  assert.equal(group!.items[0].running, true)
  assert.equal(group!.title, "Waiting on Profiling RedLeaf for CPU, RAM, disk, latency\nProfiling must report the p95 latency")
  assertOneTriplet(row({ discussion: ongoing, agentHasHeartbeat: true, summary: summary({ status: "in_progress", label: "Migrating staging" }, "agent") }).group,
    STATE_COLOURS.magenta, "ph-bold ph-heartbeat", "Migrating staging")
})

test("delegated: magenta, the delegation's own glyph and words, one square for all of it", () => {
  const { group } = row({ discussion: base, delegations: delegating }, { host: delegationRow })
  assertOneTriplet(group, STATE_COLOURS.magenta, "ph-bold ph-code", "1 delegation running…")
})

test("done: teal, the check, what was achieved", () => {
  assertOneTriplet(row({ discussion: base, summary: summary({}) }).group, STATE_COLOURS.teal, "ph-bold ph-check", "Done · Shipped the fix")
  assertOneTriplet(row({ discussion: { ...base, status: "stopped" }, summary: summary({}) }).group, STATE_COLOURS.teal, "ph-bold ph-check", "Done · Shipped the fix")
})

test("no row when there is nothing to say: idle, sleeping, unclear, no summary, closed", () => {
  for (const input of [
    { discussion: base },
    { discussion: { ...base, status: "stopped" } },
    { discussion: base, summary: summary({ status: "unclear", label: "Unclear" }) },
    { discussion: { ...base, status: "archived" } },
    { discussion: ongoing, agentHasHeartbeat: false },
  ] as const) {
    assert.equal(row(input as never).group, null, JSON.stringify(input.discussion.status))
  }
})

test("working: the session's own row; the state adds nothing, and the host's work passes through", () => {
  assert.equal(row({ discussion: { ...base, status: "thinking" } }).group, null)
  assert.equal(row({ discussion: { ...base, status: "thinking" } }, { host: delegationRow }).group, delegationRow)
  assert.equal(row({ discussion: base, backgroundTasks: [{ taskId: "t", kind: "shell", status: "running" }] as never }).group, null)
  // A streaming turn whose discussion still reads idle or done: "Thinking…" is the state.
  assert.equal(row({ discussion: base, summary: summary({}) }, { sessionWorking: true }).group, null)
  assert.equal(row({ discussion: ongoing, agentHasHeartbeat: true }, { sessionWorking: true, host: delegationRow }).group, delegationRow)
})

test("ChatView feeds the row through it and draws no status pill or Dialog of its own", () => {
  const chatView = ["ChatView.tsx", "DiscussionPane.tsx"]
    .map(file => readFileSync(new URL(`../panels/${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n")).join("\n")
  assert.match(chatView, /withDiscussionStateActivity\(withWaitingActivity\(delegationRowActivity, pendingQuestion\), \{/)
  assert.match(chatView, /<DiscussionStateDetails discussion=\{activeDiscussion\} state=\{activeState\} orchestration=\{activeOrchestration\}/)
  // The delegations the one square stands for are listed in its details.
  assert.match(chatView, /<DelegationsInfo activity=\{activeDelegations\} \/>\}\s*<\/DiscussionStateDetails>/)
  assert.match(chatView, /titleOf: discussionTitle,/)
  assert.match(chatView, /hostActivity=\{hostRowActivity\}/)
  assert.doesNotMatch(chatView, /DiscussionStatusChip|StatusChipButton|discussion-status-bar|withOrchestrationActivity|<Dialog\b/)
})

test("errors are red, offline is grey with the plug, and each is the whole row with its words", () => {
  const failed = row({ discussion: { ...base, lastTurnError: { reason: "Provider returned 529", at: BASIS } } })
  assertOneTriplet(failed.group, STATE_COLOURS.red, "ph-bold ph-warning-circle", "Turn failed · Provider returned 529")
  assert.deepEqual([failed.group!.items[0].title, failed.group!.items[0].running], ["Turn failed", false])
  assert.deepEqual(failed.state.action, { kind: "retry", label: "Retry the last request" })

  const offline = row({ discussion: base, offlineNode: { name: "Studio PC" } })
  assertOneTriplet(offline.group, STATE_COLOURS.grey, "ph-bold ph-plugs", "Offline · Studio PC is unreachable; messages wait in the queue")
  assert.equal(offline.state.action, null)
})

test("state rows carry no glyph beside their words; Done is one teal check, and no square", () => {
  for (const [input, words] of [
    [{ discussion: base, summary: summary({ status: "needs_you", userAction: "Approve it" }) }, "Approve it"],
    [{ discussion: base, summary: summary({ status: "in_progress", label: "Mid-task" }) }, "Paused · Mid-task"],
  ] as const) {
    const { group } = row(input)
    assert.equal(group!.label, words)
    assert.equal(group!.icon, undefined, words)
  }
  const { group } = row({ discussion: base, summary: summary({}) })
  assert.deepEqual([group!.icon, group!.items[0].shape, group!.items[0].color], [undefined, "check", STATE_COLOURS.teal])
})

test("the state's button is the row's action, and only a row with a state carries one", () => {
  const button = "BUTTON"
  const { group } = row({ discussion: base, summary: summary({ status: "in_progress", label: "Mid-task" }) }, { action: button })
  assert.equal(group!.action, button)
  assert.equal("action" in row({ discussion: base, summary: summary({ status: "in_progress", label: "Mid-task" }) }).group!, false)
  // No state row (resting): the host's own group passes through, with no button.
  assert.equal(row({ discussion: base }, { action: button }).group, null)
})
