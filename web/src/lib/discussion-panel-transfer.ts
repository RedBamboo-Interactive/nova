/** Native drag carries an opaque offer. A same-origin receiver must confirm
 * docking succeeded before the source removes its panel. */
export const DISCUSSION_PANEL_MIME = "application/x-redleaf-nova-discussion-v1"
const PREVIEW_TYPE = "application/x-redleaf-nova-discussion-preview-"
const CHANNEL = "redleaf:nova:discussion-panel:v1"
const OFFER_TIMEOUT = 5_000

type Address = { source: string; token: string; id: string }
type TransferPacket = Address & { kind: "request" | "grant" | "accepted"; target: string }
type PreviewPacket = Address & ({ kind: "preview"; title: string } | { kind: "preview-ended" })
type Packet = TransferPacket | PreviewPacket
type Offer = { address: Address; onMoved: () => void; target?: string }
type Drop = { address: Address; accept: (id: string) => boolean }

function addressOf(value: unknown): Address | null {
  if (!value || typeof value !== "object") return null
  const { source, token, id } = value as Partial<Address>
  if (typeof source !== "string" || typeof token !== "string" || typeof id !== "string"
    || !source || !token || !id || source.length > 80 || token.length > 80 || id.length > 128) return null
  return { source, token, id }
}

function matches(a: Address | undefined, b: Address): boolean {
  return !!a && a.source === b.source && a.token === b.token && a.id === b.id
}

export class DiscussionPanelTransfer {
  private offer: Offer | null = null
  private dragging = false
  private incomingPreview: (Address & { title: string }) | null = null
  private pending: Drop | null = null
  private expiry: ReturnType<typeof setTimeout> | undefined
  private pendingExpiry: ReturnType<typeof setTimeout> | undefined

  private readonly channel: Pick<BroadcastChannel, "postMessage" | "addEventListener" | "removeEventListener">
  private readonly windowId: string
  private readonly newToken: () => string

  constructor(channel: DiscussionPanelTransfer["channel"], windowId: string, newToken: () => string) {
    this.channel = channel
    this.windowId = windowId
    this.newToken = newToken
    channel.addEventListener("message", this.receive)
  }

  start(data: DataTransfer, id: string, onMoved: () => void, title = ""): void {
    const address = { source: this.windowId, token: this.newToken(), id }
    data.setData(DISCUSSION_PANEL_MIME, JSON.stringify(address))
    data.effectAllowed = "move"
    clearTimeout(this.expiry)
    this.offer = { address, onMoved }
    this.dragging = true
    if (title) {
      // Drag data itself is protected until drop. The type correlates the visible title
      // from this origin's BroadcastChannel without putting that title in native drag data.
      data.setData(PREVIEW_TYPE + address.token, "")
      this.channel.postMessage({ ...address, kind: "preview", title: title.slice(0, 256) } satisfies PreviewPacket)
    }
  }

  previewTitle(data: Pick<DataTransfer, "types">): string | undefined {
    const preview = this.incomingPreview
    if (preview && data.types.includes(PREVIEW_TYPE + preview.token)) return preview.title
  }

  end(): void {
    this.dragging = false
    const offer = this.offer
    if (offer) this.endPreview(offer.address)
    clearTimeout(this.expiry)
    this.expiry = setTimeout(() => {
      if (this.offer === offer) this.offer = null
    }, OFFER_TIMEOUT)
  }

  canDrop(data: Pick<DataTransfer, "types">): boolean {
    return !this.dragging && data.types.includes(DISCUSSION_PANEL_MIME)
  }

  drop(data: DataTransfer, accept: (id: string) => boolean): void {
    if (!this.canDrop(data)) return
    const raw = data.getData(DISCUSSION_PANEL_MIME)
    if (!raw || raw.length > 600) return
    let address: Address | null
    try { address = addressOf(JSON.parse(raw)) } catch { return }
    if (!address || address.source === this.windowId) return
    clearTimeout(this.pendingExpiry)
    const drop = { address, accept }
    this.pending = drop
    this.pendingExpiry = setTimeout(() => {
      if (this.pending === drop) this.pending = null
    }, OFFER_TIMEOUT)
    this.send("request", address, this.windowId)
  }

  dispose(): void {
    this.dragging = false
    if (this.offer) this.endPreview(this.offer.address)
    this.offer = null
    this.incomingPreview = null
    this.pending = null
    clearTimeout(this.expiry)
    clearTimeout(this.pendingExpiry)
    this.channel.removeEventListener("message", this.receive)
  }

  private endPreview(address: Address): void {
    this.channel.postMessage({ ...address, kind: "preview-ended" } satisfies PreviewPacket)
  }

  private send(kind: TransferPacket["kind"], address: Address, target: string): void {
    this.channel.postMessage({ ...address, kind, target } satisfies TransferPacket)
  }

  private readonly receive = (event: MessageEvent<unknown>): void => {
    const address = addressOf(event.data)
    if (!address) return
    const packet = event.data as Partial<Packet>
    if (packet.kind === "preview") {
      if (address.source !== this.windowId && typeof packet.title === "string" && packet.title.length <= 256) {
        this.incomingPreview = { ...address, title: packet.title }
      }
      return
    }
    if (packet.kind === "preview-ended") {
      if (matches(this.incomingPreview ?? undefined, address)) this.incomingPreview = null
      return
    }
    const { kind } = packet
    if (kind !== "request" && kind !== "grant" && kind !== "accepted") return
    const { target } = packet
    if (typeof target !== "string" || !target || target === address.source) return
    const offer = this.offer
    if (kind === "request" && address.source === this.windowId && matches(offer?.address, address) && offer && !offer.target) {
      offer.target = target
      this.send("grant", address, target)
    } else if (kind === "grant" && target === this.windowId && matches(this.pending?.address, address) && this.pending) {
      const { accept } = this.pending
      this.pending = null
      clearTimeout(this.pendingExpiry)
      if (accept(address.id)) this.send("accepted", address, target)
    } else if (kind === "accepted" && address.source === this.windowId && matches(offer?.address, address) && offer?.target === target) {
      this.endPreview(address)
      this.offer = null
      clearTimeout(this.expiry)
      this.dragging = false
      offer.onMoved()
    }
  }
}

let transfer: DiscussionPanelTransfer | null = null
export function windowDiscussionTransfer(): DiscussionPanelTransfer | null {
  if (transfer) return transfer
  if (typeof BroadcastChannel !== "function" || typeof globalThis.crypto?.randomUUID !== "function") return null
  try {
    const channel = new BroadcastChannel(CHANNEL)
    transfer = new DiscussionPanelTransfer(channel, crypto.randomUUID(), () => crypto.randomUUID())
    return transfer
  } catch {
    return null
  }
}
