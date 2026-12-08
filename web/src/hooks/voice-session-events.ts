export interface VoiceCaptionState {
  speaker: "user" | "assistant" | null
  user: string
  assistant: string
}

export function applyVoiceEvent(captions: VoiceCaptionState, event: Record<string, unknown>): VoiceCaptionState {
  const type = typeof event.type === "string" ? event.type : ""
  const delta = typeof event.delta === "string" ? event.delta : ""
  if (!delta) return captions
  if (type === "session.input_transcript.delta") {
    return {
      speaker: "user",
      user: captions.speaker === "user" ? captions.user + delta : delta,
      assistant: captions.speaker === "user" ? captions.assistant : "",
    }
  }
  if (type === "session.output_transcript.delta") {
    return {
      speaker: "assistant",
      user: captions.speaker === "assistant" ? captions.user : "",
      assistant: captions.speaker === "assistant" ? captions.assistant + delta : delta,
    }
  }
  return captions
}

export type VoiceTranscriptRow =
  | { id: string; timestamp: string; role: "user" | "assistant"; text: string; final: boolean }
  | { id: string; timestamp: string; role: "interruption" }

interface VoiceTranscriptState {
  transport: number
  rows: VoiceTranscriptRow[]
  captions: VoiceCaptionState
  legacy: boolean
  announcement: string
  seen: ReadonlySet<string>
  ended: ReadonlySet<string>
}

const emptyCaptions: VoiceCaptionState = { speaker: null, user: "", assistant: "" }

export function openVoiceTranscript(transport = 0, previous?: VoiceTranscriptState): VoiceTranscriptState {
  return {
    transport,
    rows: previous?.rows.map(row => row.role === "interruption" ? row : { ...row, final: true }) ?? [],
    captions: emptyCaptions,
    legacy: false,
    announcement: "",
    seen: new Set(),
    ended: new Set(),
  }
}

function field(event: Record<string, unknown>, key: string) {
  const value = event[key]
  return typeof value === "string" && value ? value : undefined
}

export function recordVoiceEvent(
  state: VoiceTranscriptState,
  event: Record<string, unknown>,
  transport: number,
  timestamp: string,
): VoiceTranscriptState {
  if (state.transport !== transport) return state
  const isUser = event.type === "session.input_transcript.delta"
  const isOutput = event.type === "session.output_transcript.delta"
  const outputEnded = event.type === "session.output_transcript.ended"
  const delegationCancelled = event.type === "session.delegation.cancelled"
  if (!isUser && !isOutput && !outputEnded && !delegationCancelled) return state
  const sequenceId = field(event, "event_id")
  if (sequenceId && state.seen.has(sequenceId)) return state
  const seen = sequenceId ? new Set([...state.seen, sequenceId]) : state.seen
  const captionId = field(event, "caption_id")
  const rawDelegationId = field(event, "delegation_id")

  if (outputEnded || delegationCancelled) {
    const key = captionId && `voice:${transport}:assistant:${captionId}`
    const matchedId = rawDelegationId ?? captionId
    const interruptionId = matchedId && `voice:${transport}:interrupted:${matchedId}`
    const cut = interruptionId && event.caption_reason === "barge_in" &&
      !state.rows.some(row => row.id === interruptionId)
      ? { id: interruptionId, timestamp, role: "interruption" as const }
      : null
    const rows = key ? state.rows.map(row =>
      row.id === key && row.role !== "interruption" ? { ...row, final: true } : row) : state.rows
    return {
      ...state,
      rows: cut ? [...rows, cut] : rows,
      seen,
      ended: new Set([
        ...state.ended,
        ...(key ? [key] : []),
        ...(rawDelegationId && event.caption_reason === "barge_in" ? [`delegation:${rawDelegationId}`] : []),
      ]),
      announcement: cut ? "Reply interrupted" : state.announcement,
    }
  }

  if (!captionId) {
    const captions = applyVoiceEvent(state.captions, event)
    return { ...state, captions, seen, legacy: true, announcement: "" }
  }

  const delta = field(event, "delta")
  if (!delta) return state
  const role = isUser ? "user" : "assistant"
  const id = `voice:${transport}:${role}:${captionId}`
  if (state.ended.has(id) || (isOutput && rawDelegationId && state.ended.has(`delegation:${rawDelegationId}`))) return state
  const existing = state.rows.find(row => row.id === id)
  if (existing?.role === "interruption") return state
  const final = event.caption_final === true
  const row = {
    id, role, timestamp: existing?.timestamp ?? timestamp, text: (existing?.text ?? "") + delta, final,
  } as const
  return {
    ...state,
    rows: existing ? state.rows.map(current => current.id === id ? row : current) : [...state.rows, row],
    legacy: false,
    captions: { speaker: role, user: isUser ? row.text : "", assistant: isUser ? "" : row.text },
    announcement: final ? row.text : state.announcement,
    seen,
    ended: final ? new Set([...state.ended, id]) : state.ended,
  }
}
