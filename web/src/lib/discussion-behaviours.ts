import type { DiscussionInfo, OrchestrationState } from "./types"

/** Each behaviour's icon, shared by the Info modal's Behaviour list, the discussion list's marks and the activity row. */
export const BEHAVIOUR_ICONS = {
  orchestrated: "ph-bold ph-heartbeat",
  liveTimeline: "ph-bold ph-broadcast",
  confidential: "ph-bold ph-lock-simple",
} as const

/** LIVE and Heartbeat discussions are what they are: their behaviours are intrinsic, not choices. */
export function hasIntrinsicBehaviours(discussion: DiscussionInfo): boolean {
  return discussion.type === "live" || discussion.type === "heartbeat"
}

/** Agents with an open Heartbeat discussion: only those can pick an Orchestrated discussion up. */
export function agentsWithHeartbeat(discussions: readonly DiscussionInfo[]): ReadonlySet<string | null> {
  const agents = new Set<string | null>()
  for (const d of discussions) {
    if (d.type === "heartbeat" && d.agentId && d.status !== "archived" && d.status !== "archiving") agents.add(d.agentId)
  }
  return agents
}

/** What a discussion's behaviours effectively are, as the Info modal shows them. */
export function effectiveBehaviours(discussion: DiscussionInfo, agentHasHeartbeat: boolean) {
  const confidential = discussion.confidential ?? false
  const intrinsic = hasIntrinsicBehaviours(discussion)
  return {
    // The mark is kept while it can't run (Confidential, or no Heartbeat) and shown off meanwhile.
    orchestrated: !intrinsic && (discussion.orchestrated ?? false) && !confidential && agentHasHeartbeat,
    liveTimeline: discussion.liveTimeline ?? intrinsic,
    confidential,
  }
}

/** Ongoing while it is kept moving; settled once done or waiting on its person, until someone writes. */
export function orchestrationState(discussion: DiscussionInfo): OrchestrationState {
  return discussion.orchestration?.state === "settled" ? "settled" : "ongoing"
}

/**
 * Each behaviour in effect, and whether an effective orchestration is ongoing or settled. The list marks only
 * the LIVE timeline (when it is a choice) and Confidential; orchestration is read by discussionState (the row's
 * square) and the open discussion's activity row, never as a mark of its own.
 */
export function behaviourMarks(discussion: DiscussionInfo, agentHasHeartbeat: boolean) {
  const on = effectiveBehaviours(discussion, agentHasHeartbeat)
  return {
    orchestrated: on.orchestrated,
    orchestration: on.orchestrated ? orchestrationState(discussion) : null,
    liveTimeline: on.liveTimeline && !hasIntrinsicBehaviours(discussion),
    confidential: on.confidential,
  }
}
