import { ExternalStore } from "./external-store.ts"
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
} from "./anchor-slots.ts"

/**
 * The anchor slots of this device, shared by everything in the window that reads or writes them (the page's
 * drag sources and row menu, the panes service). Kept in local storage under one versioned key, written
 * with every change. Storage is read once, on first use.
 */
export class AnchorSlotStore extends ExternalStore<AnchorSlots> {
  private loaded = false
  private readonly storage: () => Storage | null

  constructor(storage: () => Storage | null) {
    super(NO_ANCHORS)
    this.storage = storage
  }

  readonly read = (): AnchorSlots => {
    this.load()
    return this.getSnapshot()
  }

  /** Puts the discussion in this slot; false when the slot is taken or the discussion already anchored. */
  readonly assign = (slot: number, id: string): boolean => this.change(current => assignSlot(current, slot, id))

  /** Puts the discussion in the first free slot; false when none is free or it is already anchored. */
  readonly anchor = (id: string): boolean => this.change(current => {
    const slot = firstFreeSlot(current)
    return slot === null ? current : assignSlot(current, slot, id)
  })

  readonly free = (slot: number): void => { this.change(current => freeSlot(current, slot)) }

  /** Frees every slot whose discussion fails `keep`. */
  readonly keep = (keep: (id: string) => boolean): void => { this.change(current => keepAnchors(current, keep)) }

  private change(next: (current: AnchorSlots) => AnchorSlots): boolean {
    const current = this.read()
    const updated = next(current)
    if (updated === current) return false
    this.set(updated)
    try { this.storage()?.setItem(ANCHOR_STORAGE_KEY, serializeAnchors(updated)) } catch { /* storage full or blocked: the slots stay for this session */ }
    return true
  }

  private load() {
    if (this.loaded) return
    this.loaded = true
    let raw: string | null = null
    try { raw = this.storage()?.getItem(ANCHOR_STORAGE_KEY) ?? null } catch { /* unreadable: no anchors */ }
    this.set(parseAnchors(raw))
  }
}

function localStorageOrNull(): Storage | null {
  try { return typeof window === "undefined" ? null : window.localStorage } catch { return null }
}

export const anchorSlotStore = new AnchorSlotStore(localStorageOrNull)

const secondaryAnchorSlotStore = new AnchorSlotStore(() => {
  try { return typeof window === "undefined" ? null : window.sessionStorage } catch { return null }
})

/** The primary's pinned discussions stay on this device. Explicitly docked
 * panels in a secondary window belong to that window and survive its reload. */
export function anchorStoreFor(document: Document): AnchorSlotStore {
  return document.documentElement.dataset.leafWindow === "secondary" ? secondaryAnchorSlotStore : anchorSlotStore
}
