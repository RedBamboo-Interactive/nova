import type { TakeWakeInput, WakeInput } from "../lib/voice-wake-input"
import type { LiveVoiceSettings } from "../lib/voice-call-options"
import {
  VoiceVisualLeg, VoiceVisualSurface, preloadVoiceVisualPortrait,
  selectableVisualModes, type VoiceVisualMode, type VoiceVisualOptions,
} from "../lib/voice-visuals"
import { useCallback, useEffect, useRef, useState } from "react"
import { translateUi } from "../localization"
import { api, ApiError } from "../lib/api"
import { roomBase, runRoomCall, type VoiceDestination, type VoiceRoomAddressInput } from "../lib/voice-rooms"
import { getSettings } from "../lib/settings-store"
import { acquireVoiceInput, applyVoiceOutputDevice } from "../lib/voice-audio-devices"
import { shouldCloseVoiceWhenHidden } from "../lib/voice-session-lifecycle"
import { VoicePlaybackSpectrum } from "../lib/voice-playback-spectrum"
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
  const [roomAddresses, setRoomAddresses] = useState<VoiceRoomAddressInput[]>([])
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
    setRoomAddresses([])
    if (!origin?.discussionId) return
    const controller = new AbortController()
    void api.get<{ items: VoiceDestination[]; addressInputs?: VoiceRoomAddressInput[] }>(
      roomBase(origin.discussionId) + "/destinations", controller.signal,
    ).then(result => {
      if (controller.signal.aborted) return
      if (Array.isArray(result.items)) setRooms(result.items)
      if (Array.isArray(result.addressInputs)) setRoomAddresses(result.addressInputs)
    }).catch(() => undefined)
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
  const visualChange = useRef<((mode: VoiceVisualMode) => Promise<VoiceVisualMode>) | null>(null)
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
  const wakeInput = useRef<WakeInput | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const spectrumRef = useRef<VoicePlaybackSpectrum | null>(null)
  const readPlaybackSpectrum = useCallback(() => {
    const audio = audioRef.current
    return audio && spectrumRef.current ? spectrumRef.current.read(audio) : null
  }, [])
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
    visualChange.current = null
    visualLeg.current?.close()
    visualLeg.current = null
    const channel = channelRef.current
    const peer = peerRef.current
    channelRef.current = null
    peerRef.current = null
    wakeInput.current?.close()
    wakeInput.current = null
    channel?.close()
    peer?.close()
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    spectrumRef.current?.close()
    spectrumRef.current = null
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
        if (destinationRef.current?.isAddress) {
          destinationRef.current = null
          updateDestination(null)
        }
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

  const start = useCallback(async (selection?: VoiceCallSelection, reconnect = false,
    avatarMode: VoiceVisualMode = "portrait", mode: "manual" | "home" | TakeWakeInput = "manual") => {
    if (mode !== "manual" && (destinationRef.current || selection?.provider !== "voice-pipeline")) return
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
      // The selected room supplies both directions of audio.
      setError(null)
      setTranscript(openVoiceTranscript(attempt))
      setActiveSelection(selection ?? null)
      updateCallVisualMode("portrait")
      try {
        await runRoomCall(api, discussionId, room, selection, gathering.signal, path => {
          roomPath.current = path
          setStartedAt(Date.now())
          setPhase("connected")
        }, event => {
          setTranscript(previous => recordVoiceEvent(previous, event, attempt, new Date().toISOString()))
        })
        if (attempt === startAttemptRef.current) disconnect("end")
      } catch (caught) {
        if (attempt !== startAttemptRef.current) return
        setError(caught instanceof Error ? caught.message : "Could not join the room.")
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
    const wake = typeof mode === "function" ? mode(end) : null
    if (wake) wakeInput.current = wake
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
    let pendingSpectrum = VoicePlaybackSpectrum.create()
    setVisualError(null)
    const retainedStream = reconnect ? streamRef.current : null
    let pendingPeer: RTCPeerConnection | null = null
    let pendingStream: MediaStream | null = null
    let switchedTransport = false
    const discardPendingMedia = () => {
      pendingSpectrum?.close()
      pendingSpectrum = null
      if (!handedOffPortrait) portrait?.abort()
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
      const existing = wake?.stream ?? retainedStream
      if (!existing && !navigator.mediaDevices?.getUserMedia)
        throw new Error("This browser does not expose microphone access")
      const input = existing ? { stream: existing, notice: null } : await acquireVoiceInput(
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
      spectrumRef.current = pendingSpectrum
      pendingSpectrum = null
      streamRef.current = stream
      pendingStream = null
      peerRef.current = pc
      pendingPeer = null
      setTranscript(previous => openVoiceTranscript(attempt, preserveTranscript ? previous : undefined))

      const audio = new Audio()
      audio.autoplay = true
      audioRef.current = audio
      let voiceConnected = false
      let claimedAudioTrack = false
      let parallelConversation = false
      const showConnected = () => {
        if (peerRef.current !== pc || !voiceConnected) return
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
          audio.srcObject = event.streams[0] ?? new MediaStream([event.track])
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
      if (wake) channel.onopen = () => {
        if (channelRef.current === channel) wake.ready()
      }
      channel.onmessage = message => {
        if (channelRef.current !== channel) return
        try {
          const event = JSON.parse(String(message.data)) as Record<string, unknown>
          wake?.observe(event)
          visualLeg.current?.observe(event)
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
            if (mode !== "manual" && phaseRef.current === "connected" && !mutedRef.current) {
              // Normal expiry. Return to the visible station without redialling.
              sessionRef.current = null
              disconnect("end")
              return
            }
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

      const pendingAdmission = api.post<VoiceSessionAdmission>(wake ? base + "/wake" : base, {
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
        const visuals = new VoiceVisualLeg(endpoint, visualSurface, message => {
          if (visualLeg.current === visuals) setVisualError(message)
        })
        visualLeg.current = visuals
        handedOffPortrait = true
        void visuals.prepare(avatarUrl, portrait)
      }
      visualChange.current = async mode => {
        if (peerRef.current !== pc) throw new Error("This Voice call has ended.")
        if (mode === callVisualMode.current && (mode === "portrait" || visualLeg.current?.available)) return mode
        visualLeg.current?.close()
        visualLeg.current = null
        setVisualError(null)
        if (mode === "portrait") {
          updateCallVisualMode("portrait")
          return "portrait"
        }
        const avatar = originRef.current?.avatarUrl
        if (!avatar || !visualModes.includes(mode)) {
          updateCallVisualMode("portrait")
          setVisualError("Avatar unavailable. Showing Portrait.")
          return "portrait"
        }
        const endpoint = base + "/" + encodeURIComponent(admission.id) + "/visuals"
        const visuals = new VoiceVisualLeg(endpoint, visualSurface, message => {
          if (visualLeg.current === visuals) setVisualError(message)
        })
        visualLeg.current = visuals
        const ready = await visuals.prepare(avatar)
        if (peerRef.current !== pc || visualLeg.current !== visuals)
          throw new Error("This Voice avatar selection is no longer active.")
        if (!ready) {
          visuals.close()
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
      setError(wake && caught instanceof ApiError && caught.code === "voice_call_active"
        ? translateUi("homeBusy")
        : caught instanceof ApiError && caught.code === "voice_call_forbidden"
          ? translateUi("voiceCallForbidden")
          : caught instanceof Error ? caught.message : "Voice session could not start")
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
  }, [disconnect, end, finishCloseAfterTransition, releaseMedia, setPhase, updateCallVisualMode, visualModes, visualSurface])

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
        language: update.replyLanguage === "" ? undefined : update.replyLanguage ?? active.language,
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
        if (roomPath.current === path) setError("Could not change room listening.")
      })
      return
    }
    mutedRef.current = next
    wakeInput.current?.mute(next)
    streamRef.current?.getAudioTracks().forEach(track => { track.enabled = !next })
    setMuted(next)
  }, [])
  useEffect(() => {
    const closeWhenBackgrounded = () => {
      if (wakeInput.current && document.visibilityState === "hidden") disconnect("end")
      else if (shouldCloseVoiceWhenHidden(document.visibilityState)) disconnect("pause")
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

  return { origin, phase, sessionId, muted, startedAt, delegating, error, transcript, rooms, roomAddresses, destination, setDestination,
    captions: transcript.captions, activeSelection, open, getOpenOrigin, start, end, stop, resume, toggleMute, applyVoice,
    activeAvatarMode, visualSurface, visualModes, visualError, readPlaybackSpectrum }
}
