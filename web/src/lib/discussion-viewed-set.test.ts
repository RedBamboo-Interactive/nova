import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  invalidationAction,
  isViewedDiscussion,
  nextViewedIds,
  NO_VIEWED_IDS,
  readAcknowledgementBlocked,
  rereadsControlsOnReconcile,
  rereadsControlsOnSessionUpdate,
  reuseIfUnchanged,
  viewedDiscussionIds,
  type ViewedSet,
} from "./discussion-viewed-set.ts"

// A is the centre, B is anchored beside it (viewed, not active), C is neither.
const panes: ViewedSet = { centreId: "A", viewedIds: new Set(["B"]) }
// Today: nothing but the centre.
const centreOnly: ViewedSet = { centreId: "A", viewedIds: NO_VIEWED_IDS }

test("the centre is always viewed, anchored ids are viewed too, nothing else is", () => {
  assert.equal(isViewedDiscussion(panes, "A"), true)
  assert.equal(isViewedDiscussion(panes, "B"), true)
  assert.equal(isViewedDiscussion(panes, "C"), false)
  assert.equal(isViewedDiscussion(centreOnly, "B"), false)
  assert.equal(isViewedDiscussion({ centreId: null, viewedIds: NO_VIEWED_IDS }, "A"), false)
})

test("viewed ids list the centre first and each discussion once", () => {
  assert.deepEqual(viewedDiscussionIds(panes), ["A", "B"])
  assert.deepEqual(viewedDiscussionIds({ centreId: "A", viewedIds: new Set(["B", "A"]) }), ["A", "B"])
  assert.deepEqual(viewedDiscussionIds({ centreId: null, viewedIds: new Set(["B"]) }), ["B"])
  assert.deepEqual(viewedDiscussionIds(centreOnly), ["A"])
})

test("setting the same viewed ids keeps the set, so nothing re-renders", () => {
  const current = new Set(["B", "C"])
  assert.equal(nextViewedIds(current, ["C", "B"]), current)
  assert.deepEqual([...nextViewedIds(current, ["B"])], ["B"])
  assert.equal(nextViewedIds(current, []), NO_VIEWED_IDS)
  assert.equal(nextViewedIds(NO_VIEWED_IDS, []), NO_VIEWED_IDS)
})

// reconcileStreaming (visibility return, reconnect): the bulk read carries no controls.
test("question re-read on reconcile: a viewed, non-active discussion with an Active session is re-read", () => {
  const read = (id: string, extra: Partial<Parameters<typeof rereadsControlsOnReconcile>[0]> = {}) =>
    rereadsControlsOnReconcile({
      viewed: isViewedDiscussion(panes, id),
      awaitingAnswer: false,
      controlShownOpen: false,
      sessionMayHoldControls: true,
      ...extra,
    })
  assert.equal(read("B"), true)
  assert.equal(read("A"), true)
  // Not viewed, not active: today's rule, re-read only when waiting or a control is shown open.
  assert.equal(read("C"), false)
  assert.equal(read("C", { awaitingAnswer: true }), true)
  assert.equal(read("C", { controlShownOpen: true }), true)
  // An idle session with nothing open is never re-read, viewed or not.
  assert.equal(read("B", { sessionMayHoldControls: false }), false)
})

// session.updated invalidates any session read in flight.
test("question re-read on session.updated: Active and viewed, or waiting for an answer", () => {
  assert.equal(rereadsControlsOnSessionUpdate(isViewedDiscussion(panes, "B"), "Active", undefined), true)
  assert.equal(rereadsControlsOnSessionUpdate(isViewedDiscussion(panes, "C"), "Active", undefined), false)
  assert.equal(rereadsControlsOnSessionUpdate(isViewedDiscussion(panes, "C"), "Active", "awaiting_answer"), true)
  assert.equal(rereadsControlsOnSessionUpdate(isViewedDiscussion(panes, "B"), "Idle", "awaiting_answer"), false)
  assert.equal(rereadsControlsOnSessionUpdate(isViewedDiscussion(centreOnly, "B"), "Active", undefined), false)
})

// ai-session.changed (confidential), settled turn, discussion.changed, discussion.user-message.
test("confidential recovery, settle catch-up and event catch-up reach a viewed, non-active discussion", () => {
  assert.equal(invalidationAction(isViewedDiscussion(panes, "B")), "catch-up")
  assert.equal(invalidationAction(isViewedDiscussion(panes, "A")), "catch-up")
  // Neither viewed nor active: marked stale, recovered on its next opening, as today.
  assert.equal(invalidationAction(isViewedDiscussion(panes, "C")), "mark-stale")
  assert.equal(invalidationAction(isViewedDiscussion(centreOnly, "B")), "mark-stale")
})

