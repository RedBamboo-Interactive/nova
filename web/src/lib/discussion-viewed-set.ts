/**
 * Which discussions are on screen, and what the runtime owes each of them.
 *
 * The centre (the active discussion) is always viewed. Anchored panes add
 * more ids. Every rule here takes the whole set so a discussion that is viewed
 * but not active gets exactly what the centre gets, apart from the Journal's
 * read pause, which belongs to the centre alone.
 */
export interface ViewedSet {
  /** The centre: the active discussion, following the list and the URL. */
  centreId: string | null
  /** Other on-screen discussions. May include the centre; it is viewed either way. */
  viewedIds: ReadonlySet<string>
}

export const NO_VIEWED_IDS: ReadonlySet<string> = new Set()

export function isViewedDiscussion(set: ViewedSet, id: string): boolean {
  return id === set.centreId || set.viewedIds.has(id)
}

/** The centre first, then the others, each once. */
export function viewedDiscussionIds(set: ViewedSet): string[] {
  const ids = set.centreId ? [set.centreId] : []
  for (const id of set.viewedIds) if (id !== set.centreId) ids.push(id)
  return ids
}

/** A set for these ids, or `current` itself when it already holds exactly them. */
export function nextViewedIds(current: ReadonlySet<string>, ids: Iterable<string>): ReadonlySet<string> {
  const next = new Set(ids)
  if (next.size === current.size && [...next].every(id => current.has(id))) return current
  return next.size === 0 ? NO_VIEWED_IDS : next
}

/** The Journal keeps Live selected under it unread: only the centre's acknowledgement waits. */
export function readAcknowledgementBlocked(paused: boolean, set: ViewedSet, id: string): boolean {
  return paused && id === set.centreId
}

/**
 * The bulk sessions read carries no pendingQuestions. It re-reads a session's
 * controls when the discussion is on screen, when the session says it is
 * waiting for an answer, or when a control is still shown open; and only if
 * the session can hold one at all.
 */
export function rereadsControlsOnReconcile(input: {
  viewed: boolean
  awaitingAnswer: boolean
  controlShownOpen: boolean
  sessionMayHoldControls: boolean
}): boolean {
  return (input.viewed || input.awaitingAnswer || input.controlShownOpen) && input.sessionMayHoldControls
}

/** A session.updated frame invalidated any session read in flight: re-read controls on screen. */
export function rereadsControlsOnSessionUpdate(viewed: boolean, sessionStatus: string, workState: unknown): boolean {
  return sessionStatus === "Active" && (viewed || workState === "awaiting_answer")
}

/**
 * What a transcript invalidation (confidential frame, settled turn, changed
 * discussion, durable user send) does: a viewed discussion catches up now;
 * any other is marked stale and recovers when it is next opened.
 */
export function invalidationAction(viewed: boolean): "catch-up" | "mark-stale" {
  return viewed ? "catch-up" : "mark-stale"
}

/**
 * `previous` when every field is the same value, else `next`: one discussion's
 * view keeps its identity while only other discussions change, so a memoised
 * pane re-renders only for its own discussion.
 */
export function reuseIfUnchanged<T extends object>(previous: T | undefined, next: T): T {
  if (!previous) return next
  const keys = Object.keys(next) as (keyof T)[]
  if (keys.length !== Object.keys(previous).length) return next
  return keys.every(key => Object.is(previous[key], next[key])) ? previous : next
}

/**
 * The page's runtime views the centre and nothing else: the anchored panes belong to the panes runtime,
 * so no discussion is on screen in two runtimes and only one acknowledges its reads.
 */
export function pageViewedSet(centreId: string | null): ViewedSet {
  return { centreId, viewedIds: NO_VIEWED_IDS }
}

/** The panes runtime never selects a centre: what it views is exactly the anchored discussions on screen. */
export function panesViewedSet(anchoredIds: Iterable<string>): ViewedSet {
  return { centreId: null, viewedIds: nextViewedIds(NO_VIEWED_IDS, anchoredIds) }
}
