import test from "node:test"
import assert from "node:assert/strict"
import { openVoiceTranscript, recordVoiceEvent } from "../hooks/voice-session-events.ts"
import { projectVoiceMessages } from "./voice-session-messages.ts"

const timestamp = "2026-12-08T15:41:00Z"
const input = "session.input_transcript.delta"
const output = "session.output_transcript.delta"

test("separate same-speaker captions, event deduplication and exact barge-in stay in chat order", () => {
  let state = openVoiceTranscript(1)
  const apply = (event: Record<string, unknown>) => { state = recordVoiceEvent(state, event, 1, timestamp) }
  apply({ type: input, event_id: "e1", caption_id: "u1", caption_final: true, delta: "First question" })
  apply({ type: input, event_id: "e2", caption_id: "u2", caption_final: true, delta: "Second question" })
  const spoken = { type: output, event_id: "e3", caption_id: "s1", delegation_id: "d2", delta: "Already spoken." }
  apply(spoken)
  apply(spoken)
  apply({ type: "session.output_transcript.ended", event_id: "e4", caption_id: "s1", delegation_id: "d2", caption_reason: "barge_in" })
  apply({ type: "session.delegation.cancelled", event_id: "e5", delegation_id: "d2", caption_reason: "barge_in" })
  apply({ ...spoken, event_id: "e6", caption_id: "late", delta: "Stale" })
  apply({ type: "session.delegation.cancelled", event_id: "e7", delegation_id: "d1", caption_reason: "new_delegation" })
  apply({ type: output, event_id: "e8", caption_id: "s2", delegation_id: "d3", caption_final: true, delta: "Recovered." })
  assert.deepEqual(projectVoiceMessages(state.rows, () => []).map(block => block.parts[0]?.content), [
    "First question", "Second question", "Already spoken.", "Reply interrupted", "Recovered.",
  ])
  assert.equal(state.rows[2]?.role === "assistant" && state.rows[2].final, true)
  assert.equal(projectVoiceMessages(state.rows, () => [])[3]?.parts[0]?.toolName, "event:voice-session")
})

test("interrupted progress leaves the same Sol delegation eligible for its final answer", () => {
  let state = openVoiceTranscript(1)
  const apply = (event: Record<string, unknown>) => { state = recordVoiceEvent(state, event, 1, timestamp) }
  apply({ type: output, caption_id: "ack", caption_final: true, caption_reason: "acknowledgment", delegation_id: "dune", delta: "I'll check the listings." })
  apply({ type: "session.output_transcript.ended", caption_id: "progress", delegation_id: "dune", caption_reason: "barge_in" })
  apply({ type: output, caption_id: "progress", delegation_id: "dune", delta: "Unheard progress." })
  apply({ type: output, caption_id: "result", caption_final: true, delegation_id: "dune", delta: "The regular release starts Thursday." })
  assert.deepEqual(projectVoiceMessages(state.rows, () => []).map(block => block.parts[0]?.content), [
    "I'll check the listings.", "Reply interrupted", "The regular release starts Thursday.",
  ])
})

test("a replacement preserves the visible transcript, rejects the old transport and supports legacy captions", () => {
  const old = recordVoiceEvent(openVoiceTranscript(1), {
    type: output, caption_id: "s1", delta: "Prior", event_id: "same-remote-id",
  }, 1, timestamp)
  const replacement = openVoiceTranscript(2, old)
  const late = recordVoiceEvent(replacement, { type: output, caption_id: "s1", delta: "Late" }, 1, timestamp)
  assert.equal(late, replacement)
  const legacy = recordVoiceEvent(replacement, { type: output, delta: "Current caption", event_id: "same-remote-id" }, 2, timestamp)
  assert.equal(legacy.legacy, true)
  assert.equal(legacy.captions.assistant, "Current caption")
  assert.deepEqual(projectVoiceMessages(legacy.rows, () => []).map(block => block.parts[0]?.content), ["Prior"])
  assert.equal(legacy.rows[0]?.role === "assistant" && legacy.rows[0].final, true)
})


test("replies follow audio preview revisions and settle once without a second reveal", () => {
  let state = openVoiceTranscript(1)
  const apply = (type: string, delta: string, extra = {}) => {
    state = recordVoiceEvent(state, { type, caption_id: "speech", delta, ...extra }, 1, timestamp)
  }
  const preview = "session.output_transcript.preview"
  apply(preview, "Hel")
  apply(preview, "Hello")
  assert.equal(state.announcement, "")
  let parts = projectVoiceMessages(state.rows, () => [])[0].parts
  assert.deepEqual(parts, [{ type: "text", content: "Hello", isPartial: false }])

  apply(output, "Hello. ")
  apply(preview, "Second")
  assert.equal(state.captions.assistant, "Hello. Second")
  apply(output, "Second sentence.", { caption_final: true })
  apply(preview, "Late packet")
  assert.equal(state.rows.length, 1)
  assert.equal(state.announcement, "Hello. Second sentence.")
  assert.equal(projectVoiceMessages(state.rows, () => [])[0].parts[0].content, "Hello. Second sentence.")
})