test("reconnect reloads every viewed discussion and leaves the others to their next opening", () => {
  assert.deepEqual(viewedDiscussionIds(panes), ["A", "B"])
  assert.ok(!viewedDiscussionIds(panes).includes("C"))
  assert.deepEqual(viewedDiscussionIds(centreOnly), ["A"])
  assert.deepEqual(viewedDiscussionIds({ centreId: null, viewedIds: NO_VIEWED_IDS }), [])
})

test("the Journal pause blocks the centre's read acknowledgement only", () => {
  assert.equal(readAcknowledgementBlocked(true, panes, "A"), true)
  assert.equal(readAcknowledgementBlocked(true, panes, "B"), false)
  // No new visibility gate: a discussion not on screen keeps today's rule.
  assert.equal(readAcknowledgementBlocked(true, panes, "C"), false)
  assert.equal(readAcknowledgementBlocked(false, panes, "A"), false)
  assert.equal(readAcknowledgementBlocked(false, panes, "B"), false)
})

test("a view keeps its identity while only other discussions change", () => {
  const messages: string[] = []
  const previous = { id: "B", messages, isStreaming: false }
  assert.equal(reuseIfUnchanged(previous, { id: "B", messages, isStreaming: false }), previous)
  const streaming = { id: "B", messages, isStreaming: true }
  assert.equal(reuseIfUnchanged(previous, streaming), streaming)
  const copied = { id: "B", messages: [...messages], isStreaming: false }
  assert.equal(reuseIfUnchanged(previous, copied), copied)
  assert.equal(reuseIfUnchanged(undefined, copied), copied)
})

