import { useCallback, useLayoutEffect, useRef, useState } from "react"
import { getSettings } from "../lib/settings-store"
import { buildVoiceAudioConstraints } from "../lib/voice-audio-devices"
import {
  captureUrl, maxPendingAudio, microphoneAlreadyGranted, openWakeDetector, wakeErrorDetail, wakePhrase, wakeRate,
  WakeWatch, type WakeFault,
} from "../lib/voice-wake"
import type { VoiceSessionPhase } from "./use-voice-session"
import { WakeInput, type TakeWakeInput } from "../lib/voice-wake-input"

type WakeState = "off" | "confirm" | "loading" | "request" | "armed" | "calling" | "resume" | "failed" | "unavailable"

// Home owns standby. A successful match transfers the same capture graph to the call.
export function useRoomWake(phase: VoiceSessionPhase, enabled: boolean, start: (take: TakeWakeInput) => void, remember: boolean) {
  const [state, setState] = useState<WakeState>("off")
  const [fault, setFault] = useState<WakeFault>("broken")
  const [detail, setDetail] = useState<string | null>(null)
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
    const unavailable = (reason: WakeFault, error?: unknown) => {
      if (signal.aborted) return
      console.warn(`Hey Nova is unavailable: ${reason}`, error ?? "no progress")
      setFault(reason)
      setDetail(wakeErrorDetail(error))
      interrupt("unavailable")
    }
    const watch = new WakeWatch(signal, unavailable)
    watch.expect("unsupported")
    setState("loading")
    let openingMic = false
    try {
      // Never present a fresh permission prompt on navigation or tab restore.
      if (automatic) {
        const granted = await microphoneAlreadyGranted(navigator.permissions)
        if (signal.aborted) return
        if (!granted) return stop("resume")
      }
      const ctx = new AudioContext({ sampleRate: wakeRate })
      signal.addEventListener("abort", () => { void ctx.close().catch(() => {}) }, { once: true })
      if (ctx.sampleRate !== wakeRate || !ctx.audioWorklet) return unavailable("unsupported")
      // Autoplay policies may leave resume() pending until a user gesture.
      if (automatic && ctx.state === "suspended") {
        const retry = window.setTimeout(() => {
          if (!signal.aborted && ctx.state === "suspended") stop("resume")
        }, 750)
        signal.addEventListener("abort", () => window.clearTimeout(retry), { once: true })
      }
      const [detector] = await Promise.all([
        openWakeDetector(signal, watch),
        ctx.resume(),
        ctx.audioWorklet.addModule(captureUrl),
      ])
      watch.rest()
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
      node.onprocessorerror = event =>
        unavailable("broken", new Error(event instanceof ErrorEvent && event.message || "The audio processor stopped"))
      // A frozen processor must not leave a live mic labelled as listening.
      let pending = 0
      const resetTimeout = () => watch.expect(pending ? "slow" : "silent", 5000)
      let samples = 0
      node.port.onmessage = async ({ data }: MessageEvent<Float32Array>) => {
        if (signal.aborted || endCall) return
        if (!visible()) return fail()
        samples += data.length
        const end = samples
        // From here a silence means the detector is behind, not the microphone.
        if (!pending++) resetTimeout()
        try {
          const hits = await detector.processAudio(data, wakeRate).finally(() => { pending-- })
          if (signal.aborted || endCall) return
          if (!visible() || track.readyState !== "live" || track.muted) return fail()
          resetTimeout()
          if (!hits.some(hit => hit.label === wakePhrase)) return
          watch.rest()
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
        } catch (error) {
          // The detector refuses a block once its queue is full.
          if (!endCall) unavailable(pending >= maxPendingAudio ? "slow" : "broken", error)
        }
      }
      source.connect(node).connect(output)
      resetTimeout()
      setState("armed")
      onArmed?.()
    } catch (error) {
      if (openingMic) fail()
      // Once everything is downloaded, an error is a failure and not a slow device.
      else unavailable(watch.fault === "slow" ? "broken" : watch.fault, error)
    }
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

  // The saved choice is Home's alone: a chat's Leaf Voice panel never listens for the wake phrase.
  useLayoutEffect(() => {
    if (!remember) stop()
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

  return {
    state, fault, detail, stop: () => stop(),
    confirm: () => setState("confirm"),
    arm: (onArmed?: () => void) => { if (enabled) void listen(false, onArmed) },
  }
}
