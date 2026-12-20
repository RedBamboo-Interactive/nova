import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { getSettings } from "../lib/settings-store"
import { buildVoiceAudioConstraints } from "../lib/voice-audio-devices"
import { examplesNeeded, matchesPhrase, phraseDistance, WakeReader, wakeRate, type Phrase } from "../lib/voice-wake"
import type { VoiceSessionPhase } from "./use-voice-session"

type WakeState = "off" | "request" | "training" | "retry" | "confirm" | "armed" | "calling" | "failed"

// Only exists while the room surface is visible. Patterns live in memory for
// that surface. Standby never connects a microphone to a peer or audio output.
export function useRoomWake(phase: VoiceSessionPhase, enabled: boolean, start: () => void) {
  const [state, setState] = useState<WakeState>("off")
  const [count, setCount] = useState(0)
  const examples = useRef<Phrase[]>([])
  const context = useRef<AudioContext | null>(null)
  const capture = useRef<AbortController | null>(null)
  const armed = useRef(false)
  const onStart = useRef(start)
  useLayoutEffect(() => { onStart.current = start })

  const release = useCallback(() => {
    capture.current?.abort()
    capture.current = null
  }, [])

  const stop = useCallback((next: WakeState = "off") => {
    armed.current = false
    release()
    const ctx = context.current
    context.current = null
    if (ctx) void ctx.close().catch(() => {})
    examples.current = []
    setCount(0)
    setState(next)
  }, [release])

  const listen = useCallback(async () => {
    release()
    const control = new AbortController()
    capture.current = control
    const { signal } = control
    setState("request")
    const fail = () => { if (!signal.aborted) stop("failed") }
    try {
      if (document.visibilityState !== "visible") return fail()
      const ctx = context.current ??= new AudioContext({ sampleRate: wakeRate })
      await ctx.resume()
      if (signal.aborted) return
      const stream = await navigator.mediaDevices.getUserMedia({ audio: buildVoiceAudioConstraints(getSettings()) })
      const dispose = () => stream.getTracks().forEach(track => track.stop())
      if (signal.aborted) return dispose()
      signal.addEventListener("abort", dispose)
      const track = stream.getAudioTracks()[0]
      if (track?.readyState !== "live" || ctx.state !== "running") return fail()
      track.addEventListener("ended", fail, { signal })
      track.addEventListener("mute", fail, { signal })
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 8192
      const source = ctx.createMediaStreamSource(stream)
      source.connect(analyser)
      const wave = new Float32Array(analyser.fftSize)
      const reader = new WakeReader()
      setState(armed.current ? "armed" : "training")
      const timer = window.setInterval(() => {
        if (signal.aborted) return
        if (document.visibilityState !== "visible" || ctx.state !== "running") return fail()
        const at = Math.round(ctx.currentTime * wakeRate)
        analyser.getFloatTimeDomainData(wave)
        const phrase = reader.read(wave, at)
        wave.fill(0)
        if (!phrase) return
        const samples = examples.current
        if (armed.current) {
          if (!matchesPhrase(samples, phrase)) return
          release()
          setState("calling")
          onStart.current()
          return
        }
        if (samples.some(sample => phraseDistance(sample, phrase) > 0.06)) {
          setState("retry")
          return
        }
        samples.push(phrase)
        setCount(samples.length)
        setState("training")
        if (samples.length === examplesNeeded) {
          release()
          setState("confirm")
        }
      }, 60)
      signal.addEventListener("abort", () => {
        window.clearInterval(timer)
        source.disconnect()
        analyser.disconnect()
      })
    } catch { fail() }
  }, [release, stop])

  useLayoutEffect(() => {
    const hide = () => { if (document.visibilityState !== "visible") stop() }
    const leave = () => stop()
    document.addEventListener("visibilitychange", hide)
    window.addEventListener("pagehide", leave)
    return () => {
      document.removeEventListener("visibilitychange", hide)
      window.removeEventListener("pagehide", leave)
      stop()
    }
  }, [stop])

  useLayoutEffect(() => {
    if (!enabled || phase === "paused" || phase === "error" || phase === "degraded" || phase === "closing") stop()
    else if (phase === "starting") release()
  }, [enabled, phase, release, stop])

  useEffect(() => {
    const ctx = context.current
    if (!armed.current || !ctx) return
    if (phase === "connected") {
      // One short cue after connection. Never route microphone audio to the speaker.
      const tone = ctx.createOscillator()
      const gain = ctx.createGain()
      const now = ctx.currentTime
      tone.frequency.value = 740
      gain.gain.setValueAtTime(0, now)
      gain.gain.linearRampToValueAtTime(0.09, now + 0.015)
      gain.gain.linearRampToValueAtTime(0, now + 0.16)
      tone.connect(gain).connect(ctx.destination)
      tone.start(now)
      tone.stop(now + 0.17)
    } else if (phase === "ended") {
      void listen()
    }
  }, [phase, listen])

  return {
    state, count, stop: () => stop(),
    train: () => { stop(); void listen() },
    arm: () => {
      if (examples.current.length !== examplesNeeded) return
      armed.current = true
      void listen()
    },
  }
}
