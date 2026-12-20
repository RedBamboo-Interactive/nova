// Mono, 16 kHz. The only output is the outgoing WebRTC track, never the speakers.
// While armed, only 100 ms blocks go to the local detector. Its reply can lag
// behind capture, so a match names the end of its block on this sample clock.
const BLOCK = 1600
const LOOKBACK = 6 * BLOCK
const QUIET_POWER = 10 ** (-45 / 10) // Leaf Voice's default -45 dBFS floor
const HISTORY = 32 * BLOCK // detector queue (25 blocks), lookback and one partial block

class RoomCapture extends AudioWorkletProcessor {
  block = new Float32Array(BLOCK)
  ring = new Float32Array(12 * 16000)
  written = 0
  read = null
  ready = false
  lastLoud = 0
  nextPulse = 0
  muted = false

  constructor() {
    super()
    this.port.onmessage = ({ data }) => {
      if (data.type === "match" && this.read === null) {
        const first = Math.max(0, data.end - LOOKBACK)
        if (first < this.written - HISTORY || first > this.written) return this.fail()
        this.read = this.promptStart(first, data.end)
        this.block.fill(0)
        for (let i = Math.max(0, this.written - HISTORY); i < this.read; i++) this.ring[i % this.ring.length] = 0
      } else if (data.type === "ready") {
        this.ready = true
      } else if (data.type === "mute") {
        this.muted = data.muted
        // Never replay words after a mute, even if they were still in the queue.
        this.read = this.written
        this.ring.fill(0)
      }
    }
  }

  // Discard the tail of "Nova" only if a clear pause separates it from
  // the request. With continuous speech keep the entire overlap.
  promptStart(first, end) {
    let quiet = 0
    const frame = 320
    for (let at = first; at + frame <= Math.min(end, first + 4800); at += frame) {
      let energy = 0
      for (let i = at; i < at + frame; i++) energy += this.ring[i % this.ring.length] ** 2
      quiet = energy < frame * QUIET_POWER ? quiet + 1 : 0
      if (quiet === 5) return at - 4 * frame
    }
    return first
  }

  fail() {
    this.ring.fill(0)
    this.port.postMessage("overflow")
    this.stopped = true
    return false
  }

  process(inputs, outputs) {
    if (this.stopped) return false
    const samples = inputs[0]?.[0]
    if (!samples || this.muted) return true
    const out = outputs[0][0]
    const size = this.ring.length
    if (this.read !== null && this.written - this.read + samples.length > size) return this.fail()
    let energy = 0
    let sent = 0
    for (let i = 0; i < samples.length; i++) {
      const sample = Math.min(1, Math.max(-1, samples[i]))
      const index = this.written++
      energy += sample * sample
      this.ring[index % size] = sample
      if (this.read === null) {
        if (index >= HISTORY) this.ring[(index - HISTORY) % size] = 0
        this.block[index % BLOCK] = sample
        if (this.written % BLOCK === 0) {
          this.port.postMessage(this.block, [this.block.buffer])
          this.block = new Float32Array(BLOCK)
        }
      } else if (this.ready) {
        const slot = this.read++ % size
        out[i] = this.ring[slot]
        sent += out[i] * out[i]
        this.ring[slot] = 0
      }
    }

    // Skip trailing quiet only after sending every voiced sample, then pass through live.
    const floor = samples.length * QUIET_POWER
    if (energy >= floor) this.lastLoud = this.written
    if (this.ready && this.read !== null) {
      if (this.read >= this.lastLoud + 3200) this.read = this.written
      if (sent >= floor && this.written >= this.nextPulse) {
        this.nextPulse = this.written + 4000
        this.port.postMessage("voice")
      }
    }
    return true
  }
}

registerProcessor("nova-room-capture", RoomCapture)
