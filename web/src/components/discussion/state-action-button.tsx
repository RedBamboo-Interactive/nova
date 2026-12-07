import { Button } from "@redbamboo/ui"
import type { StateAction } from "../../lib/discussion-state"

const ICONS: Record<StateAction["kind"], string> = {
  answer: "ph-bold ph-arrow-down",
  open_discussion: "ph-bold ph-arrow-square-out",
  open_session: "ph-bold ph-arrow-square-out",
  retry: "ph-bold ph-arrow-clockwise",
  send: "ph-bold ph-play",
  wrap_up: "ph-bold ph-archive",
}

/**
 * The one button of a your-turn or Done discussion. Its label names the concrete next step (never "Continue"), with
 * no message preview, edit pencil or tooltip of the message beside it. It is @redbamboo/ui's secondary button, which
 * the cozy layer renders as glass; its icon takes the state's colour (teal, or red for a failure).
 * Just the button, one row high, so it can be handed to the activity row's action slot as it is.
 */
export function StateActionButton({ action, color, busy = false, onRun }: {
  action: StateAction
  /** The state's colour, for the icon. */
  color?: string
  busy?: boolean
  onRun: (action: StateAction) => void
}) {
  return (
    <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => onRun(action)}
      data-action-kind={action.kind} className="max-w-full shrink-0">
      <i aria-hidden="true" className={`${ICONS[action.kind]} text-xs`} style={color ? { color } : undefined} />
      <span className="truncate">{action.label}</span>
    </Button>
  )
}
