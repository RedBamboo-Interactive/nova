import type { api } from "./api"

export type AuthenticationAction = "reconnect" | "replace_key"

interface AuthenticationTurn {
  authenticationAction?: AuthenticationAction | null
  outcome?: string | null
  turnId?: string | null
  endedAt?: string | null
}

interface AuthenticationTarget {
  provider: string
  providerEntity: string | null
  nodeId: string | null
  providerSessionId: string | null
}

export interface RecoverySession {
  id: string
  status?: string | null
  workState?: string | null
  stopReason?: string | null
  provider?: string | null
  providerEntity?: string | null
  nodeId?: string | null
  providerSessionId?: string | null
  jobId?: string | null
  lastTurn?: (AuthenticationTurn & { authenticationTarget?: AuthenticationTarget | null }) | null
}

export interface ProviderRecovery {
  key: string
  sessionId: string
  providerSlug: string | null
  nodeId: string | null
  lastTurn: AuthenticationTurn & { authenticationAction: AuthenticationAction }
}

export interface RecoveryReceipt {
  sessionId: string
  binding: string
  turnKey: string | null
  supersededTurn: string | null
  recovery: ProviderRecovery | null
}

export interface ProviderRecoveryAvailability {
  nodeScope: "local" | "remote" | "unknown"
  setupActions: readonly AuthenticationAction[]
}

export function projectProviderRecovery(previous: RecoveryReceipt | undefined, session: RecoverySession): RecoveryReceipt | undefined {
  const lastTurn = session.lastTurn
  const action = lastTurn?.authenticationAction
  const target = lastTurn?.authenticationTarget
  const attributedFailure = lastTurn?.outcome === "failed" && !!lastTurn.turnId && !!lastTurn.endedAt
    && (action === "reconnect" || action === "replace_key")
    && !!target && !!session.provider && target.provider === session.provider
    && target.providerEntity === (session.providerEntity ?? null)
    && target.nodeId === (session.nodeId ?? null)
    && target.providerSessionId === (session.providerSessionId ?? null)
  const prior = previous?.sessionId === session.id ? previous : undefined
  if (!prior && !attributedFailure) return undefined

  const providerSlug = session.providerEntity ?? null
  const nodeId = session.nodeId ?? null
  const binding = JSON.stringify([session.provider ?? null, providerSlug, nodeId, session.jobId ?? null, session.providerSessionId ?? null])
  const turnKey = attributedFailure ? lastTurn.turnId! : null
  // LastTurn is keyed by logical session. A handoff can still carry the failed turn
  // from the previous binding, even when a later frame has the full summary again.
  const supersededTurn = prior && prior.binding !== binding
    ? prior.turnKey ?? prior.supersededTurn ?? turnKey
    : prior?.supersededTurn ?? null
  const settled = (session.status === "Idle" || session.status === "Stopped" || session.status === "Error")
    && (session.workState == null || session.workState === "idle")
    && session.stopReason !== "usage_limit" && session.stopReason !== "user_stopped"
  const recovery = attributedFailure && settled && turnKey !== supersededTurn
    ? {
        key: JSON.stringify([session.id, binding, turnKey, lastTurn.endedAt, action]),
        sessionId: session.id, providerSlug, nodeId,
        lastTurn: { authenticationAction: action, outcome: lastTurn.outcome, turnId: lastTurn.turnId, endedAt: lastTurn.endedAt },
      }
    : null

  return { sessionId: session.id, binding, turnKey: turnKey ?? prior?.turnKey ?? null, supersededTurn, recovery }
}

export function providerRecoveryNodeScope(catalog: unknown, nodeId: string): ProviderRecoveryAvailability["nodeScope"] {
  const nodes = (catalog as { nodes?: unknown } | null)?.nodes
  if (!Array.isArray(nodes)) return "unknown"
  const matches = nodes.filter(node => node?.id === nodeId)
  if (matches.length !== 1) return "unknown"
  const local = matches[0].isLocal
  return local === true ? "local" : local === false ? "remote" : "unknown"
}

export async function confirmProviderRecovery(
  { key, sessionId, providerSlug, nodeId }: Omit<ProviderRecovery, "lastTurn">,
  get: typeof api.get,
  signal: AbortSignal,
): Promise<ProviderRecoveryAvailability | null> {
  if (providerSlug !== "codex-default" || !nodeId)
    return { nodeScope: "unknown", setupActions: [] }

  const catalog = await get<unknown>("/compute/nodes", signal)
  if (signal.aborted) return null
  const nodeScope = providerRecoveryNodeScope(catalog, nodeId)
  if (nodeScope !== "local") return { nodeScope, setupActions: [] }

  // The session can move or start another turn while the catalog is in flight.
  const { session } = await get<{ session?: RecoverySession }>(`/ai-session/sessions/${encodeURIComponent(sessionId)}?tail=0`, signal)
  const confirmed = session && projectProviderRecovery(undefined, session)?.recovery
  if (signal.aborted || confirmed?.key !== key) return null
  return { nodeScope, setupActions: [confirmed.lastTurn.authenticationAction] }
}
