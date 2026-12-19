import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { wrapUpStep } from "./discussion-state-action.ts"
import { discussionState } from "./discussion-state.ts"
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

test("the pane actions send through the composer's path and close through the host's archive path", () => {
  const source = readFileSync(new URL("../hooks/use-pane-services.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.match(source, /await sendMessage\(id, action\.message\)/)
  assert.match(source, /closeDiscussion\(wrapUp\.id\)/)
  const chatView = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.match(chatView, /closeDiscussion: handleCloseDiscussion/)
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

test("the state action handler re-reads what it closes over, so a retry never resends an old request", () => {
  const runnerSource = readFileSync(new URL("../hooks/use-pane-services.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  const source = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  // Any pane's action runs through one runner; the centre's handler hands it the centre's current messages.
  const runner = runnerSource.indexOf("const runStateAction = useCallback(")
  const runnerEnd = runnerSource.indexOf("\n  }, [", runner)
  const runnerDeps = runnerSource.slice(runnerEnd, runnerSource.indexOf("])", runnerEnd))
  for (const name of ["navigate", "selectDiscussion", "sendMessage"]) assert.ok(runnerDeps.includes(name), name)
  const centre = source.indexOf("const handleStateAction = useCallback(")
  assert.match(source.slice(centre, centre + 400),
    /await runStateAction\(activeDiscussionId, activeMessages, action\)\n  \}, \[activeDiscussionId, activeMessages, runStateAction\]\)/)
})

test("a wrap-up interrupted before its close leaves the discussion open and Done, with its button", () => {
  // The close only ever runs from wrapUpStep's "close"; anything else (a stop, a vanished discussion, a tab that
  // never gets to run the effect) leaves the discussion as it was: Done, button available, nothing archived.
  assert.deepEqual(wrapUpStep("sent", "stopped"), { next: "cancel" })
  assert.deepEqual(wrapUpStep("working", undefined), { next: "cancel" })
  const done = discussionState({ discussion: { id: "a", status: "idle", sessionId: "s", lastActivity: "2026-11-28T09:00:00.000Z" } as never,
    summaryView: { discussionId: "a", enabled: true, version: "x", stale: false, summary: { version: "v", source: "fast", updatedAt: "2026-11-28T09:01:00.000Z",
      sessionId: "s", basisActivity: "2026-11-28T09:00:00.000Z", text: { status: "complete", label: "Shipped", overview: "o", nextStep: null, userAction: null,
        action: { kind: "wrap_up", label: "Record the outcome and close", message: "Record." } } } } })
  assert.deepEqual([done.kind, done.action?.kind], ["done", "wrap_up"])
})
