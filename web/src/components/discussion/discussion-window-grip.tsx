import { useLayoutEffect, useRef, useState, type DragEvent } from "react"
import { useUiText } from "../../localization"
import { windowDiscussionTransfer } from "../../lib/discussion-panel-transfer"

export function DiscussionWindowGrip({ discussionId, onMoved }: { discussionId: string; onMoved: () => void }) {
  const { t } = useUiText()
  const transfer = windowDiscussionTransfer()
  if (!transfer) return null
  const title = t("moveDiscussionBetweenWindows")
  return (
    <span
      data-slot="discussion-window-grip"
      data-dock-no-drag
      draggable
      role="img"
      aria-label={title}
      title={title}
      className="inline-flex h-6 w-6 shrink-0 cursor-grab select-none items-center justify-center rounded text-text-muted hover:bg-overlay-10 hover:text-contrast active:cursor-grabbing"
      onDragStart={event => {
        event.stopPropagation()
        transfer.start(event.dataTransfer, discussionId, onMoved)
      }}
      onDragEnd={() => transfer.end()}
    >
      <i aria-hidden="true" className="ph-bold ph-dots-six-vertical" />
    </span>
  )
}

export function useDiscussionWindowDrop(enabled: boolean, accept: (id: string) => boolean) {
  const [show, setShow] = useState(false)
  const handler = useRef<(id: string) => boolean>(() => false)
  useLayoutEffect(() => {
    handler.current = enabled ? accept : () => false
    return () => { handler.current = () => false }
  }, [accept, enabled])

  return {
    show: enabled && show,
    onDragOver(event: DragEvent<HTMLDivElement>) {
      if (!enabled || !windowDiscussionTransfer()?.canDrop(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = "move"
      setShow(true)
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      const next = event.relatedTarget
      if (!next || !("nodeType" in next) || !event.currentTarget.contains(next as Node)) setShow(false)
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      setShow(false)
      const transfer = enabled ? windowDiscussionTransfer() : null
      if (!transfer?.canDrop(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      transfer.drop(event.dataTransfer, id => handler.current(id))
    },
  }
}
