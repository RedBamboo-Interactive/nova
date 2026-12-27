import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { applySavedWithoutSession, applySendRefusedAsStopped, applyStartedSession, savesMessagesDuringUpdate, composerPlaceholder, stopReasonOf, applySessionStatus, applySettledSessionStatus, cacheAnnouncementMark, discussionStatusForSession, isCacheAnnouncement, preservesRecentStreamingLatch, sendNeedsExplicitResume, shouldRequestSessionTitleSync } from "./discussion-runtime.ts"
import type { DiscussionInfo } from "./types.ts"

function discussion(status: DiscussionInfo["status"] = "idle", type: DiscussionInfo["type"] = "chat"): DiscussionInfo {
  return {
    id: "discussion-a",
    entityId: "entity-a",
    title: "A",
    sessionId: "session-a",
    titleSource: null,
    status,
    type,
    createdAt: "2026-08-07T00:00:00.000Z",
    lastActivity: "2026-08-07T00:00:00.000Z",
    messageCount: 1,
    lastReadAt: null,
    conversationRevision: 0,
    readConversationRevision: 0,
    agentId: "agent-a",
  }
}

test("a first message saved for after an update leaves the discussion idle, not thinking", () => {
  const waiting = { ...discussion("thinking"), sessionId: null }
  const other = { ...waiting, id: "discussion-b" }
  const [saved, untouched] = applySavedWithoutSession([waiting, other], "discussion-a")
  assert.equal(saved?.status, "idle")
  assert.equal(untouched?.status, "thinking")
  // Its session started before the answer came back: the session says what runs.
  assert.equal(applySavedWithoutSession([discussion("thinking")], "discussion-a")[0]?.status, "thinking")
})

test("the session a waiting message starts is attached once, and never replaces a known one", () => {
  const list = [{ ...discussion(), sessionId: null }]
  assert.equal(applyStartedSession(list, "discussion-a", "session-new")[0]?.sessionId, "session-new")
  const known = [discussion()]
  assert.equal(applyStartedSession(known, "discussion-a", "session-new"), known)
  assert.equal(applyStartedSession(known, "unknown", "session-new"), known)
})

test("the update notice promises saving only where the server saves", () => {
  const first = { ...discussion(), sessionId: null }
  assert.equal(savesMessagesDuringUpdate(discussion()), true)
  assert.equal(savesMessagesDuringUpdate(first), true)
  assert.equal(savesMessagesDuringUpdate(null), false)
  assert.equal(savesMessagesDuringUpdate({ ...first, type: "live" }), false)
  assert.equal(savesMessagesDuringUpdate({ ...first, type: "heartbeat" }), false)
  assert.equal(savesMessagesDuringUpdate({ ...first, status: "archived" }), false)
  assert.equal(savesMessagesDuringUpdate({ ...first, ownedBy: { app: "RedForm" } }), false)
})

test("the discussion hook settles a queued answer without a session and follows the queue event by discussion", () => {
  const source = readFileSync(new URL("../hooks/use-discussions.ts", import.meta.url), "utf8")
  assert.match(source, /res\.disposition === "queued" && !admissionRead\.sessionId && !res\.sessionId\s*&& runtimeReadIsCurrent\(discussionId, admissionRead\)\) \{\s*delete lastSendAtRef\.current\[discussionId\]\s*clearStreamingLatch\(discussionId\)\s*setDiscussions\(prev => applySavedWithoutSession\(prev, discussionId\)\)/)
  assert.match(source, /discussion\.id === update\.discussionId\)\?\.id\s*if \(!discId\) return/)
  assert.match(source, /change === "input-queue"\)\s*environment\.window\.dispatchEvent\(new CustomEvent\("nova:input-queue-updated"/)
  const pane = readFileSync(new URL("../panels/DiscussionPane.tsx", import.meta.url), "utf8")
  assert.match(pane, /hasServerSession=\{savesMessagesDuringUpdate\(activeDiscussion\)\}/)
})

test("an active compute session makes the discussion indicator active", () => {
  const [updated] = applySessionStatus([discussion("idle")], "discussion-a", "Active")
  assert.equal(updated?.status, "thinking")
})

test("an idle compute session clears the active discussion indicator", () => {

  const [updated] = applySessionStatus([discussion("thinking")], "discussion-a", "Idle")
  assert.equal(updated?.status, "idle")
})

test("an inactive ordinary discussion still requests server-authoritative title refinement", () => {
  assert.equal(shouldRequestSessionTitleSync(discussion("idle", "chat"), "Refined"), true)
})

