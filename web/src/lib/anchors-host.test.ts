import test from "node:test"
import assert from "node:assert/strict"
import { AnchorsHostStore } from "./anchors-host.ts"

test("the page renders the panes only when the service is known not to be in the dock", () => {
  const store = new AnchorsHostStore()
  // Before the service has mounted: nobody renders, so the page never mounts panes it would have to unmount.
  assert.equal(AnchorsHostStore.pageRendersPanes(store.getSnapshot()), false)
  const stopOutside = store.publish(false)
  assert.equal(AnchorsHostStore.pageRendersPanes(store.getSnapshot()), true)
  stopOutside()
  assert.equal(AnchorsHostStore.pageRendersPanes(store.getSnapshot()), false)
  store.publish(true)
  assert.equal(AnchorsHostStore.pageRendersPanes(store.getSnapshot()), false)
})
