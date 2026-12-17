import type { DiscussionInfo } from "./types"

/** What the display-title rule reads from a discussion or search result. */
export type DisplayTitleSubject = Pick<DiscussionInfo, "id" | "title" | "type" | "createdAt" | "agentId" | "status">

export interface DisplayTitleOptions {
  /** Viewer locale; omitted means the browser's. */
  locale?: string | string[]
  /** Viewer time zone; omitted means the browser's. */
  timeZone?: string
  /** Localized fallback when an existing daily discussion has an invalid creation date. */
  dailyLabel?: string
  /** Decides whether the year is shown; omitted means the current time. */
  now?: Date
}

export type DiscussionTitleResolver = (discussion: DisplayTitleSubject) => string | null

export const DAILY_DISCUSSION_LABEL = "Daily discussion"

/** A discussion's display title by id, among the loaded discussions; null when it isn't one of them. */
export function discussionTitleLookup(
  discussions: readonly DisplayTitleSubject[],
  options?: DisplayTitleOptions,
): (discussionId: string) => string | null {
  const titleOf = createDiscussionTitleResolver(discussions, options)
  return id => {
    const discussion = discussions.find(candidate => candidate.id === id)
    return discussion ? titleOf(discussion) : null
  }
}

/**
 * An untitled open Live that started today is "Today". Other untitled Lives
 * use their start date in the viewer's time zone, adding the year outside
 * the current year and the start time to distinguish same-day entries.
 */
export function createDiscussionTitleResolver(
  peers: readonly DisplayTitleSubject[],
  options: DisplayTitleOptions = {},
): DiscussionTitleResolver {
  const { locale, timeZone, now = new Date(), dailyLabel = DAILY_DISCUSSION_LABEL } = options
  const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
  const dateOptions = { timeZone, weekday: "long", day: "numeric", month: "short" } as const
  const dateFormat = new Intl.DateTimeFormat(locale, dateOptions)
  const dateWithYearFormat = new Intl.DateTimeFormat(locale, { ...dateOptions, year: "numeric" })
  const today = new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(0, "day")
    .replace(/^\p{Ll}/u, letter => letter.toLocaleUpperCase(locale))
  const timeFormat = new Intl.DateTimeFormat(locale, { timeZone, timeStyle: "short" })
  const format = (date: Date, withYear: boolean, withTime: boolean) => {
    const label = (withYear ? dateWithYearFormat : dateFormat).format(date)
    return withTime ? `${label}, ${timeFormat.format(date)}` : label
  }

  const liveStart = (discussion: DisplayTitleSubject) => {
    if (discussion.type !== "live" || discussion.title?.trim()) return null
    const date = new Date(discussion.createdAt)
    return Number.isNaN(date.getTime()) ? null : date
  }
  const dayKey = (discussion: DisplayTitleSubject, start: Date) => `${discussion.agentId ?? ""}|${dayFormat.format(start)}`

  const sameDay = new Map<string, Set<string>>()
  for (const peer of peers) {
    const start = liveStart(peer)
    if (!start) continue
    const key = dayKey(peer, start)
    let ids = sameDay.get(key)
    if (!ids) sameDay.set(key, ids = new Set())
    ids.add(peer.id)
  }
  const currentDay = dayFormat.format(now)
  const currentYear = currentDay.slice(0, 4)

  return (discussion) => {
    const title = discussion.title?.trim()
    if (title) return title
    if (discussion.type !== "live") return null
    const start = liveStart(discussion)
    if (!start) return dailyLabel
    const day = dayFormat.format(start)
    if (day === currentDay && discussion.status !== "archived" && discussion.status !== "archiving") return today
    const ids = sameDay.get(dayKey(discussion, start))
    const collides = !!ids && (ids.size > 1 || !ids.has(discussion.id))
    return format(start, day.slice(0, 4) !== currentYear, collides)
  }
}

/** One-off form of {@link createDiscussionTitleResolver}. */
export function discussionDisplayTitle(
  discussion: DisplayTitleSubject,
  peers: readonly DisplayTitleSubject[] = [],
  options: DisplayTitleOptions = {},
): string | null {
  return createDiscussionTitleResolver(peers, options)(discussion)
}
