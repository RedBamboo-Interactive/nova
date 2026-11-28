import type { BackgroundTaskInfo } from "@redbamboo/chat"
import type { DiscussionDelegationActivity, DiscussionInfo } from "./types.ts"
import type { DiscussionSummary, DiscussionSummaryView } from "./discussion-summaries.ts"
import { currentDiscussionSummary } from "./discussion-summaries.ts"
import { behaviourMarks } from "./discussion-behaviours.ts"

/**
 * The one answer a discussion row gives to "will this move without me?", strongest first:
 * red, it stopped and needs you; orange, it is doing something now; magenta, it progresses without you
 * (delegated work, an ongoing orchestration); teal, idle with its session alive; grey, its session sleeps.
 */
export type DiscussionColour = "red" | "orange" | "magenta" | "teal" | "grey"

export interface DiscussionState {
  colour: DiscussionColour
  /** Only while something runs this instant: the square animates. */
  moving: boolean
  /** The accessible name and tooltip; never shown as text on the row. */
  label: string
  /** The in-discussion chip's short word. */
  word: string
}

export interface DiscussionStateInput {
  discussion: DiscussionInfo
  /** Live delegation activity of this discussion. */
  delegations?: DiscussionDelegationActivity
  /** Background tasks (subagents, shells) the session reports. */
  backgroundTasks?: readonly BackgroundTaskInfo[]
  /** A question or an approval waits on the person. */
  awaitingAnswer?: boolean
  /** The owner's summary view; read only through currentDiscussionSummary's gating. */
  summaryView?: DiscussionSummaryView
  /** Its Agent has an open Heartbeat: only then can an Orchestrated discussion be kept moving. */
  agentHasHeartbeat?: boolean
}

/** The colours themselves, theme tokens where the theme has one. The theme has no orange: Tailwind's orange-400. */
export const STATE_COLOURS: Record<DiscussionColour, string> = {
  red: "var(--color-accent-red)",
  orange: "var(--color-orange-400, #ff8904)",
  magenta: "var(--color-domain-presence)",
  teal: "var(--color-accent-teal)",
  grey: "var(--color-text-disabled)",
}

const RANK: Record<DiscussionColour, number> = { red: 4, orange: 3, magenta: 2, teal: 1, grey: 0 }

export const STOPPED_BEFORE_FINISHED = "stopped before it finished: tell it to continue, or close it"

function runningTasks(tasks: readonly BackgroundTaskInfo[] | undefined) {
  return tasks?.filter(task => !task.status || task.status === "running") ?? []
}

/** "Approve the Sandbox launch" reads "approve the Sandbox launch" after "Needs you: "; an acronym keeps its case. */
function lowerFirst(text: string) {
  return /^[A-Z][a-z]/.test(text) ? text[0].toLowerCase() + text.slice(1) : text
}

function needsYou(detail: string): DiscussionState {
  return { colour: "red", moving: false, label: `Needs you: ${detail}`, word: "Needs you" }
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`
}

export function discussionState({ discussion, delegations, backgroundTasks, awaitingAnswer, summaryView, agentHasHeartbeat = false }: DiscussionStateInput): DiscussionState {
  if (discussion.status === "archived" || discussion.status === "archiving")
    return { colour: "grey", moving: false, label: "Closed", word: "Closed" }

  const summary: DiscussionSummary | null = currentDiscussionSummary(discussion, summaryView)
  const working = discussion.status === "thinking"
  const tasks = runningTasks(backgroundTasks).length
  const delegated = delegations?.ongoingCount ?? 0
  const orchestrated = behaviourMarks(discussion, agentHasHeartbeat).orchestration === "ongoing"
  // No client signal says a non-open discussion has queued input, so queued input is not an input here.
  const driven = working || tasks > 0 || delegated > 0 || orchestrated

  // red: it waits on the person, or it stopped before finishing and only the person can restart it.
  if (awaitingAnswer) return needsYou("waiting for your answer")
  if (summary?.text.status === "needs_you")
    return needsYou(summary.text.userAction ? lowerFirst(summary.text.userAction) : lowerFirst(summary.text.label))
  if ((summary?.text.status === "in_progress" || summary?.text.status === "waiting") && !driven)
    return needsYou(STOPPED_BEFORE_FINISHED)

  // orange: the session itself, or its own background work.
  if (working) return { colour: "orange", moving: true, label: "Working", word: "Working" }
  if (tasks > 0) return { colour: "orange", moving: true, label: `Working · ${plural(tasks, "background task", "background tasks")} running`, word: "Working" }

  // magenta: progressing without the person, resting.
  if (delegated > 0) return { colour: "magenta", moving: false, label: "Delegated work running", word: "In progress" }
  if (orchestrated) return { colour: "magenta", moving: false, label: "Orchestrated · in progress", word: "In progress" }

  const done = summary?.text.status === "complete"
  if (discussion.status === "idle") return { colour: "teal", moving: false, label: done ? "Done · idle" : "Idle", word: done ? "Done" : "Idle" }
  return { colour: "grey", moving: false, label: done ? "Done · sleeping" : "Sleeping", word: done ? "Done" : "Sleeping" }
}

/** The strongest of several states, for a collapsed group; null when there are none. */
export function strongestState(states: readonly DiscussionState[]): DiscussionState | null {
  let best: DiscussionState | null = null
  for (const state of states) if (!best || RANK[state.colour] > RANK[best.colour]) best = state
  return best
}

/** What every list knows about its discussions, keyed by discussion id. */
export interface DiscussionStateSources {
  delegationActivity?: Readonly<Record<string, DiscussionDelegationActivity | undefined>>
  backgroundTasks?: Readonly<Record<string, readonly BackgroundTaskInfo[] | undefined>>
  awaitingAnswer?: Readonly<Record<string, boolean | undefined>>
  summaryViews?: Readonly<Record<string, DiscussionSummaryView | undefined>>
  heartbeatAgents?: ReadonlySet<string | null>
}

/** One discussion's state from a list's sources: the sidebar, its collapsed groups and the LIVE report all use it. */
export function discussionStateResolver(sources: DiscussionStateSources): (discussion: DiscussionInfo) => DiscussionState {
  return discussion => discussionState({
    discussion,
    delegations: sources.delegationActivity?.[discussion.id],
    backgroundTasks: sources.backgroundTasks?.[discussion.id],
    awaitingAnswer: sources.awaitingAnswer?.[discussion.id],
    summaryView: sources.summaryViews?.[discussion.id],
    agentHasHeartbeat: sources.heartbeatAgents?.has(discussion.agentId) ?? false,
  })
}
