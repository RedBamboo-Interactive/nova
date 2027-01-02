import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test, { type TestContext } from "node:test"
import { WakeInput } from "./voice-wake-input.ts"
import { runInNewContext } from "node:vm"
import { createKeywordSpotter } from "@sherpaw/kws/node"
import { createKeywordSpotter as createInPage, initKWSModule } from "@sherpaw/kws/core"
import { resizeWakeMemory, wakeMemory } from "../../wake-wasm.ts"
import { microphoneAlreadyGranted, wakeConfig, wakeErrorDetail, wakePhrase, wakeRate, WakeWatch, type WakeFault } from "./voice-wake.ts"
import { watchDownload } from "./voice-wake-download.ts"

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

test("loading is given up only after a silence, and says what the silence meant", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const faults: WakeFault[] = []
  const control = new AbortController()
  const watch = new WakeWatch(control.signal, fault => faults.push(fault))
  for (let i = 0; i < 10; i++) {
    watch.expect("download")
    t.mock.timers.tick(29_000)
  }
  watch.expect("slow")
  t.mock.timers.tick(29_999)
  assert.deepEqual(faults, [])
  t.mock.timers.tick(1)
  assert.deepEqual(faults, ["slow"])
  watch.expect("silent", 5000)
  watch.rest()
  t.mock.timers.tick(60_000)
  watch.expect("silent", 5000)
  control.abort()
  watch.expect("download")
  t.mock.timers.tick(60_000)
  assert.deepEqual(faults, ["slow"])
})

test("a watched download keeps its bytes and type, and a refused one is never complete", async () => {
  const steps: string[] = []
  const watched = (body: BodyInit, init?: ResponseInit) =>
    watchDownload(new Response(body, init), () => steps.push("piece"), () => steps.push("complete"))
  const file = watched(Uint8Array.of(1, 2, 3), { headers: { "Content-Type": "application/wasm" } })
  assert.equal(file.headers.get("Content-Type"), "application/wasm")
  assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], [1, 2, 3])
  assert.deepEqual(steps, ["piece", "complete"])
  const refused = watched("Not found", { status: 404 })
  assert.equal(refused.ok, false)
  await refused.text()
  assert.deepEqual(steps, ["piece", "complete"])
})

test("the room model refuses an incomplete asset", () => {
  assert.throws(() => wakeConfig(new ArrayBuffer(128)), /Invalid wake model/)
})

const detectorFile = readFileSync(new URL("../../node_modules/@sherpaw/kws/dist/prebuilt/kws.wasm", import.meta.url))

function clip(name: string) {
  const file = readFileSync(new URL(`../../tests/voice-session-runtime/wake/${name}.pcm`, import.meta.url))
  const pcm = new Float32Array(2400 + file.byteLength / 2 + 24000)
  for (let i = 0; i < file.byteLength / 2; i++) pcm[2400 + i] = file.readInt16LE(i * 2) / 32768
  return pcm
}

test("the detector we ship fits its smaller memory and hears exactly what the original hears", async t => {
  const instantiate = WebAssembly.instantiate
  async function detections(change: (wasm: Uint8Array) => Uint8Array) {
    let memory: WebAssembly.Memory | undefined
    t.mock.method(WebAssembly, "instantiate", async (bytes: Uint8Array, imports: WebAssembly.Imports) => {
      // Node starts its own modules this way too.
      if (bytes.length !== detectorFile.length) return instantiate(bytes as Uint8Array<ArrayBuffer>, imports)
      const result = await instantiate(change(bytes) as Uint8Array<ArrayBuffer>, imports)
      memory = Object.values(result.instance.exports).find(value => value instanceof WebAssembly.Memory)
      return result
    })
    const module = await initKWSModule()
    const { model, keywords } = wakeConfig(Uint8Array.from(pack).buffer)
    for (const { filename, start, end } of model.metadata.files) {
      module.FS_createDataFile("/", filename, new Uint8Array(model.data, start, end - start), true, true, true)
    }
    const detector = createInPage(module, {
      model: { encoder: "encoder.onnx", decoder: "decoder.onnx", joiner: "joiner.onnx", tokens: "tokens.txt" }, keywords,
    })
    const hits = []
    for (const name of ["cat", "hey-nora", "hey-nova", "hey-nova"]) {
      const pcm = clip(name)
      for (let i = 0; i < pcm.length; i += 1600) hits.push(...detector.processAudio(pcm.subarray(i, i + 1600), wakeRate))
    }
    detector.dispose()
    return { hits, pages: memory!.buffer.byteLength / 65536 }
  }
  const original = await detections(wasm => wasm)
  const shipped = await detections(wasm => resizeWakeMemory(wasm))
  assert.equal(original.pages, 8192)
  assert.equal(shipped.pages, wakeMemory.start, "the detector never had to grow")
  assert.ok(shipped.hits.length)
  assert.deepEqual(shipped.hits, original.hits)
})

