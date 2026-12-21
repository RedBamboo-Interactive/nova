import { novaExecution } from "./api"

export type VoiceVisualMode = "portrait" | "liveportrait"
const controlNames = ["smile", "widen", "furrow", "squint", "tilt"] as const
type FaceControls = Partial<Record<typeof controlNames[number], number>>
type FaceCue = { text: string } | { controls: FaceControls; action?: string }

const emotionControls: Record<string, FaceControls> = {
  neutral: {},
  happy: { smile: 0.8 },
  excited: { smile: 0.85, widen: 0.6 },
  sad: { furrow: 0.45 },
  angry: { furrow: 0.7, squint: 0.28 },
  sarcastic: { smile: 0.28, squint: 0.35, tilt: 0.3 },
  curious: { widen: 0.22, tilt: 0.5 },
  confident: { smile: 0.24 },
}

export const visualModeLabels: Record<VoiceVisualMode, string> = {
  portrait: "Portrait", liveportrait: "LivePortrait stills",
}

export function isVisualMode(mode: unknown): mode is VoiceVisualMode {
  return mode === "portrait" || mode === "liveportrait"
}

export interface VoiceVisualOptions {
  modes: string[]
}

export function selectableVisualModes({ modes }: VoiceVisualOptions): VoiceVisualMode[] {
  return [...new Set(modes.filter(isVisualMode))]
}

function visualCue(event: Record<string, unknown>): FaceCue | null {
  if (event.type !== "session.avatar.cue") return null
  const emotion = event.emotion
  if (typeof emotion === "string" && Object.hasOwn(emotionControls, emotion))
    return { controls: emotionControls[emotion] }
  const supplied = event.controls
  const action = typeof event.action === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(event.action)
    ? event.action : undefined
  if ((!supplied || typeof supplied !== "object") && !action) return null
  const values = (supplied ?? {}) as Record<string, unknown>
  const controls: FaceControls = {}
  for (const name of controlNames) {
    const value = values[name]
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1) controls[name] = value
  }
  return { controls, ...(action ? { action } : {}) }
}

export function isVisualInterruption(event: Record<string, unknown>): boolean {
  return event.caption_reason === "barge_in" || event.type === "output_audio_buffer.cleared"
    || event.type === "response.cancelled"
}

interface PortraitPreload {
  image: Promise<Blob>
  abort: () => void
}

interface VisualFrame { frame: number; jpeg: string }

interface RendererAttempt {
  key: string
  abort: AbortController
  lastFrame: number
  opening: boolean
  ready: boolean
  presented: boolean
}

async function loadPortrait(avatarUrl: string, signal: AbortSignal): Promise<Blob> {
  const portrait = new URL(avatarUrl, window.location.href)
  const supportedPath = (url: URL) => url.origin === window.location.origin
    && (url.pathname.startsWith("/api/assets/") || url.pathname === "/nova-avatar.png"
      || url.pathname === "/api/apps/nova/avatar")
  if (!supportedPath(portrait)) throw new Error("An outfit image in Leaf Assets is required")
  const response = await novaExecution.fetch(portrait.pathname + portrait.search, { signal, credentials: "include" })
  if (!response.ok || !supportedPath(new URL(response.url))) throw new Error("Could not load the call portrait")
  const image = await response.blob()
  if (!["image/png", "image/webp", "image/jpeg"].includes(image.type) || image.size > 4_194_304)
    throw new Error("This portrait cannot be sent to the renderer")
  return image
}

export function preloadVoiceVisualPortrait(avatarUrl: string): PortraitPreload {
  const controller = new AbortController()
  const image = loadPortrait(avatarUrl, controller.signal)
  void image.catch(() => undefined)
  return { image, abort: () => controller.abort() }
}

/** Presentation is owned by one call. Moving the panel to the overlay does not start media. */
export class VoiceVisualSurface {
  private subscribers = new Set<(value: string | null) => void>()
  private current: string | null = null

