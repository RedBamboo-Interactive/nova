import { createRoot } from "react-dom/client"
import { ChatPanel } from "@redbamboo/chat"
import { api } from "../../src/lib/api"
import { useDiscussions } from "../../src/hooks/use-discussions"
import { setDiscussionList } from "../../src/lib/discussion-list-store"
import { NovaStatusLine } from "../../src/components/nova-status-line"
import "./fixture.css"

// Nova's real discussion runtime (its session.updated handling, its reload and reconnect
// hydration) feeding the shared ChatPanel exactly as ChatView does: providerRetry on the panel and
// through renderStatusLine into NovaStatusLine. The page decides what the "Responding..." row says
// while the provider waits out a 429 or a capacity refusal.
const discussion = { id: "live", entityId: "entity", title: "LIVE fixture", titleSource: "system", sessionId: "session-live", status: "idle", type: "live", createdAt: "2026-12-12T12:00:00Z", lastActivity: "2026-12-12T12:00:00Z", messageCount: 0, lastReadAt: null, conversationRevision: 0, readConversationRevision: 0, agentId: "agent" } as const
const page = { direction: "newest", epoch: null, oldestCursor: null, newestCursor: null, hasEarlier: false, hasLater: false, fromSequence: null, throughSequence: null, boundaryComplete: true }

const test = {
  /** What RedCompute's session reads return: the list, the session read and the history page. Nulls are left out, as on the wire. */
  session: { id: "session-live", status: "Active" } as { id: string; status: string; providerRetry?: unknown },
  runtime: null as ReturnType<typeof useDiscussions> | null,
  stream: (event: object) => test.runtime!.handleWsEvent({ type: "session.stream", data: { sessionId: "session-live", event } }),
  /** A session.updated frame as RedCompute broadcasts it. */
  updated: (session: object) => test.runtime!.handleWsEvent({ type: "session.updated", data: { id: "session-live", ...session } }),
}
Object.assign(api, {
  get: async (path: string) => {
    if (path === "/openapi.json") return { paths: {} }
    if (path.includes("delegations")) return {}
    if (path === "/api/apps/nova/discussions") return [{ ...discussion }]
    if (path.includes("/ai-session/sessions?")) return [{ ...test.session }]
    if (path.includes("history-page"))
      return { discussion, session: { ...test.session }, messages: [], overlays: [], page }
    if (path.startsWith("/ai-session/sessions/"))
      return { session: { ...test.session }, messages: [], pendingQuestions: [] }
    return { discussion, messages: [] }
  },
  post: async () => ({ accepted: true, disposition: "queued" }),
  postWithHeaders: async () => ({ accepted: true, disposition: "queued" }),
  put: async () => ({ ...discussion }),
})
setDiscussionList([{ ...discussion }])

function App() {
  const runtime = useDiscussions()
  test.runtime = runtime
  if (!runtime.activeDiscussion) return <button onClick={() => runtime.selectDiscussion("live")}>Open LIVE</button>
  return (
    <div style={{ width: "100%", height: "100vh", display: "flex", flexDirection: "column" }}>
      <ChatPanel
        messages={runtime.activeMessages}
        isStreaming={runtime.isStreaming}
        sessionId="live"
        persistQueue={false}
        hasServerSession
        isReconnecting={!runtime.upstreamConnected}
        providerRetry={runtime.providerRetry}
        renderStatusLine={({ isStreaming, isReconnecting, messages, providerRetry }) => (
          <NovaStatusLine isStreaming={isStreaming} isReconnecting={isReconnecting} messages={messages} providerRetry={providerRetry} />
        )}
      />
    </div>
  )
}
;(window as unknown as { retryTest: typeof test }).retryTest = test
createRoot(document.getElementById("root")!).render(<App />)
