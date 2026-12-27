import { useState, useEffect, useRef, useMemo, useCallback } from "react"
import { DeferredInvalidationCoordinator, type AccessLevel, type SessionStats } from "@redbamboo/chat"
import { useUiEnvironment } from "@redbamboo/ui"
import { useWsSubscribe } from "@redbamboo/utility"
import { api } from "../lib/api"
import { SessionStatsFeed, type LoadedSession } from "./session-stats-feed"
import { mapSessionStats, type DiscussionRef, type RedComputeSession } from "./session-stats-mapping"

/** One re-read answers a burst of events that carry no session data. */
const REREAD_DELAY_MS = 750

export interface SessionStatsState {
  stats: SessionStats | null
  /** Show the access settings the server just accepted. */
  applyAccessSettings: (sessionId: string, settings: { accessLevel?: AccessLevel; maxAccessLevel?: AccessLevel }) => void
  /** Read the session again, as Session Info does when it opens. */
  refresh: () => void
  /** The node the session runs on, as the session says; null when unknown. */
  nodeId: string | null
  /** The folder the session works in, as the session says; null when unknown. */
  projectPath: string | null
}

export function useSessionStats(sessionId: string | null | undefined, isStreaming: boolean, discussion?: DiscussionRef | null): SessionStatsState {
  const environment = useUiEnvironment()
  const [loaded, setLoaded] = useState<LoadedSession | null>(null)
  const rereads = useMemo(() => new DeferredInvalidationCoordinator<string>({
    setTimeout: (callback, delayMs) => environment.window.setTimeout(callback, delayMs),
    clearTimeout: handle => environment.window.clearTimeout(handle),
  }, REREAD_DELAY_MS), [environment.window])
  useEffect(() => () => rereads.clear(), [rereads])
  const rereadsRef = useRef(rereads)
  rereadsRef.current = rereads
  const [feed] = useState(() => new SessionStatsFeed(
    async id => (await api.get<{ session: RedComputeSession }>(`/ai-session/sessions/${id}?tail=0`)).session,
    setLoaded,
    run => rereadsRef.current.schedule("session", run),
  ))
  const prevStreaming = useRef(isStreaming)

  useEffect(() => {
    const turnEnded = prevStreaming.current && !isStreaming
    prevStreaming.current = isStreaming
    feed.select(sessionId ?? null)
    if (turnEnded || !feed.loaded) void feed.read()
  }, [feed, isStreaming, sessionId])

  useWsSubscribe(event => feed.handleWsEvent(event, isStreaming))

  const applyAccessSettings = useCallback((changedSessionId: string, settings: { accessLevel?: AccessLevel; maxAccessLevel?: AccessLevel }) => {
    feed.patch(changedSessionId, settings)
  }, [feed])
  const refresh = useCallback(() => { void feed.read() }, [feed])

  // A change of session renders once before the effect above clears the previous one's data.
  const session = loaded && loaded.sessionId === sessionId ? loaded.session : null
  const stats = useMemo(() => {
    if (!session || !sessionId) return null
    return mapSessionStats(session, sessionId, discussion)
  }, [session, sessionId, discussion?.id, discussion?.title, discussion?.provider, discussion?.qualityTier])

  const nodeId = typeof session?.nodeId === "string" ? session.nodeId : null
  const projectPath = typeof session?.projectPath === "string" ? session.projectPath : null
  return useMemo(() => ({ stats, applyAccessSettings, refresh, nodeId, projectPath }), [stats, applyAccessSettings, refresh, nodeId, projectPath])
}
