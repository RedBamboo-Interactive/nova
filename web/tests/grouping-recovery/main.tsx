import React, { useState } from "react"
import { createRoot } from "react-dom/client"
import { MemoryRouter } from "react-router-dom"
import { DiscussionSidebar } from "../../src/components/discussion/discussion-sidebar"
import { useDiscussionGrouping } from "../../src/hooks/use-discussion-grouping"
import { api } from "../../src/lib/api"
import type { DiscussionGroupingView } from "../../src/lib/discussion-grouping"
import type { DiscussionInfo } from "../../src/lib/types"
import "../sidebar-activity/fixture.css"

const rows: DiscussionInfo[] = Array.from({ length: 63 }, (_, index) => ({
  id: String(index + 1),
  entityId: "fixture-" + (index + 1),
  title: "Topic " + (index + 1),
  type: "chat",
  status: "idle",
  sessionId: null,
  agentId: "nova",
  messageCount: 8,
  createdAt: "2026-12-11T00:00:00Z",
  lastActivity: "2026-12-11T00:00:00Z",
  lastReadAt: null,
}))

const fixture = {
  reads: 0, posts: 0, aborts: 0, mode: "fail", until: 0, revision: 0,
  cached: null as DiscussionGroupingView | null,
  finish: () => {},
}
Object.assign(window, { groupingFixture: fixture })

const fingerprint = () => "fixture-" + fixture.revision
function view(retryAfterSeconds = 0, attemptFailed: boolean | null = null): DiscussionGroupingView {
  return {
    fingerprint: fingerprint(),
    sourceFingerprint: fixture.cached?.sourceFingerprint ?? null,
    updatedAt: fixture.cached?.updatedAt ?? null,
    groupOrder: fixture.cached?.groupOrder ?? [],
    assignments: fixture.cached?.assignments ?? [],
    groups: fixture.cached?.groups ?? [],
    retryAfterSeconds,
    attemptFailed,
  }
}

Object.assign(api, {
  get: async () => {
    fixture.reads++
    return view(Math.max(0, Math.ceil((fixture.until - Date.now()) / 1000)))
  },
  post: async (_path: string, _body: unknown, signal: AbortSignal) => {
    fixture.posts++
    if (fixture.mode === "fail" || fixture.mode === "defer") {
      fixture.until = Date.now() + 120000
      return view(120, fixture.mode === "fail")
    }
    const source = fingerprint()
    return new Promise<DiscussionGroupingView>((resolve, reject) => {
      const abort = () => {
        fixture.aborts++
        reject(new DOMException("Aborted", "AbortError"))
      }
      signal.addEventListener("abort", abort, { once: true })
      fixture.finish = () => {
        signal.removeEventListener("abort", abort)
        fixture.cached = {
          ...view(),
          sourceFingerprint: source,
          updatedAt: new Date().toISOString(),
          groupOrder: ["Fixture project"],
          groups: [{ name: "Fixture project", icon: "layout", thumbnailDiscussionId: null }],
          assignments: rows.map(row => ({
            discussionId: row.id, sourceTitle: row.title, group: "Fixture project", label: row.title, icon: "layout",
          })),
        }
        resolve(fixture.cached)
      }
    })
  },
})

const noop = () => {}

function Fixture() {
  const [enabled, setEnabled] = useState(true)
  const [discussions, setDiscussions] = useState(rows)
  const [selected, setSelected] = useState<string | null>(null)
  const grouping = useDiscussionGrouping(enabled, discussions)
  return <MemoryRouter>
    <button type="button" onClick={() => setEnabled(value => !value)}>{enabled ? "Disable grouping" : "Enable grouping"}</button>
    <button type="button" onClick={() => {
      fixture.revision++
      setDiscussions(rows.map((row, index) => index === 0 ? { ...row, messageCount: 8 + fixture.revision } : row))
    }}>Change grouping input</button>
    <div style={{ width: "min(100vw, 420px)", height: "80vh" }}>
      <DiscussionSidebar discussions={discussions} loadState="ready" onRetryLoad={noop}
        delegationActivity={{}} backgroundTasks={{}} activeDiscussionId={selected} onSelect={setSelected} showAvatars={false}
        onArchive={noop} onRotate={noop} onDismiss={noop} onRowAction={noop} onUpdateTitle={noop} getAgent={() => undefined}
        grouping={grouping.view} groupingEnabled={enabled} groupingLoading={grouping.loading} refineTitles useThumbnails={false}
        collapsedGroups={[]} onToggleGroup={noop} groupSort={{ mode: "activity", manualOrder: [] }} onReorderGroups={noop}
        groupingUnavailable={grouping.unavailable} groupingRetryPending={grouping.retryPending} onRetryGrouping={grouping.retry} />
    </div>
  </MemoryRouter>
}

createRoot(document.getElementById("root")!).render(<Fixture />)
