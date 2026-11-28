import type { ReactNode } from "react"
import type { ActivityStatusGroup, ActivityStatusItem } from "@redbamboo/chat"
import type { DiscussionInfo, OrchestrationState } from "./types.ts"
import type { DiscussionSummary } from "./discussion-summaries.ts"
import { waitingDiscussionId } from "./discussion-summaries.ts"
import { behaviourMarks } from "./discussion-behaviours.ts"
import { ORCHESTRATED_IN_PROGRESS, STATE_COLOURS, type DiscussionState } from "./discussion-state.ts"

/** The state item's key in the activity row: the row's text opens it while the text is the state's. */
export const DISCUSSION_STATE_ITEM = "discussion-state"

/** The waited-on discussion's title for the row's words; null when it isn't known here. */
export type DiscussionTitleLookup = (discussionId: string) => string | null | undefined

/** The discussion's state in the open discussion's activity row, in words. */
export interface DiscussionStateWords {
  /** The square's accessible name and tooltip: the state's label, with the orchestration folded in. */
  label: string
  /** The row's text when no higher-priority work has words: the state's word, then the summary or decision line. */
  text: string
  /** What is awaited or comes next, for the tooltip's second line. */
  detail: string | null
  /** Ongoing or settled when the discussion is effectively Orchestrated. */
  orchestration: OrchestrationState | null
}

/** "Orchestrated", "Orchestrated · waiting on Launch plan", or "Orchestrated · paused until you write". */
function orchestrationWords(orchestration: OrchestrationState, summary: DiscussionSummary | null | undefined, titleOf?: DiscussionTitleLookup) {
  if (orchestration === "settled") return "Orchestrated · paused until you write"
  if (summary?.text.status !== "waiting") return "Orchestrated"
  const waitedOn = waitingDiscussionId(summary)
  return `Orchestrated · waiting on ${waitedOn ? titleOf?.(waitedOn)?.trim() || "another discussion" : "delegated work"}`
}

export function discussionStateWords(
  state: DiscussionState,
  discussion: DiscussionInfo,
  agentHasHeartbeat: boolean,
  summary?: DiscussionSummary | null,
  titleOf?: DiscussionTitleLookup,
): DiscussionStateWords {
  const orchestration = behaviourMarks(discussion, agentHasHeartbeat).orchestration
  const orchestrated = orchestration ? orchestrationWords(orchestration, summary, titleOf) : null
  const red = state.colour === "red"
  // Red already says what to do ("Needs you: approve the Sandbox launch"); a named wait already says what it waits on.
  const namesWait = orchestration === "ongoing" && summary?.text.status === "waiting"
  const line = red || namesWait ? null : summary?.text.label.trim() || null
  const detail = red ? null : summary?.text.nextStep?.trim() || null
  // An orchestration's own state label ("Orchestrated · in progress") gives way to the word it folds into.
  const labelHead = state.label === ORCHESTRATED_IN_PROGRESS ? state.word : state.label
  return {
    label: orchestrated ? `${labelHead} · ${orchestrated}` : state.label,
    text: [red ? state.label : state.word, orchestrated, line].filter(Boolean).join(" · "),
    detail,
    orchestration,
  }
}

export interface DiscussionStateActivityInput {
  discussion: DiscussionInfo | null | undefined
  state: DiscussionState | null | undefined
  agentHasHeartbeat: boolean
  /** The current summary, as currentDiscussionSummary gates it (null while the turn streams). */
  summary?: DiscussionSummary | null
  titleOf?: DiscussionTitleLookup
  /** The session's own turn is running: the row already says "Thinking…". */
  sessionWorking?: boolean
  /** The details dialog's body; the row draws it in its own dialog, titled "Status". */
  renderDetails: (close: () => void, words: DiscussionStateWords) => ReactNode
}

/**
 * The discussion's state is the first host entry in the open discussion's activity row: the list row's square, in
 * the same colour and motion, before the waiting entry and the delegations (separate work, which keep their own
 * shapes). As a square in the spinner's colour, the shared row lets it lead in the spinner's place, so the state is
 * drawn once. Its words are the row's text when no higher-priority host work has words, and that text opens the same
 * details as the square. While the session works and the state only says so (gold), the row's own "Thinking…" is the
 * state and the square is left out; an Orchestrated discussion keeps it, as it says more.
 */
export function withDiscussionStateActivity(host: ActivityStatusGroup | null, input: DiscussionStateActivityInput): ActivityStatusGroup | null {
  const { discussion, state, agentHasHeartbeat, summary, titleOf, sessionWorking = false, renderDetails } = input
  // Closed: the archived bar says so.
  if (!discussion || !state || discussion.status === "archived" || discussion.status === "archiving") return host
  const words = discussionStateWords(state, discussion, agentHasHeartbeat, summary, titleOf)
  if ((state.colour === "gold" || sessionWorking) && state.colour !== "red" && !words.orchestration) return host
  const item: ActivityStatusItem = {
    key: DISCUSSION_STATE_ITEM,
    title: "Status",
    label: words.label,
    color: STATE_COLOURS[state.colour],
    shape: "square",
    running: state.moving,
    renderDetails: close => renderDetails(close, words),
  }
  const title = words.detail ? `${words.text}\n${words.detail}` : words.text
  if (host?.label) {
    return { ...host, title: [host.title ?? host.label, title].join("\n"), items: [item, ...host.items] }
  }
  return {
    // No icon: the square carries the state, and leads the row in place of the spinner it would repeat.
    label: words.text,
    title,
    openKey: DISCUSSION_STATE_ITEM,
    items: [item, ...(host?.items ?? [])],
  }
}
