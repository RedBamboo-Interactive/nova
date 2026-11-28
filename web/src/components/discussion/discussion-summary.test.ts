import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { DiscussionSummary, DiscussionSummaryView } from "../../lib/discussion-summaries.ts"

const sidebarSource = readFileSync(new URL("./discussion-sidebar.tsx", import.meta.url), "utf8")
const summarySource = readFileSync(new URL("./discussion-summary.tsx", import.meta.url), "utf8")
const chatViewSource = readFileSync(new URL("../../panels/ChatView.tsx", import.meta.url), "utf8")
const webRoot = fileURLToPath(new URL("../../../", import.meta.url))

const needsYou: DiscussionSummary = {
  version: "v1",
  text: {
    status: "needs_you", label: "Sandbox launch approval", overview: "The eval is ready to launch in the Sandbox.",
    nextStep: "The eval runs once approved.", userAction: "Approve the Sandbox launch", waitingOn: "discussion:orbit-b",
  },
  source: "fast", updatedAt: "2026-11-28T09:04:00Z", sessionId: "s-a", basisActivity: "2026-11-28T09:00:00Z",
}
const resolvedView: DiscussionSummaryView = {
  discussionId: "a", enabled: true, version: "x", stale: false, summary: needsYou,
  via: { discussionId: "orbit-b", title: "Orbit", label: "Launch approval", userAction: "Approve the Sandbox launch", updatedAt: "2026-11-28T09:03:00Z" },
}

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
    const components = {
      ...await server.ssrLoadModule("/src/components/discussion/discussion-summary.tsx"),
      ...await server.ssrLoadModule("/src/lib/discussion-state-activity.ts"),
    }
    const React = await import("react")
    const { renderToStaticMarkup } = await import("react-dom/server")
    return renderToStaticMarkup(build(components, React.createElement) as any)
  } finally {
    await server.close()
  }
}

const red = { colour: "red", moving: false, label: "Needs you: approve the Sandbox launch", word: "Needs you" } as const
const stoppedRed = { colour: "red", moving: false, label: "Needs you: stopped before it finished: tell it to continue, or close it", word: "Needs you" } as const

const discussionBase = {
  id: "a", entityId: "a", title: "Orbit", titleSource: null, sessionId: "s-a", status: "idle", type: "chat",
  createdAt: "", lastActivity: "2026-11-28T09:00:00Z", messageCount: 1, lastReadAt: null, conversationRevision: 1, readConversationRevision: 1, agentId: "nova",
}

test("the list row no longer carries a summary glyph: the square is its only state signal", () => {
  assert.doesNotMatch(summarySource, /SummaryStatusIcon|discussion-summary-status/)
  assert.doesNotMatch(sidebarSource, /SummaryStatusIcon|currentDiscussionSummary|summary\.text/)
})

