import type { DiscussionInfo } from "./types"

export interface DiscussionGroupLabel {
  discussionId: string
  sourceTitle: string
  group: string | null
  label: string
  icon: string
  thumbnailTarget?: string | null
}
export interface DiscussionGroupVisual { name: string; icon: string; thumbnailDiscussionId: string | null; thumbnailTarget?: string | null }
export interface DiscussionGroupingView {
  groups?: DiscussionGroupVisual[] | null
  fingerprint: string
  sourceFingerprint: string | null
  assignments: DiscussionGroupLabel[]
  groupOrder: string[]
  updatedAt: string | null
  /** Remaining failure backoff. Only a failed pass sets it. */
  retryAfterSeconds: number
  attemptFailed?: boolean | null
  /** Remaining wait before the server allows another pass. Not a failure. */
  nextPassAfterSeconds?: number
}
export interface DiscussionSection { key: string | null; name: string | null; icon: string; thumbnailDiscussionId?: string; thumbnailTarget?: string; items: DiscussionInfo[] }
type NamedDiscussionSection = DiscussionSection & { key: string; name: string }

export const discussionGroupingOptions = [
  { value: "none", label: "None" },
  { value: "project", label: "Project" },
  { value: "agent", label: "Agent" },
  { value: "node", label: "Node" },
] as const

export type DiscussionGroupingMode = typeof discussionGroupingOptions[number]["value"]
export type MetadataGroupingMode = Extract<DiscussionGroupingMode, "agent" | "node">

export function discussionGroupingMode(settings: { discussionGrouping?: DiscussionGroupingMode; groupDiscussions: boolean }): DiscussionGroupingMode {
  return settings.discussionGrouping ?? (settings.groupDiscussions ? "project" : "none")
}

export interface DiscussionGroupIdentity { key: string; name: string; icon: string }

export function metadataDiscussionGroup(
  discussion: DiscussionInfo,
  mode: MetadataGroupingMode,
  names: ReadonlyMap<string, string>,
): DiscussionGroupIdentity | undefined {
  if (discussion.type !== "chat" || discussion.status === "archiving" || discussion.status === "archived") return undefined
  if (mode === "agent") {
    const name = discussion.agentId && names.get(discussion.agentId)
    return name ? { key: "agent:" + discussion.agentId, name, icon: "user" }
      : { key: "agent:unknown", name: "Unknown agent", icon: "user" }
  }
  if (!discussion.nodeId) return { key: "automatic", name: "Automatic", icon: "shuffle" }
  const name = names.get(discussion.nodeId)
  return name ? { key: "node:" + discussion.nodeId, name, icon: "desktop-tower" }
    : { key: "unavailable", name: "Unavailable node", icon: "desktop-tower" }
}

export const discussionGroupSortOptions = [
  { value: "activity", label: "Most recent activity" },
  { value: "manual", label: "Manual" },
  { value: "alphabetical", label: "Alphabetical" },
  { value: "size", label: "Most discussions" },
] as const

export type DiscussionGroupSortMode = typeof discussionGroupSortOptions[number]["value"]
export const groupedDiscussionSortOptions = [
  { value: "activity", label: "Most recent activity" },
  { value: "alphabetical", label: "Alphabetical" },
  { value: "newest", label: "Newest created" },
  { value: "oldest", label: "Oldest created" },
] as const

export type GroupedDiscussionSortMode = typeof groupedDiscussionSortOptions[number]["value"]

export interface DiscussionGroupingSort {
  mode: DiscussionGroupSortMode
  manualOrder: readonly string[]
  discussionMode?: GroupedDiscussionSortMode
  refineTitles?: boolean
  groupFor?: (discussion: DiscussionInfo) => DiscussionGroupIdentity | undefined
}

const titleCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
const icons = new Set(["chats-circle", "image", "paint-brush", "film-strip", "music-notes", "book-open", "code", "cloud", "hard-drives", "feather", "mountains", "leaf", "layout", "cube", "user", "shuffle", "desktop-tower"])
export const groupingIcon = (value: string | undefined) => value && icons.has(value) ? value : "chats-circle"

