import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { DiscussionInfo } from "../../lib/types.ts"

const behaviourSource = readFileSync(new URL("./discussion-behaviour.tsx", import.meta.url), "utf8")
// Session Info (behaviours included) is built by one hook, for the centre and for every anchored pane.
const sessionInfoSource = readFileSync(new URL("../../hooks/use-discussion-session-info.tsx", import.meta.url), "utf8")
const webRoot = fileURLToPath(new URL("../../../", import.meta.url))

function discussion(overrides: Partial<DiscussionInfo> = {}): DiscussionInfo {
  return {
    id: "orbit", entityId: "orbit-entity", title: "Orbit", sessionId: "orbit-session", status: "idle", type: "chat",
    createdAt: "2026-11-28T09:00:00.000Z", lastActivity: "2026-11-28T09:01:00.000Z", messageCount: 3, agentId: "nova",
    orchestrated: true,
    ...overrides,
  }
}

const ongoing = discussion({ orchestration: { state: "ongoing", dueAt: "2026-11-28T09:04:00.000Z", chain: 2 } })
const settled = discussion({
  orchestration: { state: "settled", dueAt: null, chain: 2, settledReason: "complete", settledBy: "summary", settledAt: "2026-11-28T09:05:00.000Z" },
})

/** Renders the real components (TSX compiled by Vite, as in the bundle) to static markup. */
async function render(build: (components: Record<string, any>, h: typeof import("react").createElement) => unknown) {
  const { createServer } = await import("vite")
  const server = await createServer({
    root: webRoot, configFile: false, logLevel: "silent", appType: "custom",
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
    esbuild: { jsx: "automatic" },
    resolve: { dedupe: ["react", "react-dom"] },
    ssr: { external: ["react", "react-dom"] },
  })
  try {
    const components = await server.ssrLoadModule("/src/components/discussion/discussion-behaviour.tsx")
    const React = await import("react")
    const { renderToStaticMarkup } = await import("react-dom/server")
    return renderToStaticMarkup(build(components, React.createElement) as any)
  } finally {
    await server.close()
  }
}

test("the list marks carry no Orchestrated heart, ongoing or settled: the square alone says what it is doing", async () => {
  for (const d of [ongoing, settled, discussion({ orchestration: { dueAt: null, chain: 0 } })]) {
    const html = await render(({ DiscussionBehaviourMarks }, h) => h(DiscussionBehaviourMarks, { discussion: d }))
    assert.equal(html, "")
  }
  // What a discussion is stays marked, quietly: a chosen LIVE timeline and Confidential.
  const marked = await render(({ DiscussionBehaviourMarks }, h) =>
    h(DiscussionBehaviourMarks, { discussion: { ...ongoing, liveTimeline: true, liveTimelineSource: "explicit", confidential: true } }))
  assert.match(marked, /aria-label="Daily timeline"/)
  assert.match(marked, /aria-label="Confidential"/)
  assert.doesNotMatch(marked, /ph-heartbeat|data-orchestration|domain-presence/)
  assert.doesNotMatch(behaviourSource, /ORCHESTRATION_LABELS|ongoingMark/)
})

test("the Info modal's Orchestrated row says the same thing in words", async () => {
  const words = await render(({ OrchestrationStatus }, h) => h("div", null,
    h(OrchestrationStatus, { discussion: ongoing }),
    h(OrchestrationStatus, { discussion: { ...ongoing, status: "thinking", orchestration: { state: "ongoing", dueAt: null, chain: 1 } } }),
    h(OrchestrationStatus, { discussion: settled }),
    h(OrchestrationStatus, { discussion: { ...settled, orchestration: { ...settled.orchestration!, settledReason: "needs_you" } } }),
    h(OrchestrationStatus, { discussion: { ...settled, orchestration: { ...settled.orchestration!, settledReason: "no_decision" } } }),
    h(OrchestrationStatus, { discussion: { ...settled, orchestration: { ...settled.orchestration!, settledReason: "heartbeat" } } }),
  ))
  assert.match(words, />Ongoing · the Heartbeat keeps it moving · 2 steps since you last wrote</)
  assert.match(words, />Ongoing · working · 1 step since you last wrote</)
  assert.match(words, />Settled until you write · done</)
  assert.match(words, />Settled until you write · needs you</)
  assert.match(words, />Settled until you write · the Heartbeat gave no decision</)
  assert.match(words, />Settled until you write · the Heartbeat left it to you</)
  // The armed countdown and its red ping are gone.
  assert.doesNotMatch(words, /Heartbeat checks|animate-ping|accent-red/)
})

test("no red remains on the Orchestrated status or its Info row, which keeps its magenta and grey icon", () => {
  assert.doesNotMatch(behaviourSource, /accent-red|checks in soon|Heartbeat check due/)
  assert.match(behaviourSource, /export const ORCHESTRATION_ONGOING_COLOR = STATE_COLOURS\.magenta/)
  assert.match(sessionInfoSource, /key: "orchestrated",[\s\S]{0,200}accent: orchestrationAccent\(discussion\)/)
})
