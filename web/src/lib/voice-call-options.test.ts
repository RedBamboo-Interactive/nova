import assert from "node:assert/strict"
import test from "node:test"
import { editableVoiceSettings, rememberedVoice, voiceSettingsChanges, type VoiceCallCatalog } from "./voice-call-options.ts"

test("settings saves send only changed fields and clear reset values", () => {
  const before = editableVoiceSettings({ avatarMode: "liveportrait", language: "en", talkQualityTier: "fast" })
  assert.deepEqual(voiceSettingsChanges(before, { ...before, avatarMode: undefined, talkQualityTier: "deep" }),
    { avatarMode: null, talkQualityTier: "deep" })
})

test("restores listed voices of the selected provider only", () => {
  const catalog: VoiceCallCatalog = {
    defaultProvider: "openai-live",
    providers: [
      { id: "openai-live", name: "GPT-Live", voices: [{ id: "marin", name: "Marin" }] },
      { id: "voice-pipeline", name: "Leaf Voice", defaultSpeechProvider: "tts-local", voices: [],
        speechProviders: [
          { id: "tts-local", name: "Qwen", voices: [{ id: "Serena", name: "Serena" }] },
          { id: "elevenlabs", name: "ElevenLabs", voices: [{ id: "eliza", name: "Eliza" }] },
        ] },
    ],
    settings: { voiceByProvider: { "openai-live": "marin", "tts-local": "removed-custom-model", elevenlabs: "eliza" } },
  }

  assert.equal(rememberedVoice(catalog, "openai-live"), "marin")
  assert.equal(rememberedVoice(catalog, "voice-pipeline", "elevenlabs"), "eliza")
  assert.equal(rememberedVoice(catalog, "voice-pipeline"), undefined)
})
