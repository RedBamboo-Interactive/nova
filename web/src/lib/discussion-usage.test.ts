import test from "node:test"
import assert from "node:assert/strict"
import { toDiscussionUsage, type DiscussionCost } from "./discussion-usage.ts"

const payload: DiscussionCost = {
  currentSession: {
    sessionId: "parent-session", costUsd: 3.25, costEstimated: false,
    provider: "anthropic-direct", qualityTier: "deep", model: "claude-opus-5-5",
  },
  delegatedSessions: [
    { sessionId: "code/1", title: "Fix the build", costUsd: 0.75, costEstimated: true,
      provider: "codex-default", qualityTier: "deep", model: "gpt-6.2-sol" },
    { sessionId: "code-2", title: null, costUsd: null, costEstimated: false, provider: null, qualityTier: null, model: null },
    { sessionId: null, title: null, costUsd: null, costEstimated: false, provider: null, qualityTier: null, model: null },
  ],
  delegatedCostUsd: 0.75, totalCostUsd: 4, costEstimated: true, unavailableCount: 2,
}

test("maps the current session and each delegation, linking delegations to Code", () => {
  assert.deepEqual(toDiscussionUsage(payload), {
    sessions: [
      { sessionId: "parent-session", role: "current", provider: "anthropic-direct", qualityTier: "deep",
        model: "claude-opus-5-5", costUsd: 3.25, costEstimated: false },
      { sessionId: "code/1", title: "Fix the build", href: "/apps/codered/sessions/code%2F1", role: "delegated",
        provider: "codex-default", qualityTier: "deep", model: "gpt-6.2-sol", costUsd: 0.75, costEstimated: true },
      { sessionId: "code-2", title: null, href: "/apps/codered/sessions/code-2", role: "delegated",
        provider: null, qualityTier: null, model: null, costUsd: null, costEstimated: false },
      // Unreadable: still listed, so the tab counts it as unavailable once.
      { sessionId: null, title: null, href: null, role: "delegated",
        provider: null, qualityTier: null, model: null, costUsd: null, costEstimated: false },
    ],
    unavailableCount: 0,
  })
})

test("the server's unavailable count is never added on top of the listed sessions", () => {
  assert.equal(toDiscussionUsage(payload).unavailableCount, 0)
  assert.equal(toDiscussionUsage(payload).sessions.filter(session => session.costUsd == null).length, payload.unavailableCount)
})

test("a server without the provider fields, or without a current session, still maps", () => {
  const usage = toDiscussionUsage({
    currentSession: null,
    delegatedSessions: [{ sessionId: "w", title: "Worker", costUsd: 1, costEstimated: false }],
    delegatedCostUsd: 1, totalCostUsd: 1, costEstimated: false, unavailableCount: 0,
  })
  assert.deepEqual(usage.sessions, [{ sessionId: "w", title: "Worker", href: "/apps/codered/sessions/w", role: "delegated",
    provider: null, qualityTier: null, model: null, costUsd: 1, costEstimated: false }])
})
