import type { VoiceSessionPhase } from "../hooks/use-voice-session"

export type VoiceSessionVisualState =
  | "ready"
  | "connecting"
  | "listening"
  | "speaking"
  | "working"
  | "muted"
  | "interrupted"
  | "error"
  | "ended"
  | "ending"

interface VoiceSessionVisualInput {
  phase: VoiceSessionPhase
  muted: boolean
  delegating: boolean
  assistantActive: boolean
  playbackActive?: boolean | null
  userActive: boolean
}

export function resolveVoiceSessionVisualState({
  phase,
  muted,
  delegating,
  assistantActive,
  playbackActive,
  userActive,
}: VoiceSessionVisualInput): VoiceSessionVisualState {
  if (phase === "ready" || phase === "idle") return "ready"
  if (phase === "ended") return "ended"
  if (phase === "closing" || phase === "closed") return "ending"
  if (phase === "error") return "error"
  if (phase === "degraded" || phase === "paused") return "interrupted"
  if (phase === "starting") return "connecting"
  if (playbackActive === true) return "speaking"
  if (delegating) return "working"
  if (muted) return "muted"
  if (playbackActive == null && assistantActive) return "speaking"
  if (userActive) return "listening"
  return "listening"
}

export function voiceSessionStatusLabel(state: VoiceSessionVisualState): string {
  switch (state) {
    case "ready": return "Ready to call"
    case "connecting": return "Connecting"
    case "listening": return "Listening"
    case "speaking": return "Speaking"
    case "working": return "Working on that"
    case "muted": return "Microphone muted"
    case "interrupted": return "Connection interrupted"
    case "error": return "Could not connect"
    case "ended": return "Call ended"
    case "ending": return "Ending"
  }
}
