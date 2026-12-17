import { useEffect, useMemo, useState } from "react"
import type { ProviderAuthenticationRecoveryProps } from "@redbamboo/chat"
import { api } from "../lib/api"
import { confirmProviderRecovery, type ProviderRecovery, type ProviderRecoveryAvailability } from "../lib/provider-authentication-recovery"

/**
 * The composer status badge's provider sign-in row for a settled authentication failure in the
 * selected interactive chat. Pass `null` while the row must stay hidden; that also drops the last
 * confirmation, so showing it again confirms afresh. `scope` names the discussion the recovery
 * belongs to. Returns null while hidden or once the confirmation finds the failure stale.
 */
export function useProviderAuthenticationRecovery(
  recovery: ProviderRecovery | null,
  scope: string | null,
): ProviderAuthenticationRecoveryProps | null {
  const identity = recovery ? JSON.stringify([scope, recovery.key]) : null
  // Undefined while the confirmation is in flight: the row shows without a setup link meanwhile.
  const [confirmed, setConfirmed] = useState<{ identity: string; availability: ProviderRecoveryAvailability | null }>()
  const key = recovery?.key
  const sessionId = recovery?.sessionId
  const providerSlug = recovery?.providerSlug ?? null
  const nodeId = recovery?.nodeId ?? null

  useEffect(() => {
    if (!identity || !key || !sessionId) return
    const controller = new AbortController()
    void confirmProviderRecovery({ key, sessionId, providerSlug, nodeId }, api.get, controller.signal).then(availability => {
      if (!controller.signal.aborted) setConfirmed({ identity, availability })
    }).catch(() => {})
    return () => {
      controller.abort()
      setConfirmed(undefined)
    }
  }, [identity, key, sessionId, providerSlug, nodeId])

  const lastTurn = recovery?.lastTurn
  const availability = confirmed?.identity === identity ? confirmed.availability : undefined
  return useMemo(() => {
    if (!lastTurn || availability === null) return null
    return {
      lastTurn,
      providerSlug,
      nodeScope: availability?.nodeScope ?? "unknown",
      setupActions: availability?.setupActions,
    }
  }, [lastTurn, providerSlug, availability])
}
