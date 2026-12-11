import tapUrl from "./voice-visual-audio.js?url&no-inline"
import { novaExecution } from "./api"

export type VoiceVisualMode = "portrait" | "liveportrait" | "locavatar"
const controlNames = ["smile", "widen", "furrow", "squint", "tilt"] as const
type FaceControls = Partial<Record<typeof controlNames[number], number>>
type FaceCue = { text: string } | { controls: FaceControls; action?: string }
const delay = 2.1

export const visualModeLabels: Record<VoiceVisualMode, string> = {
  portrait: "Portrait", liveportrait: "LivePortrait stills", locavatar: "LocAvatar video",
}

export function isVisualMode(mode: unknown): mode is VoiceVisualMode {
  return mode === "portrait" || mode === "liveportrait" || mode === "locavatar"
}

export function readVisualMode(): VoiceVisualMode {
  try {
    const mode = localStorage.getItem("nova:voice-visual-mode")
    return isVisualMode(mode) ? mode : "portrait"
  } catch { return "portrait" }
}

export function persistVisualMode(mode: VoiceVisualMode) {
  try { localStorage.setItem("nova:voice-visual-mode", mode) } catch { /* private storage */ }
}

function visualCue(event: Record<string, unknown>): FaceCue | null {
  if (event.type !== "session.avatar.cue") return null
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

interface VisualFrame { frame: number; jpeg: string }

/** Presentation is owned by one call. Moving the image to Float does not start media. */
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
  private readonly abort = new AbortController()
  private readonly audioClock: AudioContext | undefined
  private frameRequest = 0
  private firstAudio: number | null = null
  private audioCutTime = -Infinity
  private delayNodes: {
    tap: AudioWorkletNode
    hold: DelayNode
    output: MediaStreamAudioDestinationNode
  } | undefined
  private frames: VisualFrame[] = []
  private pendingAudio = 0
  private audioQueue: Promise<void> = Promise.resolve()
  private audioTarget: HTMLAudioElement | undefined
  private original: MediaStream | undefined
  private cueValue = ""
  private cueSequence = 0
  private explicitCue = false
  private nextCue: FaceCue = { controls: {} }
  private captionId: string | null = null
  private captionText = ""
  private cueTimer = 0
  private silenceTimer = 0
  private lastCueAt = -Infinity
  private ready = false
  private selectedPath: string | null = null
  private latestFrame = -1
  private disposed = false

  constructor(
    private readonly mode: Exclude<VoiceVisualMode, "portrait">,
    private readonly base: string,
    private readonly surface: VoiceVisualSurface,
    private readonly onFailure: () => void,
    clock?: AudioContext,
  ) { this.audioClock = clock }

  async start(avatarUrl: string, remote: MediaStream, sink: HTMLAudioElement) {
    const portrait = new URL(avatarUrl, window.location.href)
    const supportedPath = (url: URL) => url.origin === window.location.origin
      && (url.pathname.startsWith("/api/assets/") || url.pathname === "/nova-avatar.png"
        || url.pathname === "/api/apps/nova/avatar")
    if (!supportedPath(portrait))
      throw new Error("An outfit image in Leaf Assets is required")
    const signal = this.abort.signal
    const response = await novaExecution.fetch(portrait.pathname + portrait.search, { signal, credentials: "include" })
    if (!response.ok || !supportedPath(new URL(response.url))) throw new Error("Could not load the call portrait")
    const image = await response.blob()
    if (!["image/png", "image/webp", "image/jpeg"].includes(image.type) || image.size > 4_194_304)
      throw new Error("This portrait cannot be sent to the renderer")
    const start = await this.request(this.mode, image, image.type)
    if (!start.ok) throw new Error("Could not start the visual renderer")
    this.selectedPath = this.base
    if (this.disposed) { this.closeRenderer(); return }
    const frames = await this.request("frames")
    if (!frames.ok || !frames.body) throw new Error("Could not open the visual stream")
    this.ready = true
    void this.consume(frames.body).catch(() => this.fail())
    if (this.mode === "locavatar") await this.attachAudio(remote, sink)
    else this.sendCue(this.nextCue)
  }

  private request(action: string, body?: Blob | ArrayBuffer | string, contentType?: string) {
    return novaExecution.fetch(this.base + "/" + action, {
      method: body === undefined ? "GET" : "POST", body,
      signal: this.abort.signal, credentials: "include",
      ...(contentType && { headers: { "Content-Type": contentType } }),
    })
  }

  observe(event: Record<string, unknown>) {
    if (this.disposed) return
    if (this.mode === "locavatar") {
      if (isVisualInterruption(event)) this.interrupt()
      return
    }
    const cue = visualCue(event)
    if (cue) {
      window.clearTimeout(this.cueTimer)
      window.clearTimeout(this.silenceTimer)
      this.cueTimer = 0
      this.explicitCue = true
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
    if (!this.ready) return
    const key = JSON.stringify(cue)
    if (this.cueValue === key) return
    this.cueValue = key
    const payload = JSON.stringify({ ...cue, sequence: this.cueSequence++ })
    void this.request("cue", payload, "application/json").then(response => {
      if (!response.ok && response.status !== 409) this.fail()
    }).catch(() => this.fail())
  }

  private async attachAudio(remote: MediaStream, sink: HTMLAudioElement) {
    const ctx = this.audioClock
    if (!ctx || ctx.sampleRate !== 48000) throw new Error("The avatar needs a 48 kHz audio clock")
    await ctx.resume()
    await ctx.audioWorklet.addModule(tapUrl)
    if (ctx.state !== "running" || this.abort.signal.aborted) throw new Error("The avatar audio clock could not start")
    const source = ctx.createMediaStreamSource(remote)
    const tap = new AudioWorkletNode(ctx, "nova-avatar-audio")
    const heldAudio = ctx.createDelay(3)
    heldAudio.delayTime.value = delay
    const output = ctx.createMediaStreamDestination()
    tap.port.onmessage = (event: MessageEvent<{ time: number; pcm: ArrayBuffer }>) => {
      if (this.disposed) return
      const { time, pcm } = event.data
      if (this.firstAudio === null) this.firstAudio = time
      if (++this.pendingAudio > 5) { this.fail(); return }
      this.audioQueue = this.audioQueue.then(async () => {
        if (this.disposed) return
        const sent = await this.request("audio", pcm, "application/octet-stream")
        if (!sent.ok) throw new Error("The avatar renderer could not receive audio")
      }).catch(() => this.fail()).finally(() => { this.pendingAudio-- })
    }
    source.connect(tap).connect(heldAudio).connect(output)
    this.delayNodes = { tap, hold: heldAudio, output }
    this.audioTarget = sink
    this.original = remote
    sink.srcObject = output.stream
    const paint = () => {
      if (this.disposed) return
      if (this.firstAudio !== null) {
        const position = ctx.currentTime - this.firstAudio - delay
        if (position > 0.75 && position - Math.max(0, this.latestFrame - 1) / 24 > 0.75) {
          this.fail()
          return
        }
        let frame: VisualFrame | undefined
        while (this.frames.length && Math.max(0, this.frames[0].frame - 1) / 24 <= position) frame = this.frames.shift()
        if (frame && this.firstAudio + Math.max(0, frame.frame - 1) / 24 >= this.audioCutTime
          && position - frame.frame / 24 <= 0.33) this.present(frame)
      }
      this.frameRequest = requestAnimationFrame(paint)
    }
    this.frameRequest = requestAnimationFrame(paint)
  }

  interrupt() {
    const ctx = this.audioClock
    if (this.mode !== "locavatar" || !ctx || this.disposed) return
    this.audioCutTime = ctx.currentTime
    this.frames = []
    this.surface.publish(null)
    const nodes = this.delayNodes
    if (!nodes) return
    try {
      // Use the same sink and clock, with an empty delay line for the next words.
      const hold = ctx.createDelay(3)
      hold.delayTime.value = delay
      nodes.tap.disconnect(nodes.hold)
      nodes.hold.disconnect(nodes.output)
      nodes.tap.connect(hold).connect(nodes.output)
      nodes.hold = hold
    } catch { this.fail() }
  }

  private async consume(stream: ReadableStream<Uint8Array>) {
    for await (const frame of visualPackets(stream)) {
      if (this.disposed) return
      if (frame.frame <= this.latestFrame) continue
      this.latestFrame = frame.frame
      if (this.mode === "liveportrait") this.present(frame)
      else {
        this.frames.push(frame)
        if (this.frames.length > 100) this.frames.shift()
      }
    }
    this.fail()
  }

  private present(frame: VisualFrame) {
    this.surface.publish("data:image/jpeg;base64," + frame.jpeg)
  }

  private closeRenderer() {
    const path = this.selectedPath
    this.selectedPath = null
    if (path) void novaExecution.fetch(path + "/close", {
      method: "DELETE", credentials: "include", keepalive: true,
    }).catch(() => undefined)
  }

  private fail() {
    if (this.disposed) return
    this.close(true)
    this.onFailure()
  }

  close(restoreAudio = false) {
    if (this.disposed) return
    this.disposed = true
    this.abort.abort()
    this.closeRenderer()
    cancelAnimationFrame(this.frameRequest)
    window.clearTimeout(this.cueTimer)
    window.clearTimeout(this.silenceTimer)
    this.frames = []
    this.surface.publish(null)
    if (restoreAudio && this.audioTarget && this.original) {
      this.audioTarget.srcObject = this.original
      void this.audioTarget.play().catch(() => undefined)
    }
    if (this.audioClock && this.audioClock.state !== "closed") void this.audioClock.close().catch(() => undefined)
  }
}