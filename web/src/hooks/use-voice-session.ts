import { voiceChange } from "../lib/voice-call-options"
import { useCallback, useEffect, useRef, useState } from "react"
import { api } from "../lib/api"
import { getSettings } from "../lib/settings-store"
import { acquireVoiceInput, applyVoiceOutputDevice } from "../lib/voice-audio-devices"
import { shouldCloseVoiceWhenHidden } from "../lib/voice-session-lifecycle"
import { openVoiceTranscript, recordVoiceEvent } from "./voice-session-events"
import { useScreenWakeLock } from "./use-screen-wake-lock"
import type { VoiceCallSelection } from "../lib/voice-call-options"

export type VoiceSessionPhase = "idle" | "ready" | "starting" | "connected" | "degraded" | "closing" | "closed" | "error"

const VOICE_MODE_EXIT_MS = 160

interface VoiceSessionAdmission {
  id: string
  provider: string
  model: string
  voice: string
  state: string
  answerSdp: string
}

function waitForIceGathering(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup()
      reject(new Error("Voice connection timed out while gathering network candidates"))
    }, 10_000)
    const onChange = () => {
      if (pc.iceGatheringState !== "complete") return
      cleanup()
      resolve()
    }
    const cleanup = () => {
      window.clearTimeout(timeout)
      pc.removeEventListener("icegatheringstatechange", onChange)
    }
    pc.addEventListener("icegatheringstatechange", onChange)
  })
}

