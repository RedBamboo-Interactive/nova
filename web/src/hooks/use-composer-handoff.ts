import { useEffect, type RefObject } from "react"
import { shouldAutoFocusComposer } from "@redbamboo/chat"
import { useUiEnvironment } from "@redbamboo/ui"
import { attachToComposer, composerHandoffs, focusComposer } from "../lib/composer-handoff"

/** The dock shows a new panel within a frame or two; after this many, the person has moved on. */
const FOCUS_FRAMES = 30

/** Once the discussion's composer is on screen, gives it the files waiting for it, and the focus. */
export function useComposerHandoff(discussionId: string | null, root: RefObject<HTMLElement | null>, composerShown: boolean): void {
  const environment = useUiEnvironment()
  useEffect(() => {
    const pane = root.current
    if (!discussionId || !composerShown || !pane) return
    const files = composerHandoffs.take(discussionId)
    if (!files) return
    attachToComposer(pane, files)
    // The person asked to write here, so this holds even for a pane that takes no focus on its own. A phone's
    // keyboard still waits for a tap, as everywhere.
    if (!shouldAutoFocusComposer(environment.window)) return
    let frame = 0
    let frames = 0
    const focus = () => {
      if (!focusComposer(pane) && frames++ < FOCUS_FRAMES) frame = environment.window.requestAnimationFrame(focus)
    }
    focus()
    return () => environment.window.cancelAnimationFrame(frame)
  }, [composerShown, discussionId, environment.window, root])
}
