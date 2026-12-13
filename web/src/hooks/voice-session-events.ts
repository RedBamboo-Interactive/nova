import type { PersistedMessage } from "@redbamboo/chat"

export interface VoiceDelegationActivity {
  id: string
  state: "pending" | "completed" | "failed" | "cancelled"
  complete: boolean
  written?: string | null
  records: PersistedMessage[]
}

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

export interface VoiceSpeaker {
  key: string
  name: string
  avatarUrl?: string
}

export type VoiceTranscriptRow =
  | { id: string; timestamp: string; role: "user" | "assistant"; text: string; final: boolean; provisional?: boolean; spoken?: string; speaker?: VoiceSpeaker; voiceReply?: string }
  | { id: string; timestamp: string; role: "interruption" }
  | {
      id: string; timestamp: string; role: "activity"; delegationId: string; transport: number
      activity?: VoiceDelegationActivity; unavailable?: boolean; displayTimestamp?: string
    }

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
    rows: previous?.rows
      .filter(row => row.role === "activity" || row.role === "interruption" || !row.provisional)
      .map(row => row.role === "activity" ? { ...row, unavailable: !row.activity?.complete }
        : row.role === "interruption" ? row : { ...row, final: true }) ?? [],
    captions: emptyCaptions,
    legacy: false,
    announcement: "",
    seen: new Set(),
    ended: new Set(),
  }
}

export function endVoiceTranscript(state: VoiceTranscriptState, transport: number): VoiceTranscriptState {
  const retained = openVoiceTranscript(transport, state)
  return { ...retained, captions: state.captions, legacy: state.legacy }
}

function field(event: Record<string, unknown>, key: string) {
  const value = event[key]
  return typeof value === "string" && value ? value : undefined
}

// Only the transport supplies speaker metadata. Display names are never identity keys.
function readSpeaker(event: Record<string, unknown>): VoiceSpeaker | undefined {
  const value = event.voice_speaker
  if (!value || typeof value !== "object") return
  const { key, name, avatarUrl } = value as Partial<VoiceSpeaker>
  if (typeof key !== "string" || !/^[A-Za-z0-9_-]{1,96}$/.test(key) ||
      typeof name !== "string" || !name.trim()) return
  const avatar = typeof avatarUrl === "string" && (
    /^https:\/\/cdn\.discordapp\.com\/(?:avatars|guilds|embed\/avatars)\//.test(avatarUrl)
    || /^\/api\/assets\/[\w.-]+$/.test(avatarUrl)
  ) ? avatarUrl : undefined
  return { key, name: name.trim().slice(0, 100), avatarUrl: avatar }
}

