import { useEffect, useState } from "react"

export type ImageDecode = "pending" | "ready" | "failed"

interface DecodableImage {
  src: string
  decoding?: string
  readonly complete: boolean
  readonly naturalWidth: number
  decode(): Promise<void>
}

const MAX_REMEMBERED = 32
const decoded = new Set<string>()
const inflight = new Map<string, Promise<boolean>>()

function remember(url: string) {
  decoded.delete(url)
  decoded.add(url)
  while (decoded.size > MAX_REMEMBERED) decoded.delete(decoded.values().next().value!)
}

/** True when this page has already decoded `url`, so an element showing it paints at once. */
export function isImageDecoded(url: string): boolean {
  return decoded.has(url)
}

/**
 * Loads and decodes `url` off the element tree. Resolves true once it can paint, false when it cannot
 * load. Never rejects. Concurrent callers share one read.
 */
export function decodeImage(url: string, createImage: () => DecodableImage = () => new Image()): Promise<boolean> {
  if (decoded.has(url)) return Promise.resolve(true)
  const running = inflight.get(url)
  if (running) return running
  const image = createImage()
  image.decoding = "async"
  image.src = url
  const read = image.decode().then(
    () => true,
    // Some browsers reject decode() for an image they have loaded and can paint.
    () => image.complete && image.naturalWidth > 0,
  ).then(ok => {
    inflight.delete(url)
    if (ok) remember(url)
    return ok
  })
  inflight.set(url, read)
  return read
}

/** Decode state of `url`; null (nothing to show) counts as ready. */
export function useImageDecode(url: string | null | undefined): ImageDecode {
  const [result, setResult] = useState<{ url: string; decode: ImageDecode } | null>(null)
  useEffect(() => {
    if (!url || decoded.has(url)) return
    let live = true
    void decodeImage(url).then(ok => { if (live) setResult({ url, decode: ok ? "ready" : "failed" }) })
    return () => { live = false }
  }, [url])
  if (!url || decoded.has(url)) return "ready"
  return result?.url === url ? result.decode : "pending"
}

export interface PortraitEntranceInputs {
  /** The visitor asked for less motion. */
  reducedMotion: boolean
  /** The shell's boot curtain is still up, so nobody sees this paint. */
  bootPending: boolean
  /** Another portrait is on screen and this one replaces it. */
  replacing: boolean
  /** The image was decoded before this portrait wanted it (in-app return to Home). */
  alreadyDecoded: boolean
}

/** How a portrait that just became paintable enters: at once, or with a fade (crossfade when replacing). */
export function portraitEntrance(inputs: PortraitEntranceInputs): "show" | "fade" {
  if (inputs.reducedMotion || inputs.bootPending) return "show"
  if (inputs.replacing) return "fade"
  return inputs.alreadyDecoded ? "show" : "fade"
}

/** Test-only. */
export function resetImageDecodes(): void {
  decoded.clear()
  inflight.clear()
}
