// Read the stream feeding the call's playback element without changing its output.
const edgesHz = [110, 330, 700, 1450, 2900, 5600]
export const voiceBandCount = edgesHz.length - 1
const silenceDb = -68

export class VoicePlaybackSpectrum {
  private readonly analyser: AnalyserNode
  private readonly bins: Float32Array<ArrayBuffer>
  private readonly edges: number[]
  private readonly levels = new Float32Array(voiceBandCount)
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null

  private constructor(private readonly context: AudioContext) {
    this.analyser = context.createAnalyser()
    this.analyser.fftSize = 2048
    this.analyser.smoothingTimeConstant = 0.35
    this.bins = new Float32Array(this.analyser.frequencyBinCount)
    this.edges = edgesHz.map(hz => Math.min(this.bins.length, Math.ceil(hz * this.analyser.fftSize / context.sampleRate)))
  }

  static create() {
    let context: AudioContext | undefined
    try {
      context = new AudioContext()
      const spectrum = new VoicePlaybackSpectrum(context)
      void context.resume().catch(() => undefined)
      return spectrum
    } catch {
      void context?.close().catch(() => undefined)
      return null
    }
  }

  read(audio: HTMLAudioElement) {
    if (this.context.state !== "running") return null
    const stream = audio.srcObject
    if (!(stream instanceof MediaStream)) return null
    if (stream !== this.stream) {
      this.source?.disconnect()
      this.source = null
      this.stream = stream
      try {
        const source = this.context.createMediaStreamSource(stream)
        source.connect(this.analyser)
        this.source = source
      } catch {
        return null
      }
    }
    if (!this.source) return null
    if (audio.paused || audio.muted || audio.volume === 0) return this.levels.fill(0)

    this.analyser.getFloatFrequencyData(this.bins)
    for (let band = 0; band < voiceBandCount; band++) {
      let peak = silenceDb
      for (let bin = this.edges[band]; bin < this.edges[band + 1]; bin++) {
        peak = Math.max(peak, this.bins[bin])
      }
      this.levels[band] = Math.min(1, (peak - silenceDb) / 42)
    }
    return this.levels
  }

  close() {
    this.source?.disconnect()
    this.source = null
    this.stream = null
    if (this.context.state !== "closed") void this.context.close().catch(() => undefined)
  }
}
