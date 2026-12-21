import type { AgentInfo } from "./types"

const coarsePrimaryPointerQuery = "(pointer: coarse)"

export function shouldAutoFocusNewDiscussionFilter(ownerWindow: Window): boolean {
  if (typeof ownerWindow.matchMedia !== "function") return true
  return !ownerWindow.matchMedia(coarsePrimaryPointerQuery).matches
}

export function orderAgentsByName(agents: readonly AgentInfo[]): AgentInfo[] {
  return [...agents].sort((left, right) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true })
    || left.slug.localeCompare(right.slug)
    || left.id.localeCompare(right.id)
  )
}

export function getInitialAgentIndex(
  agents: readonly AgentInfo[],
  lastUsedAgentId: string | null,
): number {
  if (!lastUsedAgentId) return 0
  const index = agents.findIndex(agent => agent.id === lastUsedAgentId)
  return index >= 0 ? index : 0
}

export function reconcileHighlightedAgentId(
  agents: readonly AgentInfo[],
  currentAgentId: string | null,
  lastUsedAgentId: string | null,
): string | null {
  if (currentAgentId && agents.some(agent => agent.id === currentAgentId))
    return currentAgentId
  return agents[getInitialAgentIndex(agents, lastUsedAgentId)]?.id ?? null
}

/** The tier to preselect: the agent's own when valid, else the server default, else the first. */
export function resolveDefaultTier(
  tiers: readonly { slug: string; isDefault: boolean }[],
  agent: Pick<AgentInfo, "qualityTier"> | undefined,
): string {
  if (agent?.qualityTier && tiers.some(tier => tier.slug === agent.qualityTier))
    return agent.qualityTier
  return tiers.find(tier => tier.isDefault)?.slug ?? tiers[0]?.slug ?? ""
}

/** The provider to preselect: the agent's own when valid, else the server default, else none. */
export function resolveDefaultProvider(
  providers: readonly { slug: string; isDefault: boolean }[],
  agent: Pick<AgentInfo, "provider"> | undefined,
): string | undefined {
  if (agent?.provider && providers.some(provider => provider.slug === agent.provider))
    return agent.provider
  return providers.find(provider => provider.isDefault)?.slug
}

/** Keeps the current value while the user has touched the chip, otherwise follows the resolved default. */
export function applyUnlessTouched<T>(current: T, resolved: T, touched: boolean): T {
  return touched ? current : resolved
}

export interface PickerCache<Tier, Provider> {
  tiers: Tier[]
  providers: Provider[]
  agents: AgentInfo[]
}

export const PICKER_CACHE_KEY = "nova.newDiscussionPicker.v1"

export function emptyPickerCache<Tier, Provider>(): PickerCache<Tier, Provider> {
  return { tiers: [], providers: [], agents: [] }
}

/** Reads the persisted cache; any missing, malformed or unavailable storage yields an empty cache. */
export function loadPickerCache<Tier, Provider>(
  storage: Pick<Storage, "getItem"> | undefined,
): PickerCache<Tier, Provider> {
  const empty = emptyPickerCache<Tier, Provider>()
  try {
    const raw = storage?.getItem(PICKER_CACHE_KEY)
    if (!raw) return empty
    const parsed = JSON.parse(raw) as Partial<PickerCache<Tier, Provider>> | null
    return {
      tiers: Array.isArray(parsed?.tiers) ? parsed.tiers : [],
      providers: Array.isArray(parsed?.providers) ? parsed.providers : [],
      agents: Array.isArray(parsed?.agents) ? parsed.agents : [],
    }
  } catch {
    return empty
  }
}

export function savePickerCache<Tier, Provider>(
  storage: Pick<Storage, "setItem"> | undefined,
  cache: PickerCache<Tier, Provider>,
): void {
  try {
    storage?.setItem(PICKER_CACHE_KEY, JSON.stringify(cache))
  } catch {
    // Storage full or blocked: the in-memory cache still serves this page load.
  }
}

/** True when a revalidation result differs from what is cached, so state only updates on real change. */
export function listChanged(previous: unknown, next: unknown): boolean {
  return JSON.stringify(previous) !== JSON.stringify(next)
}
