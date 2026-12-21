import { useSyncExternalStore } from "react"
import type { useVoiceSession, VoiceCallOrigin, VoiceSessionPhase } from "../hooks/use-voice-session"

export interface VoiceCallSurface {
  call: ReturnType<typeof useVoiceSession>
  /** The page at the current route shows the call: a chat of its discussion (no dock) or Home. */
  showPanel: boolean
  microphoneReserved: boolean
  /**
   * Opens Voice for a chat's discussion. Where the shell docks, the call shows in the Leaf Voice dock panel and
   * pops out as the overlay when the browser can: call it from the click or key press itself.
   */
  open: (origin: VoiceCallOrigin) => void
  /** Opens Voice in the current page's own view (Home). */
  openHere: (origin: VoiceCallOrigin) => boolean
  openConversation: () => void
  minimize: () => void
  /** The page's call view is mounted: the call bar steps aside. */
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
