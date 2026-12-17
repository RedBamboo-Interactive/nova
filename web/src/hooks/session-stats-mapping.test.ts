import { test } from "node:test"
import assert from "node:assert/strict"
import { mapSessionStats } from "./session-stats-mapping.ts"

const promptCache = {
  session: { inputTokens: 1000, cachedInputTokens: 900 },
  partial: false,
  latestRequest: { inputTokens: 200, cachedInputTokens: 190 },
  lastRequestAt: "2026-12-17T10:00:00Z",
  ttlSeconds: 3600,
  invalidatedBy: "compacted",
}

test("carries compactionCount and the whole promptCache through unchanged", () => {
  const stats = mapSessionStats({ compactionCount: 3, promptCache }, "s1")
  assert.equal(stats.compactionCount, 3)
  assert.deepEqual(stats.promptCache, promptCache)
})

test("keeps unknown values null rather than dropping or inventing them", () => {
  const stats = mapSessionStats({ compactionCount: null, promptCache: { lastRequestAt: null, ttlSeconds: null, invalidatedBy: null } }, "s1")
  assert.equal(stats.compactionCount, null)
  assert.deepEqual(stats.promptCache, { lastRequestAt: null, ttlSeconds: null, invalidatedBy: null })
  assert.equal(mapSessionStats({}, "s1").compactionCount, undefined)
})

test("still maps the existing fields", () => {
  const stats = mapSessionStats(
    { model: "m", contextTokens: 10, contextWindow: 100, provider: "claude-code", accessLevel: "ask" },
    "s1",
    { id: "d1", title: "Title", provider: "anthropic-direct" },
  )
  assert.deepEqual(
    [stats.name, stats.sessionId, stats.discussionId, stats.model, stats.contextTokens, stats.contextWindow, stats.provider, stats.accessLevel],
    ["Title", "s1", "d1", "m", 10, 100, "anthropic-direct", "ask"],
  )
})
