import { test } from "node:test"
import assert from "node:assert/strict"
import { DiscussionSurfacesStore, MessageJumps } from "./discussion-surfaces.ts"

test("each surface is open for one discussion at a time, and the centre and a pane open it the same way", () => {
  const store = new DiscussionSurfacesStore()
  store.openInfo("centre")
  assert.deepEqual(store.getSnapshot().info, { id: "centre", tab: "overview" })
  // A pane opening Session Info for its own discussion takes it over.
  store.openInfo("pane", "workspace")
  assert.deepEqual(store.getSnapshot().info, { id: "pane", tab: "workspace" })
  store.openAttach("pane", "mcp")
  store.openArtifacts("pane")
  assert.deepEqual(store.getSnapshot(), { info: { id: "pane", tab: "workspace" }, attach: { id: "pane", kind: "mcp" }, artifacts: "pane" })
})

test("a close names its discussion, so one chat never closes what another opened", () => {
  const store = new DiscussionSurfacesStore()
  store.openInfo("pane")
  store.openAttach("pane", "skill")
  store.openArtifacts("pane")
  store.closeInfo("centre")
  store.closeAttach("centre")
  store.closeArtifacts("centre")
  assert.equal(store.getSnapshot().info?.id, "pane")
  assert.equal(store.getSnapshot().attach?.id, "pane")
  assert.equal(store.getSnapshot().artifacts, "pane")
  store.closeInfo("pane")
  store.closeAttach()
  assert.equal(store.getSnapshot().info, null)
  assert.equal(store.getSnapshot().attach, null)
})

test("Alt+A toggles Artifacts for its own discussion and moves it from another", () => {
  const store = new DiscussionSurfacesStore()
  store.toggleArtifacts("centre")
  assert.equal(store.getSnapshot().artifacts, "centre")
  store.toggleArtifacts("pane")
  assert.equal(store.getSnapshot().artifacts, "pane")
  store.toggleArtifacts("pane")
  assert.equal(store.getSnapshot().artifacts, null)
})

test("when the centre moves on, its Artifacts follow and its dialogs close; a pane's stay", () => {
  const store = new DiscussionSurfacesStore()
  store.openArtifacts("a")
  store.openInfo("a")
  store.openAttach("a", "skill")
  store.centreMoved("a", "b")
  assert.deepEqual(store.getSnapshot(), { info: null, attach: null, artifacts: "b" })
  store.openInfo("pane")
  store.openArtifacts("pane")
  const before = store.getSnapshot()
  store.centreMoved("b", "c")
  assert.equal(store.getSnapshot(), before)
})

test("a chat that goes away releases only its own surfaces", () => {
  const store = new DiscussionSurfacesStore()
  store.openInfo("pane")
  store.openArtifacts("centre")
  store.release("pane")
  assert.deepEqual(store.getSnapshot(), { info: null, attach: null, artifacts: "centre" })
  const unchanged = store.getSnapshot()
  store.release("other")
  assert.equal(store.getSnapshot(), unchanged)
})

test("go to message reaches the chat that registered for the discussion", () => {
  const jumps = new MessageJumps()
  const seen: string[] = []
  const unregister = jumps.register("pane", uid => { seen.push(uid) })
  assert.equal(jumps.jump("pane", "m1"), true)
  assert.equal(jumps.jump("centre", "m2"), false)
  unregister()
  assert.equal(jumps.jump("pane", "m3"), false)
  assert.deepEqual(seen, ["m1"])
})
