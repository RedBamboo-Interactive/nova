import type { LiveVoiceSettings } from "../lib/voice-call-options"
import { avatarAudioDelaySeconds } from "../lib/voice-avatar-timeline"
import {
  VoiceVisualLeg, VoiceVisualSurface, isVisualInterruption, preloadVoiceVisualPortrait,
  selectableVisualModes, type VoiceVisualMode, type VoiceVisualOptions,
} from "../lib/voice-visuals"
import { useCallback, useEffect, useRef, useState } from "react"
import { api, ApiError } from "../lib/api"
import { discordVoice, runRoomCall, type VoiceDestination } from "../lib/discord-voice"
import { getSettings } from "../lib/settings-store"
import { acquireVoiceInput, applyVoiceOutputDevice } from "../lib/voice-audio-devices"
import { shouldCloseVoiceWhenHidden } from "../lib/voice-session-lifecycle"
import { applyVoiceActivity, endVoiceTranscript, openVoiceTranscript, recordVoiceEvent, type VoiceDelegationActivity } from "./voice-session-events"
import { useScreenWakeLock } from "./use-screen-wake-lock"
import type { VoiceCallSelection } from "../lib/voice-call-options"
import { isRemoteVoiceOrigin, voiceRelayConfig, waitForIceGathering, type VoiceRelayPreflight } from "../lib/voice-relay"

export type VoiceSessionPhase = "idle" | "ready" | "starting" | "connected" | "degraded" | "paused" | "ended" | "closing" | "closed" | "error"

export interface VoiceCallOrigin {
  agentId?: string
  discussionId: string
  aiSessionId?: string | null
  discussionName: string
  agentName: string
  avatarUrl?: string | null
}

const VOICE_MODE_EXIT_MS = 160

interface VoiceSessionAdmission {
  id: string
  provider: string
  model: string
  voice: string
  state: string
  answerSdp: string
  parallelConversation?: boolean
}

function closeVoiceSession(discussionId: string, sessionId: string) {
  return api.postKeepAlive(`/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-sessions/${encodeURIComponent(sessionId)}/close`)
    .catch(() => undefined)
}

