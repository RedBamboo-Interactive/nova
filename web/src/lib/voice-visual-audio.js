class NovaAvatarAudio extends AudioWorkletProcessor {
  constructor() {
    super()
    this.block = new Int16Array(sampleRate / 2)
    this.offset = 0
    this.firstSample = 0
  }

  process(inputs, outputs) {
    const source = inputs[0]
    const target = outputs[0]
    if (!source?.length) return true
    for (let channel = 0; channel < target.length; channel++)
      target[channel].set(source[channel] || source[0])
    for (let i = 0; i < source[0].length; i++) {
      if (this.offset === 0) this.firstSample = currentFrame + i
      const sample = (source[0][i] + (source[1]?.[i] ?? source[0][i])) / 2
      this.block[this.offset++] = Math.round(Math.max(-1, Math.min(32767 / 32768, sample)) * 32768)
      if (this.offset === this.block.length) {
        const pcm = this.block.buffer
        this.port.postMessage({ time: this.firstSample / sampleRate, pcm }, [pcm])
        this.block = new Int16Array(sampleRate / 2)
        this.offset = 0
      }
    }
    return true
  }
}

registerProcessor("nova-avatar-audio", NovaAvatarAudio)