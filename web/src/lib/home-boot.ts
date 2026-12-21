import { useSyncExternalStore } from "react"

/** Routes where Home's conversation appears: the legacy Home page and the Home package. */
export function isHomeRoute(pathname: string): boolean {
  return pathname === "/home" || pathname === "/apps/home"
}

export type PortraitDecode = "pending" | "ready" | "failed"

export interface HomeBootInputs {
  /** The Agent directory has answered (or failed), so the Home Agent is known or known to be missing. */
  agentResolved: boolean
  /** `/api/apps/nova/discussions/live` answered, success or failure (or a call already owns the dashboard). */
  livesAnswered: boolean
  /** The current LIVE's voice options are still being read. */
  voiceSettingsLoading: boolean
  /** The portrait the scene will paint, or null with Ambience, without an avatar, or without a portrait host. */
  portraitUrl: string | null
  /** Decode state of {@link portraitUrl}. Failure counts as settled. */
  portraitDecode: PortraitDecode
}

/**
 * Whether the Home dashboard can be revealed composed: the Agent, the LIVE, its voice options and,
 * when an avatar is the background, the decoded portrait. Every input settles on failure too.
 */
export function isHomePresentable(inputs: HomeBootInputs): boolean {
  if (!inputs.agentResolved || !inputs.livesAnswered || inputs.voiceSettingsLoading) return false
  return !inputs.portraitUrl || inputs.portraitDecode !== "pending"
}

// The dashboard mounts after the service has seen the route (portal target, or the Home package's own
// bundle), so it reports here and the service, which holds from the first commit, reads it.
let presentable = false
const listeners = new Set<() => void>()

export function reportHomePresentable(value: boolean): void {
  if (presentable === value) return
  presentable = value
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function snapshot() {
  return presentable
}

export function useHomePresentable(): boolean {
  return useSyncExternalStore(subscribe, snapshot, snapshot)
}
