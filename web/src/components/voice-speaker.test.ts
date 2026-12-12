import test from "node:test"
import assert from "node:assert/strict"
import { openVoiceTranscript, recordVoiceEvent } from "../hooks/voice-session-events.ts"
import { projectVoiceMessages, voiceSenders } from "./voice-session-messages.ts"

test("overlap, identical nicknames, caption corrections and replay retain speaker identity", () => {
  const one = { key: "one", name: "Sam", avatarUrl: "https://cdn.discordapp.com/avatars/1/example.png" }
  const two = { key: "two", name: "Sam", avatarUrl: "https://cdn.discordapp.com/guilds/1/users/2/avatars/example.png" }
  let state = openVoiceTranscript(1)
  const send = (who: typeof one, text: string, final = false) => {
    state = recordVoiceEvent(state, {
      type: "session.input_transcript." + (final ? "committed" : "preview"),
      utterance_id: "same", caption_id: "same", voice_speaker: who, delta: text, caption_final: final,
    }, 1, "2026-12-12T22:30:00Z")
  }
  send(one, "I")
  send(two, "You")
  send(two, "You got it.", true)
  send({ ...one, name: "Changed" }, "I did.", true)
  send(one, "late")
  const rows = openVoiceTranscript(2, state).rows
  const messages = projectVoiceMessages(rows, () => [])
  assert.deepEqual(messages.map(m => m.parts[0].content), ["I did.", "You got it."])
  assert.deepEqual(messages.map(m => voiceSenders(rows)(m.senderAgentId!)), [one, two].map(({ name, avatarUrl }) => ({ name, avatarUrl })))
  assert.equal(state.announcement, "Sam, I did.")
})

test("local calls stay anonymous and unsupported avatar origins never load", () => {
  const turn = { type: "session.input_transcript.committed", caption_id: "local", delta: "Hello", caption_final: true }
  const local = recordVoiceEvent(openVoiceTranscript(1), turn, 1, "now")
  assert.equal(projectVoiceMessages(local.rows, () => [])[0].senderAgentId, undefined)
  const remote = recordVoiceEvent(openVoiceTranscript(1), { ...turn, utterance_id: "external",
    voice_speaker: { key: "alice", name: "Alice", avatarUrl: "https://invalid.example/tracking" } }, 1, "now")
  assert.equal(voiceSenders(remote.rows)(projectVoiceMessages(remote.rows, () => [])[0].senderAgentId!)?.avatarUrl, "")
})