// Keep these steps in sync with DiscussionGroupingPolicy.ContextRevision.
function contextRevision(messageCount: number): number {
  return messageCount >= 8 ? 8 : messageCount >= 3 ? 3 : messageCount >= 1 ? 1 : 0
}

export function groupingInputKey(discussions: readonly DiscussionInfo[]): string {
  return JSON.stringify(discussions.filter(d => d.type === "chat" && !d.confidential && d.status !== "archived" && d.status !== "archiving")
    .map(d => [d.id, d.title, d.agentId, d.sessionId, contextRevision(d.messageCount), d.worktrees?.map(w => [w.repositoryId, w.repositoryName])]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))
}

/**
 * Match derived labels against current facts by discussion ID; never decorate a confidential or closed row.
 * A retitled row keeps its group, but its refined label described the old title, so its live title shows
 * (empty label) until a pass names it again.
 */
export function discussionLabel(discussion: DiscussionInfo, view: DiscussionGroupingView | null): DiscussionGroupLabel | undefined {
  if (discussion.confidential || discussion.type !== "chat" || discussion.status === "archived" || discussion.status === "archiving") return undefined
  const assignment = view?.assignments.find(a => a.discussionId === discussion.id)
  return assignment && assignment.sourceTitle !== discussion.title ? { ...assignment, label: "" } : assignment
}

export function sidebarDiscussionTitle(discussion: DiscussionInfo, refinedTitle?: string): string {
  return refinedTitle || discussion.title?.trim() || "New discussion"
}

function sortDiscussionRows(
  rows: DiscussionInfo[],
  view: DiscussionGroupingView | null,
  mode: GroupedDiscussionSortMode,
  refineTitles: boolean,
) {
  if (mode === "alphabetical") {
    const titles = new Map(rows.map(row => [
      row, sidebarDiscussionTitle(row, refineTitles ? discussionLabel(row, view)?.label : undefined),
    ]))
    rows.sort((a, b) => titleCollator.compare(titles.get(a)!, titles.get(b)!))
    return
  }

  const dates = new Map(rows.map(row => [row, Date.parse(mode === "activity" ? row.lastActivity : row.createdAt) || 0]))
  const direction = mode === "oldest" ? 1 : -1
  rows.sort((a, b) => direction * (dates.get(a)! - dates.get(b)!))
}

export function discussionSections(
  discussions: readonly DiscussionInfo[],
  view: DiscussionGroupingView | null,
  sort?: DiscussionGroupingSort,
): DiscussionSection[] {
  const sections = new Map<string, NamedDiscussionSection>()
  const loose: DiscussionInfo[] = []
  for (const discussion of discussions) {
    const project = discussionLabel(discussion, view)?.group
    const visual = view?.groups?.find(g => g.name === project)
    const identity = sort?.groupFor ? sort.groupFor(discussion)
      : project ? { key: project, name: project, icon: groupingIcon(visual?.icon) } : undefined
    if (!identity) { loose.push(discussion); continue }
    const group = sections.get(identity.key) ?? { ...identity, items: [] }
    group.items.push(discussion)
    sections.set(identity.key, group)
  }
  const result: NamedDiscussionSection[] = []
  for (const name of [...(view?.groupOrder ?? []), ...sections.keys()]) {
    const section = sections.get(name)
    if (!section) continue
    sections.delete(name)
    const visual = view?.groups?.find(g => g.name === name)
    const representative = visual?.thumbnailDiscussionId
    // Never fetch an image from a member hidden by the active Agent filter.
    if (representative && section.items.some(d => d.id === representative)) {
      section.thumbnailDiscussionId = representative
      section.thumbnailTarget = visual?.thumbnailTarget ?? undefined
    }
    result.push(section)
  }
  const mode = sort?.mode ?? "activity"
  if (mode === "manual") {
    const ranks = new Map(sort?.manualOrder.map((name, index) => [name, index]))
    const rank = (section: NamedDiscussionSection) => ranks.get(section.key) ?? ranks.size
    result.sort((a, b) => rank(a) - rank(b))
  } else if (mode === "alphabetical") {
    result.sort((a, b) => titleCollator.compare(a.name, b.name))
  } else {
    const latestActivity = (section: DiscussionSection) => section.items.reduce(
      (latest, row) => Math.max(latest, Date.parse(row.lastActivity) || 0), 0,
    )
    const activity = new Map(result.map(section => [section, latestActivity(section)]))
    result.sort((a, b) => {
      const sizeOrder = mode === "size" ? b.items.length - a.items.length : 0
      return sizeOrder || activity.get(b)! - activity.get(a)!
    })
  }
  const discussionMode = sort?.discussionMode
  if (discussionMode) {
    for (const section of result) sortDiscussionRows(section.items, view, discussionMode, sort.refineTitles ?? true)
    sortDiscussionRows(loose, view, discussionMode, sort.refineTitles ?? true)
  }
  return loose.length ? [...result, { key: null, name: null, icon: "chats-circle", items: loose }] : result
}

