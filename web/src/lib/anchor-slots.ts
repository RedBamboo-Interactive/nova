/**
 * Anchored panes: discussions pinned in dock panels beside the centre.
 *
 * Three slots, each a dock panel `nova:anchor:<slot>`. A slot holds one
 * discussion id or nothing; a discussion sits in at most one slot. The slots
 * are per device (local storage, one versioned key); where each panel sits is
 * the dock's own saved layout.
 */
export const ANCHOR_SLOT_COUNT = 3
export const ANCHOR_STORAGE_KEY = "nova-anchors"
export const ANCHOR_ICON = "ph-fill ph-push-pin"
const ANCHOR_STORAGE_VERSION = 1

export type AnchorSlots = readonly (string | null)[]

export const NO_ANCHORS: AnchorSlots = Object.freeze(Array.from({ length: ANCHOR_SLOT_COUNT }, () => null))

export function anchorPanelId(slot: number): string {
  return `nova:anchor:${slot}`
}

/** An anchored pane's dock panel id, from any window (its slot there may differ from the slot here). */
export function isAnchorPanelId(panelId: string): boolean {
  return /^nova:anchor:\d+$/.test(panelId)
}

/** What the centre discussion moves to another window as: the receiver there docks it as an anchored pane. */
export const CENTRE_TRANSFER_ID = "nova:centre"

/** A discussion moving in from another window: an anchored pane, or that window's centre. */
export function isDiscussionTransferId(panelId: string): boolean {
  return panelId === CENTRE_TRANSFER_ID || isAnchorPanelId(panelId)
}

/** The discussion a pane moving in from another window carries: its id, or null for anything malformed. */
export function transferredDiscussionId(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const id = (payload as { discussionId?: unknown }).discussionId
  return typeof id === "string" && id.length > 0 && id.length <= 128 ? id : null
}

export function firstFreeSlot(slots: AnchorSlots): number | null {
  const slot = slots.indexOf(null)
  return slot === -1 ? null : slot
}

export function slotOf(slots: AnchorSlots, id: string): number | null {
  const slot = slots.indexOf(id)
  return slot === -1 ? null : slot
}

/**
 * Puts `id` in `slot`. Unchanged when the slot is out of range or taken by
 * another discussion, or when the discussion is already anchored.
 */
export function assignSlot(slots: AnchorSlots, slot: number, id: string): AnchorSlots {
  if (!Number.isInteger(slot) || slot < 0 || slot >= ANCHOR_SLOT_COUNT) return slots
  if (slots[slot] !== null || slots.includes(id)) return slots
  const next = [...slots]
  next[slot] = id
  return next
}

export function freeSlot(slots: AnchorSlots, slot: number): AnchorSlots {
  if (slots[slot] == null) return slots
  const next = [...slots]
  next[slot] = null
  return next
}

/** Frees every slot whose discussion fails `keep`; unchanged when all pass. */
export function keepAnchors(slots: AnchorSlots, keep: (id: string) => boolean): AnchorSlots {
  if (slots.every(id => id === null || keep(id))) return slots
  return slots.map(id => (id !== null && keep(id) ? id : null))
}

export function serializeAnchors(slots: AnchorSlots): string {
  return JSON.stringify({ version: ANCHOR_STORAGE_VERSION, slots })
}

/** Stored slots, or none for anything unreadable: another version, a wrong shape, a duplicate. */
export function parseAnchors(raw: string | null): AnchorSlots {
  if (!raw) return NO_ANCHORS
  let value: unknown
  try { value = JSON.parse(raw) } catch { return NO_ANCHORS }
  if (!value || typeof value !== "object") return NO_ANCHORS
  const { version, slots } = value as { version?: unknown; slots?: unknown }
  if (version !== ANCHOR_STORAGE_VERSION || !Array.isArray(slots)) return NO_ANCHORS
  let result: AnchorSlots = NO_ANCHORS
  slots.slice(0, ANCHOR_SLOT_COUNT).forEach((id, slot) => {
    if (typeof id === "string" && id) result = assignSlot(result, slot, id)
  })
  return result
}

/** The anchored discussions on screen: every assigned slot while the dock shows its panels, none otherwise. */
export function anchorsOnScreen(slots: AnchorSlots, docked: boolean): string[] {
  return docked ? slots.filter((id): id is string => id !== null) : []
}

