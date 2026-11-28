import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { renderToStaticMarkup } from "react-dom/server"
import type { ActivityStatusGroup } from "@redbamboo/chat"
import { ORCHESTRATION_ACTIVITY_LABELS, orchestrationActivityWords, withOrchestrationActivity } from "./orchestration-activity.ts"
import type { DiscussionSummary } from "./discussion-summaries.ts"
import { withWaitingActivity } from "./waiting-activity.ts"
import type { DiscussionInfo } from "./types.ts"

const base = {
  id: "a", entityId: "a", title: "Orbit", titleSource: null, sessionId: "s", status: "idle", type: "chat",
  createdAt: "", lastActivity: "", messageCount: 1, lastReadAt: null, conversationRevision: 1, readConversationRevision: 1, agentId: "nova",
} satisfies DiscussionInfo
const ongoing: DiscussionInfo = { ...base, orchestrated: true, orchestration: { state: "ongoing", dueAt: null, chain: 1 } }
const settled: DiscussionInfo = { ...base, orchestrated: true, orchestration: { state: "settled", dueAt: null, chain: 1, settledReason: "complete" } }
const delegations: ActivityStatusGroup = {
  label: "1 delegation running…", icon: "ph-bold ph-git-branch",
  items: [{ key: "s1", title: "Delegation", label: "worker: running", color: "x", running: true, renderDetails: () => null }],
}

test("the words, in each state", () => {
  assert.deepEqual(ORCHESTRATION_ACTIVITY_LABELS, { ongoing: "Orchestrated · in progress", settled: "Orchestrated · paused until you write" })
})

test("alone, Orchestrated is the row's one quiet magenta line, still, with the heartbeat icon", () => {
  for (const [discussion, label] of [[ongoing, "Orchestrated · in progress"], [settled, "Orchestrated · paused until you write"]] as const) {
    const group = withOrchestrationActivity(null, discussion, true)
    assert.equal(group?.label, label)
    assert.equal(group?.icon, "ph-bold ph-heartbeat")
    assert.deepEqual(group?.items.map(item => [item.key, item.label, item.color, item.shape, item.running]),
      [["orchestration", label, "var(--color-accent-magenta, rgb(236 72 153))", "circle", false]])
  }
})

test("after other host work: its words after theirs, its shape after theirs", () => {
  const group = withOrchestrationActivity(delegations, ongoing, true)
  assert.equal(group?.label, "1 delegation running… · Orchestrated · in progress")
  assert.equal(group?.icon, "ph-bold ph-git-branch")
  assert.deepEqual(group?.items.map(item => item.key), ["s1", "orchestration"])
  const waiting = withOrchestrationActivity(withWaitingActivity(delegations, { kind: "permission" }), settled, true)
  assert.equal(waiting?.label, "Waiting for your approval... · Orchestrated · paused until you write")
  assert.deepEqual(waiting?.items.map(item => item.key), ["pending-question", "s1", "orchestration"])
})

const decided = (text: Partial<DiscussionSummary["text"]>): DiscussionSummary => ({
  version: "v", source: "agent", updatedAt: "", sessionId: "s", basisActivity: "",
  text: { status: "waiting", label: "Waits on the launch", overview: "Paused until the launch plan lands.", nextStep: null, userAction: null, waitingOn: null, ...text },
})

test("waiting on another discussion, the row names it, still magenta, and its tooltip says what is awaited", () => {
  const waiting = decided({ waitingOn: "discussion:launch", nextStep: "Launch plan must deliver the budget figures, needed to size the order" })
  const group = withOrchestrationActivity(null, ongoing, true, waiting, id => id === "launch" ? "Launch plan" : null)
  assert.equal(group?.label, "Orchestrated · waiting on Launch plan")
  assert.equal(group?.title, "Orchestrated · waiting on Launch plan: Launch plan must deliver the budget figures, needed to size the order")
  assert.deepEqual(group?.items.map(item => [item.label, item.color, item.running]),
    [["Orchestrated · waiting on Launch plan", "var(--color-accent-magenta, rgb(236 72 153))", false]])
  assert.equal(withOrchestrationActivity(null, ongoing, true, waiting)?.label, "Orchestrated · waiting on another discussion")
  assert.equal(withOrchestrationActivity(null, ongoing, true, decided({ waitingOn: "external", nextStep: "The worker must push the fix" }))?.label,
    "Orchestrated · waiting on delegated work")
})

test("the Orchestrated marker opens the current decision and check time", () => {
  const dueAt = "2026-11-28T17:05:00.000Z"
  const discussion = { ...ongoing, orchestration: { ...ongoing.orchestration!, dueAt } }
  const summary = decided({ waitingOn: "discussion:launch", nextStep: "Launch plan needs budget figures" })
  const waiting = withOrchestrationActivity(null, discussion, true, summary, () => "Launch plan")
  const html = renderToStaticMarkup(waiting?.items[0].renderDetails(() => {}))
  assert.match(html, /waiting on Launch plan/i)
  assert.match(html, /Paused until the launch plan lands/)
  assert.match(html, /Launch plan needs budget figures/)
  assert.match(html, /Next Heartbeat check/)
  assert.match(html, /<time dateTime="2026-11-28T17:05:00.000Z">/i)

  const paused = withOrchestrationActivity(null, settled, true, decided({ status: "needs_you", userAction: "Approve the launch" }))
  const pausedHtml = renderToStaticMarkup(paused?.items[0].renderDetails(() => {}))
  assert.match(pausedHtml, /Settled until you write/)
  assert.match(pausedHtml, /Approve the launch/)
  assert.doesNotMatch(pausedHtml, /Next Heartbeat check/)
})

test("any other decision keeps the row's words: in progress while ongoing, paused once settled", () => {
  assert.equal(withOrchestrationActivity(null, ongoing, true, decided({ status: "in_progress", nextStep: "Run the migration on staging" }))?.label,
    "Orchestrated · in progress")
  assert.equal(withOrchestrationActivity(null, settled, true, decided({ waitingOn: "discussion:launch" }))?.label,
    "Orchestrated · paused until you write")
  assert.equal(orchestrationActivityWords("ongoing", null).label, "Orchestrated · in progress")
})

test("nothing when it isn't effectively Orchestrated", () => {
  assert.equal(withOrchestrationActivity(delegations, base, true), delegations)
  assert.equal(withOrchestrationActivity(null, ongoing, false), null)
  assert.equal(withOrchestrationActivity(null, { ...ongoing, confidential: true }, true), null)
  assert.equal(withOrchestrationActivity(null, { ...ongoing, type: "live" }, true), null)
  assert.equal(withOrchestrationActivity(null, null, true), null)
})

test("ChatView feeds the row through it, after the waiting entry", () => {
  const chatView = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8")
  assert.match(chatView, /withOrchestrationActivity\(withWaitingActivity\(delegationRowActivity, pendingQuestion\), activeDiscussion, agentHasHeartbeat, activeSummary, discussionTitle\)/)
  assert.match(chatView, /hostActivity=\{hostRowActivity\}/)
})
