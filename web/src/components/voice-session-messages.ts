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
  return rows.map(row => {
    if (row.role === "activity") {
      const handoff = activityPart("delegation", "Handoff", "Luna handed this request to Sol.", row.timestamp)
      const tools = rebuildActivity(row.activity?.records ?? []).flatMap(block => block.parts)
      const written = row.activity?.written
        ? [activityPart("voice-session", "Written reply", row.activity.written, row.timestamp, { voiceWritten: true })]
        : []
      return { id: row.id, role: "assistant", timestamp: row.displayTimestamp ?? row.timestamp, parts: [handoff, ...tools, ...written] }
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
}

function activityPart(key: string, label: string, content: string, timestamp: string, data?: object): MessagePart {
  return {
    type: "tool_use", toolName: "event:" + key, content,
    toolInput: JSON.stringify({ label, event: content, timestamp, data }),
  }
}