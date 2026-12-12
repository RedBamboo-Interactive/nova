import type { VoiceSpeaker } from "../hooks/voice-session-events"
import type { VoiceCallSelection } from "./voice-call-options"

export const discordVoice = "/api/apps/leaf-discord/voice"

export interface VoiceDestination {
  botId: string
  guildId: string
  server: string
  iconUrl?: string | null
  channelId: string
  channel: string
  unavailable?: string | null
}

export function destinationId(destination: VoiceDestination) {
  return [destination.botId, destination.guildId, destination.channelId].join("/")
}

export function groupDestinations(destinations: VoiceDestination[]) {
  const groups = new Map<string, VoiceDestination[]>()
  for (const destination of destinations) {
    const key = destination.botId + "/" + destination.guildId
    const channels = groups.get(key) ?? []
    channels.push(destination)
    groups.set(key, channels)
  }
  return [...groups.entries()]
}

interface Caption {
  sequence: number
  id: string
  role: "user" | "assistant"
  speaker: VoiceSpeaker
  text: string
  final: boolean
}
interface VoiceSnapshot {
  state: "starting" | "connected" | "ended"
  events: Caption[]
  error?: string
}

export function captionEvent(caption: Caption) {
  const input = caption.role === "user"
  const interrupted = !input && caption.final && !caption.text
  const type = interrupted ? "session.output_transcript.ended"
    : !input ? "session.output_transcript.delta"
    : !caption.final ? "session.input_transcript.preview"
    : caption.text ? "session.input_transcript.committed" : "session.input_transcript.preview_ended"
  return {
    type, event_id: "room:" + caption.sequence, caption_id: caption.id,
    utterance_id: input ? caption.id : undefined, caption_final: caption.final,
    voice_speaker: caption.speaker, delta: caption.text,
    ...(interrupted ? { caption_reason: "barge_in" } : {}),
  }
}

interface RoomApi {
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>
  postKeepAlive: (path: string) => Promise<unknown>
}

export async function runRoomCall(api: RoomApi, agentId: string, destination: VoiceDestination,
  selection: VoiceCallSelection | undefined, signal: AbortSignal, connected: (path: string) => void,
  receive: (event: Record<string, unknown>) => void) {
  if (selection?.provider !== "voice-pipeline" || !selection.voice || !selection.speechProvider)
    throw new Error("Select Leaf Voice and a speech voice to use Discord.")
  const { botId, guildId, channelId } = destination
  // Let an in-flight admission finish, even if cancelled, so its exact call can be closed.
  const { id } = await api.post<{ id: string }>(discordVoice + "/calls",
    { agentId, botId, guildId, channelId, ...selection })
  const path = discordVoice + "/calls/" + encodeURIComponent(id)
  let left = false
  const leave = () => {
    if (left) return
    left = true
    void api.postKeepAlive(path + "/leave").catch(() => undefined)
  }
  signal.addEventListener("abort", leave, { once: true })
  try {
    let after = 0
    let active = false
    while (!signal.aborted) {
      const result = await api.post<VoiceSnapshot>(path + "/poll?after=" + after, undefined, signal)
      if (signal.aborted) return
      if (result.state === "connected" && !active) {
        active = true
        connected(path)
      }
      for (const caption of result.events) {
        if (caption.sequence <= after) continue
        after = caption.sequence
        receive(captionEvent(caption))
      }
      if (result.error) throw new Error(result.error)
      if (result.state === "ended") return
      await new Promise(resolve => setTimeout(resolve, 450))
    }
  } finally {
    signal.removeEventListener("abort", leave)
    leave()
  }
}
