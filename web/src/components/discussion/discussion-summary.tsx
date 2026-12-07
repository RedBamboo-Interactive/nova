import type { ReactNode } from "react"
import type { DiscussionInfo, OrchestrationState } from "../../lib/types"
import {
  summaryDetails,
  type DiscussionSummary, type DiscussionSummaryView, type SummaryDetails,
} from "../../lib/discussion-summaries"
import type { DiscussionState } from "../../lib/discussion-state"
import { orchestrationStatusText } from "../../lib/discussion-behaviours"

function capitalise(text: string) {
  return text ? text[0].toUpperCase() + text.slice(1) : text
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

/**
 * What the reader has to do, and where, said once: the state's own words ("Approve the Sandbox launch, in this
 * discussion"), or, when the action lives in the discussion this one waits on, the action and a link to that one.
 */
function ActionSection({ state, details, onOpenDiscussion }: {
  state: DiscussionState
  details?: SummaryDetails | null
  onOpenDiscussion?: (discussionId: string) => void
}) {
  const actionIn = details?.userAction ? details.actionIn : null
  const where = actionIn && (onOpenDiscussion ? (
    <button type="button" data-slot="discussion-summary-open-via"
      onClick={() => onOpenDiscussion(actionIn.discussionId)}
      className="underline underline-offset-2 hover:text-accent-teal focus-visible:outline-2 focus-visible:outline-primary rounded-sm">
      {actionIn.title}
    </button>
  ) : actionIn.title)
  return (
    <section aria-labelledby="summary-action" data-slot="discussion-summary-action"
      className="rounded-lg border border-accent-teal-a30 bg-accent-teal-a10 px-3 py-2.5">
      <h3 id="summary-action" className="mb-1 text-xs font-semibold text-accent-teal">What you need to do</h3>
      <p className="font-medium text-contrast">
        {actionIn ? <>{capitalise(details!.userAction!.trim())}, in {where}</>
          : state.kind === "needs_you" ? state.words : capitalise(details!.userAction!.trim())}
      </p>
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
  return (
    <div data-slot="discussion-summary-details" className="flex flex-col gap-4 text-sm">
      {(state.kind === "needs_you" || details.userAction) && <ActionSection state={state} details={details} onOpenDiscussion={onOpenDiscussion} />}
      <section aria-labelledby="summary-overview">
        <h3 id="summary-overview" className="mb-1 text-xs font-medium text-text-muted">Overview</h3>
        <p className="text-contrast">{details.overview}</p>
      </section>
      {/* An orchestration's words already name what it waits on. */}
      {details.waitingOnLabel && state.kind !== "orchestrated" && (
        <section aria-labelledby="summary-waiting-on">
          <h3 id="summary-waiting-on" className="mb-1 text-xs font-medium text-text-muted">Waiting on</h3>
          <p className="text-contrast">{details.waitingOnLabel}</p>
        </section>
      )}
      <section aria-labelledby="summary-next">
        <h3 id="summary-next" className="mb-1 text-xs font-medium text-text-muted">What’s next</h3>
        <p className="text-contrast">{details.nextStep ?? "Not confirmed yet."}</p>
      </section>
      {/* The state is said above; the footer only dates it. */}
      <p className="text-xs text-text-muted">
        Updated <time dateTime={details.updatedAt}>{formatUpdated(details.updatedAt)}</time>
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
  // With something to do, the action block says it, with where; otherwise the state's words lead.
  const acts = state.kind === "needs_you"
  return (
    <div data-slot="discussion-state-details" data-state-colour={state.colour} className="flex flex-col gap-4 text-sm">
      {/* The dialog's header wears the state's square, icon and heading; the words come first below it. */}
      {!acts && <p data-slot="discussion-state-text" className="font-medium text-contrast">{state.words}</p>}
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
          {acts && <ActionSection state={state} />}
          <p className="text-xs text-text-muted">
            {discussion.confidential ? "Confidential discussions are not summarised." : "No summary yet."}
          </p>
        </>
      )}
    </div>
  )
}
