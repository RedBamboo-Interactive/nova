import assert from "node:assert/strict"
import test from "node:test"
import { outlinePath, toTimelineItems } from "./discussion-outline.ts"

test("the outline becomes timeline items, without the messages nothing can go to", () => {
  const message = { timestamp: "2026-12-29T09:00:00Z", preview: "Hi", images: [], imageCount: 0, steps: 4, words: 9 }
  assert.deepEqual(toTimelineItems({ items: [{ ...message, messageUid: null }, { ...message, messageUid: "m2" }] }), [{ ...message, uid: "m2" }])
  assert.equal(outlinePath("a/b"), "/api/apps/nova/discussions/a%2Fb/outline")
})
