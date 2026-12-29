import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { deriveSessionHealth } from "@redbamboo/chat/session-health"
import { SessionStatsFeed, type LoadedSession } from "./session-stats-feed.ts"
import { mapSessionStats, type RedComputeSession } from "./session-stats-mapping.ts"

// Members this client has no type for (guaranteedSeconds, keepWarm, futureMember) are on the wire.
const cold = { lastRequestAt: "2026-12-27T20:00:00Z", ttlSeconds: 3600, invalidatedBy: null, guaranteedSeconds: null, keepWarm: null }
const warm = { ...cold, keepWarm: { lastRefreshedAt: "2026-12-27T20:55:00Z", warmUntil: "2026-12-27T21:55:00Z", refreshes: 1, netSavedUsd: null }, futureMember: { kept: true } }

/** A feed whose reads answer when the test says, and whose deferred re-reads run when the test says. */
function feedOf() {
  const reads: { sessionId: string; answer: (session: object | null) => Promise<void>; fail: () => Promise<void> }[] = []
  const deferred: (() => void)[] = []
  const changes: (LoadedSession | null)[] = []
  const settle = () => new Promise<void>(resolve => setImmediate(resolve))
  const feed = new SessionStatsFeed(
    sessionId => new Promise((resolve, reject) => reads.push({
      sessionId,
      answer: session => { resolve(session as RedComputeSession | null); return settle() },
      fail: () => { reject(new Error("offline")); return settle() },
    })),
    loaded => { changes.push(loaded) },
    run => { deferred.push(run) },
  )
  return {
    feed, reads, deferred, changes,
    get shown() { return changes.at(-1) ?? null },
    updated: (id: string, session: object, isStreaming = false) =>
      feed.handleWsEvent({ type: "session.updated", data: { id, status: "Idle", ...session } }, isStreaming),
  }
}

async function opened(session: object = { promptCache: cold, contextTokens: 90_000 }) {
  const test = feedOf()
  test.feed.select("s1")
  void test.feed.read()
  await test.reads[0]!.answer(session)
  return test
}

test("a session.updated with a changed promptCache updates the open session's stats, with no read", async () => {
  const { reads, deferred, changes, updated, ...view } = await opened()
  updated("s1", { promptCache: warm })
  const shown = changes.at(-1)!
  assert.deepEqual(shown, { sessionId: "s1", session: { promptCache: warm, contextTokens: 90_000 } })
  assert.equal(mapSessionStats(shown.session, "s1").promptCache as unknown, warm, "whole and unmodified, unknown members included")
  assert.equal(reads.length, 1)
  assert.equal(deferred.length, 0)
  assert.equal(view.feed.loaded, true)
})

test("an unchanged promptCache, or a frame without one, re-renders nothing", async () => {
  const { changes, updated } = await opened()
  const before = changes.length
  updated("s1", { promptCache: { ...cold } })
  updated("s1", {})
  updated("s1", { promptCache: null })
  assert.equal(changes.length, before)
})

test("the context size changes with the prompt cache, and a cleared one is not kept", async () => {
  const { changes, updated } = await opened({ promptCache: cold, contextTokens: 411_624 })
  const compacted = { ...cold, invalidatedBy: "compacted" }
  updated("s1", { promptCache: compacted, contextTokens: null })
  assert.deepEqual(changes.at(-1)!.session, { promptCache: compacted, contextTokens: null })
  updated("s1", { promptCache: cold, contextTokens: 79_100 })
  assert.deepEqual(changes.at(-1)!.session, { promptCache: cold, contextTokens: 79_100 })
})

test("a compacted session shows no rewrite size until its next request", async () => {
  const { changes, updated } = await opened({ promptCache: cold, contextTokens: 411_624 })
  const at = Date.parse(cold.lastRequestAt) + 60_000
  const shown = () => deriveSessionHealth({ stats: mapSessionStats(changes.at(-1)!.session, "s1") }, at).signals
  updated("s1", { promptCache: { ...cold, invalidatedBy: "compacted" }, contextTokens: null })
  assert.deepEqual(shown(), [])
  updated("s1", { promptCache: cold, contextTokens: 79_100 })
  assert.deepEqual(shown(), [])
})