test("standing discussion titles never request session refinement", () => {
  assert.equal(shouldRequestSessionTitleSync(discussion("idle", "live"), "Drift"), false)
  assert.equal(shouldRequestSessionTitleSync(discussion("idle", "heartbeat"), "Drift"), false)
  assert.equal(shouldRequestSessionTitleSync(discussion("idle", "chat"), "  "), false)
})

test("a title already requested, or already shown from the session, is not requested again", () => {
  const chat = discussion("idle", "chat")
  const requested = { sessionId: "session-a", title: "Refined" }
  assert.equal(shouldRequestSessionTitleSync(chat, "Refined", requested), false)
  assert.equal(shouldRequestSessionTitleSync(chat, "  Refined ", requested), false)
  // A different title, or the same title for another session, asks again.
  assert.equal(shouldRequestSessionTitleSync(chat, "Refined again", requested), true)
  assert.equal(shouldRequestSessionTitleSync({ ...chat, sessionId: "session-b" }, "Refined", requested), true)

  // Shown already from the session or the first message: nothing to apply.
  assert.equal(shouldRequestSessionTitleSync({ ...chat, title: "Refined", titleSource: "session" }, "Refined"), false)
  assert.equal(shouldRequestSessionTitleSync({ ...chat, title: "Refined", titleSource: "fallback" }, "Refined"), false)
  assert.equal(shouldRequestSessionTitleSync({ ...chat, title: "Older", titleSource: "session" }, "Refined"), true)
  // An unclassified legacy title still asks once: the server decides whether it may change.
  assert.equal(shouldRequestSessionTitleSync({ ...chat, title: "Refined", titleSource: null }, "Refined"), true)
})

test("a settled session event clears the active indicator without a refresh", () => {
  const settledAt = "2026-08-07T00:01:00.000Z"
  const [updated] = applySettledSessionStatus(
    [discussion("thinking")],
    "discussion-a",
    "Idle",
    settledAt,
  )
  assert.equal(updated?.status, "idle")
  assert.equal(updated?.lastActivity, settledAt)
  assert.equal(updated?.lastReadAt, null)
})

test("a stopped session settles without marking the discussion read", () => {
  const original = discussion("thinking")
  const [updated] = applySettledSessionStatus(
    [{ ...original, lastReadAt: "2026-08-07T00:00:30.000Z" }],
    "discussion-a",
    "Stopped",
    "2026-08-07T00:01:00.000Z",
  )
  assert.equal(updated?.status, "stopped")
  assert.equal(updated?.lastReadAt, "2026-08-07T00:00:30.000Z")
})

test("closed discussions ignore late session events", () => {
  const archived = discussion("archived")
  assert.equal(applySessionStatus([archived], "discussion-a", "Active")[0], archived)
})

test("a stopped session requires recovery for LIVE and ordinary chats", () => {
  assert.equal(discussionStatusForSession("Stopped", "live"), "stopped")
  assert.equal(discussionStatusForSession("Stopped", "chat"), "stopped")
})

test("a planned or crash restart remains visibly resumable", () => {
  assert.equal(discussionStatusForSession("Stopped", "chat", "maintenance_restart"), "idle")
  assert.equal(discussionStatusForSession("Stopped", "chat", "orphaned_on_restart"), "idle")
  assert.equal(discussionStatusForSession("Stopped", "chat", "user_stopped"), "stopped")
})

test("a transient idle event cannot clear a freshly submitted turn", () => {
  assert.equal(preservesRecentStreamingLatch("Idle", true, 1_000, 1_500, 10_000), true)
  assert.equal(preservesRecentStreamingLatch("Starting", true, 1_000, 1_500, 10_000), true)
  assert.equal(preservesRecentStreamingLatch("Idle", true, 1_000, 11_001, 10_000), false)
  assert.equal(preservesRecentStreamingLatch("Stopped", true, 1_000, 1_500, 10_000), false)
  assert.equal(preservesRecentStreamingLatch("Idle", false, 1_000, 1_500, 10_000), false)
})

test("idle settles immediately after Active was observed for the submitted turn", () => {
  assert.equal(
    preservesRecentStreamingLatch("Idle", true, 1_000, 1_500, 10_000, true),
    false,
  )
})

