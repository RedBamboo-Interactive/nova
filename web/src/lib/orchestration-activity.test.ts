import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import type { ActivityStatusGroup } from "@redbamboo/chat"
import { ORCHESTRATION_ACTIVITY_LABELS, withOrchestrationActivity } from "./orchestration-activity.ts"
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

test("nothing when it isn't effectively Orchestrated", () => {
  assert.equal(withOrchestrationActivity(delegations, base, true), delegations)
  assert.equal(withOrchestrationActivity(null, ongoing, false), null)
  assert.equal(withOrchestrationActivity(null, { ...ongoing, confidential: true }, true), null)
  assert.equal(withOrchestrationActivity(null, { ...ongoing, type: "live" }, true), null)
  assert.equal(withOrchestrationActivity(null, null, true), null)
})

test("ChatView feeds the row through it, after the waiting entry", () => {
  const chatView = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8")
  assert.match(chatView, /withOrchestrationActivity\(withWaitingActivity\(delegationRowActivity, pendingQuestion\), activeDiscussion, agentHasHeartbeat\)/)
  assert.match(chatView, /hostActivity=\{hostRowActivity\}/)
})
