import { useSyncExternalStore } from "react"
import type { useVoiceSession, VoiceCallOrigin, VoiceSessionPhase } from "../hooks/use-voice-session"

export interface VoiceCallSurface {
  call: ReturnType<typeof useVoiceSession>
  showPanel: boolean
  inFloat: boolean
  canFloat: boolean
  microphoneReserved: boolean
  open: (origin: VoiceCallOrigin) => void
  openHere: (origin: VoiceCallOrigin) => boolean
  openConversation: () => void
  minimize: () => void
  popOut: () => void
  getFloatOrigin: () => VoiceCallOrigin | null
  showInFloat: (origin: VoiceCallOrigin) => boolean
  floatClosed: () => void
  mountPanel: () => () => void
}

let current: VoiceCallSurface | null = null
const listeners = new Set<() => void>()

export function publishVoiceCallSurface(surface: VoiceCallSurface | null) {
  current = surface
  for (const listener of listeners) listener()
}

export function getVoiceCallSurface() {
  return current
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useVoiceCallSurface() {
  return useSyncExternalStore(subscribe, getVoiceCallSurface, () => null)
}

export function hasVoiceTransport(phase: VoiceSessionPhase) {
  return phase === "starting" || phase === "connected" || phase === "degraded"
}
