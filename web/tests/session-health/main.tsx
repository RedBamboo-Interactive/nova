import { useCallback, useState } from "react"
import { createRoot } from "react-dom/client"
import { ChatPanel } from "@redbamboo/chat"
import { WsEventContext } from "@redbamboo/utility"
import { api } from "../../src/lib/api"
import { useDiscussions } from "../../src/hooks/use-discussions"
import { useSessionStats } from "../../src/hooks/use-session-stats"
import { useSessionHealth } from "../../src/hooks/use-session-health"
import { useProviderAuthenticationRecovery } from "../../src/hooks/use-provider-authentication-recovery"
import { ProviderUsageStore } from "../../src/lib/provider-usage-store"
import { setDiscussionList } from "../../src/lib/discussion-list-store"
import "./fixture.css"

// Nova's real discussion runtime and useSessionStats (the RedCompute session read and its turn-end
// refresh) feeding the shared ChatPanel through useSessionHealth, the hook ChatView uses. The page
// supplies only RedCompute's answers and the open-details callback. ChatView's Info modal is not mounted.
// A settled provider authentication failure reaches the badge through useProviderAuthenticationRecovery,
// as in ChatView, with the fixture-reachable part of ChatView's gate (streaming, reconnecting).
const discussion = { id: "live", entityId: "entity", title: "LIVE fixture", titleSource: "system", sessionId: "session-live", status: "idle", type: "live", createdAt: "2026-12-17T08:00:00Z", lastActivity: "2026-12-17T08:00:00Z", messageCount: 0, lastReadAt: null, conversationRevision: 0, readConversationRevision: 0, agentId: "agent" } as const
const page = { direction: "newest", epoch: null, oldestCursor: null, newestCursor: null, hasEarlier: false, hasLater: false, fromSequence: null, throughSequence: null, boundaryComplete: true }

const store = new ProviderUsageStore()
type SocketEvent = { type: string; data?: unknown }
const subscribers = new Set<(event: SocketEvent) => void>()
const socket = {
  subscribe: (handler: (event: SocketEvent) => void) => { subscribers.add(handler); return () => { subscribers.delete(handler) } },
  dispatch: (event: SocketEvent) => { for (const handler of subscribers) handler(event) },
}
const test = {
  /** The session RedCompute returns; replace it between reads. */
  session: {} as Record<string, unknown>,
  /** The lifecycle every read reports; the page keeps it in step with the session.updated it sends. */
  status: "Idle",
  detailsOpened: 0,
  /** Every API call, as "METHOD path". */
  calls: [] as string[],
  /** Read the session again, as opening Session Info does. */
  refresh: () => {},
  runtime: null as ReturnType<typeof useDiscussions> | null,
  providers: [{ slug: "claude-code", backend: "claude-code" }],
  usage: (percent: number) => store.record("claude-code", {
    provider: "claude-code", displayName: "Claude", fetchedAt: new Date().toISOString(),
    buckets: [{ id: "main", name: "Claude", windows: [{ id: "w", usedPercent: percent, windowDurationMinutes: 300,
      resetsAt: new Date(Date.now() + 90 * 60_000).toISOString() }] }],
  }),
  updated: (session: { status?: string }) => { if (session.status) test.status = session.status; return test.apply(session) },
  /** A frame reaches the runtime (through WsDiscussionBridge in Nova) and every socket subscriber. */
  emit: (event: SocketEvent) => { test.runtime!.handleWsEvent(event as never); socket.dispatch(event) },
  apply: (session: object) => test.emit({ type: "session.updated", data: { id: "session-live", ...session } }),
}
Object.assign(api, {
  get: async (path: string) => {
    test.calls.push(`GET ${path}`)
    if (path === "/openapi.json") return { paths: {} }
    if (path.includes("delegations")) return {}
    if (path === "/api/apps/nova/discussions") return [{ ...discussion }]
    if (path.includes("/ai-session/sessions?")) return [{ id: "session-live", ...test.session, status: test.status }]
    if (path.includes("history-page")) return { discussion, session: { id: "session-live", status: test.status }, messages: [], overlays: [], page }
    if (path === "/compute/nodes") return { nodes: [{ id: "node-1", isLocal: true }] }
    if (path.startsWith("/ai-session/sessions/session-live")) {
      return { session: { id: "session-live", ...test.session, status: test.status }, messages: [], pendingQuestions: [] }
    }
    return { discussion, messages: [] }
  },
  post: async () => ({ accepted: true, disposition: "queued" }),
  postWithHeaders: async () => ({ accepted: true, disposition: "queued" }),
  put: async (path: string) => { test.calls.push(`PUT ${path}`); return { ...discussion } },
})
setDiscussionList([{ ...discussion }])

function App() {
  const runtime = useDiscussions()
  test.runtime = runtime
  const [opened, setOpened] = useState(0)
  const active = runtime.activeDiscussion
  const { stats, refresh } = useSessionStats(active?.sessionId, runtime.isStreaming, active)
  test.refresh = refresh
  // As ChatView: a stable opener, so an unchanged session hands the badge the same object.
  const openDetails = useCallback(() => { test.detailsOpened++; setOpened(test.detailsOpened) }, [])
  const sessionHealth = useSessionHealth(stats, store, test.providers, openDetails)
  const providerAuthenticationRecovery = useProviderAuthenticationRecovery(
    runtime.isStreaming || !runtime.upstreamConnected ? null : runtime.activeProviderRecovery ?? null,
    active?.id ?? null,
  )
  ;(window as unknown as { healthProps: unknown }).healthProps = sessionHealth
  if (!active) return <button onClick={() => runtime.selectDiscussion("live")}>Open LIVE</button>
  return (
    <div style={{ width: "100%", height: "100vh", display: "flex", flexDirection: "column" }}>
      <div data-testid="details-opened">{opened}</div>
      <ChatPanel
        messages={runtime.activeMessages}
        isStreaming={runtime.isStreaming}
        sessionId="live"
        persistQueue={false}
        hasServerSession
        isReconnecting={!runtime.upstreamConnected}
        sessionHealth={sessionHealth}
        providerAuthenticationRecovery={providerAuthenticationRecovery}
      />
    </div>
  )
}
;(window as unknown as { healthTest: typeof test }).healthTest = test
createRoot(document.getElementById("root")!).render(<WsEventContext.Provider value={socket as never}><App /></WsEventContext.Provider>)