export interface CentreRouteInput {
  /** What the route (or Float, or the Journal) asks the centre to show. */
  requested: string | null
  /** The centre's current discussion. */
  centre: string | null
  /** The discussions in list order: the centre falls back to the first one that is not anchored. */
  order: readonly string[]
  /** Anchored discussions on screen. */
  anchored: ReadonlySet<string>
  /** The centre was emptied on purpose (its discussion moved to a pane): no fallback. */
  cleared: boolean
}

export interface CentreRoute {
  /** The request the centre follows. */
  requested: string | null
  /** The centre's fallback when nothing is requested. */
  fallback: string | null
  /** An anchored discussion the route asked for: its pane takes focus, the centre is not touched. */
  locked: string | null
  /** The centre's own discussion is now anchored: the centre empties. */
  vacated: boolean
}

/**
 * One discussion is on screen at most once. A request for an anchored
 * discussion focuses its pane and keeps the centre on what it had; a centre
 * whose discussion becomes anchored empties.
 */
export function routeCentre({ requested, centre, order, anchored, cleared }: CentreRouteInput): CentreRoute {
  const locked = requested !== null && anchored.has(requested) ? requested : null
  const vacated = centre !== null && anchored.has(centre)
  const kept = vacated ? null : centre
  return {
    requested: locked ? kept : requested,
    fallback: cleared || vacated ? null : order.find(id => !anchored.has(id)) ?? null,
    locked,
    vacated,
  }
}

/**
 * The pane that owns the keyboard: the one last pressed or focused, else the centre, else the first anchor.
 * Away from Nova (no centre mounted) nothing falls back: only a pane that was pressed or typed in owns it.
 */
export function focusedPane(focused: string | null, centre: string | null, anchored: readonly string[], awayFromNova = false): string | null {
  if (awayFromNova) return focused !== null && anchored.includes(focused) ? focused : null
  if (focused !== null && (focused === centre || anchored.includes(focused))) return focused
  return centre ?? anchored[0] ?? null
}

/** Only the focused pane listens for the push-to-talk key and takes the composer focus on its own. */
export function paneInputProps<K>(focused: boolean, pushToTalkKey: K): { pushToTalkKey: K | null; autoFocusMode: "never" | undefined } {
  return focused ? { pushToTalkKey, autoFocusMode: undefined } : { pushToTalkKey: null, autoFocusMode: "never" }
}

export interface AnchorMenuState {
  /** Whether the Anchor item is enabled. */
  enabled: boolean
  /** Why it is not, as a message key the caller translates. */
  reason: "anchorsUnavailable" | "alreadyAnchored" | "anchorSlotsFull" | null
}

/** `available`: the host can anchor at all (an older host lacks the dock's external drag). */
export function anchorMenuState(slots: AnchorSlots, id: string, available = true): AnchorMenuState {
  if (!available) return { enabled: false, reason: "anchorsUnavailable" }
  if (slotOf(slots, id) !== null) return { enabled: false, reason: "alreadyAnchored" }
  if (firstFreeSlot(slots) === null) return { enabled: false, reason: "anchorSlotsFull" }
  return { enabled: true, reason: null }
}

/** Closed discussions leave their slot: archived (the close committed) or no longer in the loaded list. */
export function anchorStillOpen(listed: ReadonlyMap<string, { status: string }>, id: string): boolean {
  const discussion = listed.get(id)
  return discussion !== undefined && discussion.status !== "archived"
}

type PointerDownLike = {
  button: number
  isPrimary: boolean
  pointerId: number
  clientX: number
  clientY: number
  target: EventTarget | null
  currentTarget: EventTarget | null
}

/**
 * The pointer-down as the dock should see it when the drag surface is itself a
 * control (a list row's button, the header's title button): the dock refuses a
 * press on a control inside its handle, so the control becomes the handle.
 * Presses on other controls inside it (the row's menu) are left as they are,
 * and the dock refuses them.
 */
export function pressOnSurface<E extends PointerDownLike>(event: E, surface: string): PointerDownLike {
  const container = event.currentTarget as Element | null
  const origin = event.target as Element | null
  const handle = origin?.closest?.(surface)
  const { button, isPrimary, pointerId, clientX, clientY, target } = event
  return {
    button, isPrimary, pointerId, clientX, clientY, target,
    currentTarget: handle && container?.contains(handle) ? handle : container,
  }
}
