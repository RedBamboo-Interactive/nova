import { test } from "node:test"
import assert from "node:assert/strict"
import { FocusOwnerStore } from "./focus-owner.ts"
import { focusedPane } from "./anchor-slots.ts"

const insidePane = { closest: (selector: string) => selector.includes("nova-anchored-pane") ? {} : null } as unknown as EventTarget
const outside = { closest: () => null } as unknown as EventTarget

test("away from Nova no pane owns focus at load, so none autofocuses or listens for push-to-talk", () => {
  const store = new FocusOwnerStore()
  const { owner, centreMounted } = store.getSnapshot()
  assert.equal(centreMounted, false)
  assert.equal(focusedPane(owner, null, ["A", "B"], !centreMounted), null)
  // The old fallback is Nova's alone.
  assert.equal(focusedPane(owner, null, ["A", "B"]), "A")
})

test("away from Nova a pane owns focus once pressed or typed in, and a press outside the panes releases it", () => {
  const store = new FocusOwnerStore()
  store.claim("B")
  assert.equal(focusedPane(store.getSnapshot().owner, null, ["A", "B"], true), "B")
  // A press inside a pane keeps it.
  store.pressedOutside(insidePane)
  assert.equal(store.getSnapshot().owner, "B")
  store.pressedOutside(outside)
  assert.equal(store.getSnapshot().owner, null)
  assert.equal(focusedPane(store.getSnapshot().owner, null, ["A", "B"], true), null)
  // An owner that left the screen owns nothing.
  store.claim("Z")
  assert.equal(focusedPane("Z", null, ["A", "B"], true), null)
})

test("in Nova, a press outside the panes changes nothing and the centre stays the default owner", () => {
  const store = new FocusOwnerStore()
  const leave = store.mountCentre()
  assert.equal(store.getSnapshot().centreMounted, true)
  store.claim("B")
  store.pressedOutside(outside)
  assert.equal(store.getSnapshot().owner, "B")
  assert.equal(focusedPane("B", "A", ["B"], false), "B")
  store.release()
  assert.equal(focusedPane(store.getSnapshot().owner, "A", ["B"], false), "A")
  leave()
  assert.equal(store.getSnapshot().centreMounted, false)
  leave()
  assert.equal(store.getSnapshot().centreMounted, false)
})

test("the centre counts while any page mounts one, and the snapshot only changes when something did", () => {
  const store = new FocusOwnerStore()
  let notified = 0
  store.subscribe(() => { notified++ })
  const first = store.mountCentre()
  const second = store.mountCentre()
  assert.equal(notified, 1)
  first()
  assert.equal(store.getSnapshot().centreMounted, true)
  second()
  assert.equal(store.getSnapshot().centreMounted, false)
  store.claim("A")
  store.claim("A")
  assert.equal(notified, 3)
})

test("watching a document releases on pointerdown and focusin outside the panes, and stops on cleanup", () => {
  const listeners = new Map<string, (event: Event) => void>()
  const doc = {
    addEventListener: (type: string, listener: (event: Event) => void) => { listeners.set(type, listener) },
    removeEventListener: (type: string) => { listeners.delete(type) },
  } as unknown as Document
  const store = new FocusOwnerStore()
  const stop = store.watch(doc)
  store.claim("A")
  listeners.get("pointerdown")!({ target: insidePane } as unknown as Event)
  assert.equal(store.getSnapshot().owner, "A")
  listeners.get("focusin")!({ target: outside } as unknown as Event)
  assert.equal(store.getSnapshot().owner, null)
  stop()
  assert.equal(listeners.size, 0)
})

test("the centre's discussion and whether it is on screen are shared, and only while a centre is mounted", () => {
  const store = new FocusOwnerStore()
  store.setCentre("A")
  assert.deepEqual(store.getSnapshot(), { owner: null, centreMounted: false, centreId: null, centreOnScreen: false })
  const leave = store.mountCentre()
  assert.deepEqual(store.getSnapshot(), { owner: null, centreMounted: true, centreId: "A", centreOnScreen: true })
  // Under the Journal the centre is the default owner but not a chat on screen.
  store.setCentre("A", false)
  assert.deepEqual(store.getSnapshot(), { owner: null, centreMounted: true, centreId: "A", centreOnScreen: false })
  store.setCentre(null)
  assert.equal(store.getSnapshot().centreOnScreen, false)
  leave()
  assert.equal(store.getSnapshot().centreId, null)
})
