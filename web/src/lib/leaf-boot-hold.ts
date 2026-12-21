import { useLayoutEffect, useRef } from "react"

/**
 * RedLeaf's boot curtain (`#leaf-boot`, painted by the shell's index.html) stays up until the shell lifts it.
 * A plugin that must not be revealed half-built asks the shell to wait through DOM events on `window`,
 * so there is no package dependency and a shell without the curtain ignores them:
 *
 * - `leaf:boot-hold` `{ id }` starts a wait, `leaf:boot-release` `{ id }` ends it.
 * - `<html data-leaf-boot>` is `"pending"` while the curtain is up and `"done"` once the lift starts.
 * - Holds count only when sent during the commit that mounts the component, and the shell never waits
 *   more than 2500 ms after the first route commit whatever is open. A hold is a courtesy, never a lock.
 */
export const LEAF_BOOT_HOLD_EVENT = "leaf:boot-hold"
export const LEAF_BOOT_RELEASE_EVENT = "leaf:boot-release"
/** Our own ceiling, matching the shell's, in case a release path is missed. */
export const LEAF_BOOT_HOLD_TIMEOUT_MS = 2500

interface BootDocument { documentElement?: { dataset?: { leafBoot?: string } } }
interface BootWindow { dispatchEvent?: (event: Event) => boolean }

function bootDocument(): BootDocument | undefined {
  return typeof document === "undefined" ? undefined : document as unknown as BootDocument
}

/** True while the shell's boot curtain is up. False on shells without one (the attribute is absent). */
export function isLeafBootPending(): boolean {
  return bootDocument()?.documentElement?.dataset?.leafBoot === "pending"
}

function dispatch(type: string, id: string) {
  const target = typeof window === "undefined" ? undefined : window as unknown as BootWindow
  if (typeof target?.dispatchEvent !== "function" || typeof CustomEvent !== "function") return
  target.dispatchEvent(new CustomEvent(type, { detail: { id } }))
}

// One shell-side hold per id, however many components (or StrictMode's repeated effects) ask for it.
const counts = new Map<string, number>()
const sent = new Set<string>()

function acquire(id: string): () => void {
  counts.set(id, (counts.get(id) ?? 0) + 1)
  if (!sent.has(id)) {
    sent.add(id)
    dispatch(LEAF_BOOT_HOLD_EVENT, id)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (counts.get(id) ?? 1) - 1
    if (left > 0) {
      counts.set(id, left)
      return
    }
    counts.delete(id)
    // StrictMode unmounts and remounts effects within the same commit. Releasing synchronously would
    // let the shell lift the curtain between the two; a microtask lets the remount keep the hold.
    queueMicrotask(() => {
      if (counts.has(id) || !sent.has(id)) return
      sent.delete(id)
      dispatch(LEAF_BOOT_RELEASE_EVENT, id)
    })
  }
}

interface HoldState {
  /** Decided in the mounting commit: was there a curtain to hold, and did we need it? */
  eligible?: boolean
  /** Ready, timed out or otherwise finished: never hold again for this mount. */
  finished: boolean
  deadline: number
}

/**
 * Keeps the boot curtain up while `pending`, from the commit that mounts the caller.
 * Releases when `pending` turns false, on unmount, and after {@link LEAF_BOOT_HOLD_TIMEOUT_MS}.
 * A hold is only taken if the curtain is up and `pending` is true when the caller mounts; once
 * released it is never taken again by the same mount. A no-op on shells without the curtain.
 */
export function useLeafBootHold(id: string, pending: boolean): void {
  const state = useRef<HoldState | null>(null)
  useLayoutEffect(() => {
    const hold = state.current ??= { finished: false, deadline: Date.now() + LEAF_BOOT_HOLD_TIMEOUT_MS }
    hold.eligible ??= pending && isLeafBootPending()
    if (!hold.eligible || hold.finished) return
    if (!pending) {
      hold.finished = true
      return
    }
    const release = acquire(id)
    const timer = setTimeout(() => {
      hold.finished = true
      release()
    }, Math.max(0, hold.deadline - Date.now()))
    return () => {
      clearTimeout(timer)
      release()
    }
  }, [id, pending])
}

/** Test-only: forget every hold. */
export function resetLeafBootHolds(): void {
  counts.clear()
  sent.clear()
}
