import { watchDownload } from "./voice-wake-download.ts"
import type { WakeDownload } from "./voice-wake-worker.ts"

// Why Home is not listening. Each one has its own hint, so the screen says what to do about it.
export type WakeFault =
  | "unsupported" // this browser lacks the audio pieces
  | "download" // a file is missing, or nothing more of it arrives
  | "slow" // the files are here, but this device does not keep up
  | "silent" // the microphone is open and delivers no sound
  | "broken" // the detector itself failed

// The English GigaSpeech model uses SentencePiece BPE. The phrase below is
// fixed, even when the selected conversation belongs to a renamed agent.
export const wakePhrase = "Hey Nova"
export const wakeRate = 16000
export const maxPendingAudio = 25
export const captureUrl = "/plugin-assets/nova/wake/capture.js?v=2"
export const modelUrl = "/plugin-assets/nova/wake/gigaspeech-en-int8.bin"

/** What the browser itself said, short enough to read out from a device nobody can open. */
export function wakeErrorDetail(error: unknown) {
  if (error == null) return null
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300)
}

// Only an explicit interaction may prompt for a new microphone permission.
export async function microphoneAlreadyGranted(permissions: Pick<Permissions, "query"> | undefined) {
  try {
    const microphone = await permissions?.query({ name: "microphone" as PermissionName })
    return microphone?.state === "granted"
  } catch {
    // Some browsers support microphone capture but cannot query its permission.
    return false
  }
}

export function wakeConfig(data: ArrayBuffer) {
  // Offsets in the concatenated upstream INT8 pack. See public/wake/NOTICE.txt.
  const metadata = {
    remote_package_size: 5253530,
    files: [
      { filename: "/encoder.onnx", start: 0, end: 4807159 },
      { filename: "/decoder.onnx", start: 4807159, end: 5085144 },
      { filename: "/joiner.onnx", start: 5085144, end: 5248524 },
      { filename: "/tokens.txt", start: 5248524, end: 5253530 },
    ],
  }
  if (data.byteLength !== metadata.remote_package_size) throw new Error("Invalid wake model")
  return {
    model: { data, metadata },
    keywords: [{
      label: wakePhrase,
      matches: [{ tokens: ["▁HE", "Y", "▁NO", "V", "A"] }],
      score: 1,
      threshold: 0.25,
    }],
    maxPendingAudio,
  }
}

/**
 * Gives up only when nothing happens for `ms`. Every `expect` starts that wait again and names what a
 * silence, or a failure, would mean from here on.
 */
export class WakeWatch {
  fault: WakeFault = "unsupported"
  private timer: ReturnType<typeof setTimeout> | undefined
  private readonly signal: AbortSignal
  private readonly giveUp: (fault: WakeFault) => void

  constructor(signal: AbortSignal, giveUp: (fault: WakeFault) => void) {
    this.signal = signal
    this.giveUp = giveUp
    signal.addEventListener("abort", () => this.rest())
  }

  expect(fault: WakeFault, ms = 30_000) {
    this.rest()
    if (this.signal.aborted) return
    this.fault = fault
    this.timer = setTimeout(() => this.giveUp(fault), ms)
  }

  rest() { clearTimeout(this.timer) }
}

/** Downloads the model, then the detector, then starts it. `watch` follows each of those steps. */
export async function openWakeDetector(signal: AbortSignal, watch: WakeWatch) {
  const moving = () => watch.expect("download")
  moving()
  const [{ createKeywordSpotter }, response] = await Promise.all([
    import("@sherpaw/kws"),
    fetch(modelUrl, { signal, mode: "same-origin" }),
  ])
  if (!response.ok) throw new Error("Wake model unavailable")
  const config = wakeConfig(await watchDownload(response, moving).arrayBuffer())
  signal.throwIfAborted()
  const worker = new Worker(new URL("./voice-wake-worker.ts", import.meta.url), { type: "module" })
  worker.addEventListener("message", event => {
    const step = (event.data as Partial<WakeDownload> | null)?.wakeDownload
    if (!step) return
    event.stopImmediatePropagation() // not one of the library's own messages
    if (step === "moving") moving()
    else watch.expect("slow")
  })
  // The SDK terminates its worker on abort, including during initialization.
  return createKeywordSpotter({ ...config, signal }, { worker })
}