/** Move among visible groups while leaving hidden groups in their saved slots. */
export function moveDiscussionGroup(
  order: readonly string[],
  visibleNames: readonly string[],
  source: string,
  target: string,
): string[] | null {
  const visible = new Set(visibleNames)
  const reordered = order.filter(name => visible.has(name))
  const from = reordered.indexOf(source)
  const to = reordered.indexOf(target)
  if (from < 0 || to < 0 || from === to) return null
  reordered.splice(from, 1)
  reordered.splice(to, 0, source)
  let index = 0
  return order.map(name => visible.has(name) ? reordered[index++] : name)
}

/**
 * Rows are filtered one by one by discussionLabel: a row missing from the list (deleted, dismissed) simply leaves
 * its section. Only a listed member that became confidential or stopped being a chat withdraws the whole view,
 * as the server does on its next read, because the group names and visuals were derived alongside it.
 */
export function groupingStillVisible(view: DiscussionGroupingView, discussions: readonly DiscussionInfo[]): boolean {
  const byId = new Map(discussions.map(discussion => [discussion.id, discussion]))
  return view.assignments.every(assignment => {
    const discussion = byId.get(assignment.discussionId)
    return !discussion || (!discussion.confidential && discussion.type === "chat")
  })
}

/** A single failed pass (often a RedLeaf restart) retries quietly; the banner appears only when it keeps failing. */
export const GROUPING_BANNER_AFTER_FAILURES = 2
/** Automatic retries stop here so a persistently broken provider is not called forever; Retry still works. */
export const GROUPING_MAX_AUTO_RETRIES = 3

export const groupingFailureVisible = (consecutiveFailures: number) => consecutiveFailures >= GROUPING_BANNER_AFTER_FAILURES

/** Delay before retrying a failed pass by itself, just after the server backoff ends, or null when the person decides. */
export function groupingAutoRetryDelayMs(consecutiveFailures: number, retryAfterSeconds: number): number | null {
  if (consecutiveFailures < 1 || consecutiveFailures > GROUPING_MAX_AUTO_RETRIES) return null
  return (Math.max(retryAfterSeconds, 5) + 1) * 1000
}

/** One re-check just after the server's pass floor ends. */
export const groupingCooldownDelayMs = (nextPassAfterSeconds: number) => (nextPassAfterSeconds + 1) * 1000

export const GROUPING_UNREACHABLE_RETRY_SECONDS = 30
export const GROUPING_REFRESH_DEBOUNCE_MS = 600

export interface GroupingRefreshHost {
  read(signal: AbortSignal): Promise<DiscussionGroupingView>
  refresh(signal: AbortSignal): Promise<DiscussionGroupingView>
  /** The current grouping input key of the list. */
  inputKey(): string
  accept(view: DiscussionGroupingView): void
  setLoading(loading: boolean): void
  setUnavailable(unavailable: boolean): void
  setRetryPending(pending: boolean): void
}

