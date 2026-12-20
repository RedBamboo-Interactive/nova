import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { runInNewContext } from "node:vm"
import { createKeywordSpotter } from "@sherpaw/kws/node"
import { microphoneAlreadyGranted, wakeConfig, wakePhrase, wakeRate } from "./voice-wake.ts"

const pack = readFileSync(new URL("../../public/wake/gigaspeech-en-int8.bin", import.meta.url))

test("Home can only restore listening with an existing microphone grant", async () => {
  for (const state of ["granted", "denied", "prompt"] as const) {
    const granted = await microphoneAlreadyGranted({
      async query(descriptor) {
        assert.equal(descriptor.name, "microphone")
        return { state } as PermissionStatus
      },
    })
    assert.equal(granted, state === "granted")
  }
  assert.equal(await microphoneAlreadyGranted(undefined), false)
  assert.equal(await microphoneAlreadyGranted({ async query() { throw new TypeError("unsupported") } }), false)
})

test("the room model refuses an incomplete asset", () => {
  assert.throws(() => wakeConfig(new ArrayBuffer(128)), /Invalid wake model/)
})

test("the packaged recognizer finds Hey Nova, ignoring silence, a meow and Hey Nora", async () => {
  const controller = new AbortController()
  const detector = await createKeywordSpotter({ ...wakeConfig(Uint8Array.from(pack).buffer), signal: controller.signal })
  try {
    for (const [name, expected] of [["cat", 0], ["hey-nora", 0], ["hey-nova", 1]] as const) {
      const file = readFileSync(new URL(`../../tests/voice-session-runtime/wake/${name}.pcm`, import.meta.url))
      const pcm = new Float32Array(2400 + file.byteLength / 2 + 24000)
      for (let i = 0; i < file.byteLength / 2; i++) pcm[2400 + i] = file.readInt16LE(i * 2) / 32768
      const hits = []
      for (let i = 0; i < pcm.length; i += 1600) {
        hits.push(...await detector.processAudio(pcm.subarray(i, i + 1600), wakeRate))
      }
      assert.deepEqual(hits.map(hit => hit.label), expected ? [wakePhrase] : [], name)
    }
    controller.abort()
    await assert.rejects(detector.processAudio(new Float32Array(1600), wakeRate))
  } finally {
    detector.dispose()
  }
})

test("the worklet batches across render quanta, bounds PCM and leaves output silent", () => {
  const blocks: Float32Array[] = []
  let capture
  runInNewContext(readFileSync(new URL("../../public/wake/capture.js", import.meta.url), "utf8"), {
    AudioWorkletProcessor: class {
      port = { postMessage: (pcm: Float32Array) => blocks.push(pcm) }
    },
    registerProcessor(name, ctor) {
      assert.equal(name, "nova-room-capture")
      capture = new ctor()
    },
  })
  const output = new Float32Array(128)
  for (let i = 0; i < 25; i++) {
    const samples = new Float32Array(128).fill(i === 0 ? -1.2 : i === 24 ? 1.2 : i / 32)
    assert.equal(capture.process([[samples]], [[output]]), true)
  }
  assert.deepEqual(blocks.map(block => block.length), [1600, 1600])
  assert.equal(blocks[0][0], -1)
  assert.equal(blocks[1][0], 12 / 32)
  assert.equal(blocks[1][1599], 1)
  assert.ok(output.every(sample => sample === 0))
})
