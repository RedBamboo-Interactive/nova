import type { BackgroundTaskInfo } from "@redbamboo/chat"
import type { DiscussionDelegationActivity, DiscussionInfo } from "./types.ts"
import type { DiscussionSummary, DiscussionSummaryView } from "./discussion-summaries.ts"
import { currentDiscussionSummary, waitingDiscussionId } from "./discussion-summaries.ts"
import { BEHAVIOUR_ICONS, behaviourMarks } from "./discussion-behaviours.ts"
import { BUILTIN_EVENTS } from "./event-type-resolution.ts"
import { delegationActivityLabel } from "./delegation-activity.ts"

/**
 * The one answer a discussion row gives to "will this move without me?", strongest first:
 * red, it stopped and needs you; gold, it is doing something now; magenta, it progresses without you
 * (delegated work, an ongoing orchestration); teal, idle with its session alive; grey, its session sleeps.
 * Gold and magenta animate, as neither is idling; red, teal and grey stay still.
 */
export type DiscussionColour = "red" | "gold" | "magenta" | "teal" | "grey"

/** What a discussion's state is, before how it looks. */
export type DiscussionStateKind = "needs_you" | "working" | "orchestrated" | "delegated" | "done" | "idle" | "sleeping" | "closed"

export interface StatePresentation {
  /** What the state is called: the tooltip's lead and the Status dialog's title. */
  heading: string
  /** The Phosphor glyph beside its words in the activity row and the dialog header; null where it has no row. */
  icon: string | null
  /**
   * Whether the open discussion's activity row shows it. Working is the session's own row ("Thinking…"); idle,
   * sleeping and closed have nothing to say, so no row: the list square still shows teal or grey at a glance.
   */
  row: boolean
}

/**
 * The one presentation table: the list square's tooltip, the activity row and its Status dialog all read it, with the
 * colour from STATE_COLOURS, so each state looks the same everywhere: [its colour][its icon][its words].
 * Icons are glyphs the product already uses: the hand and the check were the list's summary glyphs (36cf1e2), the
 * heartbeat is Orchestrated in Info, and the code glyph is the delegation item's own.
 */
export const STATE_PRESENTATION: Record<DiscussionStateKind, StatePresentation> = {
  needs_you: { heading: "Needs you", icon: "ph-bold ph-hand-palm", row: true },
  working: { heading: "Working", icon: null, row: false },
  orchestrated: { heading: "Orchestrated", icon: BEHAVIOUR_ICONS.orchestrated, row: true },
  delegated: { heading: "Delegated work", icon: BUILTIN_EVENTS.delegation!.icon ?? null, row: true },
  done: { heading: "Done", icon: "ph-bold ph-check-circle", row: true },
  idle: { heading: "Idle", icon: null, row: false },
  sleeping: { heading: "Sleeping", icon: null, row: false },
  closed: { heading: "Closed", icon: null, row: false },
}

export interface DiscussionState {
  kind: DiscussionStateKind
  colour: DiscussionColour
  /**
   * The square animates while the discussion is not idling: gold (it works) and magenta (it progresses without you,
   * even while its session rests between steps). Red, teal and grey stay still.
   */
  moving: boolean
  /** Its icon, from STATE_PRESENTATION. */
  icon: string | null
  /** Its words: the activity row's text and the Status dialog's first line, e.g. "Done · Shipped the fix". */
  words: string
  /** The list square's accessible name and tooltip: its heading, then its words. */
  label: string
}

/** A question or an approval waits on the person; true when which is not known. */
export type AwaitingAnswer = boolean | "question" | "permission"

/** A waited-on discussion's title; null when it isn't known. */
export type DiscussionTitleLookup = (discussionId: string) => string | null | undefined

export interface DiscussionStateInput {
  discussion: DiscussionInfo
  /** Live delegation activity of this discussion. */
  delegations?: DiscussionDelegationActivity
  /** Background tasks (subagents, shells) the session reports. */
  backgroundTasks?: readonly BackgroundTaskInfo[]
  awaitingAnswer?: AwaitingAnswer
  /** The owner's summary view; read only through currentDiscussionSummary's gating. */
  summaryView?: DiscussionSummaryView
  /** Its Agent has an open Heartbeat: only then can an Orchestrated discussion be kept moving. */
  agentHasHeartbeat?: boolean
  /** Names the discussion an orchestration waits on. */
  titleOf?: DiscussionTitleLookup
}

// Older hosts have no accent-magenta token: fall back to the established delegation event colour.
const DELEGATION_MAGENTA = `var(--color-accent-magenta, ${BUILTIN_EVENTS.delegation!.color})`

/**
 * The colours themselves: the design system's established activity colours, the same the square always used.
 * Gold is the theme's working colour; magenta is the chat activity row's delegation colour.
 */
