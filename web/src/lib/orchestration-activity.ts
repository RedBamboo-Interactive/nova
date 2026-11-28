import type { ActivityStatusGroup, ActivityStatusItem } from "@redbamboo/chat"
import type { DiscussionInfo } from "./types.ts"
import { BEHAVIOUR_ICONS, behaviourMarks } from "./discussion-behaviours.ts"
import { STATE_COLOURS } from "./discussion-state.ts"

/** The activity row's words for an Orchestrated discussion, in each state. */
export const ORCHESTRATION_ACTIVITY_LABELS = {
  ongoing: "Orchestrated · in progress",
  settled: "Orchestrated · paused until you write",
} as const

/**
 * An Orchestrated discussion says so in the open discussion's activity row, as one more host entry: a still magenta
 * circle (it moves only when the Heartbeat picks it up) after the row's other host work, and its words after theirs,
 * as running jobs join it. Not a new bar: the row draws it exactly as it draws a delegation.
 */
export function withOrchestrationActivity(
  host: ActivityStatusGroup | null,
  discussion: DiscussionInfo | null | undefined,
  agentHasHeartbeat: boolean,
): ActivityStatusGroup | null {
  const state = discussion ? behaviourMarks(discussion, agentHasHeartbeat).orchestration : null
  if (!state) return host
  const label = ORCHESTRATION_ACTIVITY_LABELS[state]
  const item: ActivityStatusItem = {
    key: "orchestration",
    title: "Orchestrated",
    label,
    color: STATE_COLOURS.magenta,
    shape: "circle",
    running: false,
    renderDetails: () => null,
  }
  if (!host) return { label, icon: BEHAVIOUR_ICONS.orchestrated, title: label, items: [item] }
  return {
    ...host,
    label: host.label ? `${host.label} · ${label}` : label,
    title: [host.title ?? host.label, label].filter(Boolean).join("\n"),
    items: [...host.items, item],
  }
}
