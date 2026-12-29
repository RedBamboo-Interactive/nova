import { useCallback, useMemo, useRef, useState } from "react"
import { DurableTranscriptPager, toPersistedTranscriptPage, type MessageBlock } from "@redbamboo/chat"
import { accumulateHistoryOverlays } from "../lib/discussion-transcript"
import { accumulateMessageContexts, type MessageContexts } from "../lib/message-context"
import type { DiscussionHistoryOverlay, DiscussionHistoryPageResponse, DiscussionInfo } from "../lib/types"

/** The records, overlays and contexts one contiguous stretch of a discussion is drawn from. */
export interface HistoryStretch {
  pager: DurableTranscriptPager
  overlays: Map<string, DiscussionHistoryOverlay>
  contexts: MessageContexts
}

/** A stretch opened at a message, away from the live end. Same object while nothing in it changed. */
export interface ReadingWindowState {
  key: string
  messages: MessageBlock[]
  hasEarlier: boolean
  isLoadingEarlier: boolean
  isLoadingLater: boolean
}

export interface ReadingWindowsHost {
  /** The live window as it is now, null while the discussion has no paged history to open a stretch of. */
  live: (id: string) => { sessionId: string | null; epoch: string | null; holds: (uid: string) => boolean } | null
  read: (id: string, direction: "around" | "before" | "after", at: string) => Promise<DiscussionHistoryPageResponse | null>
  project: (discussion: DiscussionInfo, stretch: HistoryStretch) => MessageBlock[]
  /** Makes the stretch and the live window one, when the stretch has reached it; false while it hasn't. */
  join: (id: string, stretch: HistoryStretch) => boolean
}

interface OpenStretch extends HistoryStretch {
  key: string
  sessionId: string | null
  reads: number
  loading: "before" | "after" | null
  messages: MessageBlock[]
}

const sessionOf = (data: DiscussionHistoryPageResponse) => data.discussion.sessionId ?? data.session?.id ?? null

/**
 * Reading far back: a second contiguous window per discussion, opened at a message and paged both ways. The
 * live window knows nothing of it and stays one run of records up to the newest; the two become one only when
 * this one has read forward as far as the live window's oldest record.
 */
export function useReadingWindows(host: ReadingWindowsHost) {
  const hostRef = useRef(host)
  hostRef.current = host
  const open = useRef(new Map<string, OpenStretch>())
  /** The latest opening asked for, so an answer that comes after another one is dropped. */
  const openings = useRef(new Map<string, number>())
  const counter = useRef(0)
  const [windows, setWindows] = useState<Record<string, ReadingWindowState>>({})

  const publish = useCallback((id: string, stretch: OpenStretch) => {
    const next: ReadingWindowState = {
      key: stretch.key, messages: stretch.messages, hasEarlier: stretch.pager.current().hasEarlier,
      isLoadingEarlier: stretch.loading === "before", isLoadingLater: stretch.loading === "after",
    }
    setWindows(previous => ({ ...previous, [id]: next }))
  }, [])

  const close = useCallback((id: string) => {
    openings.current.delete(id)
    if (!open.current.delete(id)) return
    setWindows(previous => {
      const { [id]: _closed, ...rest } = previous
      return rest
    })
  }, [])

  /** Takes a page's overlays and contexts and draws the stretch again. */
  const take = useCallback((stretch: OpenStretch, data: DiscussionHistoryPageResponse) => {
    stretch.overlays = accumulateHistoryOverlays(stretch.overlays, data.overlays)
    stretch.contexts = accumulateMessageContexts(stretch.contexts, data.messageContexts)
    stretch.messages = hostRef.current.project(data.discussion, stretch)
  }, [])

  /** Opens the discussion at a message; true once it is there to show, in the live window or in its own. */
  const openAt = useCallback(async (id: string, uid: string): Promise<boolean> => {
    const live = hostRef.current.live(id)
    if (live?.holds(uid)) {
      close(id)
      return true
    }
    const opening = ++counter.current
    openings.current.set(id, opening)
    const data = live && await hostRef.current.read(id, "around", uid).catch(() => null)
    if (openings.current.get(id) !== opening) return false
    const now = hostRef.current.live(id)
    const stretch: OpenStretch = {
      key: `${uid}:${opening}`, sessionId: data ? sessionOf(data) : null, pager: new DurableTranscriptPager(),
      overlays: new Map(), contexts: new Map(), reads: 0, loading: null, messages: [],
    }
    stretch.pager.startNewestPage(0)
    // The live window moved to another transcript meanwhile, or the server can't open one here: the caller
    // then searches back from the live end, so nothing may stand in front of it.
    if (!data || !now || data.page.direction !== "around" || data.page.epoch !== now.epoch || stretch.sessionId !== now.sessionId
      || !stretch.pager.commitNewestPage(0, toPersistedTranscriptPage(data.messages, data.page)).accepted) {
      close(id)
      return false
    }
    take(stretch, data)
    if (hostRef.current.join(id, stretch)) close(id)
    else {
      open.current.set(id, stretch)
      publish(id, stretch)
    }
    return true
  }, [close, publish, take])

  const readOn = useCallback(async (id: string, direction: "before" | "after"): Promise<void> => {
    const stretch = open.current.get(id)
    if (!stretch || stretch.loading || (direction === "before" && !stretch.pager.current().hasEarlier)) return
    const request = ++stretch.reads
    const cursor = direction === "before" ? stretch.pager.startOlderPage(request) : stretch.pager.startNewerPage(request)
    if (!cursor) return
    stretch.loading = direction
    publish(id, stretch)
    let failed: unknown
    const data = await hostRef.current.read(id, direction, cursor).catch(error => { failed = error; return null })
    if (open.current.get(id) !== stretch) return
    stretch.loading = null
    if (!data) {
      // A cursor of a transcript that moved on can't be read again; anything else can be retried.
      if (failed && typeof failed === "object" && "status" in failed && failed.status === 409) close(id)
      else publish(id, stretch)
      return
    }
    const page = toPersistedTranscriptPage(data.messages, data.page)
    const committed = sessionOf(data) === stretch.sessionId && (direction === "before"
      ? stretch.pager.prependOlderPage(request, cursor, page)
      : stretch.pager.appendNewerPage(request, cursor, page)).accepted
    if (!committed) {
      close(id)
      return
    }
    take(stretch, data)
    if (hostRef.current.join(id, stretch)) close(id)
    else publish(id, stretch)
  }, [close, publish, take])

  return useMemo(() => ({ windows, openAt, readOn, close }), [windows, openAt, readOn, close])
}