export function useVoiceSession(discussionId: string | null) {
  const [phase, setPhase] = useState<VoiceSessionPhase>("idle")
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [activeSelection, setActiveSelection] = useState<VoiceCallSelection | null>(null)
  const [muted, setMuted] = useState(false)
  const [startedAt, setStartedAt] = useState<number | null>(null)
  const [delegating, setDelegating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [transcript, setTranscript] = useState(() => openVoiceTranscript())
  const peerRef = useRef<RTCPeerConnection | null>(null)
  const channelRef = useRef<RTCDataChannel | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const sessionRef = useRef<string | null>(null)
  const discussionRef = useRef<string | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const startAttemptRef = useRef(0)
  const startingRef = useRef<number | null>(null)
  const keepScreenAwake = phase === "starting" || phase === "connected" || phase === "degraded"
  useScreenWakeLock(keepScreenAwake)

  const releaseMedia = useCallback(() => {
    const channel = channelRef.current
    const peer = peerRef.current
    channelRef.current = null
    peerRef.current = null
    channel?.close()
    peer?.close()
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (audioRef.current) {
      audioRef.current.pause()
      audioRef.current.srcObject = null
      audioRef.current = null
    }
  }, [])

  const finishCloseAfterTransition = useCallback(() => {
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = window.setTimeout(() => {
      closeTimerRef.current = null
      sessionRef.current = null
      discussionRef.current = null
      setSessionId(null)
      setActiveSelection(null)
      setStartedAt(null)
      setMuted(false)
      setDelegating(false)
      setTranscript(openVoiceTranscript())
      setPhase("closed")
    }, VOICE_MODE_EXIT_MS)
  }, [])

  const open = useCallback(() => {
    if (!discussionId || (phase !== "idle" && phase !== "closed")) return
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    startAttemptRef.current++
    discussionRef.current = discussionId
    setSessionId(null)
    setStartedAt(null)
    setMuted(false)
    setDelegating(false)
    setError(null)
    setTranscript(openVoiceTranscript())
    setPhase("ready")
  }, [discussionId, phase])

  const stop = useCallback(async () => {
    if (phase === "idle" || phase === "closed" || phase === "closing") return
    startAttemptRef.current++
    const currentDiscussion = discussionRef.current
    const currentSession = sessionRef.current
    startingRef.current = null
    setPhase("closing")
    releaseMedia()
    finishCloseAfterTransition()
    if (currentDiscussion && currentSession) {
      try {
        await api.post(`/api/apps/nova/discussions/${encodeURIComponent(currentDiscussion)}/voice-sessions/${encodeURIComponent(currentSession)}/close`)
      } catch { /* transport is already closed locally */ }
    }
  }, [finishCloseAfterTransition, phase, releaseMedia])

  const start = useCallback(async (selection?: VoiceCallSelection, reconnect = false) => {
    const canStart = reconnect ? phase === "connected" || phase === "degraded" : phase === "ready" || phase === "error"
    if (!discussionId || !canStart || startingRef.current !== null) return
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    setPhase("starting")
    const attempt = ++startAttemptRef.current
    startingRef.current = attempt
    const previousSession = sessionRef.current
    let replacementSession: string | null = null
    const base = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-sessions`
    const retainedStream = reconnect ? streamRef.current : null
    if (reconnect) {
      streamRef.current = null
      releaseMedia()
      streamRef.current = retainedStream
      setStartedAt(null)
      setDelegating(false)
    }
    discussionRef.current = discussionId
    setError(null)
    setTranscript(current => openVoiceTranscript(attempt, reconnect ? current : undefined))
    try {
      const voiceSettings = getSettings()
      if (!retainedStream && !navigator.mediaDevices?.getUserMedia)
        throw new Error("This browser does not expose microphone access")
      const input = retainedStream ? { stream: retainedStream, notice: null } : await acquireVoiceInput(
        voiceSettings,
        audio => navigator.mediaDevices.getUserMedia({ audio }),
      )
      const stream = input.stream
      if (attempt !== startAttemptRef.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      if (input.notice) setError(input.notice)
      streamRef.current = stream
      stream.getAudioTracks().forEach(track => { track.enabled = !muted })
      const pc = new RTCPeerConnection()
      peerRef.current = pc
      stream.getAudioTracks().forEach(track => pc.addTrack(track, stream))

      const audio = new Audio()
      audio.autoplay = true
      audioRef.current = audio
      pc.ontrack = event => {
        void (async () => {
          const outputNotice = await applyVoiceOutputDevice(audio, voiceSettings)
          if (audioRef.current !== audio) return
          if (outputNotice) setError(current => current ? `${current} ${outputNotice}` : outputNotice)
          audio.srcObject = event.streams[0] ?? new MediaStream([event.track])
          await audio.play().catch(() => {
            if (audioRef.current === audio) setError("Tap the screen once to allow voice playback")
          })
        })()
      }
      pc.onconnectionstatechange = () => {
        if (peerRef.current !== pc) return
        if (pc.connectionState === "connected") {
          setPhase("connected")
          setStartedAt(value => value ?? Date.now())
        } else if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
          setPhase("degraded")
        }
      }

      const channel = pc.createDataChannel("oai-events")
      channelRef.current = channel
      channel.onmessage = message => {
        if (channelRef.current !== channel) return
        try {
          const event = JSON.parse(String(message.data)) as Record<string, unknown>
          const timestamp = new Date().toISOString()
          setTranscript(previous => recordVoiceEvent(previous, event, attempt, timestamp))
          if (event.type === "session.delegation.created") setDelegating(true)
          else if (event.type === "session.output_transcript.delta") setDelegating(false)
          else if (event.caption_reason === "barge_in") setDelegating(false)
          if (event.type === "session.started") {
            setPhase("connected")
            setStartedAt(value => value ?? Date.now())
          } else if (event.type === "session.closed") {
            ++startAttemptRef.current
            startingRef.current = null
            setPhase("closing")
            releaseMedia()
            finishCloseAfterTransition()
          } else if (event.type === "error") {
            setPhase("degraded")
          }
        } catch { /* ignore unknown provider events */ }
      }

      const offer = await pc.createOffer()
      await pc.setLocalDescription(offer)
      await waitForIceGathering(pc)
      const offerSdp = pc.localDescription?.sdp
      if (!offerSdp) throw new Error("The browser did not produce a voice connection offer")
      if (attempt !== startAttemptRef.current) return
      const admission = await api.post<VoiceSessionAdmission>(base, { offerSdp, selection })
      replacementSession = admission.id
      if (attempt !== startAttemptRef.current) {
        await api.post(`${base}/${encodeURIComponent(admission.id)}/close`).catch(() => undefined)
        return
      }
      sessionRef.current = admission.id
      discussionRef.current = discussionId
      setSessionId(admission.id)
      setActiveSelection(selection ?? { provider: admission.provider, voice: admission.voice })
      await pc.setRemoteDescription({ type: "answer", sdp: admission.answerSdp })
    } catch (caught) {
      if (attempt !== startAttemptRef.current) return
      releaseMedia()
      sessionRef.current = null
      setSessionId(null)
      setActiveSelection(null)
      setPhase("error")
      setError(caught instanceof Error ? caught.message : "Voice session could not start")
      const abandoned = replacementSession ?? previousSession
      if (abandoned) void api.post(`${base}/${encodeURIComponent(abandoned)}/close`).catch(() => undefined)
    } finally {
      if (startingRef.current === attempt) startingRef.current = null
    }
  }, [discussionId, finishCloseAfterTransition, muted, phase, releaseMedia])

  const applyVoice = useCallback(async (selection: VoiceCallSelection) => {
    if (!discussionId || !sessionRef.current || !activeSelection) return
    const change = voiceChange(activeSelection, selection)
    if (change === "unchanged") return
    if (change === "reconnect") {
      await start(selection, true)
      return
    }
    const session = sessionRef.current
    const route = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-sessions/${encodeURIComponent(session)}/voice`
    await api.post(route, { voice: selection.voice })
    if (sessionRef.current === session) setActiveSelection(selection)
  }, [activeSelection, discussionId, start])

  const toggleMute = useCallback(() => {
    const next = !muted
    streamRef.current?.getAudioTracks().forEach(track => { track.enabled = !next })
    setMuted(next)
  }, [muted])

  useEffect(() => {
    if (discussionRef.current && discussionRef.current !== discussionId) void stop()
  }, [discussionId, stop])
  useEffect(() => {
    const closeWhenBackgrounded = () => {
      if (shouldCloseVoiceWhenHidden(document.visibilityState)) void stop()
    }
    const closeWhenPageLeaves = () => { void stop() }
    document.addEventListener("visibilitychange", closeWhenBackgrounded)
    window.addEventListener("pagehide", closeWhenPageLeaves)
    return () => {
      document.removeEventListener("visibilitychange", closeWhenBackgrounded)
      window.removeEventListener("pagehide", closeWhenPageLeaves)
    }
  }, [stop])
  useEffect(() => () => {
    startAttemptRef.current++
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    const currentDiscussion = discussionRef.current
    const currentSession = sessionRef.current
    releaseMedia()
    if (currentDiscussion && currentSession) {
      void api.post(`/api/apps/nova/discussions/${encodeURIComponent(currentDiscussion)}/voice-sessions/${encodeURIComponent(currentSession)}/close`)
    }
  }, [releaseMedia])

  return { phase, sessionId, muted, startedAt, delegating, error, transcript, captions: transcript.captions, activeSelection, open, start, stop, toggleMute, applyVoice }
}
