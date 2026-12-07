import type { DiscussionInfo } from "./types.ts"

/**
 * A wrap_up click sends its message, then closes the discussion through the ordinary archive path once the turn it
 * started has completed. This is the pure step of that wait, from the discussion's status:
 * - sent: the message is on its way; the turn has not been seen running yet.
 * - working: the turn runs.
 * The turn counts as completed only after it was seen running and the discussion is idle again; a stopped, missing or
 * otherwise ended discussion cancels the wrap-up, because nothing says the outcome was recorded.
 */
export type WrapUpPhase = "sent" | "working"
export type WrapUpStep = { next: "wait"; phase: WrapUpPhase } | { next: "close" } | { next: "cancel" }

/** How long a sent wrap-up may wait for its turn to start before it is given up. */
export const WRAP_UP_START_TIMEOUT_MS = 120_000

export function wrapUpStep(phase: WrapUpPhase, status: DiscussionInfo["status"] | undefined): WrapUpStep {
  if (status === "thinking") return { next: "wait", phase: "working" }
  if (status === "idle") return phase === "working" ? { next: "close" } : { next: "wait", phase }
  return { next: "cancel" }
}

const PROMPT_SELECTOR = "[data-slot=question-card], [data-slot=permission-approval-card]"

/** Scrolls to and focuses the pending question or approval of the open discussion; false when none is on screen. */
export function focusPendingPrompt(root: ParentNode = document): boolean {
  const prompt = root.querySelector<HTMLElement>(PROMPT_SELECTOR)
  if (!prompt) return false
  prompt.scrollIntoView({ block: "center", behavior: "smooth" })
  const target = prompt.querySelector<HTMLElement>("button, input, textarea, [tabindex]") ?? prompt
  if (target === prompt && !prompt.hasAttribute("tabindex")) prompt.tabIndex = -1
  target.focus({ preventScroll: true })
  return true
}
