import { useSyncExternalStore } from "react"
import type { DiscussionSurfacesState, DiscussionSurfacesStore } from "../lib/discussion-surfaces"

/** Which discussion each surface of this window is open for. */
export function useDiscussionSurfaces(store: DiscussionSurfacesStore): DiscussionSurfacesState {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}
