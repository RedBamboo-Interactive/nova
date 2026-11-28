import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { ActivityStatusGroup } from "@redbamboo/chat"
import { DISCUSSION_STATE_ITEM, discussionStateWords, withDiscussionStateActivity, type DiscussionStateActivityInput } from "./discussion-state-activity.ts"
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
const settled: DiscussionInfo = { ...base, orchestrated: true, orchestration: { state: "settled", dueAt: null, chain: 1, settledReason: "needs_you" } }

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
  label: "1 delegation running…", icon: "ph-bold ph-git-branch",
  items: [{ key: "s1", title: "Delegation", label: "worker: running", color: "x", shape: "circle", running: true, renderDetails: () => null }],
}

/** The row as ChatView composes it: the state first, then the waiting entry, then the delegations. */
function row(stateInput: Omit<DiscussionStateInput, "summaryView"> & { summary?: DiscussionSummary }, extra: Partial<DiscussionStateActivityInput> & { host?: ActivityStatusGroup | null } = {}) {
  const { summary: s, ...input } = stateInput
  const summaryView = s ? viewOf(s) : undefined
  const state = discussionState({ ...input, summaryView })
  const current = currentDiscussionSummary(input.discussion, summaryView)
  const seen: unknown[] = []
  const group = withDiscussionStateActivity(extra.host ?? null, {
    discussion: input.discussion, state, agentHasHeartbeat: input.agentHasHeartbeat ?? false, summary: current,
    renderDetails: (_close, words) => { seen.push(words); return `details:${words.text}` },
    ...extra,
  })
  return { group, state, seen }
}

const stateItem = (group: ActivityStatusGroup | null) => group?.items.find(item => item.key === DISCUSSION_STATE_ITEM)

test("each colour: the state is the first host item, a square in the list row's colour and motion, titled Status", () => {
  const cases: [string, Parameters<typeof row>[0], string, boolean, string][] = [
    ["red", { discussion: base, summary: summary({ status: "needs_you", label: "Sandbox launch", userAction: "Approve the Sandbox launch" }) },
      STATE_COLOURS.red, false, "Needs you: approve the Sandbox launch"],
    ["magenta", { discussion: ongoing, agentHasHeartbeat: true }, STATE_COLOURS.magenta, true, "In progress · Orchestrated"],
    ["teal", { discussion: base }, STATE_COLOURS.teal, false, "Idle"],
    ["teal done", { discussion: base, summary: summary({}) }, STATE_COLOURS.teal, false, "Done · Shipped the fix"],
    ["grey", { discussion: { ...base, status: "stopped" } }, STATE_COLOURS.grey, false, "Sleeping"],
    ["grey done", { discussion: { ...base, status: "stopped" }, summary: summary({}) }, STATE_COLOURS.grey, false, "Done · Shipped the fix"],
  ]
  for (const [name, input, colour, running, text] of cases) {
    const { group, state } = row(input)
    assert.equal(group?.items[0].key, DISCUSSION_STATE_ITEM, name)
    assert.deepEqual(group?.items.map(item => [item.title, item.color, item.shape, item.running]), [["Status", colour, "square", running]], name)
    assert.equal(group?.items[0].running, state.moving, name)
    // Nothing else has words: the state's are the row's text, and the text opens its details.
    assert.equal(group?.label, text, name)
    assert.equal(group?.openKey, DISCUSSION_STATE_ITEM, name)
  }
  assert.equal(row({ discussion: base }).group?.items[0].label, "Idle")
  assert.equal(row({ discussion: base, summary: summary({}) }).group?.items[0].label, "Done · idle")
  assert.equal(row({ discussion: { ...base, status: "stopped" } }).group?.icon, undefined)
})

test("gold: while the session works the row's own status is the state, so the square is left out", () => {
  const working = row({ discussion: { ...base, status: "thinking" } })
  assert.equal(working.state.colour, "gold")
  assert.equal(working.group, null)
  const tasks = row({ discussion: base, backgroundTasks: [{ taskId: "t", kind: "shell", status: "running" }] as never })
  assert.equal(tasks.state.colour, "gold")
  assert.equal(tasks.group, null)
  // A streaming turn whose discussion still reads idle says the same: "Thinking…" is the state.
  assert.equal(row({ discussion: base }, { sessionWorking: true }).group, null)
  // Other host work is passed through untouched.
  assert.equal(row({ discussion: { ...base, status: "thinking" } }, { host: delegationRow }).group, delegationRow)
  // An Orchestrated discussion keeps its square while it works: it says more than "Thinking…".
  const orchestratedWorking = row({ discussion: { ...ongoing, status: "thinking" }, agentHasHeartbeat: true })
  assert.deepEqual(orchestratedWorking.group?.items.map(item => [item.label, item.color, item.running]),
    [["Working · Orchestrated", STATE_COLOURS.gold, true]])
})

