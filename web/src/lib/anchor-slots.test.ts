import { test } from "node:test"
import assert from "node:assert/strict"
import {
  ANCHOR_SLOT_COUNT,
  anchorMenuState,
  anchorPanelId,
  anchorStillOpen,
  anchorsOnScreen,
  assignSlot,
  firstFreeSlot,
  focusedPane,
  CENTRE_TRANSFER_ID,
  isAnchorPanelId,
  isDiscussionTransferId,
  freeSlot,
  keepAnchors,
  NO_ANCHORS,
  paneInputProps,
  parseAnchors,
  pressOnSurface,
  routeCentre,
  serializeAnchors,
  slotOf,
  transferredDiscussionId,
} from "./anchor-slots.ts"

test("three slots, one dock panel each", () => {
  assert.equal(ANCHOR_SLOT_COUNT, 3)
  assert.deepEqual(NO_ANCHORS, [null, null, null])
  assert.deepEqual([0, 1, 2].map(anchorPanelId), ["nova:anchor:0", "nova:anchor:1", "nova:anchor:2"])
})

test("assigning fills the first free slot, a discussion sits in one slot, and the cap is the slot count", () => {
  let slots = NO_ANCHORS
  assert.equal(firstFreeSlot(slots), 0)
  slots = assignSlot(slots, firstFreeSlot(slots)!, "A")
  slots = assignSlot(slots, firstFreeSlot(slots)!, "B")
  assert.deepEqual(slots, ["A", "B", null])
  // Already anchored: nothing moves.
  assert.equal(assignSlot(slots, 2, "A"), slots)
  // A taken slot is not overwritten; out of range is ignored.
  assert.equal(assignSlot(slots, 0, "C"), slots)
  assert.equal(assignSlot(slots, 3, "C"), slots)
  assert.equal(assignSlot(slots, -1, "C"), slots)
  slots = assignSlot(slots, firstFreeSlot(slots)!, "C")
  assert.deepEqual(slots, ["A", "B", "C"])
  assert.equal(firstFreeSlot(slots), null)
  assert.equal(slotOf(slots, "B"), 1)
  assert.equal(slotOf(slots, "D"), null)
})

test("freeing a slot opens it for the next anchor and leaves the others in place", () => {
  const slots = ["A", "B", "C"]
  const freed = freeSlot(slots, 1)
  assert.deepEqual(freed, ["A", null, "C"])
  assert.equal(freeSlot(freed, 1), freed)
  assert.equal(firstFreeSlot(freed), 1)
  assert.deepEqual(assignSlot(freed, 1, "D"), ["A", "D", "C"])
})

test("slots persist under one versioned key and anything unreadable restores none", () => {
  const slots = ["A", null, "C"]
  assert.deepEqual(parseAnchors(serializeAnchors(slots)), slots)
  assert.equal(serializeAnchors(slots), '{"version":1,"slots":["A",null,"C"]}')
  assert.equal(parseAnchors(null), NO_ANCHORS)
  assert.equal(parseAnchors("not json"), NO_ANCHORS)
  assert.equal(parseAnchors('{"version":2,"slots":["A"]}'), NO_ANCHORS)
  assert.equal(parseAnchors('{"version":1,"slots":"A"}'), NO_ANCHORS)
  assert.equal(parseAnchors("[\"A\"]"), NO_ANCHORS)
  // Bad entries are dropped one by one: wrong types, a duplicate, slots beyond the cap.
  assert.deepEqual(parseAnchors('{"version":1,"slots":["A",7,"A","B"]}'), ["A", null, null])
  assert.deepEqual(parseAnchors('{"version":1,"slots":[null,"",{"id":"x"}]}'), [null, null, null])
  assert.deepEqual(parseAnchors('{"version":1,"slots":["A"]}'), ["A", null, null])
})

test("validation frees slots whose discussion is gone or whose close committed, and keeps the rest", () => {
  const listed = new Map([["A", { status: "idle" }], ["B", { status: "archived" }], ["C", { status: "archiving" }]])
  const keep = (id: string) => anchorStillOpen(listed, id)
  assert.deepEqual(keepAnchors(["A", "B", "D"], keep), ["A", null, null])
  // Inside the Undo window the discussion stays: Undo brings it back as it was.
  assert.deepEqual(keepAnchors(["C", null, null], keep), ["C", null, null])
  const unchanged = ["A", null, "C"]
  assert.equal(keepAnchors(unchanged, keep), unchanged)
  // An archive commit or a delete clears exactly that discussion's slot.
  assert.deepEqual(keepAnchors(["A", "X", "C"], id => id !== "X"), ["A", null, "C"])
})

test("the viewed ids are the anchored slots, only while their panels are docked", () => {
  assert.deepEqual(anchorsOnScreen(["A", null, "C"], true), ["A", "C"])
  // Narrow screens: the panes unmount and stop counting, the slots are kept.
  assert.deepEqual(anchorsOnScreen(["A", null, "C"], false), [])
  assert.deepEqual(anchorsOnScreen(NO_ANCHORS, true), [])
})

test("a route to an anchored discussion focuses its pane and keeps the centre", () => {
  const anchored = new Set(["B"])
  const order = ["B", "A", "C"]
  // List click, search, deep link, back/forward, notification: all arrive as a request.
  assert.deepEqual(routeCentre({ requested: "B", centre: "A", order, anchored, cleared: false }),
    { requested: "A", fallback: "A", locked: "B", vacated: false })
  // An empty centre stays empty.
  assert.deepEqual(routeCentre({ requested: "B", centre: null, order, anchored, cleared: true }),
    { requested: null, fallback: null, locked: "B", vacated: false })
  // A reload deep-linking an anchored id: nothing to keep, the centre falls back past the anchors.
  assert.deepEqual(routeCentre({ requested: "B", centre: null, order, anchored, cleared: false }),
    { requested: null, fallback: "A", locked: "B", vacated: false })
  // Anything else routes as today.
  assert.deepEqual(routeCentre({ requested: "C", centre: "A", order, anchored, cleared: false }),
    { requested: "C", fallback: "A", locked: null, vacated: false })
  assert.deepEqual(routeCentre({ requested: "C", centre: "A", order, anchored: new Set(), cleared: false }),
    { requested: "C", fallback: "B", locked: null, vacated: false })
})

