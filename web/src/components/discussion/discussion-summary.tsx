import type { ReactNode } from "react"
import type { DiscussionInfo, OrchestrationState } from "../../lib/types"
import {
  summaryDetails,
  type DiscussionSummary, type DiscussionSummaryView,
} from "../../lib/discussion-summaries"
import type { DiscussionState } from "../../lib/discussion-state"
import { orchestrationStatusText } from "../../lib/discussion-behaviours"

/** Red without a summarised action (stopped before it finished, or a pending answer): its words say what to do. */
function stateAction(state: DiscussionState) {
  return state.kind === "needs_you" ? state.words : null
}

function formatUpdated(iso: string) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ""
  const sameDay = at.toDateString() === new Date().toDateString()
  return sameDay
    ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : at.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
}

function formatCheck(iso: string) {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? null : at.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

/** What the reader has to do, and in which discussion when it is another one this one waits on. */
function ActionSection({ action, actionIn, onOpenDiscussion }: {
  action: string
  actionIn?: { discussionId: string; title: string } | null
  onOpenDiscussion?: (discussionId: string) => void
}) {
  return (
    <section aria-labelledby="summary-action" data-slot="discussion-summary-action"
      className="rounded-lg border border-accent-red-a30 bg-accent-red-a10 px-3 py-2.5">
      <h3 id="summary-action" className="mb-1 text-xs font-semibold text-accent-red">What you need to do</h3>
      <p className="font-medium text-contrast">{action}</p>
      {actionIn && (
        <p className="mt-1.5 text-xs text-text-muted">
          In{" "}
          {onOpenDiscussion ? (
            <button type="button" data-slot="discussion-summary-open-via"
              onClick={() => onOpenDiscussion(actionIn.discussionId)}
              className="font-medium text-contrast underline underline-offset-2 hover:text-accent-red focus-visible:outline-2 focus-visible:outline-primary rounded-sm">
              {actionIn.title}
            </button>
          ) : <span className="font-medium text-contrast">{actionIn.title}</span>}
          , which this discussion is waiting on.
        </p>
      )}
    </section>
  )
}

/** The summary: what is going on, what comes next, and what the reader has to do, if anything. */
export function DiscussionSummaryDetails({ summary, state, view, titleOf, onOpenDiscussion }: {
  summary: DiscussionSummary
  /** The discussion's state, as its row and its activity row show it. */
  state: DiscussionState
  view?: DiscussionSummaryView | null
  titleOf?: (discussionId: string) => string | null | undefined
  onOpenDiscussion?: (discussionId: string) => void
}) {
  const details = summaryDetails(summary, view, titleOf)
  const action = details.userAction ?? stateAction(state)
  return (
    <div data-slot="discussion-summary-details" className="flex flex-col gap-4 text-sm">
      {action && <ActionSection action={action} actionIn={details.actionIn} onOpenDiscussion={onOpenDiscussion} />}
      <section aria-labelledby="summary-overview">
        <h3 id="summary-overview" className="mb-1 text-xs font-medium text-text-muted">Overview</h3>
        <p className="text-contrast">{details.overview}</p>
      </section>
      {details.waitingOnLabel && (
        <section aria-labelledby="summary-waiting-on">
          <h3 id="summary-waiting-on" className="mb-1 text-xs font-medium text-text-muted">Waiting on</h3>
          <p className="text-contrast">{details.waitingOnLabel}</p>
        </section>
      )}
      <section aria-labelledby="summary-next">
        <h3 id="summary-next" className="mb-1 text-xs font-medium text-text-muted">What’s next</h3>
        <p className="text-contrast">{details.nextStep ?? "Not confirmed yet."}</p>
      </section>
      <p className="text-xs text-text-muted">
        Summary: {details.statusLabel} · Updated <time dateTime={details.updatedAt}>{formatUpdated(details.updatedAt)}</time>
      </p>
    </div>
  )
}

/**
 * The activity row's Status details, opened from its state square or its text, under the row's colour, icon and
 * heading: the state's words, the orchestration when there is one (its state and the next Heartbeat check), the
 * delegations the state stands for, then the summary: what you need to do, where, the overview, what's next and when
 * it was updated.
 */
export function DiscussionStateDetails({ discussion, state, orchestration, summary, view, titleOf, onOpenDiscussion, children }: {
  discussion: DiscussionInfo
  state: DiscussionState
  /** Ongoing or settled when the discussion is effectively Orchestrated. */
  orchestration?: OrchestrationState | null
  summary?: DiscussionSummary | null
  view?: DiscussionSummaryView | null
  titleOf?: (discussionId: string) => string | null | undefined
  onOpenDiscussion?: (discussionId: string) => void
  /** What the state stands for beside the summary, e.g. the delegations its one square replaces in the row. */
  children?: ReactNode
}) {
  const dueAt = orchestration === "ongoing" ? discussion.orchestration?.dueAt ?? null : null
  const check = dueAt ? formatCheck(dueAt) : null
  const action = summary ? null : stateAction(state)
  return (
    <div data-slot="discussion-state-details" data-state-colour={state.colour} className="flex flex-col gap-4 text-sm">
      {/* The dialog's header wears the state's square, icon and heading; the words come first below it. */}
      <p data-slot="discussion-state-text" className="font-medium text-contrast">{state.words}</p>
      {orchestration && (
        <section aria-labelledby="state-orchestration" data-slot="discussion-state-orchestration">
          <h3 id="state-orchestration" className="mb-1 text-xs font-medium text-text-muted">Heartbeat</h3>
          <p className="text-contrast">{orchestrationStatusText(discussion)}</p>
          {check && dueAt && (
            <p className="mt-1 text-xs text-text-muted">Next Heartbeat check <time dateTime={dueAt}>{check}</time></p>
          )}
        </section>
      )}
      {children}
      {summary ? (
        <DiscussionSummaryDetails summary={summary} state={state} view={view} titleOf={titleOf} onOpenDiscussion={onOpenDiscussion} />
      ) : (
        <>
          {action && <ActionSection action={action} />}
          <p className="text-xs text-text-muted">
            {discussion.confidential ? "Confidential discussions are not summarised." : "No summary yet."}
          </p>
        </>
      )}
    </div>
  )
}
