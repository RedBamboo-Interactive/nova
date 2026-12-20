// A wake call takes ownership synchronously, before any network work. A
// rejected start leaves capture with Home so it can release it immediately.
export type TakeWakeInput = (end: () => void) => WakeInput

const CONNECT_MS = 12_000
const FOLLOW_UP_MS = 15_000
const REPLY_MS = 55_000 // allow the pipeline's 45 s reply timeout and its notice

export class WakeInput {
  readonly stream: MediaStream
  private readonly mic: MediaStreamTrack
  private readonly port: MessagePort
  private readonly control: AbortController
  private readonly end: () => void
  private timer: ReturnType<typeof setTimeout>
  private connected = false
  private awaitingReply = false
  private lastEvent = 0

  constructor(stream: MediaStream, mic: MediaStreamTrack, port: MessagePort, control: AbortController, end: () => void) {
    this.stream = stream
    this.mic = mic
    this.port = port
    this.control = control
    this.end = end
    this.timer = setTimeout(end, CONNECT_MS)
    port.onmessage = ({ data }) => {
      if (control.signal.aborted) return
      if (data === "overflow") return end()
      // Give a follow-up time to reach STT. Background noise alone cannot
      // keep a metered session alive indefinitely.
      if (data === "voice" && this.connected && !this.awaitingReply && this.mic.enabled &&
          performance.now() - this.lastEvent < 30_000) this.schedule(FOLLOW_UP_MS)
    }
  }

  private schedule(ms: number) {
    clearTimeout(this.timer)
    this.timer = setTimeout(this.end, ms)
  }

  ready() {
    if (this.connected || this.control.signal.aborted) return
    this.connected = true
    this.port.postMessage({ type: "ready" })
    this.lastEvent = performance.now()
    this.schedule(FOLLOW_UP_MS)
  }

  observe(event: Record<string, unknown>) {
    if (this.control.signal.aborted) return
    if (event.type === "session.started") return this.ready()
    switch (event.type) {
      case "session.input_transcript.preview":
      case "session.input_transcript.preview_ended":
        break
      case "session.input_transcript.committed":
      case "session.input_transcript.delta":
      case "session.delegation.created":
      case "session.output_transcript.preview":
        this.awaitingReply = true
        break
      case "session.output_transcript.delta":
        // The pipeline emits caption_final on playback drain. Progress and
        // acknowledgments leave the question pending.
        this.awaitingReply = event.caption_final !== true ||
          event.caption_reason === "acknowledgment" || event.caption_reason === "progress"
        break
      case "session.output_transcript.ended":
      case "session.delegation.cancelled":
        this.awaitingReply = false
        break
      case "session.notice":
        if ((event.notice as { code?: string })?.code !== "taking_longer") this.awaitingReply = false
        break
      default: return
    }
    this.lastEvent = performance.now()
    this.schedule(this.awaitingReply ? REPLY_MS : FOLLOW_UP_MS)
  }

  mute(muted: boolean) {
    this.mic.enabled = !muted
    this.port.postMessage({ type: "mute", muted })
  }

  close() {
    clearTimeout(this.timer)
    this.port.onmessage = null
    this.control.abort()
  }
}
