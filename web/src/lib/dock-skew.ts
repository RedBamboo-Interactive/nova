// Type-only import: node tests load this module without the UI package.
import type { useDockDragSource } from "@redbamboo/ui"

/**
 * The host shares `@redbamboo/ui` with Nova through module federation, and a
 * host older than Nova's packages gives `undefined` for an export it does not
 * have. Calling it would take all of Nova down, so each newer hook is chosen
 * once, at module scope (hook order stays the same for every render), with an
 * inert stand-in when the host lacks it.
 */
export type DockDragSourceHook = typeof useDockDragSource

export interface HookChoice<H> {
  hook: H
  /** False when the host lacks the hook and the stand-in runs instead. */
  available: boolean
}

export function chooseHook<H extends (...args: never[]) => unknown>(candidate: unknown, fallback: H): HookChoice<H> {
  return typeof candidate === "function" ? { hook: candidate as H, available: true } : { hook: fallback, available: false }
}

const startNothing = () => {}

/** Calls no hooks and returns a pointer-down handler that never starts a drag. */
export const inertDockDragSource: DockDragSourceHook = () => startNothing
