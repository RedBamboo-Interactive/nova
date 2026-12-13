import test from "node:test"
import assert from "node:assert/strict"
import { applyVoiceActivity, openVoiceTranscript, recordVoiceEvent } from "../hooks/voice-session-events.ts"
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

test("interrupted progress leaves the same work item eligible for its final answer", () => {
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

test("parallel call message details distinguish fast replies from spoken work results", () => {
  let state = openVoiceTranscript(1)
  state = recordVoiceEvent(state, {
    type: output, caption_id: "fast", caption_final: true, delta: "I hear you.",
  }, 1, timestamp, true)
  state = recordVoiceEvent(state, {
    type: output, caption_id: "result", caption_final: true, delta: "I found the answer.",
    delegation_id: "d1",
  }, 1, timestamp, true)
  assert.deepEqual(projectVoiceMessages(state.rows, () => []).map(block => block.metadata?.voiceReply),
    ["Fast reply", "Spoken from background work"])
})

test("independent work shows real tools without a synthetic activity row", () => {
  let state = recordVoiceEvent(openVoiceTranscript(1), {
    type: "session.delegation.created", delegation: { id: "work" }, background_work: true,
  }, 1, timestamp)
  assert.deepEqual(projectVoiceMessages(state.rows, () => []), [])
  state = applyVoiceActivity(state, 1, [{
    id: "work", state: "pending", complete: false,
    records: [{ id: 1, role: "assistant", eventType: "tool_use", timestamp }],
  }])
  const parts = [{ type: "tool_use" as const, content: "Read evidence", toolUseId: "read" }]
  assert.deepEqual(projectVoiceMessages(state.rows, () => [{
    id: "tool", role: "assistant", timestamp, parts,
  }])[0].parts, parts)
})

test("the first visible acknowledgment places matching work activity after speech", () => {
  let state = openVoiceTranscript(1)
  const apply = (event: Record<string, unknown>, at = timestamp) => { state = recordVoiceEvent(state, event, 1, at) }
  const startWork = (id: string) => apply({ type: "session.delegation.created", delegation: { id } })
  const ack = { type: "session.output_transcript.preview", caption_id: "ack", caption_reason: "acknowledgment", delegation_id: "d1" }
  const d1 = "voice:1:activity:d1"
  const d2 = "voice:1:activity:d2"

  apply({ type: input, caption_id: "question", caption_final: true, delta: "Okay, try now." })
  startWork("d1")
  startWork("d2")
  assert.equal(state.rows[1].id, d1)

  const speechAt = "2026-12-08T15:41:03Z"
  apply({ ...ack, delta: "I" }, speechAt)
  assert.deepEqual(state.rows.map(row => row.id), ["voice:1:user:question", d2, "voice:1:assistant:ack", d1])
  assert.equal(projectVoiceMessages(state.rows, () => [])[1].parts[0].content, "I")

  const record = { id: 1, role: "assistant", eventType: "tool_use", timestamp }
  state = applyVoiceActivity(state, 1, [{ id: "d1", state: "pending", complete: false, records: [record] }])
  const tools = [
    { type: "tool_use" as const, content: "Read evidence", toolUseId: "read" },
    { type: "tool_result" as const, content: "Found", toolUseId: "read" },
  ]
  const blocks = () => projectVoiceMessages(state.rows, records => records.length
    ? [{ id: "tools", role: "assistant", timestamp, parts: tools }] : [])
  assert.equal(blocks()[2].id, d1)
  assert.equal(blocks()[2].timestamp, speechAt)
  assert.deepEqual(blocks()[2].parts, tools)

  apply({ ...ack, delta: "I'll check" })
  apply({ ...ack, type: output, delta: "I'll check.", caption_final: true })
  apply({ ...ack, delta: "Late duplicate" })
  apply({ type: output, caption_id: "progress", caption_reason: "progress", delegation_id: "d2", delta: "Still working.", caption_final: true })
  apply({ type: output, caption_id: "answer", delegation_id: "d1", delta: "Here it is.", caption_final: true })
  assert.deepEqual(blocks().map(block => block.parts[0].content), [
    "Okay, try now.", "I'll check.", "Read evidence", "Still working.", "Here it is.",
  ])
})

test("older activity events without tool records render only spoken captions", () => {
  let state = openVoiceTranscript(1)
  const events = [
    { type: "session.delegation.created", delegation: { id: "d1" } },
    { type: output, caption_id: "progress", caption_reason: "progress", delegation_id: "d1", delta: "Still working." },
    { type: output, caption_id: "answer", delegation_id: "d1", delta: "Here it is." },
  ]
  for (const event of events) state = recordVoiceEvent(state, event, 1, timestamp)
  assert.deepEqual(projectVoiceMessages(state.rows, () => []).map(block => block.parts[0].content), [
    "Still working.", "Here it is.",
  ])
})

test("late activity goes below earlier speech and results stay with their invocation", () => {
  let state = openVoiceTranscript(1)
  const at = (second: string) => "2026-12-12T18:25:" + second + "Z"
  const say = (id: string, reason: string, text: string, second: string) => {
    state = recordVoiceEvent(state, { type: output, caption_id: id, caption_reason: reason,
      delegation_id: "d1", caption_final: true, delta: text, occurred_at: at(second) },
      1, "2026-12-12T18:27:" + second + "Z")
  }
  state = recordVoiceEvent(state, { type: "session.delegation.created", delegation: { id: "d1" },
    occurred_at: at("23") }, 1, "2026-12-12T18:27:23Z")
  say("ack", "acknowledgment", "I'll check.", "24")
  say("progress", "progress", "I found the journal.", "31")
  const records = [
    { id: 1, role: "assistant", eventType: "tool_use", messageId: "a", timestamp: at("26") },
    { id: 2, role: "assistant", eventType: "tool_use", messageId: "b", timestamp: at("35") },
    { id: 3, role: "assistant", eventType: "tool_result", messageId: "a", timestamp: at("39") },
  ]
  state = applyVoiceActivity(state, 1, [{ id: "d1", state: "pending", complete: false, records }])
  const blocks = projectVoiceMessages(state.rows, input => [{
    id: "tools", role: "assistant", timestamp: at("26"),
    parts: input.map(record => ({
      type: record.eventType as "tool_use" | "tool_result", content: String(record.id),
      toolUseId: record.messageId ?? undefined,
    })),
  }])
  assert.deepEqual(blocks.map(block => block.parts.map(part => part.content)), [
    ["I'll check."], ["1", "3"], ["I found the journal."], ["2"],
  ])
})
