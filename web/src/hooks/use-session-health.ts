import { useMemo, useSyncExternalStore } from "react"
import type { SessionHealthProps, SessionStats } from "@redbamboo/chat"
import { usageKey, type ProviderUsageStore, type UsageProviderRef } from "../lib/provider-usage-store"

/**
 * What the composer's session health pill reads. The usage snapshot is whatever the shared client cache
 * already holds for the session's provider (Session Info and the Live quota ring fill it): the pill adds
 * no provider call. `onStartFresh` and `onCompact` are left out on purpose: RedCompute has no route for
 * either yet, and a missing callback keeps its button hidden.
 *
 * The result keeps its identity until stats, usage or the opener change, because the pill reschedules
 * its timer whenever the object does.
 */
export function useSessionHealth(
  stats: SessionStats | null,
  store: ProviderUsageStore,
  providers: readonly UsageProviderRef[],
  /** Opens Session Info. Without it the pill keeps its signals and leaves out its details button. */
  onOpenDetails: (() => void) | undefined,
): SessionHealthProps {
  const version = useSyncExternalStore(store.subscribe, store.getVersion)
  const provider = stats?.provider
  const key = provider ? usageKey(provider, providers) : null
  // `version` is the cache's change signal; the read itself is by key.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const providerUsage = useMemo(() => (key ? store.get(key) ?? null : null), [store, key, version])
  return useMemo(() => ({ stats, providerUsage, onOpenDetails }), [stats, providerUsage, onOpenDetails])
}
