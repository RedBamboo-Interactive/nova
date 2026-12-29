import React from "react"
import { createRoot } from "react-dom/client"
import { Toaster } from "@redbamboo/ui"
import { api, ApiError } from "../../src/lib/api"
import { ChatPanel } from "@redbamboo/chat"
import { useDiscussions } from "../../src/hooks/use-discussions"
import { useDiscussionToolFields } from "../../src/hooks/use-discussion-tool-fields"
import { setDiscussionList } from "../../src/lib/discussion-list-store"
import "../approval-surface/fixture.css"

const discussion = { id: "live", entityId: "entity", title: "LIVE fixture", titleSource: "system", sessionId: "session-live", status: "idle", type: "live", createdAt: "2026-10-02T12:00:00Z", lastActivity: "2026-10-02T12:00:00Z", messageCount: 0, lastReadAt: null, conversationRevision: 0, readConversationRevision: 0, agentId: "agent" } as const
const test = { status: "Active", hold: false, pending: [] as (() => void)[], runtime: null as ReturnType<typeof useDiscussions> | null,
  activeView: null as ReturnType<ReturnType<typeof useDiscussions>["viewOf"]> | null,
  listStatus: "idle" as "idle" | "archived",
  posts: [] as string[],
  sent: undefined as { ageMs?: number } | undefined,
  admission: { accepted: true, disposition: "queued" } as Record<string, unknown>,
  holdAdmission: false, pendingAdmission: [] as (() => void)[],
  holdAuthority: false, pendingAuthority: [] as (() => void)[], authorityReads: 0, controlReads: 0, unavailableAuthority: false,
  admit: async () => {
    const admission = test.admission
    if (test.holdAdmission) await new Promise<void>(resolve => test.pendingAdmission.push(resolve))
    return admission
  },
  replace: (sessionId: string, status: "idle" | "stopped" | "archived" = "idle") => setDiscussionList([{ ...discussion, sessionId, status }]),
  legacy: new URLSearchParams(location.search).has("legacy"),
  compact: new URLSearchParams(location.search).has("compact"),
  far: new URLSearchParams(location.search).has("far"),
  // Records of the far-back fixture: a question and its answer per turn, the last ones added by the test.
  turns: 40, holdReads: null as null | "around" | "before" | "after", heldReads: [] as (() => void)[], refuseAround: false,
  projection: "compact-v1", epoch: "fixture/epoch+1", historyPaths: [] as string[],
  initialFailure: true,
  event: (status: string) => test.runtime!.handleWsEvent({ type: "session.updated", data: { id: "session-live", status } }),
  stream: (event: object) => test.runtime!.handleWsEvent({ type: "session.stream", data: { sessionId: "session-live", event } }),
}

function catalog(base: string, pagePath: string) {
  return { paths: Object.fromEntries([pagePath, "/messages/{recordId}/arguments", "/messages/{recordId}/result"]
    .map(suffix => [base + suffix, { get: {} }])) }
}

function compactPage() {
  const base = { role: "assistant", timestamp: discussion.createdAt, messageUid: "turn", epoch: test.epoch }
  const messages = Array.from({ length: 205 }, (_, index) => {
    const id = 2 * index + 1
    const messageId = `call-${index}`
    return [
      { ...base, id, sequence: id, eventType: "tool_use", toolName: "Write", messageId,
        toolInputRef: { recordId: id, field: "arguments", state: "available" },
        toolActivity: { name: "Write", category: "mutating", target: { path: `fixture-${index}.txt` } } },
      { ...base, id: id + 1, sequence: id + 1, eventType: "tool_result", messageId,
        payloadRef: { recordId: id + 1, kind: "tool-output", available: true, length: 6 },
        toolActivity: { outcome: "failed" } },
    ]
  }).flat()
  return {
    discussion, session: { id: "session-live", status: "Idle" }, overlays: [],
    messages: [...messages, { ...base, id: 411, sequence: 411, eventType: "text", phase: "final_answer", content: "Final reply exactly once." }],
    page: { direction: "newest", projection: test.projection, epoch: test.epoch, oldestCursor: "opaque-oldest-cursor",
      newestCursor: "opaque-cursor", hasEarlier: false, hasLater: false, fromSequence: 1, throughSequence: 411, boundaryComplete: true },
  }
}

