import type { DiscussionListLoadState } from "./discussion-list-store.ts"

export interface NovaChatBootInputs {
  listLoadState: DiscussionListLoadState
  /** The route asks for a discussion the runtime has not selected yet. */
  selectionPending: boolean
  /** A deep-linked discussion outside the list is being looked up. */
  resolvingDiscussion: boolean
  /** The Journal covers the centre, so no transcript is on screen. */
  journalOpen: boolean
  activeDiscussionId: string | null
  /** The selected discussion's first history page has loaded or failed. */
  historySettled: boolean
}

/**
 * Whether Nova's chat would first appear as spinners: the discussion list, the selection the route
 * implies, and the selected discussion's first page. Every input settles on failure. Live streams,
 * websockets and voice are deliberately absent: nothing that can hang may hold the reveal.
 */
export function isNovaChatBootPending(inputs: NovaChatBootInputs): boolean {
  if (inputs.listLoadState === "loading" || inputs.selectionPending || inputs.resolvingDiscussion) return true
  if (inputs.journalOpen || !inputs.activeDiscussionId) return false
  return !inputs.historySettled
}
