import { voiceChange } from "../lib/voice-call-options"
import { useCallback, useEffect, useRef, useState } from "react"
import { api, ApiError } from "../lib/api"
import { getSettings } from "../lib/settings-store"
import { acquireVoiceInput, applyVoiceOutputDevice } from "../lib/voice-audio-devices"
import { shouldCloseVoiceWhenHidden } from "../lib/voice-session-lifecycle"
import { openVoiceTranscript, recordVoiceEvent } from "./voice-session-events"
import { useScreenWakeLock } from "./use-screen-wake-lock"
import type { VoiceCallSelection } from "../lib/voice-call-options"
import { hasRelayCandidate, isRemoteVoiceOrigin, voiceRelayConfig, type VoiceRelayPreflight } from "../lib/voice-relay"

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

function waitForIceGathering(pc: RTCPeerConnection, signal: AbortSignal, relay: boolean): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason)
  if (pc.iceGatheringState === "complete") return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      cleanup()
      reject(new Error(relay ? "Remote Local Voice could not gather a TURN relay candidate."
        : "Voice connection timed out while gathering network candidates"))
    }, 10_000)
    const onChange = () => {
      if (pc.iceGatheringState !== "complete") return
      cleanup()
      resolve()
    }
    const onAbort = () => {
      cleanup()
      reject(signal.reason)
    }
    const cleanup = () => {
      window.clearTimeout(timeout)
      pc.removeEventListener("icegatheringstatechange", onChange)
      signal.removeEventListener("abort", onAbort)
    }
    pc.addEventListener("icegatheringstatechange", onChange)
    signal.addEventListener("abort", onAbort, { once: true })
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
  const gatheringRef = useRef<AbortController | null>(null)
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
    gatheringRef.current?.abort()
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
    const gathering = new AbortController()
    gatheringRef.current = gathering
    const previousSession = sessionRef.current
    let replacementSession: string | null = null
    const discussionPath = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}`
    const base = `${discussionPath}/voice-sessions`
    const retainedStream = reconnect ? streamRef.current : null
    let pendingPeer: RTCPeerConnection | null = null
    let pendingStream: MediaStream | null = null
    let switchedTransport = false
    discussionRef.current = discussionId
    setError(null)
    try {
      let relay: VoiceRelayPreflight | undefined
      let config: RTCConfiguration | undefined
      if (isRemoteVoiceOrigin(window.location.hostname) && (!selection?.provider || selection.provider === "voice-pipeline")) {
        try {
          relay = await api.post<VoiceRelayPreflight>(`${discussionPath}/voice-relay-credentials`, { selection }, gathering.signal)
          config = voiceRelayConfig(relay)
        } catch (caught) {
          if (caught instanceof ApiError && caught.status === 404)
            throw new Error("Remote Local Voice relay is unavailable for this discussion or Nova server version.")
          throw caught
        }
      }
      if (attempt !== startAttemptRef.current) return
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
      if (!retainedStream) pendingStream = stream
      stream.getAudioTracks().forEach(track => { track.enabled = !muted })
      const pc = new RTCPeerConnection(config)
      pendingPeer = pc
      stream.getAudioTracks().forEach(track => pc.addTrack(track, stream))
      const channel = pc.createDataChannel("oai-events")
      const offer = await pc.createOffer()
      if (attempt !== startAttemptRef.current) return
      await pc.setLocalDescription(offer)
      await waitForIceGathering(pc, gathering.signal, !!config)
      const offerSdp = pc.localDescription?.sdp
      if (config && (!offerSdp || !hasRelayCandidate(offerSdp)))
        throw new Error("Remote Local Voice could not gather a TURN relay candidate.")
      if (!offerSdp) throw new Error("The browser did not produce a voice connection offer")
      if (attempt !== startAttemptRef.current) return
      if (config) voiceRelayConfig(relay!)

      if (reconnect) {
        streamRef.current = null
        releaseMedia()
        setStartedAt(null)
        setDelegating(false)
      }
      switchedTransport = true
      streamRef.current = stream
      pendingStream = null
      peerRef.current = pc
      pendingPeer = null
      setTranscript(current => openVoiceTranscript(attempt, reconnect ? current : undefined))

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
            gatheringRef.current?.abort()
            setPhase("closing")
            releaseMedia()
            finishCloseAfterTransition()
          } else if (event.type === "error") {
            setPhase("degraded")
          }
        } catch { /* ignore unknown provider events */ }
      }

      const admission = await api.post<VoiceSessionAdmission>(base, { offerSdp, selection, relayTicket: relay?.relayTicket })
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
      setError(caught instanceof Error ? caught.message : "Voice session could not start")
      if (reconnect && !switchedTransport) {
        setPhase(peerRef.current?.connectionState === "connected" ? "connected" : "degraded")
        return
      }
      releaseMedia()
      sessionRef.current = null
      setSessionId(null)
      setActiveSelection(null)
      setPhase("error")
      const abandoned = replacementSession ?? previousSession
      if (abandoned) void api.post(`${base}/${encodeURIComponent(abandoned)}/close`).catch(() => undefined)
    } finally {
      pendingPeer?.close()
      pendingStream?.getTracks().forEach(track => track.stop())
      if (gatheringRef.current === gathering) gatheringRef.current = null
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
    gatheringRef.current?.abort()
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    const currentDiscussion = discussionRef.current
    const currentSession = sessionRef.current
    releaseMedia()
    if (currentDiscussion && currentSession) {
      void api.post(`/api/apps/nova/discussions/${encodeURIComponent(currentDiscussion)}/voice-sessions/${encodeURIComponent(currentSession)}/close`).catch(() => undefined)
    }
  }, [releaseMedia])

  return { phase, sessionId, muted, startedAt, delegating, error, transcript, captions: transcript.captions, activeSelection, open, start, stop, toggleMute, applyVoice }
}