// Any session.stream event used to latch isStreaming and force the discussion
// Active, so a background subagent's calls brought back "Reading..." and Stop
// over an idle session (Chat Stability Journal cfb5b994).
test("background stream events never touch the turn state", async () => {
  const { sessionStreamEffects } = await import("./discussion-runtime.ts")
  const streaming = { isStreaming: true, resumePending: false }
  for (const event of [
    { type: "tool_use" as const, parentToolUseId: "toolu_agent" },
    { type: "tool_result" as const, parentToolUseId: "toolu_agent" },
    { type: "task" as const },
  ]) {
    assert.deepEqual(sessionStreamEffects(event, streaming), { applyTurnState: false, settleIdle: false, forceActive: false })
    assert.deepEqual(sessionStreamEffects({ type: "text" }, { ...streaming, background: true }).applyTurnState, false)
  }
  assert.deepEqual(sessionStreamEffects({ type: "tool_use" }, streaming), { applyTurnState: true, settleIdle: false, forceActive: true })
  assert.deepEqual(sessionStreamEffects({ type: "status", content: "idle" }, { isStreaming: false, resumePending: false }),
    { applyTurnState: true, settleIdle: true, forceActive: false })
  assert.deepEqual(sessionStreamEffects({ type: "status", content: "killed" }, { isStreaming: false, resumePending: true }),
    { applyTurnState: true, settleIdle: false, forceActive: true })
})

test("a transcript reset moves no turn state", async () => {
  const { sessionStreamEffects } = await import("./discussion-runtime.ts")
  assert.deepEqual(
    sessionStreamEffects({ type: "transcript_reset" } as never, { isStreaming: true, resumePending: false, background: true }),
    { applyTurnState: false, settleIdle: false, forceActive: false },
  )
})

test("every non-restart stop projects to the one grey stopped state", () => {
  for (const reason of ["user_stopped", "idle_timeout", "idle_ttl_expired", "usage_limit", "memory_limit", undefined])
    assert.equal(discussionStatusForSession("Stopped", "chat", reason), "stopped")
  assert.equal(discussionStatusForSession("Error", "chat"), "stopped")
})

test("a send resumes explicitly unless the session runs or RedCompute auto-resumes it", () => {
  for (const reason of ["maintenance_restart", "orphaned_on_restart", "idle_timeout", "idle_ttl_expired"])
    assert.equal(sendNeedsExplicitResume("Stopped", reason), false)
  // memory_limit (2026-12-02) is deliberately not auto-resumable: the person's own send resumes it first.
  for (const reason of ["user_stopped", "usage_limit", "memory_limit", "dismissed", null, undefined])
    assert.equal(sendNeedsExplicitResume("Stopped", reason), true)
  assert.equal(sendNeedsExplicitResume("Error", null), true)
  assert.equal(sendNeedsExplicitResume("Error", "idle_timeout"), false)
  for (const status of ["Active", "Idle", "Starting"])
    assert.equal(sendNeedsExplicitResume(status, null), false)
})

test("a send refused because the session is stopped shows the discussion stopped, so the next send resumes first", () => {
  for (const shown of ["idle", "thinking"] as const) {
    const [refused] = applySendRefusedAsStopped([discussion(shown)], "discussion-a")
    assert.equal(refused.status, "stopped")
    // The next send takes the resume branch of deliverMessage (status stopped) and RedCompute needs the explicit one.
    assert.equal(sendNeedsExplicitResume("Stopped", "memory_limit"), true)
  }
  const other = discussion("idle")
  assert.equal(applySendRefusedAsStopped([other], "discussion-b")[0], other)
  for (const closed of ["archived", "archiving"] as const) {
    const kept = discussion(closed)
    assert.equal(applySendRefusedAsStopped([kept], "discussion-a")[0], kept)
  }
  const stopped = discussion("stopped")
  assert.equal(applySendRefusedAsStopped([stopped], "discussion-a")[0], stopped)
})

const USUAL = "Talk to Nova..."
const MEMORY = "Stopped for memory. Send a message here to continue."

test("only a discussion stopped for memory changes the composer placeholder", () => {
  assert.equal(composerPlaceholder("Nova", "stopped", "memory_limit"), MEMORY)
  for (const reason of ["user_stopped", "usage_limit", "idle_timeout", "idle_ttl_expired", "maintenance_restart", null, undefined])
    assert.equal(composerPlaceholder("Nova", "stopped", reason), USUAL)
  // Not stopped: a stale memory reason never shows (running, idle after the resume, closed).
  for (const status of ["idle", "thinking", "archived", "archiving", undefined] as const)
    assert.equal(composerPlaceholder("Nova", status, "memory_limit"), USUAL)
  assert.equal(composerPlaceholder(undefined, "idle", null), USUAL)
  assert.equal(composerPlaceholder("Josie", "idle", null), "Talk to Josie...")
})

