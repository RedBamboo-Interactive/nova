import type { BackgroundTaskInfo } from "@redbamboo/chat"
import type { DiscussionDelegationActivity, DiscussionInfo } from "./types.ts"
import type { DiscussionSummary, DiscussionSummaryView } from "./discussion-summaries.ts"
import { currentDiscussionSummary, summaryAction, waitingDiscussionId } from "./discussion-summaries.ts"
import { BEHAVIOUR_ICONS, behaviourMarks } from "./discussion-behaviours.ts"
import { BUILTIN_EVENTS } from "./event-type-resolution.ts"
import { delegationActivityLabel } from "./delegation-activity.ts"

/**
 * The one answer a discussion row gives to "whose turn is it?", strongest first:
 * teal, yours (it needs you, or a prepared step waits for you to launch it); gold, it is doing something now;
 * magenta, it moves elsewhere (delegated work, an orchestration, another discussion it waits on); muted, done
 * (a check, not a square); grey, resting. Gold and magenta animate, as neither is idling.
 */
export type DiscussionColour = "teal" | "gold" | "magenta" | "muted" | "grey"

/** What a discussion's state is, before how it looks. */
export type DiscussionStateKind = "needs_you" | "working" | "orchestrated" | "delegated" | "waiting_on" | "done" | "idle" | "sleeping" | "closed"

export interface StatePresentation {
  /** What the state is called: the tooltip's lead and the Status dialog's title. */
  heading: string
  /** The Phosphor glyph beside its words in the activity row and the dialog header; null where it has no row. */
  icon: string | null
  /**
   * Whether the open discussion's activity row shows it. Working is the session's own row ("Thinking…"); idle,
   * sleeping and closed have nothing to say, so no row: the list square still shows grey at a glance.
   */
  row: boolean
}

/**
 * The one presentation table: the list square's tooltip, the activity row and its Status dialog all read it, with the
 * colour from STATE_COLOURS, so each state looks the same everywhere: [its colour][its icon][its words].
 */
export const STATE_PRESENTATION: Record<DiscussionStateKind, StatePresentation> = {
  needs_you: { heading: "Needs you", icon: "ph-bold ph-hand-palm", row: true },
  working: { heading: "Working", icon: null, row: false },
  orchestrated: { heading: "Orchestrated", icon: BEHAVIOUR_ICONS.orchestrated, row: true },
  delegated: { heading: "Delegated work", icon: BUILTIN_EVENTS.delegation!.icon ?? null, row: true },
  waiting_on: { heading: "Waiting", icon: "ph-bold ph-hourglass-medium", row: true },
  done: { heading: "Done", icon: "ph-bold ph-check", row: true },
  idle: { heading: "Idle", icon: null, row: false },
  sleeping: { heading: "Sleeping", icon: null, row: false },
  closed: { heading: "Closed", icon: null, row: false },
}

/**
 * The one button a your-turn or Done row carries; its label names the concrete next step, never a bare "Continue".
 * answer: scroll to and focus this discussion's pending question or approval. open_discussion: go to the discussion
 * that holds what the reader must do. send / wrap_up: the summary writer's prepared step (see SummaryAction).
 */
export type StateAction =
  | { kind: "answer"; label: string }
  | { kind: "open_discussion"; label: string; discussionId: string }
  | { kind: "send"; label: string; message: string }
  | { kind: "wrap_up"; label: string; message: string }

export interface DiscussionState {
  kind: DiscussionStateKind
  colour: DiscussionColour
  /**
   * The square animates while the discussion is not idling: gold (it works) and magenta (it progresses without you,
   * even while its session rests between steps). Teal, muted and grey stay still.
   */
  moving: boolean
  /** Done is a check glyph, every other state a square. */
  mark: "square" | "check"
  /** The row's one button; null when there is nothing to launch (the words alone then say what is going on). */
  action: StateAction | null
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
  teal: "var(--color-accent-teal)",
  gold: "var(--color-accent-gold)",
  magenta: DELEGATION_MAGENTA,
  muted: "var(--color-text-muted)",
  grey: "var(--color-text-disabled)",
}

