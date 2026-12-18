import type { DiscussionUsage, UsageSessionCost } from "@redbamboo/chat"

/** GET /api/apps/nova/discussions/{id}/usage: one session's cost and what it ran on. */
export interface DiscussionSessionCost {
  sessionId: string | null
  costUsd: number | null
  costEstimated: boolean
  /** RedCompute provider entity slug (anthropic-direct, codex-default), the model digest's value space. */
  provider?: string | null
  qualityTier?: string | null
  model?: string | null
}

export interface DelegatedDiscussionSessionCost extends DiscussionSessionCost {
  title: string | null
}

export interface DiscussionCost {
  currentSession: DiscussionSessionCost | null
  delegatedSessions: DelegatedDiscussionSessionCost[]
  delegatedCostUsd: number | null
  totalCostUsd: number | null
  costEstimated: boolean
  unavailableCount: number
}

/** Code's page for a delegated session. */
export function delegatedSessionHref(sessionId: string): string {
  return `/apps/codered/sessions/${encodeURIComponent(sessionId)}`
}

/**
 * The Usage tab's sessions from the usage endpoint. The server lists every session it counted, an
 * unreadable one too (no id, no cost), so each stays a row and none is added to unavailableCount:
 * the tab counts listed sessions without a cost itself.
 */
export function toDiscussionUsage(cost: DiscussionCost): DiscussionUsage {
  const sessions: UsageSessionCost[] = []
  const current = cost.currentSession
  if (current) sessions.push({
    sessionId: current.sessionId ?? null, role: "current",
    provider: current.provider ?? null, qualityTier: current.qualityTier ?? null, model: current.model ?? null,
    costUsd: current.costUsd ?? null, costEstimated: current.costEstimated === true,
  })
  for (const session of cost.delegatedSessions ?? []) sessions.push({
    sessionId: session.sessionId ?? null, title: session.title ?? null,
    href: session.sessionId ? delegatedSessionHref(session.sessionId) : null, role: "delegated",
    provider: session.provider ?? null, qualityTier: session.qualityTier ?? null, model: session.model ?? null,
    costUsd: session.costUsd ?? null, costEstimated: session.costEstimated === true,
  })
  return { sessions, unavailableCount: 0 }
}
