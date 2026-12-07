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
 * The one button of a your-turn or Done discussion. Its label names the concrete next step (never "Continue"); it is
 * @redbamboo/ui's secondary button, with no message preview, edit pencil or tooltip of the message beside it. It is
 * just the button (compact, one row high, no wrapper or padding) so it can be handed to the activity row's action
 * slot as it is.
 */
export function StateActionButton({ action, busy = false, onRun }: {
  action: StateAction
  busy?: boolean
  onRun: (action: StateAction) => void
}) {
  return (
    <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => onRun(action)}
      data-slot="discussion-state-action" data-action-kind={action.kind} className="max-w-full shrink-0">
      <i aria-hidden="true" className={`${ICONS[action.kind]} text-xs`} />
      <span className="truncate">{action.label}</span>
    </Button>
  )
}
