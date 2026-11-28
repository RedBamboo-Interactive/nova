import type { DiscussionInfo } from "./types"

export const SUMMARY_SETTINGS_CHANGED = "nova:summary-settings-changed"

export type SummaryStatus = "waiting" | "needs_you" | "in_progress" | "complete" | "unclear"

/**
 * Who the work waits on: the reader ("you"), another Nova discussion ("discussion:<id>"),
 * someone outside Nova ("external"), or nobody known (null). Older records omit it.
 */
export type SummaryWaitingOn = "you" | "external" | `discussion:${string}` | null

export interface DiscussionSummary {
  version: string
  text: {
    status: SummaryStatus
    label: string
    overview: string
    nextStep: string | null
    userAction: string | null
    waitingOn?: SummaryWaitingOn
  }
  source: "fast" | "agent" | "person"
  updatedAt: string
  sessionId: string
  basisActivity: string
  evidenceMessageUids?: string[] | null
}

/**
 * Present when the server resolved this discussion's wait through another discussion of the same
 * owner whose own summary needs the reader: the summary then reads needs_you with that action.
 */
export interface DiscussionSummaryVia {
  discussionId: string
  title: string | null
  label: string
  userAction: string
  updatedAt: string
}

export interface DiscussionSummaryView {
  discussionId: string
  enabled: boolean
  override: boolean | null
  version: string
  stale: boolean
  summary: DiscussionSummary | null
  via?: DiscussionSummaryVia | null
}

/** Each summary status in words, as the summary modal names what the summary said. */
export const summaryStatusLabels: Record<SummaryStatus, string> = {
  needs_you: "Needs you",
  complete: "Complete",
  waiting: "Waiting",
  in_progress: "In progress",
  unclear: "Unclear",
}

export function currentDiscussionSummary(discussion: DiscussionInfo | null | undefined, view: DiscussionSummaryView | undefined) {
  const summary = view?.summary
  if (!discussion || discussion.confidential || (discussion.status !== "idle" && discussion.status !== "stopped") || !view?.enabled || view.stale || !summary
    || summary.sessionId !== discussion.sessionId
    || Date.parse(discussion.lastActivity) > Math.max(Date.parse(summary.basisActivity), Date.parse(summary.updatedAt))) return null
  return summary
}

/** The discussion a summary waits on, when it names one. */
export function waitingDiscussionId(summary: DiscussionSummary): string | null {
  const value = summary.text.waitingOn
  return typeof value === "string" && value.startsWith("discussion:") && value.length > "discussion:".length
    ? value.slice("discussion:".length) : null
}

export interface SummaryDetails {
  status: SummaryStatus
  statusLabel: string
  overview: string
  nextStep: string | null
  /** Only when the reader has something to do. */
  userAction: string | null
  /** Where that action lives when it belongs to another discussion. */
  actionIn: { discussionId: string; title: string } | null
  /** Who else the work waits on when it is not the reader. */
  waitingOnLabel: string | null
  updatedAt: string
}

/** What the status modal shows, in order. Nothing empty is shown. */
export function summaryDetails(summary: DiscussionSummary, view?: DiscussionSummaryView | null,
  titleOf?: (discussionId: string) => string | null | undefined): SummaryDetails {
  const { text } = summary
  const via = view?.via && text.status === "needs_you" ? view.via : null
  const waitingOn = waitingDiscussionId(summary)
  const title = (id: string, fallback?: string | null) => titleOf?.(id) || fallback || "another discussion"
  return {
    status: text.status,
    statusLabel: summaryStatusLabels[text.status],
    overview: text.overview,
    nextStep: text.nextStep,
    userAction: text.status === "needs_you" ? text.userAction : null,
    actionIn: via ? { discussionId: via.discussionId, title: title(via.discussionId, via.title) } : null,
    waitingOnLabel: text.status !== "waiting" ? null
      : waitingOn ? title(waitingOn)
      : text.waitingOn === "external" ? "Someone outside Nova" : null,
    updatedAt: summary.updatedAt,
  }
}
