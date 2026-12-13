import assert from "node:assert/strict"
import test from "node:test"
import { editableVoiceSettings, voiceSettingsChanges } from "./voice-call-options.ts"

test("settings saves send only changed fields and clear reset values", () => {
  const before = editableVoiceSettings({ avatarMode: "liveportrait", language: "en", talkQualityTier: "fast" })
  assert.deepEqual(voiceSettingsChanges(before, { ...before, avatarMode: undefined, talkQualityTier: "deep" }),
    { avatarMode: null, talkQualityTier: "deep" })
})