/**
 * Keeps one refresh alive through list changes. A failure counts toward the banner and the bounded
 * automatic retries; the server's pass floor (nextPassAfterSeconds) does neither and gets exactly one
 * re-check when it ends. While any wait is scheduled, list changes start nothing.
 */
export function createGroupingRefresh(host: GroupingRefreshHost) {
  const abort = new AbortController()
  let failures = 0
  let checkedKey: string | undefined
  let busy = false
  let manual = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const schedule = (delay: number, next: () => void) => {
    timer = setTimeout(() => {
      timer = undefined
      next()
    }, delay)
  }

  const idle = (deferred: boolean) => {
    busy = false
    host.setLoading(false)
    // When another tab started the wait, this request never spent the manual attempt.
    manual = deferred && manual
    host.setRetryPending(manual)
  }

  const succeeded = () => {
    if (abort.signal.aborted) return
    idle(false)
    failures = 0
    host.setUnavailable(false)
    if (checkedKey !== host.inputKey()) void start()
  }

  const failed = (retryAfterSeconds: number, newFailure: boolean, deferred = false, nextPassAfterSeconds = 0) => {
    if (abort.signal.aborted) return
    idle(deferred)
    if (newFailure || failures === 0) failures++
    host.setUnavailable(groupingFailureVisible(failures))
    const wait = Math.max(retryAfterSeconds, nextPassAfterSeconds)
    const delay = manual ? (wait + 1) * 1000 : groupingAutoRetryDelayMs(failures, wait)
    if (delay !== null) schedule(delay, () => void start())
  }

  const coolingDown = (nextPassAfterSeconds: number, deferred: boolean) => {
    if (abort.signal.aborted) return
    idle(deferred)
    if (!deferred) {
      // A pass ran and succeeded; the list only moved on meanwhile.
      failures = 0
      host.setUnavailable(false)
    }
    schedule(groupingCooldownDelayMs(nextPassAfterSeconds), () => void start())
  }

  const accept = (view: DiscussionGroupingView) => {
    if (abort.signal.aborted) return false
    host.accept(view)
    return true
  }

  const refresh = async () => {
    checkedKey = host.inputKey()
    host.setLoading(true)
    try {
      const result = await host.refresh(abort.signal)
      if (!accept(result)) return
      const deferred = result.attemptFailed === false
      const nextPass = result.nextPassAfterSeconds ?? 0
      if (result.fingerprint === result.sourceFingerprint) succeeded()
      else if (result.retryAfterSeconds > 0) failed(result.retryAfterSeconds, !deferred, deferred, nextPass)
      else if (nextPass > 0) coolingDown(nextPass, deferred)
      else succeeded()
    } catch {
      failed(GROUPING_UNREACHABLE_RETRY_SECONDS, true)
    }
  }

  const start = async () => {
    busy = true
    checkedKey = host.inputKey()
    try {
      const cached = await host.read(abort.signal)
      if (!accept(cached)) return
      const nextPass = cached.nextPassAfterSeconds ?? 0
      if (cached.fingerprint === cached.sourceFingerprint) succeeded()
      else if (cached.retryAfterSeconds > 0) failed(cached.retryAfterSeconds, false, true, nextPass)
      else if (nextPass > 0) coolingDown(nextPass, true)
      else schedule(GROUPING_REFRESH_DEBOUNCE_MS, () => void refresh())
    } catch {
      failed(GROUPING_UNREACHABLE_RETRY_SECONDS, true)
    }
  }

  return {
    start: () => void start(),
    listChanged: () => {
      if (!busy && timer === undefined && checkedKey !== host.inputKey()) void start()
    },
    /** Never bypasses a scheduled wait: it only marks the attempt as the person's. */
    retry: () => {
      if (busy || manual) return
      manual = true
      host.setRetryPending(true)
      if (timer === undefined) void start()
    },
    dispose: () => {
      clearTimeout(timer)
      abort.abort()
    },
  }
}
