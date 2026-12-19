import { test } from "node:test"
import assert from "node:assert/strict"
import { AnchorSlotStore } from "./anchor-slot-store.ts"
import { ANCHOR_STORAGE_KEY, NO_ANCHORS } from "./anchor-slots.ts"

function memoryStorage(initial?: Record<string, string>) {
  const values = new Map(Object.entries(initial ?? {}))
  const writes: string[] = []
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); writes.push(value) },
  } as unknown as Storage
  return { storage, values, writes }
}

test("the store reads the stored slots once and keeps the same key and format", () => {
  const { storage, values } = memoryStorage({ [ANCHOR_STORAGE_KEY]: JSON.stringify({ version: 1, slots: ["A", null, "C"] }) })
  const store = new AnchorSlotStore(() => storage)
  assert.deepEqual(store.read(), ["A", null, "C"])
  assert.equal(store.read(), store.read())
  assert.equal(ANCHOR_STORAGE_KEY, "nova-anchors")
  store.assign(1, "B")
  assert.deepEqual(JSON.parse(values.get("nova-anchors")!), { version: 1, slots: ["A", "B", "C"] })
})

test("unreadable or missing storage means no anchors, and a blocked write keeps the slots for the session", () => {
  assert.deepEqual(new AnchorSlotStore(() => null).read(), NO_ANCHORS)
  assert.deepEqual(new AnchorSlotStore(() => memoryStorage({ [ANCHOR_STORAGE_KEY]: "{nope" }).storage).read(), NO_ANCHORS)
  const blocked = new AnchorSlotStore(() => ({ getItem: () => null, setItem: () => { throw new Error("full") } }) as unknown as Storage)
  assert.equal(blocked.anchor("A"), true)
  assert.deepEqual(blocked.read(), ["A", null, null])
})

test("assign, anchor, free and keep follow the slot rules and report whether anything changed", () => {
  const { storage, writes } = memoryStorage()
  const store = new AnchorSlotStore(() => storage)
  assert.equal(store.anchor("A"), true)
  assert.equal(store.anchor("A"), false)
  assert.equal(store.assign(0, "B"), false)
  assert.equal(store.assign(2, "C"), true)
  assert.deepEqual(store.read(), ["A", null, "C"])
  assert.equal(store.anchor("D"), true)
  assert.equal(store.anchor("E"), false)
  store.free(1)
  store.keep(id => id !== "A")
  assert.deepEqual(store.read(), [null, null, "C"])
  const before = writes.length
  store.keep(() => true)
  store.free(0)
  assert.equal(writes.length, before)
})

test("concurrent readers share one snapshot, each is told once per change, and one write lands per change", () => {
  const { storage, writes } = memoryStorage()
  const store = new AnchorSlotStore(() => storage)
  const seenByPage: unknown[] = []
  const seenByPanes: unknown[] = []
  const stopPage = store.subscribe(() => seenByPage.push(store.getSnapshot()))
  const stopPanes = store.subscribe(() => seenByPanes.push(store.getSnapshot()))

  // The page anchors (drag or menu); the panes service frees one on archive: both see the same slots.
  store.anchor("A")
  store.anchor("B")
  store.keep(id => id !== "A")
  assert.equal(seenByPage.length, 3)
  assert.equal(seenByPanes.length, 3)
  assert.deepEqual(seenByPage, seenByPanes)
  seenByPage.forEach((slots, index) => assert.equal(slots, seenByPanes[index]))
  assert.deepEqual(store.getSnapshot(), [null, "B", null])
  assert.equal(writes.length, 3)

  stopPage()
  store.anchor("C")
  assert.equal(seenByPage.length, 3)
  assert.equal(seenByPanes.length, 4)
  stopPanes()
})
