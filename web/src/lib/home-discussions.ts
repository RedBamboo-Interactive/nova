import { findCurrentLive } from "./live-heartbeat.ts"
import type { DiscussionInfo } from "./types.ts"

export function homeLive(rows: DiscussionInfo[], agentId: string | null) {
  // An empty directory or an unavailable preference must never pick another agent.
  return agentId ? findCurrentLive(rows.filter(row => !row.confidential), agentId) : null
}
