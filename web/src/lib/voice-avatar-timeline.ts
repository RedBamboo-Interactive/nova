export interface VisualFrame { frame: number; jpeg: string }

export const avatarAudioDelaySeconds = 2.1
const framesPerSecond = 24
const lagLimitSeconds = 0.75

// The initial decoded batch includes one extra frame before the regular timed sequence.
function framePosition(frame: number) {
  return Math.max(0, frame - 1) / framesPerSecond
}

/** One renderer attempt, anchored to its first PCM block on the unchanged playback clock. */
export class VoiceAvatarTimeline {
  private frames: VisualFrame[] = []
  private audioStart: number | null = null
  private latestFrame = -1

  noteAudio(at: number) {
    this.audioStart ??= at
  }

  push(frame: VisualFrame) {
    if (frame.frame <= this.latestFrame) return false
    this.latestFrame = frame.frame
    this.frames.push(frame)
    if (this.frames.length > 100) this.frames.shift()
    return true
  }

  discardFrames() {
    this.frames = []
  }

  frameAt(audioClock: number, cutTime: number): VisualFrame | "behind" | undefined {
    if (this.audioStart === null) return
    const position = audioClock - this.audioStart - avatarAudioDelaySeconds
    if (position > lagLimitSeconds && position - framePosition(this.latestFrame) > lagLimitSeconds)
      return "behind"
    let frame: VisualFrame | undefined
    while (this.frames.length && framePosition(this.frames[0].frame) <= position) frame = this.frames.shift()
    if (frame && this.audioStart + framePosition(frame.frame) >= cutTime
      && position - frame.frame / framesPerSecond <= 0.33) return frame
  }
}
