import { useEffect, useMemo, useState } from "react"
import type { DiscussionUsage } from "@redbamboo/chat"
import { api } from "../lib/api"
import { toDiscussionUsage, type DiscussionCost } from "../lib/discussion-usage"

/**
 * The discussion's usage, its delegations included, fetched while the session info is open:
 * undefined while loading (or closed), null when the read failed.
 */
export function useDiscussionUsage(discussionId: string | undefined, sessionId: string | null | undefined, open: boolean):
  DiscussionUsage | null | undefined {
  const key = open && discussionId ? JSON.stringify([discussionId, sessionId]) : null
  const [snapshot, setSnapshot] = useState<{ key: string; cost: DiscussionCost | null }>()
  useEffect(() => {
    if (!key || !discussionId) {
      setSnapshot(undefined)
      return
    }

    const request = new AbortController()
    const settle = (cost: DiscussionCost | null) => {
      if (!request.signal.aborted) setSnapshot({ key, cost })
    }
    api.get<DiscussionCost>(`/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/usage`, request.signal)
      .then(settle, () => settle(null))
    return () => request.abort()
  }, [key, discussionId])

  const cost = snapshot?.key === key ? snapshot.cost : undefined
  return useMemo(() => cost && toDiscussionUsage(cost), [cost])
}
