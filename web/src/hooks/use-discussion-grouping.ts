import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { api } from "../lib/api"
import { groupingAutoRetryDelayMs, groupingFailureVisible, groupingInputKey, groupingStillVisible, type DiscussionGroupingView } from "../lib/discussion-grouping"
import { isDiscussionArchivePending } from "../lib/discussion-list-store"
import type { DiscussionInfo } from "../lib/types"

const UNREACHABLE_RETRY_SECONDS = 30
const REFRESH_DEBOUNCE_MS = 600

/** Keep one refresh alive through list changes. Disabling or unmounting still cancels it. */
export function useDiscussionGrouping(enabled: boolean, discussions: DiscussionInfo[]) {
  const [view, setView] = useState<DiscussionGroupingView | null>(null)
  const [loading, setLoading] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [retryPending, setRetryPending] = useState(false)
  const control = useRef<{ listChanged: () => void; retry: () => void } | null>(null)
  const inputKey = groupingInputKey(discussions)
  const latest = useRef({ inputKey, discussions })
  latest.current = { inputKey, discussions }

  useEffect(() => {
    setLoading(false)
    setUnavailable(false)
    setRetryPending(false)
    if (!enabled) return

    const abort = new AbortController()
    let failures = 0
    let checkedKey: string | undefined
    let busy = false
    let manual = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const accept = (result: DiscussionGroupingView) => {
      if (abort.signal.aborted) return false
      if (groupingStillVisible(result, latest.current.discussions, isDiscussionArchivePending)) setView(result)
      return true
    }

    const settle = (retryAfterSeconds = 0, newFailure = false, deferred = false) => {
      if (abort.signal.aborted) return
      busy = false
      setLoading(false)
      // When another tab started the cooldown, this request never spent the manual attempt.
      manual = deferred && manual
      setRetryPending(manual)
      if (retryAfterSeconds > 0) {
        if (newFailure || failures === 0) failures++
        setUnavailable(groupingFailureVisible(failures))
        const delay = manual
          ? (retryAfterSeconds + 1) * 1000
          : groupingAutoRetryDelayMs(failures, retryAfterSeconds)
        if (delay !== null) {
          timer = setTimeout(() => {
            timer = undefined
            start()
          }, delay)
        }
      } else {
        failures = 0
        setUnavailable(false)
        if (checkedKey !== latest.current.inputKey) start()
      }
    }

    const refresh = async () => {
      checkedKey = latest.current.inputKey
      setLoading(true)
      try {
        const result = await api.post<DiscussionGroupingView>("/api/apps/nova/discussion-groups/refresh", undefined, abort.signal)
        if (!accept(result)) return
        if (result.fingerprint === result.sourceFingerprint) settle()
        else settle(result.retryAfterSeconds, result.attemptFailed !== false, result.attemptFailed === false)
      } catch {
        settle(UNREACHABLE_RETRY_SECONDS, true)
      }
    }

    const start = async () => {
      busy = true
      checkedKey = latest.current.inputKey
      try {
        const cached = await api.get<DiscussionGroupingView>("/api/apps/nova/discussion-groups", abort.signal)
        if (!accept(cached)) return
        if (cached.fingerprint === cached.sourceFingerprint) {
          settle()
        } else if (cached.retryAfterSeconds > 0) {
          settle(cached.retryAfterSeconds, false, true)
        } else {
          timer = setTimeout(() => {
            timer = undefined
            void refresh()
          }, REFRESH_DEBOUNCE_MS)
        }
      } catch {
        settle(UNREACHABLE_RETRY_SECONDS, true)
      }
    }

    control.current = {
      listChanged: () => {
        if (!busy && timer === undefined && checkedKey !== latest.current.inputKey) void start()
      },
      retry: () => {
        if (busy || manual) return
        manual = true
        setRetryPending(true)
        if (timer === undefined) void start()
      },
    }
    void start()
    return () => {
      control.current = null
      clearTimeout(timer)
      abort.abort()
    }
  }, [enabled])

  useEffect(() => { control.current?.listChanged() }, [inputKey])
  const retry = useCallback(() => control.current?.retry(), [])
  const visible = useMemo(() => enabled && view && groupingStillVisible(view, discussions, isDiscussionArchivePending) ? view : null,
    [enabled, view, discussions])
  return { view: visible, loading, unavailable, retryPending, retry }
}
