import type { GoToMessageOptions, TimelineItem } from "@redbamboo/chat"

/** Shape of `GET /api/apps/nova/discussions/{id}/outline`. */
export interface DiscussionOutline {
  items: {
    /** Null on messages stored before messages had an id: nothing can go to them. */
    messageUid?: string | null
    timestamp: string
    preview: string
    images: string[]
    imageCount: number
    steps: number
    words: number
  }[]
}

export const outlinePath = (discussionId: string) => `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/outline`

export function toTimelineItems(outline: DiscussionOutline): TimelineItem[] {
  return outline.items.flatMap(({ messageUid, timestamp, preview, images, imageCount, steps, words }) =>
    messageUid ? [{ uid: messageUid, timestamp, preview, images, imageCount, steps, words }] : [])
}

/** The outline knows the message exists, so the search reads as far back as it takes. It lands at the top, to read on. */
export const OWN_MESSAGE_JUMP: GoToMessageOptions = { align: "start", maxPages: 400 }