export function useVoiceSession() {
  const [phase, updatePhase] = useState<VoiceSessionPhase>("idle")
  const phaseRef = useRef<VoiceSessionPhase>("idle")
  const setPhase = useCallback((next: VoiceSessionPhase) => {
    phaseRef.current = next
    updatePhase(next)
  }, [])
  const [origin, setOrigin] = useState<VoiceCallOrigin | null>(null)
  const [rooms, setRooms] = useState<VoiceDestination[]>([])
  const [destination, updateDestination] = useState<VoiceDestination | null>(null)
  const destinationRef = useRef<VoiceDestination | null>(null)
  const roomPath = useRef<string | null>(null)
  const setDestination = useCallback((next: VoiceDestination | null) => {
    if (destinationRef.current !== next) {
      setError(null)
      setTranscript(openVoiceTranscript())
    }
    destinationRef.current = next
    updateDestination(next)
  }, [])
  useEffect(() => {
    setRooms([])
    if (!origin?.agentId) return
    const controller = new AbortController()
    void api.get<{ items: VoiceDestination[] }>(
      discordVoice + "/destinations?agentId=" + encodeURIComponent(origin.agentId), controller.signal,
    ).then(result => {
      if (!controller.signal.aborted && Array.isArray(result.items)) setRooms(result.items)
    }).catch(() => undefined) // Discord is an optional extension.
    return () => controller.abort()
  }, [origin?.agentId, origin?.discussionId])
  const callVisualMode = useRef<VoiceVisualMode>("portrait")
  const [activeAvatarMode, setActiveAvatarMode] = useState<VoiceVisualMode>("portrait")
  const updateCallVisualMode = useCallback((mode: VoiceVisualMode) => {
    callVisualMode.current = mode
    setActiveAvatarMode(mode)
  }, [])
  const [visualModes, setVisualModes] = useState<VoiceVisualMode[]>([])
  const [visualError, setVisualError] = useState<string | null>(null)
  const [visualSurface] = useState(() => new VoiceVisualSurface())
  const visualLeg = useRef<VoiceVisualLeg | null>(null)
  const visualClock = useRef<AudioContext | null>(null)
  const visualChange = useRef<((mode: VoiceVisualMode) => Promise<VoiceVisualMode>) | null>(null)
  const cancelVisualChange = useRef<(() => void) | null>(null)
  const visualDiscussion = origin?.discussionId
  useEffect(() => {
    setVisualModes([])
    if (!visualDiscussion || !origin?.avatarUrl) return
    const controller = new AbortController()
    const path = "/api/apps/nova/discussions/" + encodeURIComponent(visualDiscussion) + "/voice-visuals"
    void api.get<VoiceVisualOptions>(path, controller.signal).then(result => {
      if (!controller.signal.aborted) setVisualModes(selectableVisualModes(result))
    }).catch(() => undefined)
    return () => controller.abort()
  }, [visualDiscussion, origin?.avatarUrl])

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
  const originRef = useRef<VoiceCallOrigin | null>(null)
  const selectionRef = useRef<VoiceCallSelection | undefined>(undefined)
  const mutedRef = useRef(false)
  const admissionRef = useRef<Promise<VoiceSessionAdmission | null> | null>(null)
  const closeRef = useRef<ReturnType<typeof closeVoiceSession> | null>(null)
  const closeTimerRef = useRef<number | null>(null)
  const startAttemptRef = useRef(0)
  const startingRef = useRef<number | null>(null)
  const gatheringRef = useRef<AbortController | null>(null)
  const keepScreenAwake = phase === "starting" || phase === "connected" || phase === "degraded"
  useScreenWakeLock(keepScreenAwake)

  const releaseMedia = useCallback(() => {
    cancelVisualChange.current?.()
    cancelVisualChange.current = null
    visualChange.current = null
    visualLeg.current?.close()
    visualLeg.current = null
    const clock = visualClock.current
    visualClock.current = null
    if (clock && clock.state !== "closed") void clock.close().catch(() => undefined)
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
      originRef.current = null
      selectionRef.current = undefined
      mutedRef.current = false
      setOrigin(null)
      setSessionId(null)
      setActiveSelection(null)
      setStartedAt(null)
      setMuted(false)
      setDelegating(false)
      setTranscript(openVoiceTranscript())
      setPhase("closed")
    }, VOICE_MODE_EXIT_MS)
  }, [setPhase])

  const open = useCallback((callOrigin: VoiceCallOrigin) => {
    if (originRef.current) return false
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    startAttemptRef.current++
    setDestination(null)
    originRef.current = callOrigin
    setOrigin(callOrigin)
    setSessionId(null)
    setStartedAt(null)
    setMuted(false)
    setDelegating(false)
    setError(null)
    setTranscript(openVoiceTranscript())
    setVisualError(null)
    setPhase("ready")
    return true
  }, [setPhase, setDestination])

  // The Float request runs in the initiating gesture, before React publishes the new call state.
  const getOpenOrigin = useCallback(() => {
    const phase = phaseRef.current
    return phase === "closing" || phase === "closed" || phase === "paused" ? null : originRef.current
  }, [])

  const disconnect = useCallback((mode: "pause" | "end" | "close") => {
    if (mode === "pause" && destinationRef.current) return
    const current = phaseRef.current
    if (current === "idle" || current === "closed" || current === "closing") return
    if (mode === "pause" && (current === "paused" || current === "ended")) return
    if (mode === "end" && current === "ended") return
    const resumable = mode === "pause" && (current === "starting" || current === "connected" || current === "degraded")
    const transport = ++startAttemptRef.current
    startingRef.current = null
    gatheringRef.current?.abort()
    roomPath.current = null
    releaseMedia()
    const currentDiscussion = originRef.current?.discussionId
    const currentSession = sessionRef.current
    sessionRef.current = null
    if (currentDiscussion && currentSession) closeRef.current = closeVoiceSession(currentDiscussion, currentSession)
    if (resumable || mode === "end") {
      setSessionId(null)
      setStartedAt(null)
      setDelegating(false)
      setError(null)
      if (mode === "end") {
        mutedRef.current = false
        setMuted(false)
        setActiveSelection(null)
        setVisualError(null)
        setTranscript(previous => endVoiceTranscript(previous, transport))
        setPhase("ended")
      } else {
        setPhase("paused")
      }
    } else {
      setPhase("closing")
      finishCloseAfterTransition()
    }
  }, [finishCloseAfterTransition, releaseMedia, setPhase])

  const end = useCallback(() => disconnect("end"), [disconnect])
  const stop = useCallback(() => disconnect("close"), [disconnect])

  const start = useCallback(async (selection?: VoiceCallSelection, reconnect = false, avatarMode: VoiceVisualMode = "portrait") => {
    const discussionId = originRef.current?.discussionId
    const current = phaseRef.current
    const resuming = current === "paused"
    const preserveTranscript = reconnect || resuming || current === "ended"
    const canStart = reconnect ? current === "connected" || current === "degraded" : current === "ready" || current === "error" || resuming || current === "ended"
    if (!discussionId || !canStart || startingRef.current !== null || document.visibilityState === "hidden") return
    if (!reconnect) selectionRef.current = selection
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
    setPhase("starting")
    const attempt = ++startAttemptRef.current
    startingRef.current = attempt
    const gathering = new AbortController()
    gatheringRef.current = gathering
    const room = destinationRef.current
    if (room) {
      // Discord owns both audio directions. Never enter browser relay or device setup on this path.
      setError(null)
      setTranscript(openVoiceTranscript(attempt))
      setActiveSelection(selection ?? null)
      updateCallVisualMode("portrait")
      try {
        const agent = originRef.current?.agentId
        if (!agent) throw new Error("The discussion Agent is unavailable.")
        await runRoomCall(api, agent, room, selection, gathering.signal, path => {
          roomPath.current = path
          setStartedAt(Date.now())
          setPhase("connected")
        }, event => {
          setTranscript(previous => recordVoiceEvent(previous, event, attempt, new Date().toISOString()))
        })
        if (attempt === startAttemptRef.current) disconnect("end")
      } catch (caught) {
        if (attempt !== startAttemptRef.current) return
        setError(caught instanceof Error ? caught.message : "Could not join Discord.")
        setPhase("error")
        setStartedAt(null)
        mutedRef.current = false
        setMuted(false)
        setActiveSelection(null)
      } finally {
        if (attempt === startAttemptRef.current) roomPath.current = null
        if (gatheringRef.current === gathering) gatheringRef.current = null
        if (startingRef.current === attempt) startingRef.current = null
      }
      return
    }
    const previousSession = sessionRef.current
    let replacementSession: string | null = null
    const discussionPath = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}`
    const base = `${discussionPath}/voice-sessions`
    if (!reconnect && !resuming)
      updateCallVisualMode(visualModes.includes(avatarMode) ? avatarMode : "portrait")
    const chosenVisual = callVisualMode.current
    const avatarUrl = chosenVisual === "portrait" ? null : originRef.current?.avatarUrl
    const portrait = avatarUrl ? preloadVoiceVisualPortrait(avatarUrl) : undefined
    let handedOffPortrait = false
    let pendingClock: AudioContext | undefined
    if (chosenVisual === "locavatar") {
      try {
        pendingClock = new AudioContext({ sampleRate: 48000 })
        void pendingClock.resume().catch(() => undefined)
      } catch { /* normal audio remains available on unsupported devices */ }
    }
    setVisualError(null)
    const retainedStream = reconnect ? streamRef.current : null
    let pendingPeer: RTCPeerConnection | null = null
    let pendingStream: MediaStream | null = null
    let switchedTransport = false
    const discardPendingMedia = () => {
      if (!handedOffPortrait) portrait?.abort()
      if (pendingClock && pendingClock.state !== "closed") void pendingClock.close().catch(() => undefined)
      pendingClock = undefined
      pendingPeer?.close()
      pendingPeer = null
      pendingStream?.getTracks().forEach(track => track.stop())
      pendingStream = null
    }
    gathering.signal.addEventListener("abort", discardPendingMedia, { once: true })
    setError(null)
    try {
      let relay: VoiceRelayPreflight | undefined
      let config: RTCConfiguration | undefined
      if (isRemoteVoiceOrigin(window.location.hostname) && (!selection?.provider || selection.provider === "voice-pipeline")) {
        try {
          relay = await api.post<VoiceRelayPreflight>(
            `${discussionPath}/voice-relay-credentials`, { selection, supportsAlternateTurnPorts: true }, gathering.signal,
          )
          config = voiceRelayConfig(relay)
        } catch (caught) {
          if (caught instanceof ApiError && caught.status === 404)
            throw new Error("Leaf Voice relay is unavailable for this discussion or Nova server version.")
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
      stream.getAudioTracks().forEach(track => { track.enabled = !mutedRef.current })
      const pc = new RTCPeerConnection(config)
      pendingPeer = pc
      stream.getAudioTracks().forEach(track => pc.addTrack(track, stream))
      const channel = pc.createDataChannel("oai-events")
      const offer = await pc.createOffer()
      if (attempt !== startAttemptRef.current) return
      await pc.setLocalDescription(offer)
      const offerSdp = await waitForIceGathering(pc, gathering.signal, !!config)
      if (!offerSdp) throw new Error("The browser did not produce a voice connection offer")
      if (attempt !== startAttemptRef.current) return
      if (config) voiceRelayConfig(relay!)

      // An old admission may have completed after the user paused or ended.
      // Wait for its exact close before replacing the server's discussion binding.
      await admissionRef.current?.catch(() => undefined)
      await closeRef.current
      if (attempt !== startAttemptRef.current) return

      if (reconnect) {
        streamRef.current = null
        releaseMedia()
        setStartedAt(null)
        setDelegating(false)
      }
      switchedTransport = true
      visualClock.current = pendingClock ?? null
      pendingClock = undefined
      streamRef.current = stream
      pendingStream = null
      peerRef.current = pc
      pendingPeer = null
      setTranscript(previous => openVoiceTranscript(attempt, preserveTranscript ? previous : undefined))

      const audio = new Audio()
      audio.autoplay = true
      audioRef.current = audio
      let preparingAvatarAudio = chosenVisual === "locavatar" && Boolean(avatarUrl)
      let voiceConnected = false
      let claimedAudioTrack = false
      let visualReady: Promise<boolean> | undefined
      let remoteAudio: MediaStream | null = null
      let speechId: string | null = null
      let parallelConversation = false
      let drainUntil = 0
      let checkQuiet: (() => void) | undefined

      const rendererSwitch = new AbortController()
      cancelVisualChange.current = () => rendererSwitch.abort()
      const whenQuiet = () => new Promise<boolean>(resolve => {
        let timer: number | undefined
        const signal = rendererSwitch.signal
        const finish = (ready: boolean) => {
          window.clearTimeout(timer)
          checkQuiet = undefined
          signal.removeEventListener("abort", abort)
          resolve(ready)
        }
        const abort = () => finish(false)
        const check = () => {
          window.clearTimeout(timer)
          if (signal.aborted) finish(false)
          else if (!speechId) {
            const remaining = drainUntil - performance.now()
            if (remaining <= 0) finish(true)
            else timer = window.setTimeout(check, remaining)
          }
        }
        checkQuiet = check
        signal.addEventListener("abort", abort, { once: true })
        check()
      })
      const showConnected = () => {
        if (peerRef.current !== pc || !voiceConnected || preparingAvatarAudio) return
        setPhase("connected")
        setStartedAt(value => value ?? Date.now())
      }
      pc.ontrack = event => {
        if (event.track.kind !== "audio" || claimedAudioTrack) return
        claimedAudioTrack = true
        void (async () => {
          const outputNotice = await applyVoiceOutputDevice(audio, voiceSettings)
          if (audioRef.current !== audio) return
          if (outputNotice) setError(current => current ? `${current} ${outputNotice}` : outputNotice)
          const remote = event.streams[0] ?? new MediaStream([event.track])
          remoteAudio = remote
          const visuals = visualLeg.current
          if (chosenVisual === "locavatar" && visuals) {
            try {
              const ready = await visualReady
              if (audioRef.current !== audio) return
              if (ready) await visuals.attachAudio(remote, audio)
              else throw new Error("Avatar unavailable. Showing Portrait.")
            } catch (error) {
              if (visualLeg.current === visuals) {
                visuals.close(true)
                visualLeg.current = null
                updateCallVisualMode("portrait")
                setVisualError(error instanceof Error ? error.message : "Avatar audio unavailable")
                if (selectionRef.current?.provider === "voice-pipeline" && replacementSession) {
                  void api.post(`${base}/${encodeURIComponent(replacementSession)}/settings`, { avatarMode: "portrait" })
                    .catch(() => undefined)
                }
              }
            }
          }
          if (audioRef.current !== audio) return
          if (!audio.srcObject) audio.srcObject = remote
          preparingAvatarAudio = false
          showConnected()
          await audio.play().catch(() => {
            if (audioRef.current === audio) setError("Tap the screen once to allow voice playback")
          })
        })()
      }
      pc.onconnectionstatechange = () => {
        if (peerRef.current !== pc) return
        if (pc.connectionState === "connected") {
          voiceConnected = true
          showConnected()
        } else if (pc.connectionState === "failed" || pc.connectionState === "disconnected") {
          voiceConnected = false
          setPhase("degraded")
        }
      }

      channelRef.current = channel
      channel.onmessage = message => {
        if (channelRef.current !== channel) return
        try {
          const event = JSON.parse(String(message.data)) as Record<string, unknown>
          visualLeg.current?.observe(event)
          const id = typeof event.caption_id === "string" ? event.caption_id : "output"
          const type = event.type
          const interrupted = isVisualInterruption(event)
          const finishedCaption = type === "session.output_transcript.ended"
            || type === "session.output_transcript.delta" && event.caption_final === true
          if (interrupted || finishedCaption && (id === speechId || !speechId)
            || type === "output_audio_buffer.stopped" || type === "response.audio.done") {
            speechId = null
            // The end event marks transmitted speech. Drain both the browser jitter
            // buffer and any LocAvatar delay before switching audio paths.
            drainUntil = performance.now() + 180
              + (visualLeg.current?.delaysAudio && !interrupted ? avatarAudioDelaySeconds * 1000 : 0)
            checkQuiet?.()
          } else if (type === "session.avatar.cue" || type === "session.output_transcript.preview"
            || type === "output_audio_buffer.started" || type === "response.audio.delta") {
            speechId = id
            checkQuiet?.()
          }
          const timestamp = new Date().toISOString()
          setTranscript(previous => recordVoiceEvent(previous, event, attempt, timestamp, parallelConversation))
          if (event.type === "session.input_transcript.committed") setError(null)
          if (event.type === "session.notice") {
            const notice = event.notice as { code?: string; message?: string } | undefined
            if (typeof notice?.message === "string") setError(notice.message)
            if (notice?.code === "work_failed" || notice?.code === "answer_in_chat") setDelegating(false)
          }
          if (event.type === "session.delegation.created") setDelegating(true)
          else if ((event.type === "session.output_transcript.delta" || event.type === "session.output_transcript.preview") &&
            event.caption_reason !== "acknowledgment" && event.caption_reason !== "progress") {
            if (!parallelConversation || event.delegation_id) setDelegating(false)
            if (event.delegation_id) setError(null)
          }
          else if (event.type === "session.delegation.cancelled") setDelegating(false)
          if (event.type === "session.started") {
            voiceConnected = true
            showConnected()
          } else if (event.type === "session.closed") {
            ++startAttemptRef.current
            startingRef.current = null
            gatheringRef.current?.abort()
            sessionRef.current = null
            setPhase("closing")
            releaseMedia()
            finishCloseAfterTransition()
          } else if (event.type === "error") {
            setPhase("degraded")
          }
        } catch { /* ignore unknown provider events */ }
      }

      const pendingAdmission = api.post<VoiceSessionAdmission>(base, {
        offerSdp, selection, relayTicket: relay?.relayTicket, avatarMode: chosenVisual,
      })
        .then(async admission => {
          if (attempt === startAttemptRef.current) return admission
          await closeVoiceSession(discussionId, admission.id)
          return null
        })
      admissionRef.current = pendingAdmission
      const admission = await pendingAdmission.finally(() => {
        if (admissionRef.current === pendingAdmission) admissionRef.current = null
      })
      if (!admission) return
      replacementSession = admission.id
      if (attempt !== startAttemptRef.current) {
        closeRef.current = closeVoiceSession(discussionId, admission.id)
        return
      }
      parallelConversation = admission.parallelConversation === true
      sessionRef.current = admission.id
      setSessionId(admission.id)
      const applied = { ...selection, provider: admission.provider, voice: selection?.voice ?? admission.voice }
      selectionRef.current = applied
      setActiveSelection(applied)
      if (avatarUrl && chosenVisual !== "portrait") {
        const endpoint = base + "/" + encodeURIComponent(admission.id) + "/visuals"
        const visuals = new VoiceVisualLeg(chosenVisual, endpoint, visualSurface, message => {
          if (visualLeg.current === visuals) setVisualError(message)
        }, visualClock.current ?? undefined)
        visualLeg.current = visuals
        handedOffPortrait = true
        visualReady = visuals.prepare(avatarUrl, portrait)
        // LocAvatar starts against the first PCM from this call. Finish its setup
        // before the peer can send audio so the first reply can use the delayed sink.
        if (chosenVisual === "locavatar") {
          await visualReady
          if (attempt !== startAttemptRef.current) return
        }
      }
      visualChange.current = async mode => {
        if (mode === callVisualMode.current && (mode === "portrait" || visualLeg.current?.available)) return mode
        const avatar = originRef.current?.avatarUrl
        let clock: AudioContext | undefined
        if (mode === "locavatar") {
          try {
            clock = new AudioContext({ sampleRate: 48000 })
            void clock.resume().catch(() => undefined)
          } catch { /* report failure and use direct audio below */ }
        }
        const closeClock = () => {
          if (clock && clock.state !== "closed") void clock.close().catch(() => undefined)
        }
        if (!await whenQuiet() || peerRef.current !== pc) {
          closeClock()
          throw new Error("This Voice call has ended.")
        }
        visualLeg.current?.close(true)
        visualLeg.current = null
        setVisualError(null)
        if (mode === "portrait") {
          updateCallVisualMode("portrait")
          return "portrait"
        }
        if (!avatar || !visualModes.includes(mode) || mode === "locavatar" && (!remoteAudio || !clock)) {
          closeClock()
          updateCallVisualMode("portrait")
          setVisualError("Avatar unavailable. Showing Portrait.")
          return "portrait"
        }
        const endpoint = base + "/" + encodeURIComponent(admission.id) + "/visuals"
        const visuals = new VoiceVisualLeg(mode, endpoint, visualSurface, message => {
          if (visualLeg.current === visuals) setVisualError(message)
        }, clock)
        visualLeg.current = visuals
        let ready = await visuals.prepare(avatar)
        if (peerRef.current !== pc) throw new Error("This Voice call has ended.")
        if (ready && mode === "locavatar" && remoteAudio) {
          try { await visuals.attachAudio(remoteAudio, audio, whenQuiet) }
          catch { ready = false }
        }
        if (peerRef.current !== pc) throw new Error("This Voice call has ended.")
        if (!ready) {
          visuals.close(true)
          visualLeg.current = null
          updateCallVisualMode("portrait")
          setVisualError("Avatar unavailable. Showing Portrait.")
          return "portrait"
        }
        updateCallVisualMode(mode)
        return mode
      }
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
      if (abandoned) closeRef.current = closeVoiceSession(discussionId, abandoned)
    } finally {
      gathering.signal.removeEventListener("abort", discardPendingMedia)
      discardPendingMedia()
      if (gatheringRef.current === gathering) gatheringRef.current = null
      if (startingRef.current === attempt) startingRef.current = null
    }
  }, [disconnect, finishCloseAfterTransition, releaseMedia, setPhase, updateCallVisualMode, visualModes, visualSurface])

  const activityTransport = transcript.transport
  const activityDiscussion = origin?.discussionId
  const hasPendingActivity = transcript.rows.some(row => row.role === "activity"
    && row.transport === activityTransport && !row.unavailable && !row.activity?.complete)
  const activitySession = phase === "connected" || phase === "degraded" ? sessionId : null
  useEffect(() => {
    if (!hasPendingActivity || !activitySession || !activityDiscussion) return
    const controller = new AbortController()
    const endpoint = "/api/apps/nova/discussions/" + encodeURIComponent(activityDiscussion)
      + "/voice-sessions/" + encodeURIComponent(activitySession) + "/activity"
    const expires = Date.now() + 11 * 60_000
    let timer: number | undefined
    const poll = async () => {
      try {
        const result = await api.get<{ supported: boolean; activities: VoiceDelegationActivity[] }>(
          endpoint, controller.signal)
        if (controller.signal.aborted) return
        setTranscript(previous => applyVoiceActivity(previous, activityTransport, result.activities, !result.supported))
        if (!result.supported) return
      } catch (error) {
        if (controller.signal.aborted) return
        if (error instanceof ApiError && [401, 403, 404].includes(error.status)) {
          setTranscript(previous => applyVoiceActivity(previous, activityTransport, [], true))
          return
        }
      }
      if (Date.now() >= expires) {
        setTranscript(previous => applyVoiceActivity(previous, activityTransport, [], true))
        return
      }
      timer = window.setTimeout(() => void poll(), 2_000)
    }
    void poll()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [activityDiscussion, activitySession, activityTransport, hasPendingActivity])

  const resume = useCallback(() => {
    if (phaseRef.current === "paused") void start(selectionRef.current)
  }, [start])

  const applyVoice = useCallback(async ({ avatarMode, ...update }: LiveVoiceSettings) => {
    const discussionId = originRef.current?.discussionId
    const session = sessionRef.current
    const applyVisual = visualChange.current
    const active = selectionRef.current
    if (!discussionId || !session || !applyVisual || !active) throw new Error("This Voice call has ended.")
    const effectiveAvatar = avatarMode && await applyVisual(avatarMode)
    if (sessionRef.current !== session) throw new Error("This Voice call has ended.")
    const fallback = avatarMode && effectiveAvatar !== avatarMode
    if (active.provider !== "voice-pipeline") return fallback ? "Avatar unavailable. Showing Portrait for this call." : undefined
    const route = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-sessions/${encodeURIComponent(session)}/settings`
    await api.post(route, { ...update, avatarMode: effectiveAvatar })
    if (sessionRef.current === session) {
      const selection = {
        ...active,
        voice: update.voice ?? active.voice,
        language: update.replyLanguage ?? active.language,
        listeningLanguage: update.listeningLanguage ?? active.listeningLanguage,
      }
      selectionRef.current = selection
      setActiveSelection(selection)
    }
    return fallback ? "Avatar unavailable. Showing Portrait for this call." : undefined
  }, [])

  const toggleMute = useCallback(() => {
    if (phaseRef.current !== "connected" && phaseRef.current !== "degraded") return
    const next = !mutedRef.current
    const path = roomPath.current
    if (path) {
      void api.post(path + "/listening?paused=" + next).then(() => {
        if (roomPath.current !== path) return
        mutedRef.current = next
        setMuted(next)
      }).catch(() => {
        if (roomPath.current === path) setError("Could not change Discord listening.")
      })
      return
    }
    mutedRef.current = next
    streamRef.current?.getAudioTracks().forEach(track => { track.enabled = !next })
    setMuted(next)
  }, [])
  useEffect(() => {
    const closeWhenBackgrounded = () => {
      if (shouldCloseVoiceWhenHidden(document.visibilityState)) disconnect("pause")
    }
    const closeWhenPageLeaves = () => stop()
    document.addEventListener("visibilitychange", closeWhenBackgrounded)
    window.addEventListener("pagehide", closeWhenPageLeaves)
    return () => {
      document.removeEventListener("visibilitychange", closeWhenBackgrounded)
      window.removeEventListener("pagehide", closeWhenPageLeaves)
    }
  }, [disconnect, stop])
  useEffect(() => () => {
    startAttemptRef.current++
    gatheringRef.current?.abort()
    if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current)
    const currentDiscussion = originRef.current?.discussionId
    const currentSession = sessionRef.current
    sessionRef.current = null
    releaseMedia()
    if (currentDiscussion && currentSession) void closeVoiceSession(currentDiscussion, currentSession)
  }, [releaseMedia])

  return { origin, phase, sessionId, muted, startedAt, delegating, error, transcript, rooms, destination, setDestination,
    captions: transcript.captions, activeSelection, open, getOpenOrigin, start, end, stop, resume, toggleMute, applyVoice,
    activeAvatarMode, visualSurface, visualModes, visualError }
}
