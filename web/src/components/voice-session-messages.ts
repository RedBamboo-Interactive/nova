import type { MessageBlock } from "@redbamboo/chat"
import type { VoiceTranscriptRow } from "../hooks/voice-session-events"

export function projectVoiceMessages(rows: VoiceTranscriptRow[]): MessageBlock[] {
  return rows.map(row => {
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
      // The call panel resolves these local speaker keys for display only.
      id: row.id, role: row.role, timestamp: row.timestamp, senderAgentId: row.role,
      parts: [{ type: "text", content: row.text, isPartial: !row.final }],
    }
  })
}
