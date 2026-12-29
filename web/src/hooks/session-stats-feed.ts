import type { RedComputeSession } from "./session-stats-mapping.ts"

/** The session the stats describe. A caller showing another session ignores it. */
export interface LoadedSession { sessionId: string; session: RedComputeSession }

/**
 * One session's stats: read when it is selected and when asked, and its prompt cache and context size kept current by
 * RedCompute's `session.updated`. RedCompute refreshes an idle session's cache with no turn to re-read after.
 *
 * Reads can overlap each other and live changes. A read never replaces a later one, and what changed while it
 * ran (a cache event, an accepted access change) stays on top of its answer.
 */
export class SessionStatsFeed {
  private sessionId: string | null = null
  private current: LoadedSession | null = null
  private started = 0
  private applied = 0
  /** Reads in flight, each with what changed since it started. */
  private readonly reads = new Map<number, Partial<RedComputeSession>>()
  private readonly load: (sessionId: string) => Promise<RedComputeSession | null | undefined>
  private readonly onChange: (loaded: LoadedSession | null) => void
  private readonly defer: (run: () => void) => void

  /** `defer` runs a read a moment later, once for a burst of calls. */
  constructor(
    load: (sessionId: string) => Promise<RedComputeSession | null | undefined>,
    onChange: (loaded: LoadedSession | null) => void,
    defer: (run: () => void) => void,
  ) {
    this.load = load
    this.onChange = onChange
    this.defer = defer
  }

  /** Whether the selected session has been read. */
  get loaded(): boolean { return this.current !== null }

  select(sessionId: string | null): void {
    if (sessionId === this.sessionId) return
    this.sessionId = sessionId
    this.reads.clear()
    if (this.current) this.commit(null)
  }

  async read(): Promise<void> {
    const sessionId = this.sessionId
    if (!sessionId) return
    const read = ++this.started
    this.reads.set(read, {})
    const session = await this.load(sessionId).catch(() => null)
    const changedSince = this.reads.get(read)
    // Gone: another session was selected meanwhile.
    if (!changedSince) return
    this.reads.delete(read)
    if (!session || read < this.applied) return
    this.applied = read
    this.commit({ sessionId, session: { ...session, ...changedSince } })
  }

  /** Something newer than any read in flight. Ignored for a session that is not the selected one. */
  patch(sessionId: string, change: Partial<RedComputeSession>): void {
    if (sessionId !== this.sessionId) return
    for (const changedSince of this.reads.values()) Object.assign(changedSince, change)
    const session = this.current?.session
    // Most frames repeat what is shown: the same values must not re-render the chat.
    if (!session || (Object.keys(change) as (keyof RedComputeSession)[]).every(key => sameValue(change[key], session[key]))) return
    this.commit({ sessionId, session: { ...session, ...change } })
  }

  handleWsEvent(event: { type: string; data?: unknown }, isStreaming: boolean): void {
    if (event.type === "websocket.connected" || event.type === "upstream.connected") {
      // The socket replays nothing. Both can arrive for one reconnect: one read answers them.
      this.defer(() => void this.read())
      return
    }
    const data = event.data as { id?: string; sessionId?: string } & Pick<RedComputeSession, "promptCache" | "contextTokens"> | null | undefined
    if (event.type === "session.updated") {
      // The health badge reads both as one fact: how much a cold cache costs. Never one without the other.
      if (data?.id && data.promptCache) this.patch(data.id, {
        promptCache: data.promptCache,
        // Null after a compaction or a model change. An older RedCompute leaves an unknown size out.
        ...(data.contextTokens !== undefined ? { contextTokens: data.contextTokens } : {}),
      })
    } else if (event.type === "ai-session.changed") {
      // A confidential session's only event says nothing but its id. While a turn streams, its end re-reads.
      if (data?.sessionId && data.sessionId === this.sessionId && !isStreaming) this.defer(() => void this.read())
    }
  }

  private commit(loaded: LoadedSession | null): void {
    this.current = loaded
    this.onChange(loaded)
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}
