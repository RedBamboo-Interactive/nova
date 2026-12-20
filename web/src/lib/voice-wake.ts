// Speaker-dependent phrase matching. Enrolment and live input use the same
// Web Audio spectra. Only short normalized patterns survive between phrases.
export type Phrase = Float32Array[]
const bands = [3, 5, 7, 9, 11, 14, 17, 20, 24, 29, 35, 42, 50, 60, 72, 86, 103, 124, 149, 179, 215]

export const wakeRate = 16000
const frameLength = 512
const stride = wakeRate / 50
export const examplesNeeded = 3

// Match Web Audio's 512-sample Blackman window and dB scale. Goertzel
// computes only the bins used below, with no third-party model or audio upload.
const radians = 2 * Math.PI / frameLength
const windowWeights = Float32Array.from({ length: frameLength }, (_, i) =>
  0.42 - 0.5 * Math.cos(radians * i) + 0.08 * Math.cos(2 * radians * i))
const coefficients = Float64Array.from({ length: bands[bands.length - 1] }, (_, k) => 2 * Math.cos(radians * k))

// Read overlapping 20 ms steps by the audio clock, even when UI timers run late.
// The analyser is the only rolling buffer. A gap beyond it invalidates the phrase.
export class WakeReader {
  private end = 0
  private segment = new WakeSegment()
  private frame = new Float32Array(frameLength)
  private db = new Float32Array(coefficients.length)

  read(samples: Float32Array, at: number): Phrase | null {
    if (!this.end || at - this.end + frameLength > samples.length) {
      this.end = at
      this.segment = new WakeSegment()
      return null
    }
    while (this.end + stride <= at) {
      this.end += stride
      const offset = samples.length - (at - this.end) - frameLength
      for (let i = 0; i < frameLength; i++) this.frame[i] = samples[offset + i] * windowWeights[i]
      for (let k = bands[0]; k < coefficients.length; k++) {
        const c = coefficients[k]
        let a = 0, b = 0
        for (let i = 0; i < frameLength; i++) {
          const next = this.frame[i] + c * a - b
          b = a
          a = next
        }
        this.db[k] = 10 * Math.log10((a * a + b * b - c * a * b) / (frameLength * frameLength))
      }
      const phrase = this.segment.push(this.db)
      if (phrase) return phrase
    }
    return null
  }
}

function shape(db: Float32Array) {
  const frame = new Float32Array(bands.length - 1)
  let peak = -120
  for (let i = 0; i < frame.length; i++) {
    let level = -120
    for (let j = bands[i]; j < bands[i + 1]; j++) level = Math.max(level, db[j])
    frame[i] = level
    peak = Math.max(peak, level)
  }
  // Remove absolute volume and the noise floor before comparing spectral shapes.
  let sum = 0
  for (let i = 0; i < frame.length; i++) {
    frame[i] = Math.max(0, frame[i] - peak + 35)
    sum += frame[i] * frame[i]
  }
  const norm = Math.sqrt(sum) || 1
  for (let i = 0; i < frame.length; i++) frame[i] /= norm
  return frame
}

// Bounded dynamic time warping tolerates small differences in speaking speed.
// Penalize stretching so one long vowel cannot stand in for the whole phrase.
export function phraseDistance(a: Phrase, b: Phrase): number {
  if (!a.length || !b.length || Math.max(a.length, b.length) > 1.58 * Math.min(a.length, b.length)) return Infinity
  let prev = new Float32Array(b.length + 1).fill(Infinity)
  let next = prev.slice()
  prev[0] = 0
  for (let i = 1; i <= a.length; i++) {
    next.fill(Infinity)
    const center = i * b.length / a.length
    for (let j = Math.max(1, Math.ceil(center - 8)); j <= Math.min(b.length, center + 8); j++) {
      let dot = 0
      for (let k = 0; k < a[i - 1].length; k++) dot += a[i - 1][k] * b[j - 1][k]
      next[j] = Math.min(prev[j - 1], Math.min(prev[j], next[j - 1]) + 0.04) + Math.max(0, 1 - dot)
    }
    const swap = prev
    prev = next
    next = swap
  }
  return prev[b.length] / Math.max(a.length, b.length)
}

export function matchesPhrase(examples: Phrase[], phrase: Phrase) {
  if (examples.length !== examplesNeeded) return false
  const scores = examples.map(example => phraseDistance(example, phrase)).sort((a, b) => a - b)
  const spread = Math.max(phraseDistance(examples[0], examples[1]),
    phraseDistance(examples[0], examples[2]), phraseDistance(examples[1], examples[2]))
  // Require two matches within 15% of the training spread. A wider margin
  // admitted near homophones in the synthetic speech checks.
  return scores[1] <= Math.min(0.06, Math.max(0.024, spread * 1.15))
}

export class WakeSegment {
  private noise = -74
  private quiet = 0
  private frames: Phrase = []
  private overflow = false

  // Require silence around a short, isolated phrase. Long conversation is
  // discarded until the next pause, never searched for an embedded match.
  push(db: Float32Array): Phrase | null {
    let peak = -120
    for (let i = 4; i < 120; i++) peak = Math.max(peak, db[i])
    const loud = peak > Math.max(-68, this.noise + 10)
    if (!loud || this.overflow) {
      this.noise += (Math.max(-84, peak) - this.noise) * (peak > this.noise ? 0.06 : 0.14)
    }
    if (!this.frames.length && !loud) return null
    this.quiet = loud ? 0 : this.quiet + 1
    if (this.frames.length < 95) this.frames.push(shape(db))
    else this.overflow = true
    if (this.quiet < 13) return null
    const phrase = this.frames.slice(0, -this.quiet)
    const valid = !this.overflow && phrase.length >= 18 && phrase.length <= 80
      && phraseDistance(phrase, [...phrase].reverse()) > 0.036
    this.frames = []
    this.quiet = 0
    this.overflow = false
    return valid ? phrase : null
  }
}
