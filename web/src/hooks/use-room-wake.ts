import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { getSettings } from "../lib/settings-store"
import { buildVoiceAudioConstraints } from "../lib/voice-audio-devices"
import { captureUrl, microphoneAlreadyGranted, openWakeDetector, wakePhrase, wakeRate } from "../lib/voice-wake"
import type { VoiceSessionPhase } from "./use-voice-session"

type WakeState = "off" | "confirm" | "loading" | "request" | "armed" | "calling" | "resume" | "failed" | "unavailable"

// Only the visible room surface owns standby. The AudioContext survives a
// wake call for its ready cue. The worker and microphone do not.
export function useRoomWake(phase: VoiceSessionPhase, enabled: boolean, start: () => void, remember?: boolean) {
  const [state, setState] = useState<WakeState>("off")
  const context = useRef<AudioContext | null>(null)
  const capture = useRef<AbortController | null>(null)
  const onStart = useRef(start)
  useLayoutEffect(() => { onStart.current = start })

  const release = useCallback(() => {
    capture.current?.abort()
    capture.current = null
  }, [])

  const stop = useCallback((next: WakeState = "off") => {
    release()
    const ctx = context.current
    context.current = null
    if (ctx) void ctx.close().catch(() => {})
    setState(next)
  }, [release])

  const listen = useCallback(async (automatic = false, onArmed?: () => void) => {
    if (capture.current || document.visibilityState !== "visible") return
    const control = new AbortController()
    capture.current = control
    const { signal } = control
    const fail = () => { if (!signal.aborted) stop("failed") }
    const unavailable = () => { if (!signal.aborted) stop("unavailable") }
    setState("loading")
    let openingMic = false
    let timer = window.setTimeout(unavailable, 30000)
    signal.addEventListener("abort", () => window.clearTimeout(timer))
    try {
      // Never present a fresh permission prompt on navigation or tab restore.
      if (automatic) {
        const granted = await microphoneAlreadyGranted(navigator.permissions)
        if (signal.aborted) return
        if (!granted) return stop("resume")
      }
      const existing = context.current
      const ctx = context.current ??= new AudioContext({ sampleRate: wakeRate })
      if (ctx.sampleRate !== wakeRate || !ctx.audioWorklet) return unavailable()
      // Autoplay policies may leave resume() pending until a user gesture.
      if (automatic && ctx.state === "suspended") {
        const retry = window.setTimeout(() => {
          if (!signal.aborted && ctx.state === "suspended") stop("resume")
        }, 750)
        signal.addEventListener("abort", () => window.clearTimeout(retry), { once: true })
      }
      // Register once per context, including after a normal call expiry.
      const [detector] = await Promise.all([
        openWakeDetector(signal),
        ctx.resume(),
        existing ? undefined : ctx.audioWorklet.addModule(captureUrl),
      ])
      window.clearTimeout(timer)
      if (signal.aborted) return
      if (document.visibilityState !== "visible" || ctx.state !== "running") return fail()
      setState("request")
      openingMic = true
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { ...buildVoiceAudioConstraints(getSettings()), channelCount: 1 },
      })
      const dispose = () => stream.getTracks().forEach(track => track.stop())
      if (signal.aborted) return dispose()
      signal.addEventListener("abort", dispose)
      const track = stream.getAudioTracks()[0]
      const visible = () => document.visibilityState === "visible" && ctx.state === "running"
      if (!visible() || track?.readyState !== "live") return fail()
      track.addEventListener("ended", fail, { signal })
      track.addEventListener("mute", fail, { signal })
      ctx.addEventListener("statechange", () => { if (!visible()) fail() }, { signal })

      const source = ctx.createMediaStreamSource(stream)
      const node = new AudioWorkletNode(ctx, "nova-room-capture", { channelCount: 1, channelCountMode: "explicit" })
      signal.addEventListener("abort", () => {
        node.port.close()
        source.disconnect()
        node.disconnect()
      })
      node.onprocessorerror = unavailable
      // A frozen processor must not leave a live mic labelled as listening.
      const resetTimeout = () => {
        window.clearTimeout(timer)
        timer = window.setTimeout(unavailable, 5000)
      }
      node.port.onmessage = async ({ data }: MessageEvent<Float32Array>) => {
        if (signal.aborted) return
        if (!visible()) return fail()
        try {
          const hits = await detector.processAudio(data, wakeRate)
          if (signal.aborted) return
          if (!visible() || track.readyState !== "live" || track.muted) return fail()
          resetTimeout()
          if (!hits.some(hit => hit.label === wakePhrase)) return
          // Invalidate every outstanding block before the call requests its own mic.
          release()
          setState("calling")
          onStart.current()
        } catch { unavailable() }
      }
      source.connect(node).connect(ctx.destination) // The worklet has silent output.
      resetTimeout()
      setState("armed")
      onArmed?.()
    } catch { if (openingMic) fail(); else unavailable() }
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

  // Only the Home dashboard supplies a saved choice. A discussion's voice
  // panel must never inherit permission to listen for a different LIVE.
  useLayoutEffect(() => {
    if (remember === false) stop()
    if (!remember || !enabled || (phase !== "ready" && phase !== "ended")) return
    const restore = () => { void listen(true) }
    document.addEventListener("visibilitychange", restore)
    window.addEventListener("pageshow", restore)
    restore()
    return () => {
      document.removeEventListener("visibilitychange", restore)
      window.removeEventListener("pageshow", restore)
    }
  }, [enabled, listen, phase, remember, stop])

  useLayoutEffect(() => {
    if (!enabled || phase === "paused" || phase === "error" || phase === "degraded" || phase === "closing" || phase === "closed") stop()
    else if (phase === "starting") release()
  }, [enabled, phase, release, stop])

  useEffect(() => {
    const ctx = context.current
    if (!ctx) return
    if (phase === "connected") {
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
    } else if (phase === "ended" && remember === undefined) {
      void listen()
    }
  }, [phase, listen, remember])

  return {
    state, stop: () => stop(),
    confirm: () => setState("confirm"),
    arm: (onArmed?: () => void) => { if (enabled) void listen(false, onArmed) },
  }
}