test("a centre whose discussion is anchored empties instead of showing it twice", () => {
  const anchored = new Set(["A"])
  assert.deepEqual(routeCentre({ requested: "A", centre: "A", order: ["A", "B"], anchored, cleared: false }),
    { requested: null, fallback: null, locked: "A", vacated: true })
  // Emptied on purpose: no fallback until something is picked.
  assert.deepEqual(routeCentre({ requested: null, centre: null, order: ["A", "B"], anchored, cleared: true }),
    { requested: null, fallback: null, locked: null, vacated: false })
})

test("the focused pane owns push-to-talk and composer autofocus; the others get neither", () => {
  assert.equal(focusedPane(null, "A", ["B", "C"]), "A")
  assert.equal(focusedPane("B", "A", ["B", "C"]), "B")
  assert.equal(focusedPane("A", "A", ["B"]), "A")
  // A pane that left the screen hands focus back to the centre.
  assert.equal(focusedPane("D", "A", ["B"]), "A")
  assert.equal(focusedPane(null, null, ["B", "C"]), "B")
  assert.equal(focusedPane(null, null, []), null)

  assert.deepEqual(paneInputProps(true, "F13"), { pushToTalkKey: "F13", autoFocusMode: undefined })
  assert.deepEqual(paneInputProps(false, "F13"), { pushToTalkKey: null, autoFocusMode: "never" })
  const panes = ["A", "B", "C"]
  const focused = focusedPane("C", "A", ["B", "C"])
  assert.deepEqual(panes.map(id => paneInputProps(id === focused, "F13").pushToTalkKey), [null, null, "F13"])
})

test("the Anchor menu item: enabled with a free slot, disabled with a reason otherwise", () => {
  assert.deepEqual(anchorMenuState(NO_ANCHORS, "A"), { enabled: true, reason: null })
  assert.deepEqual(anchorMenuState(["A", null, null], "A"), { enabled: false, reason: "alreadyAnchored" })
  assert.deepEqual(anchorMenuState(["A", "B", "C"], "D"), { enabled: false, reason: "anchorSlotsFull" })
  assert.deepEqual(anchorMenuState(["A", "B", "C"], "B"), { enabled: false, reason: "alreadyAnchored" })
  // A host too old to anchor: always disabled, with that reason first.
  assert.deepEqual(anchorMenuState(NO_ANCHORS, "A", false), { enabled: false, reason: "anchorsUnavailable" })
  assert.deepEqual(anchorMenuState(["A", null, null], "A", false), { enabled: false, reason: "anchorsUnavailable" })
})

test("a press on the row's own button drags it; a press on a control inside it does not move the handle", () => {
  const element = (name: string, parent: FakeElement | null): FakeElement => ({
    name,
    parent,
    closest(selector) {
      for (let node: FakeElement | null = this; node; node = node.parent) if (selector.split(",").includes(node.name)) return node
      return null
    },
    contains(other) {
      for (let node: FakeElement | null = other; node; node = node.parent) if (node === this) return true
      return false
    },
  })
  const container = element("div", null)
  const row = element("row", container)
  const title = element("span", row)
  const menu = element("menu", row)
  const press = (target: FakeElement) => ({ button: 0, isPrimary: true, pointerId: 1, clientX: 5, clientY: 6, target, currentTarget: container }) as never
  assert.equal(pressOnSurface(press(title), "row").currentTarget, row)
  assert.equal(pressOnSurface(press(menu), "row").currentTarget, row)
  assert.equal(pressOnSurface(press(container), "row").currentTarget, container)
  assert.deepEqual({ ...pressOnSurface(press(title), "row"), currentTarget: null, target: null },
    { button: 0, isPrimary: true, pointerId: 1, clientX: 5, clientY: 6, currentTarget: null, target: null })
})

interface FakeElement {
  name: string
  parent: FakeElement | null
  closest(selector: string): FakeElement | null
  contains(other: FakeElement): boolean
}

test("a pane moving in from another window is recognised by its panel id and carries only a discussion id", () => {
  for (const slot of [0, 1, 2]) assert.equal(isAnchorPanelId(anchorPanelId(slot)), true)
  for (const id of ["nova:anchor:", "nova:anchor:x", "nova:artifacts", "codered:anchor:0", " nova:anchor:0"]) assert.equal(isAnchorPanelId(id), false, id)
  assert.equal(transferredDiscussionId({ discussionId: "art-review" }), "art-review")
  for (const payload of [undefined, null, "art-review", {}, { discussionId: "" }, { discussionId: 7 }, { discussionId: "x".repeat(129) }]) {
    assert.equal(transferredDiscussionId(payload), null, JSON.stringify(payload))
  }
})

test("a discussion moving in is an anchored pane or another window's centre", () => {
  assert.equal(isDiscussionTransferId(CENTRE_TRANSFER_ID), true)
  assert.equal(isDiscussionTransferId(anchorPanelId(2)), true)
  for (const id of ["nova:artifacts", "nova:centre:1", "centre", "list"]) assert.equal(isDiscussionTransferId(id), false, id)
})
