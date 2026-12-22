import { ExternalStore } from "./external-store.ts"
import { sanitizeLinkedDraft } from "./new-discussion-draft.ts"

/**
 * `leaf:ask`: any Leaf page asks for a discussion about itself, with a draft and dropped files. The contract
 * is in docs/ask-from-any-page.md.
 */
export const ASK_EVENT = "leaf:ask"

export interface AskRequest {
  id: string
  /** Plain text for the composer, cleaned as a linked draft is. */
  text: string
  files: readonly File[]
}

export interface AskState {
  /** Asks not finished yet, oldest first. Only the first is ever shown or created. */
  queue: readonly AskRequest[]
  /** The first ask's discussion is being created: its dialog is closed, and it is kept until that succeeds. */
  creating: boolean
  /** Nova's page shows its own New Discussion dialog: the ask waits for it to close. */
  pageDialogOpen: boolean
}

/** The ask whose New Discussion dialog is open, if any. */
export function askInDialog({ queue, creating, pageDialogOpen }: AskState): AskRequest | null {
  return creating || pageDialogOpen ? null : queue[0] ?? null
}

function readFiles(files: unknown): File[] {
  return Array.isArray(files) ? files.filter((file): file is File => file instanceof File) : []
}

function sameFile(a: File, b: File): boolean {
  return a === b || (a.name === b.name && a.size === b.size && a.type === b.type && a.lastModified === b.lastModified)
}

function sameAsk(a: Omit<AskRequest, "id">, b: Omit<AskRequest, "id">): boolean {
  return a.text === b.text && a.files.length === b.files.length && a.files.every((file, index) => sameFile(file, b.files[index]!))
}

/**
 * Asks waiting for their discussion. An ask leaves only when it is cancelled or its discussion exists, so a
 * failed creation puts the dialog back with the same text and files, and one repeated meanwhile is the same ask.
 */
export class AskRequestStore extends ExternalStore<AskState> {
  constructor() {
    super({ queue: [], creating: false, pageDialogOpen: false })
  }

  /** Takes a `leaf:ask` detail. Anything malformed in it is left out. */
  readonly receive = (detail: unknown): void => {
    const { text, files } = (detail && typeof detail === "object" ? detail : {}) as { text?: unknown; files?: unknown }
    const ask = { text: sanitizeLinkedDraft(typeof text === "string" ? text : null), files: readFiles(files) }
    const state = this.getSnapshot()
    if (state.queue.some(waiting => sameAsk(waiting, ask))) return
    this.set({ ...state, queue: [...state.queue, { id: crypto.randomUUID(), ...ask }] })
  }

  /** The dialog closed without a choice. The picker also closes after one, and then the ask is kept. */
  readonly cancel = (): void => {
    const state = this.getSnapshot()
    if (askInDialog(state)) this.set({ ...state, queue: state.queue.slice(1) })
  }

  /** Creates the shown ask's discussion; a second call while that runs does nothing. Rejects as `create` does. */
  readonly start = async (create: (ask: AskRequest) => Promise<void>): Promise<void> => {
    const ask = askInDialog(this.getSnapshot())
    if (!ask) return
    this.set({ ...this.getSnapshot(), creating: true })
    try {
      await create(ask)
      this.set({ ...this.getSnapshot(), queue: this.getSnapshot().queue.slice(1) })
    } finally {
      this.set({ ...this.getSnapshot(), creating: false })
    }
  }

  /** Nova's page opened its own dialog; the returned function says it closed. */
  readonly holdForPageDialog = (): (() => void) => {
    this.set({ ...this.getSnapshot(), pageDialogOpen: true })
    return () => this.set({ ...this.getSnapshot(), pageDialogOpen: false })
  }
}

export const askRequests = new AskRequestStore()