  publish(value: string | null) {
    this.current = value
    for (const subscriber of this.subscribers) subscriber(value)
  }
  subscribe(subscriber: (value: string | null) => void) {
    this.subscribers.add(subscriber)
    subscriber(this.current)
    return () => { this.subscribers.delete(subscriber) }
  }
}

export async function* visualPackets(body: ReadableStream<Uint8Array>): AsyncGenerator<VisualFrame> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let pending = ""
  try {
    while (true) {
      const result = await reader.read()
      if (result.done) break
      pending += decoder.decode(result.value, { stream: true })
      let newline = pending.indexOf("\n")
      while (newline >= 0) {
        const line = pending.slice(0, newline)
        pending = pending.slice(newline + 1)
        newline = pending.indexOf("\n")
        if (!line) continue
        const packet = JSON.parse(line) as Record<string, unknown>
        if (!Number.isSafeInteger(packet.frame) || (packet.frame as number) < 0
          || typeof packet.jpeg !== "string" || packet.jpeg.length > 350_000
          || !/^[A-Za-z0-9+/]+={0,2}$/.test(packet.jpeg))
          throw new Error("Invalid visual packet")
        yield { frame: packet.frame as number, jpeg: packet.jpeg }
      }
      if (pending.length > 360_000) throw new Error("Visual packet too large")
    }
    if ((pending + decoder.decode()).trim()) throw new Error("Incomplete visual packet")
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

export class VoiceVisualLeg {
  private cueValue = ""
  private cueSequence = 0
  private explicitCue = false
  private nextCue: FaceCue = { controls: {} }
  private captionId: string | null = null
  private captionText = ""
  private cueTimer = 0
  private silenceTimer = 0
  private lastCueAt = -Infinity
  private renderer: RendererAttempt | null = null
  private disposed = false

  constructor(
    private readonly base: string,
    private readonly surface: VoiceVisualSurface,
    private readonly onStatus: (message: string | null) => void,
  ) {}

  async prepare(avatarUrl: string, preloaded?: PortraitPreload) {
    if (this.disposed || this.renderer) return false
    const renderer: RendererAttempt = {
      key: crypto.randomUUID().replaceAll("-", ""), abort: new AbortController(),
      lastFrame: -1, opening: false, ready: false, presented: false,
    }
    this.renderer = renderer
    if (preloaded) renderer.abort.signal.addEventListener("abort", preloaded.abort, { once: true })
    try {
      const image = await (preloaded?.image ?? loadPortrait(avatarUrl, renderer.abort.signal))
      if (this.renderer !== renderer) return false
      renderer.opening = true
      const start = await this.request(renderer, "liveportrait", image, image.type)
      if (!start.ok) throw new Error("Could not start the visual renderer")
      if (this.renderer !== renderer) return false
      const frames = await this.request(renderer, "frames")
      if (!frames.ok || !frames.body) throw new Error("Could not open the visual stream")
      if (this.renderer !== renderer) {
        await frames.body.cancel().catch(() => undefined)
        return false
      }
      renderer.ready = true
      void this.consume(renderer, frames.body).catch(() => this.fail(renderer, "Avatar visual stream failed"))
      this.sendCue(this.nextCue)
      return true
    } catch (error) {
      this.fail(renderer, error instanceof Error ? error.message : "Avatar setup failed")
      return false
    } finally {
      if (preloaded) {
        renderer.abort.signal.removeEventListener("abort", preloaded.abort)
        preloaded.abort()
      }
    }
  }

  private rendererUrl(renderer: RendererAttempt, action: string) {
    return this.base + "/" + action + "?attempt=" + renderer.key
  }

  private request(renderer: RendererAttempt, action: string, body?: Blob | string,
    contentType?: string) {
    return novaExecution.fetch(this.rendererUrl(renderer, action), {
      method: body === undefined ? "GET" : "POST", body,
      signal: renderer.abort.signal, credentials: "include",
      ...(contentType && { headers: { "Content-Type": contentType } }),
    })
  }

  observe(event: Record<string, unknown>) {
    if (this.disposed) return
    const cue = visualCue(event)
    if (cue) {
      window.clearTimeout(this.cueTimer)
      window.clearTimeout(this.silenceTimer)
      this.cueTimer = 0
      this.explicitCue = true
      if (typeof event.caption_id === "string") this.captionId = event.caption_id
      this.captionText = ""
      this.sendCue(cue)
      return
    }
    if (isVisualInterruption(event)) {
      this.resetCue()
      return
    }
    if (event.type === "session.output_transcript.ended") {
      if (this.captionText.trim() && !this.explicitCue) this.classifyCaption()
      this.captionText = ""
      this.captionId = null
      this.explicitCue = false
      window.clearTimeout(this.silenceTimer)
      this.silenceTimer = window.setTimeout(() => this.resetCue(), 800)
      return
    }
    if (event.type !== "session.output_transcript.delta" || typeof event.delta !== "string") return
    window.clearTimeout(this.silenceTimer)
    const id = typeof event.caption_id === "string" ? event.caption_id : null
    if (id !== this.captionId) {
      if (this.captionId !== null) this.explicitCue = false
      this.captionId = id
      this.captionText = ""
    }
    if (this.explicitCue) return
    this.captionText = (this.captionText + event.delta).slice(-200)
    if (this.captionText.trim().length < 10 || this.cueTimer) return
    const wait = Math.max(120, 400 - (performance.now() - this.lastCueAt))
    this.cueTimer = window.setTimeout(() => this.classifyCaption(), wait)
  }

  private classifyCaption() {
    window.clearTimeout(this.cueTimer)
    this.cueTimer = 0
    const text = this.captionText.trim()
    if (text) {
      this.lastCueAt = performance.now()
      this.sendCue({ text })
    }
  }

  private resetCue() {
    window.clearTimeout(this.cueTimer)
    window.clearTimeout(this.silenceTimer)
    this.cueTimer = 0
    this.captionId = null
    this.captionText = ""
    this.explicitCue = false
    this.sendCue({ controls: {} })
  }

  private sendCue(cue: FaceCue) {
    this.nextCue = cue
    const renderer = this.renderer
    if (!renderer?.ready) return
    const key = JSON.stringify(cue)
    if (this.cueValue === key) return
    this.cueValue = key
    const payload = JSON.stringify({ ...cue, sequence: this.cueSequence++ })
    void this.request(renderer, "cue", payload, "application/json").then(response => {
      if (!response.ok && response.status !== 409) this.fail(renderer, "Avatar expression update failed")
    }).catch(() => this.fail(renderer, "Avatar expression update failed"))
  }

  private async consume(renderer: RendererAttempt, stream: ReadableStream<Uint8Array>) {
    for await (const frame of visualPackets(stream)) {
      if (this.renderer !== renderer) return
      if (frame.frame <= renderer.lastFrame) continue
      renderer.lastFrame = frame.frame
      this.present(renderer, frame)
    }
    this.fail(renderer, "Avatar visual stream ended")
  }

  private present(renderer: RendererAttempt, frame: VisualFrame) {
    if (!renderer.presented) {
      renderer.presented = true
      this.onStatus(null)
    }
    this.surface.publish("data:image/jpeg;base64," + frame.jpeg)
  }

  private closeRenderer(renderer: RendererAttempt) {
    this.renderer = null
    renderer.abort.abort()
    if (!renderer.opening) return Promise.resolve()
    return novaExecution.fetch(this.rendererUrl(renderer, "close"), {
      method: "DELETE", credentials: "include", keepalive: true,
    }).then(() => undefined, () => undefined)
  }

  private fail(renderer: RendererAttempt, reason: string) {
    if (this.renderer !== renderer || this.disposed) return
    this.close()
    this.onStatus(reason)
  }

  get available() { return !this.disposed && this.renderer?.ready === true }

  close() {
    if (this.disposed) return
    this.disposed = true
    if (this.renderer) void this.closeRenderer(this.renderer)
    window.clearTimeout(this.cueTimer)
    window.clearTimeout(this.silenceTimer)
    this.surface.publish(null)
  }
}