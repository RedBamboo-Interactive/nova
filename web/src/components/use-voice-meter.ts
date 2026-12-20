import { useEffect, useRef, useState } from "react"
import type { useVoiceSession } from "../hooks/use-voice-session"
import { voiceBandCount } from "../lib/voice-playback-spectrum"

function formatElapsed(startedAt: number | null, now: number) {
  if (!startedAt) return "0:00"
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000))
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`
}

export function useCallElapsed(startedAt: number | null) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!startedAt) return
    const interval = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(interval)
  }, [startedAt])
  return formatElapsed(startedAt, now)
}

// Both the panel and the header read the call's existing playback analyser.
export function useVoiceMeter<T extends HTMLElement>(readPlaybackSpectrum?: ReturnType<typeof useVoiceSession>["readPlaybackSpectrum"]) {
  const meterRef = useRef<T>(null)
  const [playbackActive, setPlaybackActive] = useState<boolean | null>(null)
  useEffect(() => {
    setPlaybackActive(null)
    if (!readPlaybackSpectrum || !meterRef.current) return
    const meter = meterRef.current
    const owner = meter.ownerDocument.defaultView
    if (!owner) return
    const motion = owner.matchMedia("(prefers-reduced-motion: reduce)")
    let frame = 0
    let lastSample = -Infinity
    let lastSpeech = -Infinity
    let active: boolean | null = null
    const sample = (now: number) => {
      frame = owner.requestAnimationFrame(sample)
      if (now - lastSample < 32) return
      lastSample = now
      const levels = readPlaybackSpectrum()
      if (levels?.some(level => level > 0.12)) lastSpeech = now
      const next = levels ? now - lastSpeech < 230 : null
      if (next !== active) {
        active = next
        setPlaybackActive(next)
        if (next === null) {
          for (let index = 0; index < voiceBandCount; index++) meter.style.removeProperty("--voice-band-" + index)
        }
      }
      if (next && levels && !motion.matches) {
        levels.forEach((level, index) => {
          meter.style.setProperty("--voice-band-" + index, level.toFixed(2))
        })
      }
    }
    frame = owner.requestAnimationFrame(sample)
    return () => {
      owner.cancelAnimationFrame(frame)
      for (let index = 0; index < voiceBandCount; index++) meter.style.removeProperty("--voice-band-" + index)
    }
  }, [readPlaybackSpectrum])
  return { meterRef, playbackActive }
}
