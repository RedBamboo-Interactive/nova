import { test } from "node:test"
import assert from "node:assert/strict"
import { DISCUSSION_PANEL_MIME, DiscussionPanelTransfer } from "./discussion-panel-transfer.ts"

function fixture() {
  const listeners: EventTarget[] = []
  const events: (() => void)[] = []
  const channel = () => {
    const target = new EventTarget()
    listeners.push(target)
    return {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
      postMessage: (data: unknown) => {
        for (const other of listeners) if (target !== other) {
          events.push(() => other.dispatchEvent(new MessageEvent("message", { data })))
        }
      },
    }
  }
  const source = new DiscussionPanelTransfer(channel(), "source", () => "token")
  const target = new DiscussionPanelTransfer(channel(), "target", () => "target-token")
  const payload = new Map<string, string>()
  const data = {
    effectAllowed: "",
    types: [] as string[],
    setData(type: string, value: string) {
      this.types.push(type)
      payload.set(type, value)
    },
    getData: (type: string) => payload.get(type) ?? "",
  } as unknown as DataTransfer
  return {
    source, target, data,
    flush: () => { while (events.length) events.shift()!() },
    dispose: () => { source.dispose(); target.dispose() },
  }
}

test("the destination docks before the source removes the discussion", t => {
  const f = fixture()
  t.after(f.dispose)
  const actions: string[] = []
  f.source.start(f.data, "art-review", () => actions.push("remove source"))
  assert.equal(f.source.canDrop(f.data), false)
  assert.equal(f.target.canDrop(f.data), true)
  f.target.drop(f.data, id => { actions.push("dock " + id); return true })
  assert.deepEqual(actions, [])
  f.flush()
  assert.deepEqual(actions, ["dock art-review", "remove source"])
  assert.equal(f.source.canDrop(f.data), true)
})

test("a declined or cancelled drop leaves the source intact", t => {
  const f = fixture()
  t.after(f.dispose)
  let removed = false
  f.source.start(f.data, "art-review", () => { removed = true })
  f.target.drop(f.data, () => false)
  f.source.end()
  f.flush()
  assert.equal(removed, false)
})

test("drag data without a live offer cannot create a panel", t => {
  const f = fixture()
  t.after(f.dispose)
  f.data.setData(DISCUSSION_PANEL_MIME, JSON.stringify({ source: "another-tab", token: "fake", id: "art-review" }))
  let added = false
  f.target.drop(f.data, () => { added = true; return true })
  f.flush()
  assert.equal(added, false)
})

test("the receiving window has the title during protected native drag and clears it on cancel", t => {
  const f = fixture()
  t.after(f.dispose)
  f.source.start(f.data, "art-review", () => assert.fail("cancelled"), "Art review")
  const protectedDrag = { types: f.data.types }
  assert.equal(f.target.previewTitle(protectedDrag), undefined)
  f.flush()
  assert.equal(f.target.previewTitle(protectedDrag), "Art review")
  assert.equal(f.target.previewTitle({ types: [DISCUSSION_PANEL_MIME] }), undefined)
  f.source.end()
  f.flush()
  assert.equal(f.target.previewTitle(protectedDrag), undefined)
})
