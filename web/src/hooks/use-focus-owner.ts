import { useEffect } from "react"
import { useSyncExternalStore } from "react"
import { useUiEnvironment } from "@redbamboo/ui"
import { focusOwnerStore, type FocusOwnerState } from "../lib/focus-owner"

export function useFocusOwner(): FocusOwnerState {
  return useSyncExternalStore(focusOwnerStore.subscribe, focusOwnerStore.getSnapshot, focusOwnerStore.getSnapshot)
}

/** The page's centre chat is mounted for as long as the calling component is. */
export function useCentreMounted(active: boolean): void {
  useEffect(() => (active ? focusOwnerStore.mountCentre() : undefined), [active])
}

/** The panes host releases ownership on a press or focus outside Nova's panes while no centre is mounted. */
export function useReleaseFocusOutsidePanes(): void {
  const { document } = useUiEnvironment()
  useEffect(() => focusOwnerStore.watch(document), [document])
}
