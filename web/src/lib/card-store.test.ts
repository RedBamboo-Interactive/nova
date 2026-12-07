import test from "node:test"
import assert from "node:assert/strict"
import { composeCardSend, createCardStore, type CardKey, type CardRecord, type CardStoreDeps, type CardWrite } from "./card-store.ts"

const KEY: CardKey = { messageKey: "turn-1", blockKey: "1a2b3c4d" }
const format = (values: Record<string, unknown>) => Object.entries(values).map(([k, v]) => `${k} = ${v}`).join(", ")
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

function world(stored: CardRecord[] = [], overrides: Partial<CardStoreDeps> = {}) {
  const puts: { key: CardKey; body: CardWrite }[] = []
  const replies: string[] = []
  const errors: string[] = []
  let revision = Math.max(0, ...stored.map((record) => record.revision))
  const store = createCardStore({
    discussionId: "disc1234",
    clientId: "tab-1",
    load: async () => stored,
    put: async (key, body) => {
      puts.push({ key, body })
      revision++
      return { ...key, state: body.state, revision, changedAt: "2026-12-08T10:00:00Z", sentAt: body.sent ? "2026-12-08T10:00:01Z" : null }
    },
    reply: (text) => { replies.push(text) },
    format,
    onError: (title) => { errors.push(title) },
    delayMs: 20,
    now: () => new Date("2026-12-08T10:00:01Z"),
    ...overrides,
  })
  return { store, puts, replies, errors }
}

test("cards read as loading until the discussion's cards are in, then stored state is remote", async () => {
  const { store } = world([{ ...KEY, state: { $look: "Plum" }, revision: 3 }])
  assert.equal(store.get(KEY), "loading")
  await tick()
  assert.deepEqual(store.get(KEY), { state: { $look: "Plum" }, revision: 3, changedAt: undefined, sentAt: undefined, remote: true })
  assert.equal(store.get({ messageKey: "turn-1", blockKey: "ffffffff" }), undefined)
})

test("changes are debounced into one write and stay local, not remote", async () => {
  const { store, puts } = world()
  await tick()
  store.save(KEY, { $look: "Plum" }, { title: "Look", library: "leaf-cards@1" })
  store.save(KEY, { $look: "Cobalt" }, { title: "Look", library: "leaf-cards@1" })
  assert.equal(puts.length, 0)
  await tick(40)
  assert.deepEqual(puts.map((put) => put.body), [{ state: { $look: "Cobalt" }, title: "Look", library: "leaf-cards@1", sent: false, clientId: "tab-1" }])
  const entry = store.get(KEY)
  assert.ok(entry && entry !== "loading")
  assert.equal(entry.remote, false)
  assert.equal(entry.revision, 1)
})

test("a card re-reporting its stored state writes nothing", async () => {
  const { store, puts } = world([{ ...KEY, state: { $look: "Plum" }, revision: 2 }])
  await tick()
  store.save(KEY, { $look: "Plum" }, { title: "Look", library: "leaf-cards@1" })
  await tick(40)
  assert.equal(puts.length, 0)
})

test("Send writes the latest state as sent and posts the person's message with the values", async () => {
  const { store, puts, replies } = world()
  await tick()
  store.save(KEY, { $look: "Cobalt", $accent: "#c74b7a" }, { title: "Tomorrow's look", library: "leaf-cards@1" })
  store.send(KEY, { message: "Go with this one", title: "Tomorrow's look", values: { look: "Cobalt", accent: "#c74b7a" }, context: null })
  await tick(40)
  assert.equal(puts.length, 1, "the pending change is folded into the send")
  assert.equal(puts[0]!.body.sent, true)
  assert.deepEqual(puts[0]!.body.state, { $look: "Cobalt", $accent: "#c74b7a" })
  assert.deepEqual(replies, ["Go with this one\n\n> Tomorrow's look: look = Cobalt, accent = #c74b7a"])
  const entry = store.get(KEY)
  assert.ok(entry && entry !== "loading")
  assert.equal(entry.sentAt, "2026-12-08T10:00:01Z")
})

test("Send without any change still carries the values the card shows", async () => {
  const { store, puts } = world()
  await tick()
  store.send(KEY, { message: "This", title: "Look", values: { look: "Plum" }, context: undefined })
  await tick()
  assert.deepEqual(puts[0]!.body.state, { $look: "Plum" })
})

test("the values line is visible, context included and bounded", () => {
  assert.equal(composeCardSend({ message: " Go ", title: "T", values: {}, context: null }, format), "Go\n\n> T")
  assert.equal(composeCardSend({ message: "Go", title: "T", values: { a: 1 }, context: { id: 42 } }, format), "Go\n\n> T: a = 1 · {\"id\":42}")
  const long = composeCardSend({ message: "", title: "T", values: {}, context: "x".repeat(500) }, format)
  assert.equal(long, `> T · ${"x".repeat(199)}…`)
})

test("another client's newer state replaces the card's; this tab's own echo and stale events do not", async () => {
  const { store } = world([{ ...KEY, state: { $look: "Plum" }, revision: 3 }])
  await tick()
  let notified = 0
  store.subscribe(() => { notified++ })

  store.applyRemote({ discussionId: "disc1234", ...KEY, state: { $look: "Mine" }, revision: 9, clientId: "tab-1" })
  store.applyRemote({ discussionId: "other", ...KEY, state: { $look: "Elsewhere" }, revision: 9, clientId: "tab-2" })
  store.applyRemote({ discussionId: "disc1234", ...KEY, state: { $look: "Old" }, revision: 2, clientId: "tab-2" })
  assert.equal(notified, 0)

  store.applyRemote({ discussionId: "disc1234", ...KEY, state: { $look: "Graphite" }, revision: 4, clientId: "tab-2" })
  const entry = store.get(KEY)
  assert.ok(entry && entry !== "loading")
  assert.deepEqual(entry.state, { $look: "Graphite" })
  assert.equal(entry.remote, true)
  assert.equal(notified, 1)
})

test("a change waiting to be written wins over a remote event", async () => {
  const { store, puts } = world()
  await tick()
  store.save(KEY, { $look: "Mine" }, { title: "Look", library: "leaf-cards@1" })
  store.applyRemote({ discussionId: "disc1234", ...KEY, state: { $look: "Theirs" }, revision: 5, clientId: "tab-2" })
  const entry = store.get(KEY)
  assert.ok(entry && entry !== "loading")
  assert.deepEqual(entry.state, { $look: "Mine" })
  await tick(40)
  assert.deepEqual(puts[0]!.body.state, { $look: "Mine" })
})

test("flush writes what is waiting, and a failed write is reported", async () => {
  const { store, errors } = world([], { put: async () => { throw new Error("offline") } })
  await tick()
  store.save(KEY, { $look: "Plum" }, { title: "Look", library: "leaf-cards@1" })
  await store.flush()
  assert.deepEqual(errors, ["Card choice not saved"])
})