test("orchestration folds into the state item: its label, text and details carry it, and no separate circle", () => {
  const waiting = summary({ status: "waiting", label: "Waits on the launch", waitingOn: "discussion:launch", nextStep: "Launch plan must deliver the budget figures" }, "agent")
  const { group, seen } = row({ discussion: ongoing, agentHasHeartbeat: true, summary: waiting }, { titleOf: id => id === "launch" ? "Launch plan" : null })
  assert.equal(group?.label, "In progress · Orchestrated · waiting on Launch plan")
  assert.equal(group?.title, "In progress · Orchestrated · waiting on Launch plan\nLaunch plan must deliver the budget figures")
  // No glyph beside the words: the square carries the state.
  assert.equal(group?.icon, undefined)
  assert.deepEqual(group?.items.map(item => [item.key, item.label, item.color, item.shape, item.running]),
    [[DISCUSSION_STATE_ITEM, "In progress · Orchestrated · waiting on Launch plan", STATE_COLOURS.magenta, "square", true]])
  assert.equal(group?.items.some(item => item.key === "orchestration" || item.shape === "circle"), false)
  assert.equal(group?.items[0].renderDetails(() => {}), "details:In progress · Orchestrated · waiting on Launch plan")
  assert.deepEqual(seen, [{ label: "In progress · Orchestrated · waiting on Launch plan", text: "In progress · Orchestrated · waiting on Launch plan",
    detail: "Launch plan must deliver the budget figures", orchestration: "ongoing" }])

  // Unknown or delegated targets are named as before.
  assert.equal(row({ discussion: ongoing, agentHasHeartbeat: true, summary: waiting }).group?.label, "In progress · Orchestrated · waiting on another discussion")
  assert.equal(row({ discussion: ongoing, agentHasHeartbeat: true, summary: { ...waiting, text: { ...waiting.text, waitingOn: "external" } } }).group?.label,
    "In progress · Orchestrated · waiting on delegated work")
  // A continue decision: the decision's line follows.
  assert.equal(row({ discussion: ongoing, agentHasHeartbeat: true, summary: summary({ status: "in_progress", label: "Migrating staging" }, "agent") }).group?.label,
    "In progress · Orchestrated · Migrating staging")
  // Settled for its person: red leads, and says what to do.
  const paused = row({ discussion: settled, agentHasHeartbeat: true, summary: summary({ status: "needs_you", label: "Launch approval", userAction: "Approve the launch" }, "agent") })
  assert.equal(paused.group?.label, "Needs you: approve the launch · Orchestrated · paused until you write")
  assert.equal(paused.group?.items[0].color, STATE_COLOURS.red)
  assert.equal(paused.group?.items[0].running, false)
  // Not effectively Orchestrated (no Heartbeat, Confidential): nothing folded in.
  assert.equal(row({ discussion: ongoing, agentHasHeartbeat: false }).group?.label, "Idle")
  assert.equal(row({ discussion: { ...ongoing, confidential: true }, agentHasHeartbeat: true }).group?.label, "Idle")
})

test("delegations and the questions item coexist: their words keep priority, their shapes follow the square", () => {
  const delegated = row({ discussion: base, delegations: delegating }, { host: delegationRow })
  assert.equal(delegated.group?.label, "1 delegation running…")
  assert.equal(delegated.group?.icon, "ph-bold ph-git-branch")
  assert.equal(delegated.group?.openKey, undefined)
  assert.equal(delegated.group?.title, "1 delegation running…\nIn progress")
  assert.deepEqual(delegated.group?.items.map(item => [item.key, item.shape]), [[DISCUSSION_STATE_ITEM, "square"], ["s1", "circle"]])
  assert.equal(stateItem(delegated.group)?.color, STATE_COLOURS.magenta)
  assert.equal(stateItem(delegated.group)?.label, "Delegated work running")

  const host = withWaitingActivity(delegationRow, { kind: "permission" })
  const asked = row({ discussion: base, delegations: delegating, awaitingAnswer: true }, { host })
  assert.equal(asked.group?.label, "Waiting for your approval...")
  assert.deepEqual(asked.group?.items.map(item => item.key), [DISCUSSION_STATE_ITEM, "pending-question", "s1"])
  assert.equal(stateItem(asked.group)?.color, STATE_COLOURS.red)
  assert.equal(stateItem(asked.group)?.label, "Needs you: waiting for your answer")
})

test("a closed discussion adds nothing: the archived bar says so", () => {
  assert.equal(row({ discussion: { ...base, status: "archived" } }).group, null)
  assert.equal(row({ discussion: { ...base, status: "archived" } }, { host: delegationRow }).group, delegationRow)
  assert.equal(withDiscussionStateActivity(delegationRow, { discussion: null, state: null, agentHasHeartbeat: false, renderDetails: () => null }), delegationRow)
})

test("the words come from discussionState alone, never a new state", () => {
  const state = discussionState({ discussion: base })
  assert.deepEqual(discussionStateWords(state, base, false), { label: "Idle", text: "Idle", detail: null, orchestration: null })
})

test("ChatView feeds the row through it, state first, and draws no separate status pill", () => {
  const chatView = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8")
  assert.match(chatView, /withDiscussionStateActivity\(withWaitingActivity\(delegationRowActivity, pendingQuestion\), \{/)
  assert.match(chatView, /<DiscussionStateDetails discussion=\{activeDiscussion\} state=\{activeState\} words=\{words\} summary=\{activeSummary\}/)
  assert.match(chatView, /hostActivity=\{hostRowActivity\}/)
  assert.doesNotMatch(chatView, /DiscussionStatusChip|StatusChipButton|discussion-status-bar|withOrchestrationActivity|<Dialog\b/)
})
