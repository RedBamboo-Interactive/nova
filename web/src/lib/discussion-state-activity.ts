import type { ReactNode } from "react"
import type { ActivityStatusGroup, ActivityStatusItem } from "@redbamboo/chat"
import type { DiscussionInfo } from "./types.ts"
import type { DiscussionSummary } from "./discussion-summaries.ts"
import { STATE_COLOURS, STATE_PRESENTATION, type DiscussionState } from "./discussion-state.ts"

/** The state item's key in the activity row: the row's text opens it. */
export const DISCUSSION_STATE_ITEM = "discussion-state"

export interface DiscussionStateActivityInput {
  discussion: DiscussionInfo | null | undefined
  state: DiscussionState | null | undefined
  /** The current summary, as currentDiscussionSummary gates it (null while the turn streams). */
  summary?: DiscussionSummary | null
  /** The session's own turn is running: the row already says "Thinking…". */
  sessionWorking?: boolean
  /** The Status dialog's body; the row draws it in its own dialog, under the state's colour, icon and heading. */
  renderDetails: (close: () => void) => ReactNode
}

/**
 * The open discussion's activity row says the discussion's state when it has something to say, in the row's one
 * design language: [its square][its icon][its words], from STATE_PRESENTATION and nothing else. That state is then
 * the whole row: one square (it leads in the spinner's place), and a pending question or the delegations it stands
 * for are in its details rather than beside it. Working is the session's own "Thinking…" row; idle, sleeping and
 * closed show no row. In those cases the host's own work (a pending question, delegations) passes through untouched.
 */
export function withDiscussionStateActivity(host: ActivityStatusGroup | null, input: DiscussionStateActivityInput): ActivityStatusGroup | null {
  const { discussion, state, summary, sessionWorking = false, renderDetails } = input
  if (!discussion || !state || sessionWorking) return host
  const { heading, row } = STATE_PRESENTATION[state.kind]
  if (!row) return host
  const icon = state.icon ?? undefined
  const item: ActivityStatusItem = {
    key: DISCUSSION_STATE_ITEM,
    title: heading,
    label: state.label,
    color: STATE_COLOURS[state.colour],
    shape: "square",
    running: state.moving,
    ...(icon ? { icon } : {}),
    renderDetails,
  }
  // The tooltip's second line says what comes next, where the words don't already say what to do.
  const next = state.kind === "needs_you" ? null : summary?.text.nextStep?.trim() || null
  return {
    label: state.words,
    ...(icon ? { icon } : {}),
    title: next ? `${state.words}\n${next}` : state.words,
    openKey: DISCUSSION_STATE_ITEM,
    items: [item],
  }
}
