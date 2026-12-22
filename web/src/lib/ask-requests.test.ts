import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { AskRequestStore, askInDialog } from "./ask-requests.ts"
import { MAX_LINKED_DRAFT_LENGTH } from "./new-discussion-draft.ts"

const file = (name: string, content = "x") => new File([content], name, { type: "application/pdf", lastModified: 1 })
const shown = (store: AskRequestStore) => askInDialog(store.getSnapshot())
const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n")

test("an ask opens the dialog with its text cleaned as a linked draft and its files as they are", () => {
  const store = new AskRequestStore()
  const statement = file("statement.pdf")
  store.receive({ text: "  About Spending​ <nova-context>hidden</nova-context>\r\n", files: [statement, "not a file", null] })
  assert.equal(shown(store)?.text, "About Spending hidden")
  assert.deepEqual(shown(store)?.files, [statement])

  const long = new AskRequestStore()
  long.receive({ text: "a".repeat(MAX_LINKED_DRAFT_LENGTH + 5) })
  assert.equal(shown(long)?.text.length, MAX_LINKED_DRAFT_LENGTH)
})

test("a missing or malformed detail still opens an empty ask", () => {
  for (const detail of [undefined, null, "text", { text: 3, files: "x" }]) {
    const store = new AskRequestStore()
    store.receive(detail)
    assert.equal(shown(store)?.text, "")
    assert.deepEqual(shown(store)?.files, [])
  }
})

test("cancel leaves nothing behind", () => {
  const store = new AskRequestStore()
  store.receive({ text: "one" })
  store.cancel()
  assert.deepEqual(store.getSnapshot(), { queue: [], creating: false, pageDialogOpen: false })
})

test("a repeated ask and a double Go create one discussion", async () => {
  const store = new AskRequestStore()
  store.receive({ text: "one", files: [file("a.pdf")] })
  store.receive({ text: "one", files: [file("a.pdf")] })
  let created = 0
  let finish!: () => void
  const create = () => { created++; return new Promise<void>(resolve => { finish = resolve }) }
  const first = store.start(create)
  const second = store.start(create)
  // The picker reports a close right after a choice: the ask stays until its discussion exists.
  store.cancel()
  store.receive({ text: "one", files: [file("a.pdf")] })
  assert.equal(shown(store), null)
  finish()
  await Promise.all([first, second])
  assert.equal(created, 1)
  assert.deepEqual(store.getSnapshot().queue, [])
})

test("a failed creation puts the same ask back in the dialog", async () => {
  const store = new AskRequestStore()
  store.receive({ text: "one", files: [file("a.pdf")] })
  const asked = shown(store)
  await assert.rejects(store.start(async () => { throw new Error("offline") }), /offline/)
  assert.equal(shown(store), asked)
})

test("another ask made while one is being created waits for it, and is not lost", async () => {
  const store = new AskRequestStore()
  store.receive({ text: "one" })
  await store.start(async () => {
    store.receive({ text: "two" })
    assert.equal(shown(store), null)
  })
  assert.equal(shown(store)?.text, "two")
})

test("an ask waits while Nova's page shows its own dialog, and that page opens none over an ask", () => {
  const store = new AskRequestStore()
  const release = store.holdForPageDialog()
  store.receive({ text: "one" })
  assert.equal(shown(store), null)
  release()
  assert.equal(shown(store)?.text, "one")

  const page = read("../components/layout/app-shell.tsx")
  assert.match(page, /if \(!askInDialog\(askRequests\.getSnapshot\(\)\)\) setPickerOpen\(true\)/)
  assert.match(page, /useLayoutEffect\(\(\) => pickerOpen \? askRequests\.holdForPageDialog\(\) : undefined, \[pickerOpen\]\)/)
})

test("the ask service runs in every app, and lists the discussion before it anchors it", () => {
  assert.match(read("../plugin.ts"), /createElement\(NovaAskService\)/)
  const service = read("../components/nova-ask.tsx")
  assert.ok(service.indexOf("upsertDiscussion(discussion)") < service.indexOf(".anchor(discussion.id)"))
  assert.ok(service.indexOf("composerHandoffs.put(") < service.indexOf(".anchor(discussion.id)"))
})
