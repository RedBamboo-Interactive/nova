// Where the one Leaf Voice call shows. Import-free for node tests.
import type { VoiceSessionPhase } from "../hooks/use-voice-session.ts"

/** The Leaf Voice dock panel: one per window, docked or popped out as the overlay. */
export const VOICE_PANEL_ID = "nova:voice"

export type VoiceCallPlacement =
  /** Only the call bar (header on desktop, above the navigation on a phone). */
  | { kind: "bar" }
  /**
   * Shown by the page at `pathname`: a chat of the call's discussion where the shell does not dock (phones,
   * narrow windows, shells without services in their dock), or Home, which keeps its own call view.
   */
  | { kind: "page"; pathname: string; owner: "chat" | "home"; returnOnMinimize: boolean }
  /** The `nova:voice` dock panel, docked or in the overlay window. It stays up across navigation. */
  | { kind: "dock" }

export const BAR: VoiceCallPlacement = { kind: "bar" }
export const DOCK: VoiceCallPlacement = { kind: "dock" }

/** A call opened from a chat (its Voice menu, Alt+V, the call bar): the dock panel where the shell docks. */
export function chatPlacement(dockOn: boolean, pathname: string, returnOnMinimize = false): VoiceCallPlacement {
  return dockOn ? DOCK : { kind: "page", pathname, owner: "chat", returnOnMinimize }
}

/**
 * The placement once the route or the dock changes. Leaving the page a call shows on minimises it, as before.
 * The dock panel follows navigation; when docking turns off (the window narrows) the call keeps going on its
 * bar, and when it turns on a chat's call moves into the dock panel. Home keeps its own view either way.
 */
export function settlePlacement(placement: VoiceCallPlacement, pathname: string, dockOn: boolean): VoiceCallPlacement {
  if (placement.kind === "dock") return dockOn ? placement : BAR
  if (placement.kind === "page") {
    if (placement.pathname !== pathname) return BAR
    if (dockOn && placement.owner === "chat") return DOCK
  }
  return placement
}

/** The page at `pathname` shows the call (a chat of its discussion, or Home). */
export function pageShowsCall(placement: VoiceCallPlacement, pathname: string, phase: VoiceSessionPhase): boolean {
  return placement.kind === "page" && placement.pathname === pathname && phase !== "paused"
}

/** The dock panel is up. */
export function dockShowsCall(placement: VoiceCallPlacement, dockOn: boolean, phase: VoiceSessionPhase): boolean {
  return placement.kind === "dock" && dockOn && phase !== "paused"
}

/**
 * What closing the Voice panel does (its dock close, Escape, Cancel, Close): a call that is talking minimises
 * to the call bar and keeps its audio, as Minimize does; a call not yet connected, ended or failed closes.
 */
export function closeAction(phase: VoiceSessionPhase): "minimize" | "stop" {
  return phase === "connected" || phase === "degraded" ? "minimize" : "stop"
}

/**
 * The call bar shows while the call has a transport or is paused, unless the call's own view is on screen in
 * this window: the docked panel, or the page's. Popped out as the overlay, the panel is not in this window, so
 * the bar stays in the header, and its open action focuses the overlay.
 */
export function showsCallBar({ hasOrigin, phase, transport, dockPanelInWindow, pagePanelMounted }: {
  hasOrigin: boolean
  phase: VoiceSessionPhase
  transport: boolean
  dockPanelInWindow: boolean
  pagePanelMounted: boolean
}): boolean {
  if (!hasOrigin || dockPanelInWindow || pagePanelMounted) return false
  return transport || phase === "paused"
}