test("only the memory declaration of the detector changes, and another module is refused", () => {
  const changed = resizeWakeMemory(detectorFile)
  assert.equal(changed.length, detectorFile.length)
  assert.ok(changed.reduce((count, byte, i) => count + Number(byte !== detectorFile[i]), 0) <= 5)
  assert.throws(() => resizeWakeMemory(detectorFile, { start: 20_000, limit: 32_768 }), /does not fit/)
  const header = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]
  assert.throws(() => resizeWakeMemory(Uint8Array.from(header)), /No memory/)
  assert.throws(() => resizeWakeMemory(Uint8Array.from([...header, 5, 3, 1, 0, 1])), /Unexpected memory/)
})

test("a failure is told in the browser's words, briefly", () => {
  assert.equal(wakeErrorDetail(new RangeError("Out of memory")), "RangeError: Out of memory")
  assert.equal(wakeErrorDetail("worker stopped"), "worker stopped")
  assert.equal(wakeErrorDetail(undefined), null)
  assert.equal(wakeErrorDetail(new Error("x".repeat(1000)))!.length, 300)
})

test("the packaged recognizer finds Hey Nova, ignoring silence, a meow and Hey Nora", async () => {
  const controller = new AbortController()
  const detector = await createKeywordSpotter({ ...wakeConfig(Uint8Array.from(pack).buffer), signal: controller.signal })
  try {
    for (const [name, expected] of [["cat", 0], ["hey-nora", 0], ["hey-nova", 1]] as const) {
      const pcm = clip(name)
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
  const { feed, messages } = audioRig()
  const samples = Float32Array.from({ length: 3200 }, (_, i) => {
    const frame = Math.floor(i / 128)
    return frame === 0 ? -1.2 : frame === 24 ? 1.2 : frame / 32
  })
  const output = feed(samples)
  const blocks = messages as Float32Array[]
  assert.deepEqual(blocks.map(block => block.length), [1600, 1600])
  assert.equal(blocks[0][0], -1)
  assert.equal(blocks[1][0], 12 / 32)
  assert.equal(blocks[1][1599], 1)
  assert.ok(output.every(sample => sample === 0))
})

function audioRig() {
  let capture
  const messages: (Float32Array | string)[] = []
  runInNewContext(readFileSync(new URL("../../public/wake/capture.js", import.meta.url), "utf8"), {
    Float32Array,
    AudioWorkletProcessor: class {
      port = { postMessage: (data: Float32Array | string) => messages.push(data) }
    },
    registerProcessor(name, ctor) {
      assert.equal(name, "nova-room-capture")
      capture = new ctor()
    },
  })
  function feed(samples: Float32Array) {
    const out = new Float32Array(samples.length)
    for (let i = 0; i < samples.length; i += 128) {
      capture.process([[samples.subarray(i, i + 128)]], [[out.subarray(i, i + 128)]])
    }
    return out
  }
  return { messages, feed, command: (data: object) => capture.port.onmessage({ data }) }
}

test("standby, recognition lag and slow admission preserve one continuous prompt and no earlier room audio", () => {
  const { messages, feed, command } = audioRig()
  const before = new Float32Array(16 * 16000).fill(-.7)
  const prompt = Float32Array.from({ length: 31040 }, (_, i) => .05 + (i % 111) / 200)
  assert.ok(feed(before).every(x => x === 0))
  // The speaker has already said 600 ms at the matched block boundary
  // and another 400 ms by the time the asynchronous detector responds.
  assert.ok(feed(prompt.slice(0, 16000)).every(x => x === 0))
  const blocks = messages.length
  command({ type: "match", end: before.length + 9600 })
  assert.ok(feed(prompt.slice(16000)).every(x => x === 0))
  assert.ok(feed(new Float32Array(32000)).every(x => x === 0))
  assert.equal(messages.length, blocks)
  command({ type: "ready" })
  assert.deepEqual(feed(new Float32Array(prompt.length)), prompt)
  assert.ok(messages.includes("voice"))
  assert.ok(feed(new Float32Array(6400)).every(x => x === 0))
  const followUp = new Float32Array(8000).fill(.31)
  assert.deepEqual(feed(followUp), followUp)
})

test("a pause removes a trailing wake syllable without skipping the question", () => {
  const { feed, command } = audioRig()
  const audio = new Float32Array(24000)
  audio.fill(-.4, 0, 1600)
  audio.fill(.35, 7200)
  feed(audio)
  command({ type: "match", end: 9600 })
  command({ type: "ready" })
  const received = feed(new Float32Array(26000))
  assert.ok(received.every(x => x >= 0))
  assert.equal(received.filter(x => x > 0).length, 16800)
})

test("mute discards queued audio and an overflowing connection never replays it", () => {
  const { feed, command } = audioRig()
  const speech = new Float32Array(16000).fill(.25)
  feed(speech)
  command({ type: "match", end: 16000 })
  command({ type: "ready" })
  command({ type: "mute", muted: true })
  assert.ok(feed(speech).every(x => x === 0))
  command({ type: "mute", muted: false })
  assert.ok(feed(new Float32Array(16000)).every(x => x === 0))
  const slow = audioRig()
  slow.feed(speech)
  slow.command({ type: "match", end: 16000 })
  slow.feed(new Float32Array(12 * 16000))
  assert.equal(slow.messages.at(-1), "overflow")
  slow.command({ type: "ready" })
  assert.ok(slow.feed(speech).every(x => x === 0))
})

function wakeCall(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const finish = t.mock.fn()
  const port = { postMessage: t.mock.fn(), onmessage: null as unknown as (e: { data: string }) => void }
  const control = new AbortController()
  const input = new WakeInput({} as MediaStream, { enabled: true } as MediaStreamTrack, port as unknown as MessagePort, control, finish)
  return { input, finish, port, control, tick: (ms: number) => t.mock.timers.tick(ms) }
}

test("wake calls give time for the answer, then a fresh quiet window for each follow-up", t => {
  const { input, finish, tick, port } = wakeCall(t)
  tick(6000)
  input.ready()
  input.observe({ type: "session.started" })
  assert.equal(port.postMessage.mock.callCount(), 1)
  tick(14000)
  port.onmessage({ data: "voice" })
  tick(3000)
  input.observe({ type: "session.input_transcript.committed" })
  tick(20000)
  input.observe({ type: "session.delegation.created" })
  input.observe({ type: "session.output_transcript.delta", caption_final: true, caption_reason: "acknowledgment" })
  tick(30000)
  input.observe({ type: "session.output_transcript.preview" })
  tick(16000)
  input.observe({ type: "session.output_transcript.delta", caption_final: true })
  tick(14000)
  port.onmessage({ data: "voice" })
  tick(14999)
  assert.equal(finish.mock.callCount(), 0)
  tick(1)
  assert.equal(finish.mock.callCount(), 1)
  input.close()
})

test("an unanswered wake hangs up and an old input cannot close a later call", t => {
  const { input, finish, tick, control } = wakeCall(t)
  input.ready()
  tick(15000)
  assert.equal(finish.mock.callCount(), 1)
  input.close()
  assert.equal(control.signal.aborted, true)
  input.observe({ type: "session.output_transcript.delta", caption_final: true })
  tick(60000)
  assert.equal(finish.mock.callCount(), 1)
})

test("the packaged detector hands off the entire question even when it arrives before the match", async () => {
  const bytes = readFileSync(new URL("../../tests/voice-session-runtime/wake/hey-nova-question.pcm", import.meta.url))
  const audio = Float32Array.from({ length: bytes.length / 2 }, (_, i) => bytes.readInt16LE(i * 2) / 32768)
  const { feed, messages, command } = audioRig()
  const detector = await createKeywordSpotter(wakeConfig(Uint8Array.from(pack).buffer))
  try {
    // Model a delayed recognition callback. Even the final word is in
    // the past by the time Home can start the call.
    feed(audio)
    let end = 0
    for (const block of messages as Float32Array[]) {
      end += block.length
      if ((await detector.processAudio(block, wakeRate)).some(hit => hit.label === wakePhrase)) break
    }
    assert.ok(end > 16000 && end < audio.length - 1600)
    command({ type: "match", end })
    feed(new Float32Array(wakeRate * 2))
    command({ type: "ready" })
    const received = feed(new Float32Array(audio.length))
    const question = audio.subarray(10560, 23520)
    const peak = Math.max(...question)
    const index = received.indexOf(peak) - question.indexOf(peak)
    assert.ok(index >= 0)
    assert.deepEqual(received.subarray(index, index + question.length), question)
  } finally {
    detector.dispose()
  }
})
