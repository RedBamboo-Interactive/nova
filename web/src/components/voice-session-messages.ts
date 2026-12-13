import type { MessageBlock, MessagePart, PersistedMessage } from "@redbamboo/chat"
import type { VoiceTranscriptRow } from "../hooks/voice-session-events"

// Reuse ChatPanel's sender display. Scope lookups to the row so a later profile
// change cannot relabel a finished turn or collide with a real Leaf Agent.
export function voiceSenders(rows: VoiceTranscriptRow[]) {
  const byRow = new Map<string, { name: string; avatarUrl: string }>()
  for (const row of rows) {
    if ("speaker" in row && row.speaker)
      byRow.set("voice-sender:" + row.id, { name: row.speaker.name, avatarUrl: row.speaker.avatarUrl ?? "" })
  }
  return (id: string) => byRow.get(id)
}

export function projectVoiceMessages(
  rows: VoiceTranscriptRow[],
  rebuildActivity: (records: PersistedMessage[]) => MessageBlock[],
): MessageBlock[] {
  const after = new Map<number, MessageBlock[]>()
  const times = rows.map(row => Date.parse(row.role === "activity" ? row.displayTimestamp ?? row.timestamp : row.timestamp))
  const messages = rows.map((row, anchor): MessageBlock => {
    if (row.role === "activity") {
      const handoff = row.backgroundWork ? []
        : [activityPart("delegation", "Handoff", "Luna handed this request to Sol.", row.timestamp)]
      const records = row.activity?.records ?? []
      const starts = new Map<string, string>()
      for (const record of records) {
        const key = record.toolUseId ?? record.messageId
        if (key && record.eventType === "tool_use" && !starts.has(key)) starts.set(key, record.timestamp)
      }
      const initial: MessageBlock = {
        id: row.id, role: "assistant", timestamp: row.displayTimestamp ?? row.timestamp, parts: handoff,
      }
      const groups = new Map([[anchor, initial]])
      let lastSlot = anchor
      for (const block of rebuildActivity(records)) {
        for (const part of block.parts) {
          // Tool results follow their original invocation even if a caption arrives in between.
          const start = part.toolUseId ? starts.get(part.toolUseId) : undefined
          const timestamp = part.startedAt ?? start ?? block.timestamp
          const time = Date.parse(timestamp)
          let slot = anchor
          for (let next = anchor + 1; time > times[anchor] && next < times.length; next++) {
            if (times[next] <= time) slot = next
          }
          let group = groups.get(slot)
          if (!group) {
            group = { id: row.id + ":after:" + rows[slot].id, role: "assistant", timestamp, parts: [] }
            groups.set(slot, group)
            const following = after.get(slot) ?? []
            following.push(group)
            after.set(slot, following)
          }
          group.parts.push(part)
          lastSlot = Math.max(lastSlot, slot)
        }
      }
      if (row.activity?.written) {
        groups.get(lastSlot)!.parts.push(activityPart("voice-session", "Written reply", row.activity.written,
          row.timestamp, { voiceWritten: true }))
      }
      return initial
    }
    if (row.role === "interruption") {
      const label = "Reply interrupted"
      return {
        id: row.id, role: "assistant", timestamp: row.timestamp,
        parts: [{
          type: "tool_use", toolName: "event:voice-session", content: label,
          toolInput: JSON.stringify({
            event: label, label, inlineLabel: true, icon: "ph-bold ph-pause-circle", timestamp: row.timestamp,
          }),
        }],
      }
    }
    return {
      id: row.id, role: row.role, timestamp: row.timestamp,
      ...(row.speaker ? { senderAgentId: "voice-sender:" + row.id } : {}),
      parts: [{ type: "text", content: row.text, isPartial: !row.final && row.spoken === undefined }],
    }
  })
  return messages.flatMap((message, slot) => [
    ...(message.parts.length ? [message] : []), ...(after.get(slot) ?? []).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp)),
  ])
}

function activityPart(key: string, label: string, content: string, timestamp: string, data?: object): MessagePart {
  return {
    type: "tool_use", toolName: "event:" + key, content,
    toolInput: JSON.stringify({ label, event: content, timestamp, data }),
  }
}
