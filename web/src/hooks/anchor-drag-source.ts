import { useDockDragSource } from "@redbamboo/ui"
import { chooseHook, inertDockDragSource } from "../lib/dock-skew"

// A host older than Nova's packages lacks the dock's external drag: anchors are then unavailable, not fatal.
// Chosen once here, so every render calls the same hook.
const anchorDragSource = chooseHook(useDockDragSource, inertDockDragSource)
export const useAnchorDragSource = anchorDragSource.hook
export const anchorsAvailable = anchorDragSource.available
