import type { VoiceCallSelection } from "./voice-call-options"

export interface VoiceDestination {
  transportId: string
  id: string
  groupId: string
  server: string
  iconUrl?: string | null
  channel: string
  unavailable?: string | null
  isAddress?: boolean
}

export interface VoiceRoomAddressInput {
  transportId: string
  server: string
  label: string
  iconUrl?: string | null
}

export function roomAddressDestination(input: VoiceRoomAddressInput, address: string): VoiceDestination | null {
  const id = address.trim()
  if (!id) return null
  return { transportId: input.transportId, groupId: input.transportId, server: input.server, iconUrl: input.iconUrl,
    id, channel: id, isAddress: true }
}

export function roomBase(discussionId: string) {
  return `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-rooms`
}

export function destinationId(destination: VoiceDestination) {
  return JSON.stringify([destination.transportId, destination.id])
}

export function groupDestinations(destinations: VoiceDestination[]) {
  const groups = new Map<string, VoiceDestination[]>()
  for (const destination of destinations) {
    const key = JSON.stringify([destination.transportId, destination.groupId])
    const rooms = groups.get(key) ?? []
    rooms.push(destination)
    groups.set(key, rooms)
  }
  return [...groups.entries()]
}

interface VoiceSnapshot {
  state: "starting" | "connected" | "ended"
  events: { sequence: number; event: Record<string, unknown> }[]
  error?: string
}

interface RoomApi {
  post: <T>(path: string, body?: unknown, signal?: AbortSignal) => Promise<T>
  postKeepAlive: (path: string) => Promise<unknown>
}

export async function runRoomCall(api: RoomApi, discussionId: string, destination: VoiceDestination,
  selection: VoiceCallSelection | undefined, signal: AbortSignal, connected: (path: string) => void,
  receive: (event: Record<string, unknown>) => void) {
  if (selection?.provider !== "voice-pipeline" || !selection.voice || !selection.speechProvider)
    throw new Error("Select Leaf Voice and a speech voice to join a room.")
  // A canceled admission still needs its exact call ID for cleanup.
  const base = roomBase(discussionId) + "/calls"
  const { id } = await api.post<{ id: string }>(base,
    { transportId: destination.transportId, selection,
      ...(destination.isAddress ? { roomAddress: destination.id } : { destinationId: destination.id }) })
  const path = base + "/" + encodeURIComponent(id)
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
      for (const item of result.events) {
        if (item.sequence <= after) continue
        after = item.sequence
        receive(item.event)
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