test("use-discussions gates every on-screen rule on the viewed set, and only selection on the centre", () => {
  const source = readFileSync(new URL("../hooks/use-discussions.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  const between = (from: string, to: string) => {
    const start = source.indexOf(from)
    assert.notEqual(start, -1, from)
    const end = source.indexOf(to, start)
    assert.notEqual(end, -1, to)
    return source.slice(start, end)
  }

  // Question re-read: reconcile and session.updated.
  assert.match(between("const reconcileStreaming = useCallback(", "const onVisible"), /rereadsControlsOnReconcile\(\{\s*viewed: isOnScreen\(d\.id\)/)
  assert.match(between('event.type === "session.updated"', 'event.type === "session.ended"'),
    /rereadsControlsOnSessionUpdate\(isOnScreen\(discId\), session\.status, session\.workState\)/)
  // Confidential recovery, before and inside the deferred catch-up.
  const confidential = between('event.type === "ai-session.changed"', 'event.type === "session.input-queue.updated"')
  assert.equal((confidential.match(/invalidationAction\(isOnScreen\(discId\)\) === "mark-stale"/g) ?? []).length, 2)
  // Settle catch-up.
  assert.match(between("const scheduleTranscriptReload", "void api.put<DiscussionInfo>(`/api/apps/nova/discussions/${discId}/activity`)"),
    /invalidationAction\(isOnScreen\(discId\)\) === "mark-stale"\) return\s*await catchUpMessages\(discId\)/)
  // Event catch-up: discussion.changed and the durable user send.
  assert.match(between('event.type === "discussion.changed"', 'event.type === "discussion.event"'),
    /invalidationAction\(isOnScreen\(discussionId\)\) === "mark-stale"\) return\s*loadedRef\.current\.delete\(discussionId\)\s*void catchUpMessages\(discussionId\)/)
  assert.match(between('event.type === "discussion.user-message"', 'event.type === "discussion.cleared"'),
    /invalidationAction\(isOnScreen\(discussionId\)\) === "mark-stale"\) return/)
  // Read acknowledgement on arrival, and the Journal's centre-only pause.
  assert.match(between('event.type === "discussion.nova-message"', 'event.type === "discussion.user-message"'), /const isViewing = isOnScreen\(discussionId\)/)
  assert.match(between("const acknowledgeRead = useCallback(", "try {"),
    /if \(readAcknowledgementBlocked\(readAcknowledgementPausedRef\.current, viewedSet\(\), id\)\) return/)
  // Reconnect: every viewed discussion is told and reloaded.
  assert.match(between("const reloadActiveMessages = useCallback(", "const retryHistoryLoad"), /for \(const id of viewedDiscussionIds\(viewedSet\(\)\)\)/)
  assert.match(between("const handleUpstreamReconnect = useCallback(", "const commitArchive"),
    /for \(const viewedId of viewedDiscussionIds\(viewedSet\(\)\)\) environment\.window\.dispatchEvent/)
  // Load-if-not-loaded covers every viewed discussion.
  assert.match(source, /for \(const id of viewedDiscussionIds\(\{ centreId: activeDiscussionId, viewedIds \}\)\) \{\s*if \(!loadedRef\.current\.has\(id\)\) loadMessages\(id\)/)
  // The centre stays the owner of selection, archive and dismiss; nothing else reads it.
  const reads = source.match(/activeIdRef\.current[^\n]*/g) ?? []
  assert.deepEqual(reads, [
    "activeIdRef.current = activeDiscussionId",
    "activeIdRef.current, viewedIds: viewedIdsRef.current }), [])",
    "activeIdRef.current",
    "activeIdRef.current",
    "activeIdRef.current === id",
  ])
  assert.match(between("const selectDiscussion = useCallback(", "const clearDiscussionSelection"), /openDiscussion\(id\)/)
  assert.match(between("const dismissDiscussion = useCallback(", "const rotateDiscussion"), /if \(activeDiscussionId === id\) setActiveDiscussionId\(null\)/)
})

test("actions read the list through its ref, so their identity survives every arrival", () => {
  const source = readFileSync(new URL("../hooks/use-discussions.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.doesNotMatch(source, /\bdiscussions\.find\(/)
  for (const action of ["deliverMessage", "stopBackgroundTask", "interruptDiscussion", "stopDiscussion", "answerQuestion", "decidePermission", "rotateDiscussion"]) {
    const start = source.indexOf(`const ${action} = useCallback(`)
    assert.notEqual(start, -1, action)
    const end = source.indexOf("\n  }, [", start)
    const deps = source.slice(end, source.indexOf("])", end))
    assert.doesNotMatch(deps, /\bdiscussions\b/, action)
  }
})

import { pageViewedSet, panesViewedSet } from "./discussion-viewed-set.ts"

test("the page's runtime views the centre and nothing else, so it does no on-screen work for an anchored discussion", () => {
  const page = pageViewedSet("A")
  assert.deepEqual(viewedDiscussionIds(page), ["A"])
  for (const anchored of ["B", "C"]) {
    assert.equal(isViewedDiscussion(page, anchored), false)
    assert.equal(invalidationAction(isViewedDiscussion(page, anchored)), "mark-stale")
  }
  assert.deepEqual(viewedDiscussionIds(pageViewedSet(null)), [])
})

test("the panes runtime has no centre and views exactly the anchored discussions", () => {
  const panes = panesViewedSet(["B", "C"])
  assert.equal(panes.centreId, null)
  assert.deepEqual(viewedDiscussionIds(panes), ["B", "C"])
  assert.equal(isViewedDiscussion(panes, "A"), false)
  assert.equal(invalidationAction(isViewedDiscussion(panes, "B")), "catch-up")
  assert.deepEqual(viewedDiscussionIds(panesViewedSet([])), [])
  // The same anchors give the same set, so setting them again changes nothing.
  assert.equal(panesViewedSet(["B", "C"]).viewedIds === panes.viewedIds, false)
  assert.equal(nextViewedIds(panes.viewedIds, ["C", "B"]), panes.viewedIds)
})

test("no discussion is viewed by both runtimes while the centre is not anchored, and only the viewing runtime acknowledges", () => {
  const anchored = ["B", "C"]
  const page = pageViewedSet("A")
  const panes = panesViewedSet(anchored)
  for (const id of ["A", "B", "C", "D"]) {
    const viewers = [isViewedDiscussion(page, id), isViewedDiscussion(panes, id)].filter(Boolean).length
    assert.ok(viewers <= 1, id)
  }
  // The Journal's read pause is the page's centre alone: the panes runtime never pauses.
  assert.equal(readAcknowledgementBlocked(true, page, "A"), true)
  assert.equal(readAcknowledgementBlocked(false, panes, "B"), false)
  assert.equal(readAcknowledgementBlocked(true, panes, "B"), false)
})
