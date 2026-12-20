// The English GigaSpeech model uses SentencePiece BPE. The phrase below is
// fixed, even when the selected conversation belongs to a renamed agent.
export const wakePhrase = "Hey Nova"
export const wakeRate = 16000
export const captureUrl = "/plugin-assets/nova/wake/capture.js?v=2"
export const modelUrl = "/plugin-assets/nova/wake/gigaspeech-en-int8.bin"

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
    maxPendingAudio: 25,
  }
}

export async function openWakeDetector(signal: AbortSignal) {
  const [{ createKeywordSpotter }, response] = await Promise.all([
    import("@sherpaw/kws"),
    fetch(modelUrl, { signal, mode: "same-origin" }),
  ])
  if (!response.ok) throw new Error("Wake model unavailable")
  const config = wakeConfig(await response.arrayBuffer())
  signal.throwIfAborted()
  // The SDK terminates its worker on abort, including during initialization.
  return createKeywordSpotter({ ...config, signal })
}
