import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { wrapUpStep } from "./discussion-state-action.ts"
import { summaryAction, type DiscussionSummary } from "./discussion-summaries.ts"

test("wrap_up closes only after the turn it started was seen running and ended idle", () => {
  assert.deepEqual(wrapUpStep("sent", "idle"), { next: "wait", phase: "sent" })
  assert.deepEqual(wrapUpStep("sent", "thinking"), { next: "wait", phase: "working" })
  assert.deepEqual(wrapUpStep("working", "thinking"), { next: "wait", phase: "working" })
  assert.deepEqual(wrapUpStep("working", "idle"), { next: "close" })
})

test("wrap_up is given up when the session stops or the discussion goes away: nothing proves the outcome was recorded", () => {
  for (const status of ["stopped", "archived", "archiving", undefined] as const) {
    assert.deepEqual(wrapUpStep("working", status), { next: "cancel" }, String(status))
    assert.deepEqual(wrapUpStep("sent", status), { next: "cancel" }, String(status))
  }
})

test("summaryAction reads a well-formed action and refuses a broken or absent one", () => {
  const of = (action: unknown) => ({ text: { action } }) as unknown as DiscussionSummary
  assert.deepEqual(summaryAction(of({ kind: "send", label: " Retry it ", message: " Retry. " })), { kind: "send", label: "Retry it", message: "Retry." })
  assert.equal(summaryAction(of(undefined)), null)
  assert.equal(summaryAction(of(null)), null)
  assert.equal(summaryAction(of({ kind: "archive", label: "x", message: "y" })), null)
  assert.equal(summaryAction(of({ kind: "send", label: "", message: "y" })), null)
  assert.equal(summaryAction(null), null)
})

test("ChatView sends through the composer's path and closes through the archive path", () => {
  const source = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8")
  assert.match(source, /await sendMessage\(id, action\.message\)/)
  assert.match(source, /handleCloseDiscussion\(wrapUp\.id\)/)
})

import { lastPersonRequest, retryLabel } from "./last-person-request.ts"
import type { MessageBlock } from "@redbamboo/chat"

const block = (role: "user" | "assistant", content: string, extra: Partial<MessageBlock> = {}) =>
  ({ id: content, role, timestamp: "t", parts: [{ type: "text", content }], ...extra }) as unknown as MessageBlock

test("Retry resends the person's own last message, never an Agent's event or an assistant reply", () => {
  const blocks = [
    block("user", "Render the forest raider animation at 60 fps"),
    block("assistant", "Working on it"),
    block("user", "<nova-event source=\"mail\">A newsletter</nova-event>"),
    block("user", "from another agent", { senderAgentId: "a2" }),
    block("assistant", "Error: provider stopped"),
  ]
  assert.equal(lastPersonRequest(blocks), "Render the forest raider animation at 60 fps")
  assert.equal(lastPersonRequest([block("assistant", "hi")]), null)
  assert.equal(lastPersonRequest([]), null)
})

test("the retry label names the request in a few words and fits one short line", () => {
  assert.equal(retryLabel("Summarise the S8 lane"), "Retry “Summarise the S8 lane”")
  assert.equal(retryLabel("Render the forest raider animation at 60 fps"), "Retry “Render the forest raider animation…”")
  assert.equal(retryLabel(null), "Retry the last request")
  assert.equal(retryLabel("  \n "), "Retry the last request")
  for (const text of ["x".repeat(300), "Supercalifragilisticexpialidocious ".repeat(6), "a b c d e f g h"])
    assert.ok(retryLabel(text).length <= 48, retryLabel(text))
})
