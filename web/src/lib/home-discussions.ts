import { findCurrentLive } from "./live-heartbeat.ts"
import type { DiscussionInfo } from "./types.ts"

export function homeDiscussions(rows: DiscussionInfo[], agentId: string | null, override: string) {
  const eligible = rows.filter(row => !row.confidential && row.status !== "archived" && row.status !== "archiving")
  const chats = eligible.filter(row => row.type === "chat")
  // Never use another agent's LIVE while the agent directory is loading.
  const live = agentId ? findCurrentLive(eligible, agentId) : null
  const current = override ? chats.find(row => row.id === override) ?? null : live
  return { current, chats, live }
}