export function recordVoiceEvent(
  state: VoiceTranscriptState,
  event: Record<string, unknown>,
  transport: number,
  receivedAt: string,
  parallelConversation = false,
): VoiceTranscriptState {
  if (state.transport !== transport) return state
  const occurredAt = field(event, "occurred_at")
  const timestamp = occurredAt && Number.isFinite(Date.parse(occurredAt)) ? occurredAt : receivedAt
  const isUser = event.type === "session.input_transcript.delta" || event.type === "session.input_transcript.committed"
  const preview = event.type === "session.input_transcript.preview"
  const previewEnded = event.type === "session.input_transcript.preview_ended"
  const isOutputPreview = event.type === "session.output_transcript.preview"
  const isOutput = event.type === "session.output_transcript.delta" || isOutputPreview
  const outputEnded = event.type === "session.output_transcript.ended"
  const delegationCancelled = event.type === "session.delegation.cancelled"
  const delegationCreated = event.type === "session.delegation.created"
  if (!isUser && !preview && !previewEnded && !isOutput && !outputEnded && !delegationCancelled && !delegationCreated) return state
  const sequenceId = field(event, "event_id")
  if (sequenceId && state.seen.has(sequenceId)) return state
  const seen = sequenceId ? new Set([...state.seen, sequenceId]) : state.seen
  const captionId = field(event, "caption_id")
  const rawDelegationId = field(event, "delegation_id")
  const utteranceId = field(event, "utterance_id")
  const speaker = readSpeaker(event)
  if (event.voice_speaker != null && !speaker) return state
  const speakerScope = speaker ? speaker.key + ":" : ""
  const userKey = utteranceId && `voice:${transport}:user:${speakerScope}${utteranceId}`

  if (delegationCreated) {
    const delegation = event.delegation
    const nestedId = delegation && typeof delegation === "object" && "id" in delegation ? delegation.id : undefined
    const delegationId = typeof nestedId === "string" && nestedId ? nestedId : rawDelegationId
    if (!delegationId) return state
    const id = "voice:" + transport + ":activity:" + delegationId
    if (state.rows.some(row => row.id === id)) return state
    const row = { id, timestamp, role: "activity" as const, delegationId, transport }
    return { ...state, seen, rows: [...state.rows, row] }
  }

  if (preview || previewEnded) {
    if (!userKey || state.ended.has(userKey)) return state
    const existing = state.rows.find(row => row.id === userKey)
    if (previewEnded) {
      const discard = existing?.role === "user" && existing.provisional
      return {
        ...state,
        rows: discard ? state.rows.filter(row => row.id !== userKey) : state.rows,
        captions: discard && state.captions.speaker === "user" && state.captions.user === existing.text
          ? emptyCaptions : state.captions,
        seen,
        ended: new Set([...state.ended, userKey]),
      }
    }
    const text = field(event, "delta")
    if (!text) return state
    const row = { id: userKey, timestamp: existing?.timestamp ?? timestamp, role: "user" as const,
      text, final: false, provisional: true,
      ...(speaker ? { speaker: existing?.role === "user" ? existing.speaker ?? speaker : speaker } : {}) }
    return {
      ...state,
      rows: existing ? state.rows.map(current => current.id === userKey ? row : current) : [...state.rows, row],
      legacy: false,
      captions: { speaker: "user", user: text, assistant: "" },
      seen,
    }
  }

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
        ...(delegationCancelled && rawDelegationId ? [`delegation:${rawDelegationId}`] : []),
      ]),
      announcement: cut ? "Reply interrupted" : state.announcement,
    }
  }

  if (isOutputPreview && !captionId) return state
  if (!captionId && !(isUser && userKey)) {
    const captions = applyVoiceEvent(state.captions, event)
    return { ...state, captions, seen, legacy: true, announcement: "" }
  }

  const delta = field(event, "delta")
  if (!delta) return state
  const role = isUser ? "user" : "assistant"
  const id = isUser && userKey ? userKey : `voice:${transport}:${role}:${isUser ? speakerScope : ""}${captionId}`
  if (state.ended.has(id) || (isOutput && rawDelegationId && state.ended.has(`delegation:${rawDelegationId}`))) return state
  const existing = state.rows.find(row => row.id === id)
  if (existing && existing.role !== "user" && existing.role !== "assistant") return state
  const final = !isOutputPreview && event.caption_final === true
  // Each preview replaces the current sentence while completed sentences keep their exact text.
  const committed = existing?.spoken ?? (existing?.provisional ? "" : existing?.text ?? "")
  const text = committed + delta
  const fromWork = event.caption_reason !== "acknowledgment" && (rawDelegationId || field(event, "update_id"))
  const voiceReply = isOutput && parallelConversation
    ? existing?.voiceReply ?? (fromWork
      ? (event.caption_reason === "progress" ? "Background work update" : "Spoken from background work")
      : "Fast reply")
    : undefined
  const row = {
    id, role, timestamp: existing?.timestamp ?? timestamp, text, final,
    ...(voiceReply ? { voiceReply } : {}),
    ...(speaker ? { speaker: existing?.speaker ?? speaker } : {}),
    ...(isOutputPreview ? { spoken: committed } : existing?.spoken !== undefined ? { spoken: text } : {}),
  } as const
  // Work can start before the acknowledgment plays. Put its activity after the spoken line.
  const activity = !existing && isOutput && rawDelegationId && event.caption_reason === "acknowledgment"
    ? state.rows.find(current => current.role === "activity" &&
      current.transport === transport && current.delegationId === rawDelegationId)
    : undefined
  const rows = existing
    ? state.rows.map(current => current.id === id ? row : current)
    : activity ? [...state.rows.filter(current => current !== activity), row, { ...activity, displayTimestamp: row.timestamp }] : [...state.rows, row]
  return {
    ...state,
    rows,
    legacy: false,
    captions: { speaker: role, user: isUser ? row.text : "", assistant: isUser ? "" : row.text },
    announcement: final ? (row.speaker ? row.speaker.name + ", " + row.text : row.text) : state.announcement,
    seen,
    ended: final ? new Set([...state.ended, id]) : state.ended,
  }
}

export function applyVoiceActivity(
  state: VoiceTranscriptState,
  transport: number,
  activities: VoiceDelegationActivity[],
  unavailable = false,
): VoiceTranscriptState {
  if (state.transport !== transport) return state
  const known = new Map(activities.map(activity => [activity.id, activity]))
  const rows = state.rows.map(row => {
    if (row.role !== "activity" || row.transport !== transport || row.activity?.complete) return row
    const activity = known.get(row.delegationId)
    return activity ? { ...row, activity } : unavailable ? { ...row, unavailable: true } : row
  })
  return { ...state, rows }
}
