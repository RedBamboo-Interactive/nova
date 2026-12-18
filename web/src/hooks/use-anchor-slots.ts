import { useCallback, useEffect, useRef, useState } from "react"
import { useUiEnvironment } from "@redbamboo/ui"
import {
  ANCHOR_STORAGE_KEY,
  NO_ANCHORS,
  assignSlot,
  firstFreeSlot,
  freeSlot,
  keepAnchors,
  parseAnchors,
  serializeAnchors,
  type AnchorSlots,
} from "../lib/anchor-slots"

export interface AnchorSlotsState {
  slots: AnchorSlots
  /** Puts the discussion in this slot; false when the slot is taken or the discussion already anchored. */
  assign: (slot: number, id: string) => boolean
  /** Puts the discussion in the first free slot; false when none is free or it is already anchored. */
  anchor: (id: string) => boolean
  free: (slot: number) => void
  /** Frees every slot whose discussion fails `keep`. */
  keep: (keep: (id: string) => boolean) => void
}

/**
 * The anchor slots of this device, kept in local storage under one versioned
 * key. Off (Float), nothing is read or written and no slot is ever assigned.
 */
export function useAnchorSlots(enabled: boolean): AnchorSlotsState {
  const environment = useUiEnvironment()
  const storage = enabled ? safeStorage(environment.window) : null
  const [slots, setSlots] = useState<AnchorSlots>(() => (storage ? parseAnchors(read(storage)) : NO_ANCHORS))
  const slotsRef = useRef(slots)
  slotsRef.current = slots
  const written = useRef(slots)

  useEffect(() => {
    if (!storage || written.current === slots) return
    written.current = slots
    try { storage.setItem(ANCHOR_STORAGE_KEY, serializeAnchors(slots)) } catch { /* storage full or blocked: the slots stay for this session */ }
  }, [slots, storage])

  const change = useCallback((next: (current: AnchorSlots) => AnchorSlots) => {
    const current = slotsRef.current
    const updated = enabled ? next(current) : current
    if (updated === current) return false
    slotsRef.current = updated
    setSlots(updated)
    return true
  }, [enabled])

  return {
    slots,
    assign: useCallback((slot, id) => change(current => assignSlot(current, slot, id)), [change]),
    anchor: useCallback(id => change(current => {
      const slot = firstFreeSlot(current)
      return slot === null ? current : assignSlot(current, slot, id)
    }), [change]),
    free: useCallback(slot => { change(current => freeSlot(current, slot)) }, [change]),
    keep: useCallback(keep => { change(current => keepAnchors(current, keep)) }, [change]),
  }
}

function safeStorage(window: Window): Storage | null {
  try { return window.localStorage } catch { return null }
}

function read(storage: Storage): string | null {
  try { return storage.getItem(ANCHOR_STORAGE_KEY) } catch { return null }
}