test("an event for another session is ignored", async () => {
  const { feed, changes, deferred, updated } = await opened()
  const before = changes.length
  updated("s2", { promptCache: warm })
  feed.handleWsEvent({ type: "ai-session.changed", data: { sessionId: "s2", confidential: true } }, false)
  feed.handleWsEvent({ type: "session.stream", data: { sessionId: "s1", promptCache: warm } }, false)
  assert.equal(changes.length, before)
  assert.equal(deferred.length, 0)
})

test("a read that started before the event keeps the event's promptCache", async () => {
  const { feed, reads, changes, updated } = await opened()
  void feed.read()
  updated("s1", { promptCache: warm })
  await reads[1]!.answer({ promptCache: cold, contextTokens: 95_000 })
  assert.deepEqual(changes.at(-1)!.session, { promptCache: warm, contextTokens: 95_000 })
})

test("an event during the very first read is not lost", async () => {
  const { feed, reads, changes, updated } = feedOf()
  feed.select("s1")
  void feed.read()
  updated("s1", { promptCache: warm })
  await reads[0]!.answer({ promptCache: cold })
  assert.deepEqual(changes.at(-1)!.session.promptCache, warm)
})

test("an access change accepted during a read stays on top of its answer", async () => {
  const { feed, reads, changes } = await opened({ accessLevel: "ask" })
  void feed.read()
  feed.patch("s1", { accessLevel: "auto" })
  feed.patch("s2", { accessLevel: "full" })
  await reads[1]!.answer({ accessLevel: "ask" })
  assert.deepEqual(changes.at(-1)!.session, { accessLevel: "auto" })
})

test("an older read answering last never replaces a later one, and a failed read keeps what is shown", async () => {
  const { feed, reads, changes } = await opened()
  void feed.read()
  void feed.read()
  await reads[2]!.answer({ contextTokens: 3 })
  await reads[1]!.answer({ contextTokens: 2 })
  assert.deepEqual(changes.at(-1)!.session, { contextTokens: 3 })
  void feed.read()
  await reads[3]!.fail()
  assert.deepEqual(changes.at(-1)!.session, { contextTokens: 3 })
})

test("a read of the previous session never lands on the next, even after coming back", async () => {
  const { feed, reads, changes } = await opened()
  void feed.read()
  feed.select("s2")
  assert.equal(changes.at(-1), null)
  feed.select("s1")
  await reads[1]!.answer({ contextTokens: 1 })
  assert.equal(changes.at(-1), null)
  assert.equal(feed.loaded, false)
})

test("a confidential session, whose event says nothing, is read again, but not while its turn streams", async () => {
  const { feed, reads, deferred } = await opened()
  const opaque = { type: "ai-session.changed", data: { sessionId: "s1", confidential: true } }
  feed.handleWsEvent(opaque, true)
  assert.equal(deferred.length, 0)
  feed.handleWsEvent(opaque, false)
  deferred[0]!()
  assert.deepEqual(reads.map(read => read.sessionId), ["s1", "s1"])
})

test("a reconnect re-reads: the socket replays nothing", async () => {
  const { feed, deferred } = await opened()
  feed.handleWsEvent({ type: "websocket.connected" }, false)
  assert.equal(deferred.length, 1)
})

test("Session Info re-reads the session once each time it opens, in the centre and in an anchored pane", () => {
  const info = readFileSync(new URL("./use-discussion-session-info.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.match(info, /useEffect\(\(\) => \{\n    if \(open\) refreshSession\(\)\n  \}, \[open, refreshSession\]\)/)
  const hook = readFileSync(new URL("./use-session-stats.ts", import.meta.url), "utf8")
  assert.match(hook, /const refresh = useCallback\(\(\) => \{ void feed\.read\(\) \}, \[feed\]\)/, "stable, so one open is one read")
})