test("only a Stopped session read carries a stop reason to remember", () => {
  assert.equal(stopReasonOf("Stopped", "memory_limit"), "memory_limit")
  assert.equal(stopReasonOf("Stopped", null), null)
  for (const status of ["Idle", "Active", "Starting", "Error", undefined]) assert.equal(stopReasonOf(status, "memory_limit"), null)
})

// The load-time case: a page load, reopen, selection or reconnect reads the session once (hydrateRuntime), and
// that read alone gives the discussion its status and its stop reason. No live event is needed.
test("a read of an already stopped session gives the memory placeholder, and the resume takes it away", () => {
  const read = { status: "Stopped", stopReason: "memory_limit" }
  const [loaded] = applySessionStatus([discussion("idle")], "discussion-a", read.status, read.stopReason)
  assert.equal(composerPlaceholder("Nova", loaded.status, stopReasonOf(read.status, read.stopReason)), MEMORY)

  // The person's send resumes (resumeForSend): the discussion is idle and the reason is cleared.
  const [resumed] = applySessionStatus([loaded], "discussion-a", "Idle")
  assert.equal(composerPlaceholder("Nova", resumed.status, stopReasonOf("Idle")), USUAL)

  // An ordinary idle discussion never shows the memory text.
  const [idle] = applySessionStatus([discussion("idle")], "discussion-a", "Idle")
  assert.equal(composerPlaceholder("Nova", idle.status, stopReasonOf("Idle")), USUAL)
})

const planned = { lastRefreshedAt: null, warmUntil: null, nextRefreshAt: "2026-12-27T20:55:00Z", refreshes: 0 }
const refreshed = { lastRefreshedAt: "2026-12-27T20:55:00Z", warmUntil: "2026-12-27T21:55:00Z", nextRefreshAt: null, refreshes: 1 }
const resting = {
  status: "Idle",
  lastTurn: { turnId: "t1", endedAt: "2026-12-27T20:00:05Z" },
  promptCache: { lastRequestAt: "2026-12-27T20:00:00Z", keepWarm: planned as object | null },
}
const announces = (before: Parameters<typeof cacheAnnouncementMark>[0], after: Parameters<typeof cacheAnnouncementMark>[0]) =>
  isCacheAnnouncement(after.status ?? "", cacheAnnouncementMark(before), cacheAnnouncementMark(after))
const withKeepWarm = (keepWarm: object | null) => ({ ...resting, promptCache: { ...resting.promptCache, keepWarm } })

test("a cache refresh, or a refresh planned or given up, is not the end of a turn", () => {
  assert.equal(announces(resting, withKeepWarm(refreshed)), true)
  assert.equal(announces(resting, withKeepWarm(null)), true)
  assert.equal(announces(withKeepWarm(null), resting), true)
  const parked = { status: "Stopped", stopReason: "idle_timeout" }
  assert.equal(announces({ ...resting, ...parked }, { ...withKeepWarm(refreshed), ...parked }), true)
})

test("every other session.updated still settles as before", () => {
  // Nothing to compare to, or a RedCompute that does not refresh caches.
  assert.equal(isCacheAnnouncement("Idle", undefined, cacheAnnouncementMark(resting)), false)
  assert.equal(announces({ status: "Idle" }, { status: "Idle" }), false)
  assert.equal(announces({ status: "Idle" }, resting), false)
  assert.equal(announces(resting, resting), false, "the same cache: something else was announced")
  // Whatever else moved with the cache.
  const after = withKeepWarm(refreshed)
  assert.equal(announces({ ...resting, status: "Active" }, after), false, "a turn ended")
  assert.equal(announces(resting, { ...after, lastTurn: { turnId: "t2", endedAt: "2026-12-27T21:00:00Z" } }), false, "a turn whose Active frame was missed")
  assert.equal(announces(resting, { ...after, promptCache: { ...after.promptCache, lastRequestAt: "2026-12-27T21:00:00Z" } }), false, "a real request")
  assert.equal(announces(resting, { ...after, status: "Stopped", stopReason: "user_stopped" }), false, "a stop")
  assert.equal(announces(resting, { ...after, status: "Active" }), false, "a turn started")
  assert.equal(announces({ ...resting, backgroundTasks: [{ taskId: "b", status: "running" }] },
    { ...after, backgroundTasks: [{ taskId: "b", status: "completed" }] }), false, "background work finished")
})
