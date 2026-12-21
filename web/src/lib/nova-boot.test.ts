import test from "node:test"
import assert from "node:assert/strict"
import { isNovaChatBootPending, type NovaChatBootInputs } from "./nova-boot.ts"

const composed: NovaChatBootInputs = {
  listLoadState: "ready", selectionPending: false, resolvingDiscussion: false, journalOpen: false,
  activeDiscussionId: "d1", historySettled: true,
}

test("holds through the list, the implied selection and the first page", () => {
  assert.equal(isNovaChatBootPending({ ...composed, listLoadState: "loading", activeDiscussionId: null, historySettled: false }), true)
  assert.equal(isNovaChatBootPending({ ...composed, selectionPending: true, activeDiscussionId: null, historySettled: false }), true)
  assert.equal(isNovaChatBootPending({ ...composed, resolvingDiscussion: true }), true)
  assert.equal(isNovaChatBootPending({ ...composed, historySettled: false }), true)
  assert.equal(isNovaChatBootPending(composed), false)
})

test("a failed list or no discussion settles at once", () => {
  assert.equal(isNovaChatBootPending({ ...composed, listLoadState: "failed", activeDiscussionId: null, historySettled: false }), false)
  assert.equal(isNovaChatBootPending({ ...composed, activeDiscussionId: null, historySettled: false }), false)
})

test("the Journal covers the centre, so its transcript is not awaited", () => {
  assert.equal(isNovaChatBootPending({ ...composed, journalOpen: true, historySettled: false }), false)
})
