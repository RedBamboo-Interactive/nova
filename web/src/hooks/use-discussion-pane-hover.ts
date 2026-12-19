import { useCallback, useLayoutEffect, useRef, type PointerEvent, type RefObject } from "react"

const DISCUSSION_ROW = "[data-discussion-id][data-discussion-type]"
const PANE_SURFACE = '[data-slot="dock-panel-surface"]'

/** Mirrors a mouse hover across the dock without updating chat or keyboard ownership. */
export function useDiscussionPaneHover(
  centre: RefObject<HTMLDivElement | null>,
  centreId: string | null,
  anchoredIds: ReadonlySet<string>,
) {
  const hoveredRow = useRef<HTMLElement | null>(null)
  const effects = useRef<Animation[]>([])

  const clear = useCallback(() => {
    for (const effect of effects.current) effect.cancel()
    effects.current = []
  }, [])

  const highlight = useCallback((row: HTMLElement | null) => {
    clear()
    const id = row?.dataset.discussionId
    if (!row?.isConnected || !id) return

    // The pinned pane and its header are portalled separately by the dock. Paint
    // their shared shell surface, which lies outside Nova's scoped stylesheet.
    const anchor = anchoredIds.has(id)
      ? row.ownerDocument.querySelector(`[data-slot="nova-anchored-pane"][data-discussion-id="${CSS.escape(id)}"]`)
      : null
    const surface = anchor?.closest(PANE_SURFACE)
      ?? (id === centreId ? centre.current?.querySelector('[data-slot="chat-panel"]') : null)
    if (!surface?.checkVisibility({ visibilityProperty: true })) return

    const header = surface.querySelector(anchor
      ? ':scope > [data-slot="dock-group-header"]'
      : '[data-slot="nova-centre-header"] [data-slot="panel-header"]')
    const options: KeyframeAnimationOptions = { duration: 0, fill: "forwards" }
    // A cancellable effect needs no inline style reset and never shifts the layout.
    effects.current.push(surface.animate({
      outline: "1px solid color-mix(in srgb, var(--contrast) 66%, transparent)",
      outlineOffset: "-1px",
    }, options))
    if (header) {
      const tint = "color-mix(in srgb, var(--contrast) 8%, transparent)"
      effects.current.push(header.animate({ backgroundImage: `linear-gradient(${tint}, ${tint})` }, options))
    }
  }, [anchoredIds, centre, centreId, clear])

  useLayoutEffect(() => {
    highlight(hoveredRow.current)
    return clear
  }, [highlight, clear])

  return useCallback((event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== "mouse") return
    const target = (event.type === "pointerout" ? event.relatedTarget : event.target) as Element | null
    const row = target?.closest?.<HTMLElement>(DISCUSSION_ROW)
    const next = row && event.currentTarget.contains(row) ? row : null
    if (hoveredRow.current === next) return
    hoveredRow.current = next
    highlight(next)
  }, [highlight])
}