export const STATE_COLOURS: Record<DiscussionColour, string> = {
  red: "var(--color-accent-red)",
  gold: "var(--color-accent-gold)",
  magenta: DELEGATION_MAGENTA,
  teal: "var(--color-accent-teal)",
  grey: "var(--color-text-disabled)",
}

const RANK: Record<DiscussionColour, number> = { red: 4, gold: 3, magenta: 2, teal: 1, grey: 0 }

export const STOPPED_BEFORE_FINISHED = "Stopped before it finished: tell it to continue, or close it"

function runningTasks(tasks: readonly BackgroundTaskInfo[] | undefined) {
  return tasks?.filter(task => !task.status || task.status === "running") ?? []
}

function capitalise(text: string) {
  return text ? text[0].toUpperCase() + text.slice(1) : text
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`
}

function state(kind: DiscussionStateKind, colour: DiscussionColour, words: string): DiscussionState {
  const { heading, icon } = STATE_PRESENTATION[kind]
  return {
    kind, colour, moving: colour === "gold" || colour === "magenta", icon, words,
    label: words === heading || words.startsWith(`${heading} · `) ? words : `${heading}: ${words}`,
  }
}

/**
 * The actionable line: the action, then where. The Heartbeat's decisions already say where; a Fast summary's action
 * is in this discussion, unless the server resolved it through the discussion this one waits on.
 */
function actionLine(summary: DiscussionSummary, view: DiscussionSummaryView | undefined) {
  const action = capitalise((summary.text.userAction ?? summary.text.label).trim())
  if (view?.via) return `${action}, in ${view.via.title?.trim() || "another discussion"}`
  return summary.source === "agent" ? action : `${action}, in this discussion`
}

/** An orchestration's decision line alone: what it waits on, or the step it took. */
function decisionLine(summary: DiscussionSummary | null, titleOf?: DiscussionTitleLookup) {
  if (summary?.text.status === "waiting") {
    const waitedOn = waitingDiscussionId(summary)
    return `Waiting on ${waitedOn ? titleOf?.(waitedOn)?.trim() || "another discussion" : "delegated work"}`
  }
  return summary?.text.label.trim() || "The Heartbeat keeps it moving"
}

export function discussionState({ discussion, delegations, backgroundTasks, awaitingAnswer, summaryView, agentHasHeartbeat = false, titleOf }: DiscussionStateInput): DiscussionState {
  if (discussion.status === "archived" || discussion.status === "archiving") return state("closed", "grey", "Closed")

  const summary: DiscussionSummary | null = currentDiscussionSummary(discussion, summaryView)
  const working = discussion.status === "thinking"
  const tasks = runningTasks(backgroundTasks).length
  const delegated = delegations?.ongoingCount ?? 0
  const orchestrated = behaviourMarks(discussion, agentHasHeartbeat).orchestration === "ongoing"
  // No client signal says a non-open discussion has queued input, so queued input is not an input here.
  const driven = working || tasks > 0 || delegated > 0 || orchestrated

  // red: it waits on the person, or it stopped before finishing and only the person can restart it.
  if (awaitingAnswer) return state("needs_you", "red", awaitingAnswer === "permission"
    ? "Approve or deny the request, in this discussion"
    : awaitingAnswer === "question" ? "Answer the question, in this discussion" : "Waiting for your response")
  if (summary?.text.status === "needs_you") return state("needs_you", "red", actionLine(summary, summaryView))
  if ((summary?.text.status === "in_progress" || summary?.text.status === "waiting") && !driven)
    return state("needs_you", "red", STOPPED_BEFORE_FINISHED)

  // gold: the session itself, or its own background work.
  if (working) return state("working", "gold", "Working")
  if (tasks > 0) return state("working", "gold", `Working · ${plural(tasks, "background task", "background tasks")} running`)

  // magenta: progressing without the person; it moves, as it is not idling, even while its session rests.
  if (delegated > 0 && delegations) return state("delegated", "magenta", delegationActivityLabel(delegations))
  if (orchestrated) return state("orchestrated", "magenta", decisionLine(summary, titleOf))

  if (summary?.text.status === "complete") {
    const achieved = summary.text.label.trim()
    return state("done", discussion.status === "idle" ? "teal" : "grey", achieved ? `Done · ${achieved}` : "Done")
  }
  return discussion.status === "idle" ? state("idle", "teal", "Idle") : state("sleeping", "grey", "Sleeping")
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
  awaitingAnswer?: Readonly<Record<string, AwaitingAnswer | undefined>>
  summaryViews?: Readonly<Record<string, DiscussionSummaryView | undefined>>
  heartbeatAgents?: ReadonlySet<string | null>
  titleOf?: DiscussionTitleLookup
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
    titleOf: sources.titleOf,
  })
}
