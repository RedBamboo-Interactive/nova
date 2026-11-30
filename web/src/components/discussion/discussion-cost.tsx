import { useEffect, useState } from "react"
import { api } from "../../lib/api"

interface SessionCost {
  costUsd: number | null
  costEstimated: boolean
}

interface DelegatedSessionCost extends SessionCost {
  sessionId: string | null
  title: string | null
}

interface DiscussionCost {
  currentSession: SessionCost | null
  delegatedSessions: DelegatedSessionCost[]
  delegatedCostUsd: number | null
  totalCostUsd: number | null
  costEstimated: boolean
  unavailableCount: number
}

function formatCost(amount: number | null, estimated = false): string {
  if (amount == null) return "Unavailable"
  return `$${amount.toFixed(4)}${estimated ? " est." : ""}`
}

export function useDiscussionCost(discussionId: string | undefined, sessionId: string | null | undefined, open: boolean) {
  const key = open && discussionId ? JSON.stringify([discussionId, sessionId]) : null
  const [snapshot, setSnapshot] = useState<{ key: string; usage: DiscussionCost | null }>()
  useEffect(() => {
    if (!key || !discussionId) {
      setSnapshot(undefined)
      return
    }

    const request = new AbortController()
    const settle = (usage: DiscussionCost | null) => {
      if (!request.signal.aborted) setSnapshot({ key, usage })
    }
    api.get<DiscussionCost>(`/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/usage`, request.signal)
      .then(settle, () => settle(null))
    return () => request.abort()
  }, [key, discussionId])

  return snapshot?.key === key ? snapshot.usage : undefined
}

export function DelegatedCostSummary({ usage }: { usage: DiscussionCost | null | undefined }) {
  if (!usage?.delegatedSessions.length) return null

  const incomplete = usage.delegatedSessions.some(session => session.costUsd == null)
  const estimated = usage.delegatedSessions.some(session => session.costEstimated)
  const amount = usage.delegatedCostUsd
  return (
    <span data-slot="discussion-delegated-cost" className="text-xs font-medium text-pink-700 dark:text-pink-400 tabular-nums">
      {amount == null ? "Delegated cost unavailable"
        : `+ $${amount.toFixed(amount >= 0.01 ? 2 : 4)}${estimated ? " est." : ""} delegated${incomplete ? " (partial)" : ""}`}
    </span>
  )
}

export function DiscussionCostPanel({ usage }: { usage: DiscussionCost | null | undefined }) {
  const delegatedCount = usage?.delegatedSessions.length ?? 0
  const delegatedLabel = `Delegated (${delegatedCount} ${delegatedCount === 1 ? "session" : "sessions"})`
  const partial = !!usage?.unavailableCount
  return (
    <section className="rounded-lg border border-border-subtle bg-overlay-3 p-3" aria-label="Discussion cost">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-sm font-medium text-contrast">
          {partial && usage?.totalCostUsd != null ? "Known discussion cost" : "Discussion total"}
        </h3>
        <span aria-live="polite" className="text-sm font-semibold tabular-nums text-contrast">
          {usage === undefined ? "Loading…" : formatCost(usage?.totalCostUsd ?? null, usage?.costEstimated)}
        </span>
      </div>
      {usage && (
        <div className="mt-2 space-y-1.5 text-xs text-text-muted">
          <dl className="space-y-1.5">
            {usage.currentSession && (
              <div className="flex justify-between gap-3">
                <dt>This session</dt>
                <dd className="shrink-0 tabular-nums">{formatCost(usage.currentSession.costUsd, usage.currentSession.costEstimated)}</dd>
              </div>
            )}
            <div className="flex justify-between gap-3">
              <dt>{delegatedLabel}</dt>
              <dd className="shrink-0 tabular-nums">
                {formatCost(usage.delegatedCostUsd, usage.delegatedSessions.some(session => session.costEstimated))}
              </dd>
            </div>
          </dl>
          {delegatedCount > 0 && (
            <ul aria-label="Delegated session costs" className="space-y-1 pl-3">
              {usage.delegatedSessions.map((session, index) => (
                <li key={session.sessionId ?? index} className="flex justify-between gap-3">
                  {session.sessionId ? (
                    <a className="min-w-0 break-words text-primary underline-offset-2 hover:underline"
                      href={`/apps/codered/sessions/${encodeURIComponent(session.sessionId)}`}>
                      {session.title || "Code session"}
                    </a>
                  ) : <span>Code session</span>}
                  <span className="shrink-0 tabular-nums">{formatCost(session.costUsd, session.costEstimated)}</span>
                </li>
              ))}
            </ul>
          )}
          {partial && (
            <p>{usage.unavailableCount === 1 ? "1 session cost unavailable" : `${usage.unavailableCount} session costs unavailable`}</p>
          )}
        </div>
      )}
    </section>
  )
}