test("the status pill is gone: the discussion's state lives in the chat activity row", () => {
  assert.doesNotMatch(summarySource, /StatusChipButton|DiscussionStatusChip|discussion-status-chip|<Dialog\b|useState/)
  assert.doesNotMatch(chatViewSource, /DiscussionStatusChip|discussion-status-bar/)
  // The activity row's Status details use the state discussionState gives the list row.
  assert.match(chatViewSource, /const activeState = activeDiscussion \? discussionStateResolver\(/)
  assert.match(chatViewSource, /onOpenDiscussion=\{id => \{ close\(\); handleSelectDiscussion\(id\) \}\}/)
  assert.doesNotMatch(chatViewSource, /DiscussionSummaryCard/)
})

test("the summary details: what you need to do, where, overview, what's next, updated", async () => {
  const details = await render(({ DiscussionSummaryDetails }, h) => h(DiscussionSummaryDetails, {
    summary: needsYou, state: red, view: resolvedView, onOpenDiscussion: () => {},
  }))
  for (const text of ["What you need to do", "Approve the Sandbox launch", "Overview", "The eval is ready to launch in the Sandbox.",
    "What’s next", "The eval runs once approved.", "Updated", "Orbit", "Summary: Needs you"])
    assert.ok(details.includes(text), text)
  assert.match(details, /data-slot="discussion-summary-open-via"/)
  assert.match(details, /<time dateTime="2026-11-28T09:04:00Z">/)
  // The action block wears the state's red, never amber, the brand or magenta.
  assert.match(details, /data-slot="discussion-summary-action" class="rounded-lg border border-accent-red-a30 bg-accent-red-a10 /)
  assert.match(details, /class="mb-1 text-xs font-semibold text-accent-red">What you need to do/)
  assert.doesNotMatch(details, /text-primary|primary-a|domain-presence|accent-gold|amber/)

  // Stopped before it finished: no summarised action, so the state says what to do.
  const stopped = await render(({ DiscussionSummaryDetails }, h) => h(DiscussionSummaryDetails, {
    summary: { ...needsYou, text: { ...needsYou.text, status: "in_progress", userAction: null, waitingOn: null } }, state: stoppedRed,
  }))
  assert.match(stopped, /What you need to do<\/h3><p class="font-medium text-contrast">Stopped before it finished: tell it to continue, or close it<\/p>/)
  assert.ok(stopped.includes("Summary: In progress"))

  const complete = await render(({ DiscussionSummaryDetails }, h) => h(DiscussionSummaryDetails, {
    summary: { ...needsYou, text: { ...needsYou.text, status: "complete", userAction: null, waitingOn: null } },
    state: { colour: "teal", moving: false, label: "Done · idle", word: "Done" },
  }))
  assert.doesNotMatch(complete, /What you need to do/)
})

test("the state square's details render the summary, through the row's own item", async () => {
  // Composed as ChatView composes it: the row's item renders DiscussionStateDetails with the words it was given.
  const html = await render(({ withDiscussionStateActivity, DiscussionStateDetails }, h) => {
    const group = withDiscussionStateActivity(null, {
      discussion: discussionBase, state: red, agentHasHeartbeat: false, summary: needsYou,
      renderDetails: (close: () => void, words: unknown) => h(DiscussionStateDetails,
        { discussion: discussionBase, state: red, words, summary: needsYou, view: resolvedView, onOpenDiscussion: () => close() }),
    })
    assert.equal(group.items[0].title, "Status")
    return group.items[0].renderDetails(() => {})
  })
  assert.match(html, /data-slot="discussion-state-details" data-state-colour="red"/)
  // The row's dialog draws the square beside "Status"; the body says the state, once.
  assert.match(html, /<p data-slot="discussion-state-text" class="font-medium text-contrast">Needs you: approve the Sandbox launch<\/p>/)
  assert.doesNotMatch(html, /discussion-state-square|--morph-color/)
  for (const text of ["What you need to do", "Approve the Sandbox launch", "Overview", "The eval is ready to launch in the Sandbox.",
    "What’s next", "The eval runs once approved.", "Summary: Needs you", "Updated", "Orbit"])
    assert.ok(html.includes(text), text)
  assert.doesNotMatch(html, /Orchestrated|No summary yet/)
  assert.doesNotMatch(html, /accent-gold|amber|domain-presence|<i /)
})

test("orchestrated: the details carry its state and next Heartbeat check, then the Heartbeat's decision", async () => {
  const dueAt = "2026-11-28T17:05:00.000Z"
  const orchestrated = { ...discussionBase, orchestrated: true, orchestration: { state: "ongoing", dueAt, chain: 2 } }
  const decision: DiscussionSummary = {
    ...needsYou, source: "agent",
    text: { status: "waiting", label: "Waits on the launch", overview: "Paused until the launch plan lands.", nextStep: "Launch plan needs budget figures", userAction: null, waitingOn: "discussion:launch" },
  }
  const magenta = { colour: "magenta", moving: true, label: "Orchestrated · in progress", word: "In progress" } as const
  const html = await render(({ withDiscussionStateActivity, DiscussionStateDetails }, h) => {
    const group = withDiscussionStateActivity(null, {
      discussion: orchestrated, state: magenta, agentHasHeartbeat: true, summary: decision, titleOf: () => "Launch plan",
      renderDetails: (_close: () => void, words: unknown) => h(DiscussionStateDetails, { discussion: orchestrated, state: magenta, words, summary: decision, titleOf: () => "Launch plan" }),
    })
    assert.equal(group.label, "In progress · Orchestrated · waiting on Launch plan")
    return group.items[0].renderDetails(() => {})
  })
  assert.ok(html.includes(">In progress · Orchestrated · waiting on Launch plan</p>"))
  assert.match(html, /data-slot="discussion-state-orchestration"/)
  assert.ok(html.includes("Ongoing · the Heartbeat keeps it moving · 2 steps since you last wrote"))
  assert.match(html, /Next Heartbeat check <time dateTime="2026-11-28T17:05:00.000Z">/)
  for (const text of ["Paused until the launch plan lands.", "Launch plan needs budget figures", "Summary: Waiting"])
    assert.ok(html.includes(text), text)
  assert.match(html, /data-slot="discussion-state-details" data-state-colour="magenta"/)
})

test("without a summary, the details still say the state and what to do", async () => {
  const asked = { colour: "red", moving: false, label: "Needs you: waiting for your answer", word: "Needs you" } as const
  const words = { label: asked.label, text: asked.label, detail: null, orchestration: null }
  const html = await render(({ DiscussionStateDetails }, h) => h(DiscussionStateDetails, { discussion: discussionBase, state: asked, words, summary: null }))
  assert.match(html, /What you need to do<\/h3><p class="font-medium text-contrast">Waiting for your answer<\/p>/)
  assert.ok(html.includes("No summary yet."))
  const idle = { colour: "teal", moving: false, label: "Idle", word: "Idle" } as const
  const confidential = await render(({ DiscussionStateDetails }, h) => h(DiscussionStateDetails, {
    discussion: { ...discussionBase, confidential: true }, state: idle, words: { label: "Idle", text: "Idle", detail: null, orchestration: null },
  }))
  assert.ok(confidential.includes("Confidential discussions are not summarised."))
  assert.doesNotMatch(confidential, /What you need to do/)
})
