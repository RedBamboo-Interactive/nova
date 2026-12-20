import assert from "node:assert/strict"
import test from "node:test"
import { matchesPhrase, phraseDistance, WakeReader, WakeSegment, type Phrase } from "./voice-wake.ts"

// Short sweeps in four non-overlapping bands stand in for isolated syllables.
function sample(length: number, bins = [6, 22, 53, 14], volume = -34) {
  const segment = new WakeSegment()
  const results: Phrase[] = []
  for (let i = 0; i < length + 40; i++) {
    const spectrum = new Float32Array(256).fill(-Infinity)
    if (i < length) spectrum[bins[Math.floor(i * bins.length / length)]] = volume
    const next = segment.push(spectrum)
    if (next) results.push(next)
  }
  return results
}

test("wake requires three examples and tolerates modest timing and volume changes", () => {
  const examples = [32, 36, 40].map(n => sample(n)[0])
  const [candidate] = sample(38, undefined, -55)
  assert.equal(matchesPhrase(examples.slice(0, 2), candidate), false)
  assert.equal(matchesPhrase(examples, candidate), true)
  assert.equal(matchesPhrase(examples, [...candidate].reverse()), false)
  assert.equal(matchesPhrase(examples, sample(40, [6, 22, 14, 53])[0]), false)
  assert.equal(phraseDistance(candidate, []), Infinity)
})

test("reject silence, short spikes, steady tones and long speech, then recover", () => {
  assert.deepEqual(sample(0), [])
  assert.deepEqual(sample(6), [])
  assert.deepEqual(sample(35, [11]), [])
  assert.deepEqual(sample(55, undefined, -80), [])
  assert.deepEqual(sample(900), [])
  const segment = new WakeSegment()
  const quiet = new Float32Array(256).fill(-Infinity)
  const frames = [6, 22, 53, 14].map(bin => {
    const frame = quiet.slice()
    frame[bin] = -32
    return frame
  })
  for (let i = 0; i < 230; i++) assert.equal(segment.push(frames[i % 4]), null)
  for (let i = 0; i < 60; i++) assert.equal(segment.push(quiet), null)
  for (const frame of frames) for (let i = 0; i < 10; i++) assert.equal(segment.push(frame), null)
  const tails = Array.from({ length: 30 }, () => segment.push(quiet)).filter(Boolean)
  assert.equal(tails.length, 1)
  assert.equal(tails[0]?.length, 40)
})

test("the same audio produces the same pattern despite late UI timers", () => {
  const audio = new Float32Array(32000)
  for (let i = 9600; i < 20800; i++) {
    const bin = [7, 33, 14, 90][Math.floor((i - 9600) / 2800)]
    audio[i] = 0.2 * Math.sin(2 * Math.PI * i * bin / 512)
  }
  function read(steps: number[]) {
    const reader = new WakeReader()
    const found: Phrase[] = []
    for (let i = 0, at = 8192; at < audio.length; at += steps[i++ % steps.length]) {
      const phrase = reader.read(audio.subarray(at - 8192, at), at)
      if (phrase) found.push(phrase)
    }
    return found
  }
  const expected = read([960])
  assert.equal(expected.length, 1)
  assert.deepEqual(read([1920, 640, 3840, 384]), expected)
  assert.deepEqual(read([9600]), [])
})