const FAR_PAGE = 6
/** A page of the far-back fixture; cursors are the record ids themselves. */
async function farPage(path: string) {
  const query = new URL(path, "http://fixture.invalid").searchParams
  const direction = (["around", "before", "after"] as const).find(name => query.has(name)) ?? "newest"
  if (direction !== "newest" && test.holdReads === direction) await new Promise<void>(resolve => test.heldReads.push(resolve))
  const all = Array.from({ length: test.turns * 2 }, (_, index) => {
    const id = index + 1, turn = Math.ceil(id / 2), mine = id % 2 === 1
    return { id, sequence: id, epoch: test.epoch, role: mine ? "user" : "assistant", eventType: "text",
      messageUid: `${mine ? "q" : "a"}${turn}`, content: `${mine ? "Question" : "Answer"} ${turn}`,
      timestamp: new Date(Date.UTC(2026, 9, 2, 12, 0, id)).toISOString() }
  })
  let from: number, to: number
  if (direction === "around") {
    from = all.findIndex(record => record.messageUid === query.get("around"))
    if (from < 0 || test.refuseAround) throw new ApiError(404, "message_not_found", "Not here")
    to = from + FAR_PAGE
  } else if (direction === "after") { from = Number(query.get("after")); to = from + FAR_PAGE }
  else { to = direction === "before" ? Number(query.get("before")) - 1 : all.length; from = Math.max(0, to - FAR_PAGE) }
  const messages = all.slice(from, to)
  const at = messages[0]
  return {
    discussion, session: { id: "session-live", status: test.status }, messages,
    overlays: at ? [{ id: `note-${at.id}`, messageUid: `note-${at.id}`, role: "system", source: "event:test", timestamp: at.timestamp, parts: [{ type: "text", content: `Note ${at.id}` }] }] : [],
    messageContexts: [],
    page: { direction, projection: "compact-v1", epoch: test.epoch, oldestCursor: at ? String(at.id) : query.get("before") ?? query.get("after"),
      newestCursor: at ? String(messages.at(-1)!.id) : query.get("after") ?? query.get("before"),
      hasEarlier: from > 0, hasLater: to < all.length, fromSequence: at?.id ?? null, throughSequence: messages.at(-1)?.id ?? null, boundaryComplete: true },
  }
}

Object.assign(api, {
  get: async (path: string) => {
    if (path === "/openapi.json") return test.compact || test.far ? catalog("/api/apps/nova/discussions/{id}", "/history-page/compact") : { paths: {} }
    if (path === "/compute/openapi.json") return catalog("/ai-session/sessions/{id}", "/transcript-page/compact")
    if (path.includes("delegations")) return {}
    if (path === "/api/apps/nova/discussions") return [{ ...discussion, status: test.listStatus }]
    if (path.includes("/ai-session/sessions?")) return [{ id: "session-live", status: test.status }]
    if (path.includes("history-page")) {
      test.historyPaths.push(path)
      if (test.far) return farPage(path)
      if (test.compact) {
        if (!path.includes("/history-page/compact?")) throw new Error("Compact fixture requested raw history")
        if (test.initialFailure) throw new ApiError(413, "transcript_message_too_large", "Fixture page too large")
        return compactPage()
      }
      const status = test.status
      if (test.hold) await new Promise<void>(resolve => test.pending.push(resolve))
      if (test.legacy) return { discussion, messages: [] }
      return { discussion, session: { id: "session-live", status }, messages: [], overlays: [], page: { direction: "newest", epoch: null, oldestCursor: null, newestCursor: null, hasEarlier: false, hasLater: false, fromSequence: null, throughSequence: null, boundaryComplete: true } }
    }
    // Pending questions and approvals, read beside the lifecycle: counted apart, and never held with it.
    if (path.startsWith("/ai-session/sessions/") && path.endsWith("?tail=0")) {
      test.controlReads++
      return { session: { id: "session-live", status: test.status }, messages: [] }
    }
    if (path.startsWith("/ai-session/sessions/")) {
      const status = test.status
      test.authorityReads++
      if (test.holdAuthority) await new Promise<void>(resolve => test.pendingAuthority.push(resolve))
      if (test.unavailableAuthority) throw new Error("Fixture: lifecycle unavailable")
      if (test.hold) await new Promise<void>(resolve => test.pending.push(resolve))
      return { session: { id: "session-live", status }, messages: [] }
    }
    return { discussion, messages: [] }
  },
  post: (path: string) => { test.posts.push(path); return test.admit() },
  postWithHeaders: (path: string, body: { ageMs?: number }) => { test.posts.push(path); test.sent = body; return test.admit() },
  put: async () => ({ ...discussion }),
})
setDiscussionList([{ ...discussion }])
function App() {
  const runtime = useDiscussions()
  test.runtime = runtime
  test.activeView = runtime.viewOf("live")
  const detail = runtime.activeToolDetailView
  const toolFields = useDiscussionToolFields(runtime.activeDiscussionId, detail?.sessionId ?? null, detail?.epoch)
  if (test.compact && runtime.activeDiscussion) return (
    <main style={{ height: "100dvh" }}>
      {runtime.historyLoadFailure && <div role="alert">{runtime.historyLoadFailure.message}
        <button onClick={() => void runtime.retryHistoryLoad("live")}>Retry history</button>
      </div>}
      <ChatPanel messages={runtime.activeMessages} sessionId={runtime.activeDiscussion.sessionId ?? undefined}
        hideComposer persistQueue={false} {...toolFields} />
    </main>
  )
  return <><button onClick={() => runtime.selectDiscussion("live")}>Open LIVE</button><output data-testid="state">{JSON.stringify({ streaming: runtime.isStreaming, resumePending: runtime.isResumePending, question: !!runtime.pendingQuestion, status: runtime.activeDiscussion?.status, sessionId: runtime.activeDiscussion?.sessionId })}</output></>
}
;(window as unknown as { runtimeTest: typeof test }).runtimeTest = test
createRoot(document.getElementById("root")!).render(<><App /><Toaster /></>)
