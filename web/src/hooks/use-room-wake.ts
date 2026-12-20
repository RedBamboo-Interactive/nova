import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { getSettings } from "../lib/settings-store"
import { buildVoiceAudioConstraints } from "../lib/voice-audio-devices"
import { captureUrl, microphoneAlreadyGranted, openWakeDetector, wakePhrase, wakeRate } from "../lib/voice-wake"
import type { VoiceSessionPhase } from "./use-voice-session"
import { WakeInput, type TakeWakeInput } from "../lib/voice-wake-input"

type WakeState = "off" | "confirm" | "loading" | "request" | "armed" | "calling" | "resume" | "failed" | "unavailable"

// Home owns standby. A successful match transfers the same capture graph to the call.
export function useRoomWake(phase: VoiceSessionPhase, enabled: boolean, start: (take: TakeWakeInput) => void, remember?: boolean) {
  const [state, setState] = useState<WakeState>("off")
  const capture = useRef<AbortController | null>(null)
  const onStart = useRef(start)
  useLayoutEffect(() => { onStart.current = start })

  const release = useCallback(() => {
    capture.current?.abort()
    capture.current = null
  }, [])

  const stop = useCallback((next: WakeState = "off") => {
    release()
    setState(next)
  }, [release])

  const listen = useCallback(async (automatic = false, onArmed?: () => void) => {
    if (capture.current || document.visibilityState !== "visible") return
    const control = new AbortController()
    capture.current = control
    const { signal } = control
    let endCall: (() => void) | undefined
    const interrupt = (reason: "failed" | "unavailable") => {
      if (signal.aborted) return
      if (endCall) endCall()
      else stop(reason)
    }
    const fail = () => interrupt("failed")
    const unavailable = () => interrupt("unavailable")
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
      const ctx = new AudioContext({ sampleRate: wakeRate })
      signal.addEventListener("abort", () => { void ctx.close().catch(() => {}) }, { once: true })
      if (ctx.sampleRate !== wakeRate || !ctx.audioWorklet) return unavailable()
      // Autoplay policies may leave resume() pending until a user gesture.
      if (automatic && ctx.state === "suspended") {
        const retry = window.setTimeout(() => {
          if (!signal.aborted && ctx.state === "suspended") stop("resume")
        }, 750)
        signal.addEventListener("abort", () => window.clearTimeout(retry), { once: true })
      }
      const [detector] = await Promise.all([
        openWakeDetector(signal),
        ctx.resume(),
        ctx.audioWorklet.addModule(captureUrl),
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
      // There is no path from this graph to the speakers.
      const output = ctx.createMediaStreamDestination()
      output.channelCount = 1
      signal.addEventListener("abort", () => {
        output.stream.getTracks().forEach(t => t.stop())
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
      let samples = 0
      node.port.onmessage = async ({ data }: MessageEvent<Float32Array>) => {
        if (signal.aborted || endCall) return
        if (!visible()) return fail()
        samples += data.length
        const end = samples
        try {
          const hits = await detector.processAudio(data, wakeRate)
          if (signal.aborted || endCall) return
          if (!visible() || track.readyState !== "live" || track.muted) return fail()
          resetTimeout()
          if (!hits.some(hit => hit.label === wakePhrase)) return
          window.clearTimeout(timer)
          node.port.postMessage({ type: "match", end })
          detector.dispose()
          onStart.current(finish => {
            if (endCall || signal.aborted) throw new Error("Wake input is no longer available")
            const input = new WakeInput(output.stream, track, node.port, control, finish)
            endCall = finish
            capture.current = null
            setState("calling")
            return input
          })
          if (!endCall) stop()
        } catch { if (!endCall) unavailable() }
      }
      source.connect(node).connect(output)
      resetTimeout()
      setState("armed")
      onArmed?.()
    } catch { if (openingMic) fail(); else unavailable() }
  }, [stop])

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
  const restoreStandby = remember ?? (phase === "ended" && state === "calling")
  useLayoutEffect(() => {
    if (remember === false) stop()
    if (!restoreStandby || !enabled || (phase !== "ready" && phase !== "ended")) return
    const restore = () => { void listen(true) }
    document.addEventListener("visibilitychange", restore)
    window.addEventListener("pageshow", restore)
    restore()
    return () => {
      document.removeEventListener("visibilitychange", restore)
      window.removeEventListener("pageshow", restore)
    }
  }, [enabled, listen, phase, remember, restoreStandby, stop])

  useLayoutEffect(() => {
    if (!enabled || phase === "paused" || phase === "error" || phase === "degraded" || phase === "closing" || phase === "closed") stop()
    else if (phase === "starting") release()
  }, [enabled, phase, release, stop])

  return {
    state, stop: () => stop(),
    confirm: () => setState("confirm"),
    arm: (onArmed?: () => void) => { if (enabled) void listen(false, onArmed) },
  }
}
