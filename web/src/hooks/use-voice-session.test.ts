import test from "node:test"
import assert from "node:assert/strict"
import { applyVoiceActivity, applyVoiceEvent, endVoiceTranscript, openVoiceTranscript, recordVoiceEvent } from "./voice-session-events.ts"

test("voice captions preserve exact delta spacing and switch speakers", () => {
  let state = { speaker: null as "user" | "assistant" | null, user: "", assistant: "" }
  state = applyVoiceEvent(state, { type: "session.input_transcript.delta", delta: "Hello " })
  state = applyVoiceEvent(state, { type: "session.input_transcript.delta", delta: "Nova" })
  assert.equal(state.user, "Hello Nova")
  state = applyVoiceEvent(state, { type: "session.output_transcript.delta", delta: "Hey." })
  assert.equal(state.speaker, "assistant")
  assert.equal(state.assistant, "Hey.")
  assert.equal(state.user, "")
})

test("unknown events do not disturb captions", () => {
  const state = { speaker: "assistant" as const, user: "", assistant: "Hi" }
  assert.deepEqual(applyVoiceEvent(state, { type: "session.started" }), state)
})

test("live user captions replace one provisional row with one committed utterance", () => {
  const now = "2026-12-11T00:00:00Z"
  let state = openVoiceTranscript(7)
  const event = (type: string, delta: string, options = {}) =>
    ({ type: `session.input_transcript.${type}`, utterance_id: "utt_one", delta, ...options })
  state = recordVoiceEvent(state, event("preview", "What have"), 7, now)
  state = recordVoiceEvent(state, event("preview", "What have you done"), 7, now)
  assert.equal(state.rows.length, 1)
  assert.equal(state.captions.user, "What have you done")
  assert.equal(state.announcement, "")
  state = recordVoiceEvent(state, event("committed", "What have you done today?", { caption_final: true }), 7, now)
  const final = state
  state = recordVoiceEvent(state, event("delta", "What have you done today?",
    { caption_id: "deleg_one", caption_final: true }), 7, now)
  assert.equal(state, final)
  assert.equal(state.rows.length, 1)
  assert.equal(state.captions.user, "What have you done today?")
  assert.equal(state.announcement, "What have you done today?")
  assert.equal(recordVoiceEvent(state, event("preview", "Outdated"), 7, now), state)
})

test("abandoned and previous-transport previews cannot become committed transcript rows", () => {
  const now = "2026-12-11T00:00:00Z"
  const event = { type: "session.input_transcript.preview", utterance_id: "utt_one", delta: "Abandoned" }
  const pending = recordVoiceEvent(openVoiceTranscript(1), event, 1, now)
  assert.equal(openVoiceTranscript(2, pending).rows.length, 0)
  const ended = recordVoiceEvent(pending, { ...event, type: "session.input_transcript.preview_ended" }, 1, now)
  assert.equal(ended.rows.length, 0)
  assert.equal(ended.captions.user, "")
  assert.equal(recordVoiceEvent(ended, event, 1, now), ended)
})

test("delegation activity follows an observed handoff and stays on its transport", () => {
  const now = "2026-12-11T00:00:00Z"
  const event = { type: "session.delegation.created", event_id: "created", delegation: { id: "handoff-1" },
    utterance_id: "utt_one", offset_ms: 800 }
  const state = recordVoiceEvent(openVoiceTranscript(1), event, 1, now)
  assert.equal(recordVoiceEvent(state, { ...event, event_id: "replayed" }, 1, now), state)
  assert.equal(recordVoiceEvent(state, {
    type: event.type, delegation_id: event.delegation.id, event_id: "flat-replay",
  }, 1, now), state)

  const activity = { id: "handoff-1", state: "completed" as const, complete: true,
    written: "The exact [written reply](/docs).", records: [] }
  assert.equal(applyVoiceActivity(state, 0, [activity]), state)
  const unrelated = applyVoiceActivity(state, 1, [{ ...activity, id: "another-handoff" }])
  assert.deepEqual(unrelated.rows, state.rows)
  const completed = applyVoiceActivity(state, 1, [activity])
  const [row] = completed.rows
  assert.ok(row.role === "activity")
  assert.equal(row.activity, activity)
  assert.deepEqual(completed.captions, state.captions)

  const resumed = recordVoiceEvent(openVoiceTranscript(2, completed), event, 2, now)
  const updated = applyVoiceActivity(resumed, 2, [{ ...activity, written: "New transport" }])
  const [oldRow, newRow] = updated.rows
  assert.ok(oldRow.role === "activity" && newRow.role === "activity")
  assert.equal(oldRow.activity?.written, activity.written)
  assert.equal(newRow.activity?.written, "New transport")
})
test("ending retains committed call rows and bars stale transport activity", () => {
  const now = "2026-12-11T18:00:00Z"
  let state = openVoiceTranscript(1)
  state = recordVoiceEvent(state, { type: "session.input_transcript.committed",
    utterance_id: "spoken", delta: "Keep this.", caption_final: true }, 1, now)
  state = recordVoiceEvent(state, { type: "session.delegation.created", delegation_id: "delegation" }, 1, now)
  state = recordVoiceEvent(state, { type: "session.input_transcript.preview",
    utterance_id: "preview", delta: "Discard this preview." }, 1, now)
  const ended = endVoiceTranscript(state, 2)
  assert.deepEqual(ended.rows.map(row => row.role), ["user", "activity"])
  assert.ok(ended.rows[0].role === "user" && ended.rows[0].text === "Keep this." && ended.rows[0].final)
  assert.equal(recordVoiceEvent(ended, { type: "session.output_transcript.delta",
    caption_id: "late", delta: "Late" }, 1, now), ended)
  assert.equal(applyVoiceActivity(ended, 1, []), ended)
  assert.deepEqual(openVoiceTranscript(3, ended).rows, ended.rows)
})

test("ending keeps the last visible legacy caption", () => {
  const now = "2026-12-11T18:00:00Z"
  const state = recordVoiceEvent(openVoiceTranscript(1), {
    type: "session.output_transcript.delta", delta: "A legacy caption.",
  }, 1, now)
  const ended = endVoiceTranscript(state, 2)
  assert.equal(ended.legacy, true)
  assert.equal(ended.captions.assistant, "A legacy caption.")
})