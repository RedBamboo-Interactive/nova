import { createContext, type MutableRefObject } from "react"

export type SelectDiscussion = (id: string) => void

/**
 * The mounted chat's own way of opening a discussion, for commands registered above it. The chat fills it
 * while it is on screen; it is empty on Nova's other routes.
 *
 * A bare navigate() is not a substitute: the router commits it as a transition, so nothing on screen changes
 * until the whole destination transcript has rendered, and any streaming update can push that back further.
 */
export const DiscussionSelectorContext = createContext<MutableRefObject<SelectDiscussion | null> | null>(null)
