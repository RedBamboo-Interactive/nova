import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { api } from "../lib/api"
import { createGroupingRefresh, groupingInputKey, groupingStillVisible, type DiscussionGroupingView } from "../lib/discussion-grouping"
import { isDiscussionArchivePending } from "../lib/discussion-list-store"
import type { DiscussionInfo } from "../lib/types"

/** Keep one refresh alive through list changes. Disabling or unmounting still cancels it. */
export function useDiscussionGrouping(enabled: boolean, discussions: DiscussionInfo[]) {
  const [view, setView] = useState<DiscussionGroupingView | null>(null)
  const [loading, setLoading] = useState(false)
  const [unavailable, setUnavailable] = useState(false)
  const [retryPending, setRetryPending] = useState(false)
  const control = useRef<ReturnType<typeof createGroupingRefresh> | null>(null)
  const inputKey = groupingInputKey(discussions)
  const latest = useRef({ inputKey, discussions })
  latest.current = { inputKey, discussions }

  useEffect(() => {
    setLoading(false)
    setUnavailable(false)
    setRetryPending(false)
    if (!enabled) return

    const refresh = createGroupingRefresh({
      read: signal => api.get<DiscussionGroupingView>("/api/apps/nova/discussion-groups", signal),
      refresh: signal => api.post<DiscussionGroupingView>("/api/apps/nova/discussion-groups/refresh", undefined, signal),
      inputKey: () => latest.current.inputKey,
      accept: result => {
        if (groupingStillVisible(result, latest.current.discussions, isDiscussionArchivePending)) setView(result)
      },
      setLoading,
      setUnavailable,
      setRetryPending,
    })
    control.current = refresh
    refresh.start()
    return () => {
      control.current = null
      refresh.dispose()
    }
  }, [enabled])

  useEffect(() => { control.current?.listChanged() }, [inputKey])
  const retry = useCallback(() => control.current?.retry(), [])
  const visible = useMemo(() => enabled && view && groupingStillVisible(view, discussions, isDiscussionArchivePending) ? view : null,
    [enabled, view, discussions])
  return { view: visible, loading, unavailable, retryPending, retry }
}
