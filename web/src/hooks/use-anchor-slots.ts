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

const noSlots = () => NO_ANCHORS

/**
 * The anchor slots of this device: one module-level store, so the page and the panes service read and write
 * the same slots.
 */
export function useAnchorSlots(): AnchorSlotsState {
  const { document } = useUiEnvironment()
  const store = anchorStoreFor(document)
  const slots = useSyncExternalStore(store.subscribe, store.read, noSlots)
  return useMemo(() => ({
    slots, assign: store.assign, anchor: store.anchor, free: store.free, keep: store.keep,
  }), [slots, store])
}
