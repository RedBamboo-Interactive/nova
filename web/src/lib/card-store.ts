// Card state for one discussion: what the CardHost from @redbamboo/chat reads and writes. No React and no
// package imports, so it runs under node's test runner; the hook in hooks/use-card-host.ts wires it up.

export interface CardKey {
  messageKey: string
  blockKey: string
}

/** Structurally @redbamboo/chat's CardStoredState. */
export interface CardEntry {
  state: Record<string, unknown>
  revision: number
  changedAt?: string
  sentAt?: string
  remote?: boolean
}

/** Structurally @redbamboo/chat's CardSendEvent. */
export interface CardSend {
  message: string
  title: string
  values: Record<string, unknown>
  context: unknown
}

/** A card as Nova's routes and the discussion.card-state event carry it. */
export interface CardRecord {
  discussionId?: string
  messageKey: string
  blockKey: string
  title?: string
  state: Record<string, unknown>
  revision: number
  changedAt?: string | null
  sentAt?: string | null
  clientId?: string | null
}

export interface CardWrite {
  state: Record<string, unknown>
  title: string
  library: string
  sent: boolean
  clientId: string
}

export interface CardStoreDeps {
  discussionId: string
  clientId: string
  load(): Promise<CardRecord[]>
  put(key: CardKey, body: CardWrite): Promise<CardRecord>
  /** Posts the person's message, exactly as if they had typed it. */
  reply(text: string): void
  /** `look = Cobalt, accent = #c74b7a`, the chat's own formatter. */
  format(values: Record<string, unknown>): string
  onError?(title: string, error: unknown): void
  delayMs?: number
  now?(): Date
}

export interface CardStore {
  subscribe(listener: () => void): () => void
  get(key: CardKey): CardEntry | "loading" | undefined
  save(key: CardKey, state: Record<string, unknown>, meta: { title: string; library: string }): void
  send(key: CardKey, event: CardSend): void
  /** A discussion.card-state event. */
  applyRemote(record: CardRecord): void
  /** Writes every change still waiting on its debounce. */
  flush(): Promise<void>
  dispose(): void
}

export const CARD_SAVE_DELAY_MS = 600
const DEFAULT_LIBRARY = "leaf-cards@1"
const MAX_CONTEXT = 200

/** The person's message for a card's Send: the Agent's words, then the card's values as a quoted line. */
export function composeCardSend(event: CardSend, format: (values: Record<string, unknown>) => string): string {
  const message = event.message.trim()
  const values = format(event.values)
  let line = values ? `> ${event.title}: ${values}` : `> ${event.title}`
  if (event.context !== null && event.context !== undefined) {
    const context = typeof event.context === "string" ? event.context : JSON.stringify(event.context)
    if (context) line += ` · ${context.length > MAX_CONTEXT ? `${context.slice(0, MAX_CONTEXT - 1)}…` : context}`
  }
  return message ? `${message}\n\n${line}` : line
}

const idOf = (key: CardKey) => `${key.messageKey}#${key.blockKey}`
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const dollar = (values: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(values).map(([name, value]) => [name.startsWith("$") ? name : `$${name}`, value]))

function fromRecord(record: CardRecord, remote: boolean): CardEntry {
  return {
    state: record.state ?? {},
    revision: record.revision,
    changedAt: record.changedAt ?? undefined,
    sentAt: record.sentAt ?? undefined,
    remote,
  }
}

export function createCardStore(deps: CardStoreDeps): CardStore {
  const entries = new Map<string, CardEntry>()
  const listeners = new Set<() => void>()
  const pending = new Map<string, { key: CardKey; state: Record<string, unknown>; meta: { title: string; library: string }; timer: ReturnType<typeof setTimeout> }>()
  const delay = deps.delayMs ?? CARD_SAVE_DELAY_MS
  const now = deps.now ?? (() => new Date())
  let loaded = false
  let disposed = false

  const emit = () => { for (const listener of [...listeners]) listener() }

  // Stored state, marked remote so each card mounts once more with what was chosen before.
  deps.load()
    .then((records) => {
      if (disposed) return
      for (const record of records) {
        const id = idOf(record)
        const current = entries.get(id)
        if (!current || current.revision < record.revision) entries.set(id, fromRecord(record, true))
      }
    })
    .catch((error) => deps.onError?.("Card choices could not be loaded", error))
    .finally(() => { if (!disposed) { loaded = true; emit() } })

  async function write(key: CardKey, state: Record<string, unknown>, meta: { title: string; library: string }, sent: boolean) {
    try {
      const record = await deps.put(key, { state, title: meta.title, library: meta.library || DEFAULT_LIBRARY, sent, clientId: deps.clientId })
      const id = idOf(key)
      const current = entries.get(id)
      // The card may have moved on while this was in flight: keep its state, take the server's revision and stamp.
      if (current && !disposed) {
        entries.set(id, { ...current, revision: Math.max(current.revision, record.revision), changedAt: record.changedAt ?? current.changedAt, sentAt: record.sentAt ?? current.sentAt })
        emit()
      }
    } catch (error) {
      deps.onError?.(sent ? "The card was sent, but its choices were not saved" : "Card choice not saved", error)
    }
  }

  async function flush() {
    const due = [...pending.keys()].map(takePending).filter((item) => item !== undefined)
    await Promise.all(due.map((item) => write(item.key, item.state, item.meta, false)))
  }

  function takePending(id: string) {
    const waiting = pending.get(id)
    if (!waiting) return undefined
    clearTimeout(waiting.timer)
    pending.delete(id)
    return waiting
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },

    get(key) {
      const entry = entries.get(idOf(key))
      return entry ?? (loaded ? undefined : "loading")
    },

    save(key, state, meta) {
      const id = idOf(key)
      const current = entries.get(id)
      const waiting = pending.get(id)
      // A card re-reporting what is already stored (a mount, a restore) is not a change.
      if (!waiting && current && same(current.state, state)) return
      entries.set(id, { ...current, state, revision: current?.revision ?? 0, remote: false })
      if (waiting) clearTimeout(waiting.timer)
      pending.set(id, {
        key, state, meta,
        timer: setTimeout(() => {
          const due = takePending(id)
          if (due) void write(due.key, due.state, due.meta, false)
        }, delay),
      })
      emit()
    },

    send(key, event) {
      const id = idOf(key)
      const waiting = takePending(id)
      const current = entries.get(id)
      const state = waiting?.state ?? current?.state ?? dollar(event.values)
      const meta = waiting?.meta ?? { title: event.title, library: DEFAULT_LIBRARY }
      entries.set(id, { ...current, state, revision: current?.revision ?? 0, sentAt: now().toISOString(), remote: false })
      emit()
      void write(key, state, meta, true)
      deps.reply(composeCardSend(event, deps.format))
    },

    applyRemote(record) {
      if (record.discussionId && record.discussionId !== deps.discussionId) return
      if (record.clientId && record.clientId === deps.clientId) return
      const id = idOf(record)
      // A change of ours still waiting to be written wins; it is newer than what arrived.
      if (pending.has(id)) return
      const current = entries.get(id)
      if (current && current.revision >= record.revision) return
      entries.set(id, fromRecord(record, true))
      emit()
    },

    flush,

    dispose() {
      void flush()
      disposed = true
      listeners.clear()
    },
  }
}
