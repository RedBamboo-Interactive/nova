import { useState } from "react"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, cn } from "@redbamboo/ui"
import { MorphSpinner } from "@redbamboo/chat"
import {
  summaryDetails,
  type DiscussionSummary, type DiscussionSummaryView,
} from "../../lib/discussion-summaries"
import { STATE_COLOURS, type DiscussionState } from "../../lib/discussion-state"

/** The row's square, at the chip's size: the same colour, moving only while the row's does. */
function StateSquare({ state }: { state: DiscussionState }) {
  return (
    <span aria-hidden="true" data-slot="discussion-state-square" data-state-colour={state.colour}
      className="inline-flex shrink-0 origin-center scale-75">
      <MorphSpinner color={STATE_COLOURS[state.colour]} paused={!state.moving} />
    </span>
  )
}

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

/** The modal's body: what is going on, what comes next, and what the reader has to do, if anything. */
export function DiscussionSummaryDetails({ summary, state, view, titleOf, onOpenDiscussion }: {
  summary: DiscussionSummary
  /** The discussion's state, as its row and chip show it. */
  state: DiscussionState
  view?: DiscussionSummaryView | null
  titleOf?: (discussionId: string) => string | null | undefined
  onOpenDiscussion?: (discussionId: string) => void
}) {
  const details = summaryDetails(summary, view, titleOf)
  // Red without a summarised action (stopped before it finished, or a pending answer): the state says what to do.
  const action = details.userAction
    ?? (state.colour === "red" ? capitalise(state.label.replace(/^Needs you: /, "")) : null)
  return (
    <div data-slot="discussion-summary-details" className="flex flex-col gap-4 text-sm">
      {action && (
        <section aria-labelledby="summary-action" data-slot="discussion-summary-action"
          className="rounded-lg border border-accent-red-a30 bg-accent-red-a10 px-3 py-2.5">
          <h3 id="summary-action" className="mb-1 text-xs font-semibold text-accent-red">What you need to do</h3>
          <p className="font-medium text-contrast">{action}</p>
          {details.actionIn && (
            <p className="mt-1.5 text-xs text-text-muted">
              In{" "}
              {onOpenDiscussion ? (
                <button type="button" data-slot="discussion-summary-open-via"
                  onClick={() => onOpenDiscussion(details.actionIn!.discussionId)}
                  className="font-medium text-contrast underline underline-offset-2 hover:text-accent-red focus-visible:outline-2 focus-visible:outline-primary rounded-sm">
                  {details.actionIn.title}
                </button>
              ) : <span className="font-medium text-contrast">{details.actionIn.title}</span>}
              , which this discussion is waiting on.
            </p>
          )}
        </section>
      )}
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

/** Text colour of the chip's word, the same colour as its square. Red is the only one that asks for attention. */
const chipTone: Record<DiscussionState["colour"], string> = {
  red: "border-accent-red-a30 bg-accent-red-a10 text-accent-red font-semibold",
  gold: "border-overlay-6 bg-overlay-3 text-accent-gold",
  magenta: "border-overlay-6 bg-overlay-3 text-[color:var(--color-accent-magenta,rgb(236_72_153))]",
  teal: "border-overlay-6 bg-overlay-3 text-accent-teal",
  grey: "border-overlay-6 bg-overlay-3 text-text-muted",
}

/** The chip itself: the row's square and its short word, announced as opening the summary. */
export function StatusChipButton({ state, expanded, onClick }: { state: DiscussionState; expanded: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-label={`Status: ${state.label}. Show summary`}
      title="Show summary"
      data-slot="discussion-status-chip"
      data-state-colour={state.colour}
      onClick={onClick}
      className={cn(
        "inline-flex h-6 max-w-full items-center gap-1.5 rounded-full border px-2.5 text-xs transition-colors",
        "hover:bg-overlay-6 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary",
        chipTone[state.colour],
      )}
    >
      <StateSquare state={state} />
      <span>{state.word}</span>
    </button>
  )
}

/** Inside a discussion: one compact chip in the row's colour; the full summary opens in a modal. */
export function DiscussionStatusChip({ summary, state, view, titleOf, onOpenDiscussion }: {
  summary: DiscussionSummary
  state: DiscussionState
  view?: DiscussionSummaryView | null
  titleOf?: (discussionId: string) => string | null | undefined
  onOpenDiscussion?: (discussionId: string) => void
}) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <StatusChipButton state={state} expanded={open} onClick={() => setOpen(true)} />
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent motion="snappy" className="max-h-[85dvh] w-[calc(100vw-2rem)] max-w-md overflow-y-auto"
          data-slot="discussion-summary-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2" data-state-colour={state.colour}>
              <StateSquare state={state} />
              {state.word}
            </DialogTitle>
            <DialogDescription>{summary.text.label}</DialogDescription>
          </DialogHeader>
          <DiscussionSummaryDetails summary={summary} state={state} view={view} titleOf={titleOf}
            onOpenDiscussion={onOpenDiscussion ? id => { setOpen(false); onOpenDiscussion(id) } : undefined} />
        </DialogContent>
      </Dialog>
    </>
  )
}
