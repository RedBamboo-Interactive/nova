import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { Plugin } from "vite"

// In 64 KiB pages. With our model the detector uses just under 31 MB, and stays there over hours of
// audio. Upstream asks for 512 MB in one piece before doing anything, which a small tablet can refuse.
export const wakeMemory = { start: 640, limit: 4096 } // 40 MB, growing if it must up to 256 MB

/** The same module with another memory declaration. Every other byte, and every offset, stays. */
export function resizeWakeMemory(wasm: Uint8Array, { start, limit } = wakeMemory): Uint8Array {
  const out = wasm.slice()
  let at = 8 // after the magic number and version
  const read = () => {
    let value = 0
    for (let scale = 1; ; scale *= 128) {
      const byte = out[at++]
      if (byte === undefined) throw new Error("Unexpected end of the wake detector")
      value += (byte & 127) * scale
      if (byte < 128) return value
    }
  }
  // LEB128 numbers may be padded, so the new one takes exactly the old one's room.
  const replace = (value: number) => {
    const from = at
    read()
    for (let i = from; i < at; i++) {
      out[i] = value % 128 | (i < at - 1 ? 128 : 0)
      value = Math.floor(value / 128)
    }
    if (value) throw new Error("The wake detector's memory size does not fit")
  }
  while (at < out.length) {
    const section = out[at++]
    const end = read() + at
    if (section === 5) {
      // One memory, with a limit, not shared: what @sherpaw/kws 0.3.0 declares.
      if (read() !== 1 || read() !== 1) throw new Error("Unexpected memory in the wake detector")
      replace(start)
      replace(limit)
      return out
    }
    at = end
  }
  throw new Error("No memory in the wake detector")
}

/**
 * Ships the detector as one file with the smaller memory. Its name comes from the changed bytes: browsers
 * keep these files for good, so the original's name would bring the original back. In library mode Vite
 * would otherwise also inline the 12 MB binary at both of its URLs.
 */
export function wakeWasm(): Plugin {
  const url = 'new URL("./prebuilt/kws.wasm", import.meta.url)'
  return {
    name: "wake-wasm",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("/@sherpaw/kws/") || !code.includes(url)) return
      const file = join(dirname(id.split("?")[0]), "prebuilt/kws.wasm")
      const wasm = this.emitFile({ type: "asset", name: "kws.wasm", source: resizeWakeMemory(readFileSync(file)) })
      return code.replaceAll(url, `new URL(import.meta.ROLLUP_FILE_URL_${wasm})`)
    },
  }
}
