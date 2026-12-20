// One 100 ms block of mono 16 kHz PCM at a time. Never copy input into output.
class RoomCapture extends AudioWorkletProcessor {
  block = new Float32Array(1600)
  offset = 0

  process(inputs) {
    const samples = inputs[0]?.[0]
    if (!samples) return true
    for (let i = 0; i < samples.length; i++) {
      this.block[this.offset++] = Math.min(1, Math.max(-1, samples[i]))
      if (this.offset === this.block.length) {
        this.port.postMessage(this.block, [this.block.buffer])
        this.block = new Float32Array(1600)
        this.offset = 0
      }
    }
    return true
  }
}

registerProcessor("nova-room-capture", RoomCapture)