const RANK: Record<DiscussionColour, number> = { teal: 4, gold: 3, magenta: 2, muted: 1, grey: 0 }

function runningTasks(tasks: readonly BackgroundTaskInfo[] | undefined) {
  return tasks?.filter(task => !task.status || task.status === "running") ?? []
}

function capitalise(text: string) {
  return text ? text[0].toUpperCase() + text.slice(1) : text
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`
}

function state(kind: DiscussionStateKind, colour: DiscussionColour, words: string, action: StateAction | null = null): DiscussionState {
  const { heading, icon } = STATE_PRESENTATION[kind]
  return {
    kind, colour, moving: colour === "gold" || colour === "magenta", mark: kind === "done" ? "check" : "square", action, icon, words,
    label: words === heading || words.startsWith(`${heading} · `) ? words : `${heading}: ${words}`,
  }
}

/** What the reader must do, in the reader's words; where it lives is the button's business (via opens it). */
function actionLine(summary: DiscussionSummary) {
  return capitalise((summary.text.userAction ?? summary.text.label).trim())
}

/** A stalled or externally blocked summary's words: what it is, then its label and, when known, the next step. */
function pausedWords(summary: DiscussionSummary) {
  const head = summary.text.status === "waiting" ? "Waiting" : "Paused"
  const label = summary.text.label.trim()
  return label ? `${head} · ${label}` : head
}

/** The prepared step as the row's button, when the summary carries a well-formed one. */
function preparedAction(summary: DiscussionSummary): StateAction | null {
  const action = summaryAction(summary)
  return action && { kind: action.kind, label: action.label, message: action.message }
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

  // teal: it is the person's turn.
  if (awaitingAnswer) {
    const permission = awaitingAnswer === "permission"
    return state("needs_you", "teal", permission ? "Approve or deny the request" : awaitingAnswer === "question" ? "Answer the question" : "Waiting for your response",
      { kind: "answer", label: permission ? "Go to the request" : "Go to the question" })
  }
  if (summary?.text.status === "needs_you") {
    const via = summaryView?.via
    return state("needs_you", "teal", actionLine(summary), via
      ? { kind: "open_discussion", discussionId: via.discussionId, label: `Open ${via.title?.trim() || "the other discussion"}` }
      : null)
  }

  // gold: the session itself, or its own background work.
  if (working) return state("working", "gold", "Working")
  if (tasks > 0) return state("working", "gold", `Working · ${plural(tasks, "background task", "background tasks")} running`)

  // magenta: progressing without the person; it moves, as it is not idling, even while its session rests.
  if (delegated > 0 && delegations) return state("delegated", "magenta", delegationActivityLabel(delegations))
  if (orchestrated) return state("orchestrated", "magenta", decisionLine(summary, titleOf))

  if (!driven && summary) {
    const waitedOn = waitingDiscussionId(summary)
    // Still waiting on another discussion after the server found nothing for the reader there: it moves elsewhere.
    if (summary.text.status === "waiting" && waitedOn)
      return state("waiting_on", "magenta", `Waiting on ${titleOf?.(waitedOn)?.trim() || "another discussion"}`)
    // Stalled mid-task, or waiting on something outside Nova: the reader's turn, with the prepared step if there is one.
    if (summary.text.status === "in_progress" || summary.text.status === "waiting")
      return state("needs_you", "teal", pausedWords(summary), preparedAction(summary))
  }

  if (summary?.text.status === "complete") {
    const achieved = summary.text.label.trim()
    return state("done", "muted", achieved ? `Done · ${achieved}` : "Done", preparedAction(summary))
  }
  return discussion.status === "idle" ? state("idle", "grey", "Idle") : state("sleeping", "grey", "Sleeping")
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
