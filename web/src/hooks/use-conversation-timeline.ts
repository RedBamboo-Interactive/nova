import { useEffect, useMemo, useState } from "react"
import type { ConversationTimelineOptions, TimelineItem } from "@redbamboo/chat"
import { api } from "../lib/api"
import { outlinePath, toTimelineItems, type DiscussionOutline } from "../lib/discussion-outline"

/**
 * The timeline of a discussion for ChatPanel. The outline is read when the discussion opens and again whenever a turn
 * starts or settles; in between the loaded messages keep the timeline current. A failed read keeps the last outline
 * and, without one, leaves the timeline to the loaded messages.
 */
export function useConversationTimeline({ discussionId, sessionId, isStreaming, visible, focused, onGoToMessage }: {
  discussionId: string | null
  sessionId: string | null | undefined
  isStreaming: boolean
  visible: boolean
  /** The pane that owns the keyboard: only its keys work. */
  focused: boolean
  onGoToMessage: (uid: string) => void
}): ConversationTimelineOptions {
  const key = discussionId && sessionId ? `${discussionId}:${sessionId}` : null
  const [read, setRead] = useState<{ key: string; items: TimelineItem[] } | null>(null)
  useEffect(() => {
    if (!key || !discussionId) return
    const request = new AbortController()
    api.get<DiscussionOutline>(outlinePath(discussionId), request.signal).then(
      outline => { if (!request.signal.aborted) setRead({ key, items: toTimelineItems(outline) }) },
      () => {},
    )
    return () => request.abort()
  }, [key, discussionId, isStreaming])

  const outline = read && read.key === key ? read.items : null
  return useMemo(() => ({
    outline, visible, onGoToMessage, shortcutGroup: focused ? "Discussions" : undefined,
  }), [focused, onGoToMessage, outline, visible])
}
