import assert from "node:assert/strict"
import test from "node:test"
import { inheritVoicePreferences } from "./voice-call-options.ts"

test("inherits avatar defaults independently from the audio provider", () => {
  const agent = { provider: "voice-pipeline", avatarMode: "locavatar" as const }
  assert.equal(inheritVoicePreferences(agent, { provider: "openai-live" }).avatarMode, "locavatar")
  assert.equal(inheritVoicePreferences(agent, { avatarMode: "portrait" }).avatarMode, "portrait")
})
