import test from "node:test"
import assert from "node:assert/strict"
import { VoiceAvatarTimeline } from "./voice-avatar-timeline.ts"

const jpeg = "fixture"

test("avatar playback skips obsolete frames and waits for frames ahead of the audio clock", () => {
  const timeline = new VoiceAvatarTimeline()
  timeline.noteAudio(10)
  for (const frame of [1, 2, 13, 25]) timeline.push({ frame, jpeg })
  assert.deepEqual(timeline.frameAt(12.65, -Infinity), { frame: 13, jpeg })
  assert.equal(timeline.frameAt(12.8, -Infinity), undefined)
  assert.deepEqual(timeline.frameAt(13.15, -Infinity), { frame: 25, jpeg })
})

test("an avatar restarted after a stall anchors its first frame to fresh PCM", () => {
  const stalled = new VoiceAvatarTimeline()
  stalled.noteAudio(10)
  stalled.push({ frame: 1, jpeg })
  assert.equal(stalled.frameAt(13.1, -Infinity), "behind")

  const recovered = new VoiceAvatarTimeline()
  recovered.push({ frame: 1, jpeg })
  assert.equal(recovered.frameAt(13.1, -Infinity), undefined)
  recovered.noteAudio(13.2)
  recovered.noteAudio(13.7)
  assert.equal(recovered.frameAt(15.05, -Infinity), undefined)
  assert.deepEqual(recovered.frameAt(15.35, -Infinity), { frame: 1, jpeg })
})

test("late frames from before an interruption stay off screen", () => {
  const timeline = new VoiceAvatarTimeline()
  timeline.noteAudio(10)
  timeline.push({ frame: 3, jpeg })
  timeline.discardFrames()
  timeline.push({ frame: 6, jpeg })
  assert.equal(timeline.frameAt(12.5, 10.3), undefined)
  timeline.push({ frame: 12, jpeg })
  assert.deepEqual(timeline.frameAt(12.65, 10.3), { frame: 12, jpeg })
})
