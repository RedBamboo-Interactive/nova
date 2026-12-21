import React from "react"
import { createRoot } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { api } from "../../src/lib/api"
import { useDiscussions } from "../../src/hooks/use-discussions"
import { setDiscussionList } from "../../src/lib/discussion-list-store"
import { DiscussionSidebar } from "../../src/components/discussion/discussion-sidebar"
import type { AgentInfo } from "../../src/lib/types"
import "./fixture.css"

// The discussion's own turn is streaming while delegation markers arrive on the
// socket. Every API read is answered in-page except the delegations read, which
// goes through Nova's real fetch path so run.cjs can hold, fail or answer it.

const discussion = { id: "live", entityId: "entity", title: "Delegating discussion", titleSource: "system", sessionId: "session-live", status: "idle", type: "chat", createdAt: "2026-12-21T12:00:00Z", lastActivity: "2026-12-21T12:00:00Z", messageCount: 0, lastReadAt: null, conversationRevision: 0, readConversationRevision: 0, agentId: "nova" } as const
const test = {
  status: "Active",
  runtime: null as ReturnType<typeof useDiscussions> | null,
  hidden: false,
  // The marker DelegateEndpoints injects into the delegating discussion.
  delegation: (sessionId: string) => test.runtime!.handleWsEvent({ type: "discussion.event", data: {
    discussionId: "live", sessionId: "session-live", source: "delegation", content: `Delegated to Code session ${sessionId} in Nova`,
    messageUid: `delegation-${sessionId}`, timestamp: new Date().toISOString(),
    metadata: { sessionId, repository: "Nova", status: "started", promptMessageUid: `prompt-${sessionId}` } } }),
  event: (status: string) => test.runtime!.handleWsEvent({ type: "session.updated", data: { id: "session-live", status } }),
  stream: (event: object) => test.runtime!.handleWsEvent({ type: "session.stream", data: { sessionId: "session-live", event } }),
  setHidden: (hidden: boolean) => {
    test.hidden = hidden
    document.dispatchEvent(new Event("visibilitychange"))
  },
}
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => test.hidden ? "hidden" : "visible" })
Object.defineProperty(document, "hidden", { configurable: true, get: () => test.hidden })

const realGet = api.get
Object.assign(api, {
  get: async (path: string, signal?: AbortSignal) => {
    if (path.startsWith("/api/apps/nova/discussions/delegations") || path.startsWith("/api/apps/nova/home")) return realGet(path, signal)
    if (path === "/openapi.json" || path === "/compute/openapi.json") return { paths: {} }
    if (path === "/api/apps/nova/discussions") return [{ ...discussion }]
    if (path.includes("/ai-session/sessions?")) return [{ id: "session-live", status: test.status }]
    if (path.includes("history-page")) return { discussion, session: { id: "session-live", status: test.status }, messages: [], overlays: [], page: { direction: "newest", epoch: null, oldestCursor: null, newestCursor: null, hasEarlier: false, hasLater: false, fromSequence: null, throughSequence: null, boundaryComplete: true } }
    if (path.startsWith("/ai-session/sessions/")) return { session: { id: "session-live", status: test.status }, messages: [] }
    if (path.includes("/agents")) return []
    return { discussion, messages: [] }
  },
  post: async () => ({ accepted: true, disposition: "queued" }),
  put: async () => ({ ...discussion }),
})
setDiscussionList([{ ...discussion }])

const nova = { id: "nova", name: "Nova", avatarUrl: null } as unknown as AgentInfo
const noop = () => {}
function App() {
  const runtime = useDiscussions()
  test.runtime = runtime
  const activity = runtime.delegationActivity.live
  return (
    <MemoryRouter>
      <button onClick={() => runtime.selectDiscussion("live")}>Open discussion</button>
      <output data-testid="state">{JSON.stringify({ streaming: runtime.isStreaming, ongoing: activity?.ongoingCount ?? null, available: activity?.available ?? null, linked: activity?.linkedSessionIds ?? [] })}</output>
      <div style={{ width: 420, height: 200 }}>
        <DiscussionSidebar discussions={runtime.discussions} loadState="ready" onRetryLoad={noop} delegationActivity={runtime.delegationActivity}
          activeDiscussionId={runtime.activeDiscussionId} onSelect={noop} onArchive={noop} onRotate={noop} onDismiss={noop} onRowAction={noop}
          onUpdateTitle={noop} getAgent={() => nova} />
      </div>
    </MemoryRouter>
  )
}
// RedLeaf opens on Home, where Nova's shell services already call Nova's API (and
// mint its token) before the Nova page mounts in the same document.
function Home() {
  const [nova, setNova] = React.useState(false)
  const [ready, setReady] = React.useState(false)
  React.useEffect(() => { void api.get("/api/apps/nova/home").then(() => setReady(true)) }, [])
  if (nova) return <App />
  return <button disabled={!ready} onClick={() => { history.pushState(null, "", "/apps/nova"); setNova(true) }}>Go to Nova</button>
}
;(window as unknown as { runtimeTest: typeof test }).runtimeTest = test
createRoot(document.getElementById("root")!).render(location.pathname.startsWith("/apps/nova") ? <App /> : <Home />)
