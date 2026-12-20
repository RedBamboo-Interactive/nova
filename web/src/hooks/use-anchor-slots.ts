import { useMemo, useSyncExternalStore } from "react"
import { useUiEnvironment } from "@redbamboo/ui"
import { anchorStoreFor } from "../lib/anchor-slot-store"
import { NO_ANCHORS, type AnchorSlots } from "../lib/anchor-slots"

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

const noSubscribe = () => () => {}
const noSlots = () => NO_ANCHORS
const refuse = () => false
const nothing = () => {}

const OFF = { assign: refuse, anchor: refuse, free: nothing, keep: nothing }

/**
 * The anchor slots of this device: one module-level store, so the page and the panes service read and write
 * the same slots. Off (Float), nothing is read or written and no slot is ever assigned.
 */
export function useAnchorSlots(enabled: boolean): AnchorSlotsState {
  const { document } = useUiEnvironment()
  const store = anchorStoreFor(document)
  const slots = useSyncExternalStore(
    enabled ? store.subscribe : noSubscribe,
    enabled ? store.read : noSlots,
    noSlots,
  )
  return useMemo(() => ({
    slots,
    ...(enabled ? { assign: store.assign, anchor: store.anchor, free: store.free, keep: store.keep } : OFF),
  }), [slots, enabled, store])
}
