import { useLayoutEffect, useRef, useState, type DragEvent } from "react"
import { DockDropIndicator, type DockDropCandidate } from "@redbamboo/ui"
import { ANCHOR_ICON } from "../../lib/anchor-slots"
import { useUiText } from "../../localization"
import { windowDiscussionTransfer } from "../../lib/discussion-panel-transfer"

export function DiscussionWindowGrip({ discussionId, discussionTitle, onMoved }: { discussionId: string; discussionTitle: string; onMoved: () => void }) {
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
        transfer.start(event.dataTransfer, discussionId, onMoved, discussionTitle)
        const image = event.currentTarget.ownerDocument.createElement("canvas")
        image.width = image.height = 1
        event.dataTransfer.setDragImage(image, 0, 0)
      }}
      onDragEnd={() => transfer.end()}
    >
      <i aria-hidden="true" className="ph-bold ph-dots-six-vertical" />
    </span>
  )
}

type WindowDropPreview = {
  x: number
  y: number
  title?: string
  target: DockDropCandidate<"zone:right">
}

export function DiscussionWindowDropPreview({ preview }: { preview: WindowDropPreview }) {
  const { t } = useUiText()
  // An older shell can still receive the drag without the shared indicator export.
  if (typeof DockDropIndicator !== "function") {
    return (
      <div role="status" data-slot="discussion-window-drop"
        className="pointer-events-none absolute inset-y-3 right-3 z-30 flex w-[min(40%,24rem)] items-center justify-center rounded-xl border-2 border-accent-teal-a50 bg-accent-teal-a15 px-4 text-center text-sm text-contrast">
        {preview.title || t("dropDiscussionToDock")}
      </div>
    )
  }
  return (
    <>
      <span role="status" className="sr-only">{t("dropDiscussionToDock")}</span>
      <DockDropIndicator x={preview.x} y={preview.y} title={preview.title || t("discussion")}
        icon={<i aria-hidden="true" className={ANCHOR_ICON} />} candidates={[]}
        active={{ ...preview.target, label: t("dock") }} describeTarget={target => target} />
    </>
  )
}

export function useDiscussionWindowDrop(enabled: boolean, accept: (id: string) => boolean) {
  const [preview, setPreview] = useState<WindowDropPreview | null>(null)
  const handler = useRef<(id: string) => boolean>(() => false)
  useLayoutEffect(() => {
    if (enabled) windowDiscussionTransfer()
    else setPreview(null)
    handler.current = enabled ? accept : () => false
    return () => { handler.current = () => false }
  }, [accept, enabled])

  return {
    preview: enabled ? preview : null,
    onDragOver(event: DragEvent<HTMLDivElement>) {
      const transfer = enabled ? windowDiscussionTransfer() : null
      if (!transfer?.canDrop(event.dataTransfer)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = "move"
      const { clientX, clientY, currentTarget } = event
      const { left, right, top, width, height } = currentTarget.getBoundingClientRect()
      const previewWidth = Math.min(width * .4, 384)
      setPreview({
        x: clientX,
        y: clientY,
        title: transfer.previewTitle(event.dataTransfer),
        target: {
          target: "zone:right",
          label: "",
          hit: { left, top, width, height },
          preview: { left: right - previewWidth - 12, top: top + 12, width: previewWidth, height: height - 24 },
        },
      })
    },
    onDragLeave(event: DragEvent<HTMLDivElement>) {
      const next = event.relatedTarget
      if (!next || !("nodeType" in next) || !event.currentTarget.contains(next as Node)) setPreview(null)
    },
    onDrop(event: DragEvent<HTMLDivElement>) {
      setPreview(null)
      const transfer = enabled ? windowDiscussionTransfer() : null
      if (!transfer?.canDrop(event.dataTransfer)) return
      event.preventDefault()
      event.stopPropagation()
      transfer.drop(event.dataTransfer, id => handler.current(id))
    },
  }
}
