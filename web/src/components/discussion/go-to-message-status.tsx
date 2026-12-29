import { useUiText } from "../../localization"

/** Shown over a chat from the click until the message is on screen, while earlier history is read for it. */
export function GoToMessageStatus({ className }: { className: string }) {
  const { t: uiText } = useUiText()
  return (
    <div
      role="status"
      data-slot="go-to-message-status"
      className={`pointer-events-none absolute left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-overlay-10 bg-popover px-3 py-1.5 text-xs text-text-muted shadow-md ${className}`}
    >
      <i aria-hidden="true" className="ph-bold ph-spinner animate-spin" />
      {uiText("loadingEarlierMessages")}
    </div>
  )
}
