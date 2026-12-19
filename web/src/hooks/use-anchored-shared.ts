import { useMemo } from "react"
import type { AnchoredPaneShared } from "../panels/AnchoredPane"

/**
 * What every anchored pane shares, as one object that keeps its identity until a field changes. The
 * fields are the page's or the panes service's own stable values (the list, the runtime's callbacks,
 * the environment hooks), so a render of the host for one discussion's streamed event hands every pane
 * the same props and a memoised pane does not re-render.
 */
export function useAnchoredShared(input: AnchoredPaneShared): AnchoredPaneShared {
  // The keys are fixed by the type, so the dependency list never changes length.
  return useMemo(() => input, Object.values(input))
}
