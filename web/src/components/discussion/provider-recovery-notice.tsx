import { useEffect, useState } from "react"
import { ProviderAuthenticationRecovery } from "@redbamboo/chat"
import { api } from "../../lib/api"
import { confirmProviderRecovery, type ProviderRecovery, type ProviderRecoveryAvailability } from "../../lib/provider-authentication-recovery"

/** Mounted only for a settled authentication failure in the selected interactive chat. */
export function ProviderRecoveryNotice({ recovery }: { recovery: ProviderRecovery }) {
  const { key, lastTurn, sessionId, providerSlug, nodeId } = recovery
  const [confirmed, setConfirmed] = useState<ProviderRecoveryAvailability | null>()

  useEffect(() => {
    const controller = new AbortController()
    void confirmProviderRecovery({ key, sessionId, providerSlug, nodeId }, api.get, controller.signal).then(availability => {
      if (!controller.signal.aborted) setConfirmed(availability)
    }).catch(() => {})
    return () => controller.abort()
  }, [key, sessionId, providerSlug, nodeId])

  if (confirmed === null) return null
  return (
    <ProviderAuthenticationRecovery
      lastTurn={lastTurn}
      providerSlug={providerSlug}
      nodeScope={confirmed?.nodeScope ?? "unknown"}
      setupActions={confirmed?.setupActions}
    />
  )
}
