import test from "node:test"
import assert from "node:assert/strict"
import { installFakeDom } from "../test-support/fake-dom.ts"
import { reuseIfUnchanged } from "../lib/discussion-viewed-set.ts"
import type { AnchoredPaneShared } from "../panels/AnchoredPane.tsx"
import type { DiscussionView } from "./use-discussions.ts"

const { container } = installFakeDom()
const React = await import("react")
const { createRoot } = await import("react-dom/client")
const { flushSync } = await import("react-dom")
const { useAnchoredShared } = await import("./use-anchored-shared.ts")
const { memo, useRef, useState, createElement } = React

// Stand-ins for the runtime's stable values: the list, the callbacks, the environment hooks.
const noop = () => {}
const stable = {
  archivedDiscussions: [], titleOf: () => "", groupingView: "none", projectGrouping: false, delegationActivity: {},
  backgroundTasksByDiscussion: {}, awaitingAnswerByDiscussion: {}, summaryViews: new Map(), heartbeatAgents: new Set(),
  offlineSessionNodes: new Set(), thumbnails: {}, agents: [], getAgent: noop, avatarRevision: 0, upstreamConnected: true,
  maintenance: {}, providers: [], pendingContext: {}, sendMessage: noop, sendInput: noop, interruptDiscussion: noop,
  answerQuestion: noop, decidePermission: noop, stopBackgroundTask: noop, loadEarlierMessages: noop, retryHistoryLoad: noop,
  rollbackDiscussion: noop, reopenDiscussion: noop, onOpenDiscussion: noop, resolveEventLink: noop, speechBackend: undefined,
}
const list = [{ id: "A" }, { id: "B" }]

const renders: Record<string, number> = {}
// The pane as the host mounts it: memoised, one render counted per render of the pane itself.
const Pane = memo(function Pane({ discussionId }: { discussionId: string; view: DiscussionView; shared: AnchoredPaneShared; focused: boolean; stateActionBusy: boolean }) {
  renders[discussionId] = (renders[discussionId] ?? 0) + 1
  return createElement("i", null, discussionId)
})

let setRuntime: (next: (current: { messages: Record<string, string[]>; discussions: typeof list }) => { messages: Record<string, string[]>; discussions: typeof list }) => void
function Host() {
  // The runtime: per discussion messages (streamed deltas land here) and the shared list.
  const [runtime, set] = useState({ messages: { A: ["a"], B: ["b"] } as Record<string, string[]>, discussions: list })
  setRuntime = set
  const views = useRef(new Map<string, DiscussionView>())
  const viewOf = (id: string) => {
    const next = { discussionId: id, messages: runtime.messages[id] } as unknown as DiscussionView
    const view = reuseIfUnchanged(views.current.get(id), next)
    views.current.set(id, view)
    return view
  }
  const shared = useAnchoredShared({ ...stable, discussions: runtime.discussions } as unknown as AnchoredPaneShared)
  return createElement("div", null, ["A", "B"].map(id => createElement(Pane, { key: id, discussionId: id, view: viewOf(id), shared, focused: id === "A", stateActionBusy: false })))
}

test("a streamed event in one discussion re-renders that pane and no other", () => {
  const root = createRoot(container)
  flushSync(() => root.render(createElement(Host)))
  assert.deepEqual(renders, { A: 1, B: 1 })

  for (let delta = 1; delta <= 5; delta++) {
    flushSync(() => setRuntime(current => ({ ...current, messages: { ...current.messages, B: [...current.messages.B, `delta ${delta}`] } })))
  }
  assert.deepEqual(renders, { A: 1, B: 6 })

  // A render of the host with nothing new (the page's own state moved) re-renders no pane.
  flushSync(() => setRuntime(current => ({ ...current })))
  assert.deepEqual(renders, { A: 1, B: 6 })
})

test("what every pane shares re-renders every pane when it changes", () => {
  const before = { ...renders }
  flushSync(() => setRuntime(current => ({ ...current, discussions: [...current.discussions] })))
  assert.deepEqual(renders, { A: before.A + 1, B: before.B + 1 })
})
