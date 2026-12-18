import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import type { DiscussionSummary, DiscussionSummaryView } from "../../lib/discussion-summaries.ts"
import { discussionState } from "../../lib/discussion-state.ts"
import type { DiscussionDelegationActivity, DiscussionInfo } from "../../lib/types.ts"

const sidebarSource = readFileSync(new URL("./discussion-sidebar.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
const summarySource = readFileSync(new URL("./discussion-summary.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n")
// The centre renders its chat through DiscussionPane, which holds the activity row.
const chatViewSource = ["ChatView.tsx", "DiscussionPane.tsx"]
  .map(file => readFileSync(new URL(`../../panels/${file}`, import.meta.url), "utf8").replace(/\r\n/g, "\n")).join("\n")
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

const discussionBase = {
  id: "a", entityId: "a", title: "Orbit", titleSource: null, sessionId: "s-a", status: "idle", type: "chat",
  createdAt: "", lastActivity: "2026-11-28T09:00:00Z", messageCount: 1, lastReadAt: null, conversationRevision: 1, readConversationRevision: 1, agentId: "nova",
} satisfies DiscussionInfo

// The states the list and the row decide, through the one function.
const red = discussionState({ discussion: discussionBase, summaryView: resolvedView })
const stoppedRed = discussionState({ discussion: discussionBase, summaryView: { ...resolvedView, via: null, summary: { ...needsYou, text: { ...needsYou.text, status: "in_progress", userAction: null, waitingOn: null } } } })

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
    "What’s next", "The eval runs once approved.", "Updated", "Orbit"])
    assert.ok(details.includes(text), text)
  // The action and where it lives, in one line: the waited-on discussion is the link.
  assert.match(details, /What you need to do<\/h3><p class="font-medium text-contrast">Approve the Sandbox launch, in <button type="button" data-slot="discussion-summary-open-via"[^>]*>Orbit<\/button><\/p>/)
  assert.doesNotMatch(details, /which this discussion is waiting on|Summary: /)
  // The footer only dates it.
  assert.match(details, /<p class="text-xs text-text-muted">Updated <time dateTime="2026-11-28T09:04:00Z">/)
  assert.match(details, /<time dateTime="2026-11-28T09:04:00Z">/)
  // The action block wears the state's teal, never amber, the brand or magenta.
  assert.match(details, /data-slot="discussion-summary-action" class="rounded-lg border border-accent-teal-a30 bg-accent-teal-a10 /)
  assert.match(details, /class="mb-1 text-xs font-semibold text-accent-teal">What you need to do/)
  assert.doesNotMatch(details, /text-primary|primary-a|domain-presence|accent-gold|amber/)

  // Stalled mid-task: no summarised action, so the state's own words (its label) say where it is.
  const stopped = await render(({ DiscussionSummaryDetails }, h) => h(DiscussionSummaryDetails, {
    summary: { ...needsYou, text: { ...needsYou.text, status: "in_progress", userAction: null, waitingOn: null } }, state: stoppedRed,
  }))
  assert.match(stopped, /What you need to do<\/h3><p class="font-medium text-contrast">Paused · /)
  assert.doesNotMatch(stopped, /Summary: |In progress/)

  const complete = await render(({ DiscussionSummaryDetails }, h) => h(DiscussionSummaryDetails, {
    summary: { ...needsYou, text: { ...needsYou.text, status: "complete", userAction: null, waitingOn: null } },
    state: discussionState({ discussion: discussionBase }),
  }))
  assert.doesNotMatch(complete, /What you need to do/)
})

test("the Status details: under the row's colour, icon and heading, the words first, then the summary", async () => {
  // Composed as ChatView composes it: the row's item renders DiscussionStateDetails.
  const html = await render(({ withDiscussionStateActivity, DiscussionStateDetails }, h) => {
    const group = withDiscussionStateActivity(null, {
      discussion: discussionBase, state: red, summary: needsYou,
      renderDetails: (close: () => void) => h(DiscussionStateDetails,
        { discussion: discussionBase, state: red, summary: needsYou, view: resolvedView, onOpenDiscussion: () => close() }),
    })
    // The dialog's header: the same square colour, icon and the state's heading.
    assert.deepEqual([group.items[0].color, group.items[0].icon, group.items[0].title], ["var(--color-accent-teal)", "ph-bold ph-hand-palm", "Needs you"])
    assert.equal(group.icon, undefined) // no glyph beside the words; the icon only heads the dialog
    return group.items[0].renderDetails(() => {})
  })
  assert.match(html, /data-slot="discussion-state-details" data-state-colour="teal"/)
  // Said once: the action block carries the action and where; no leading words line, no state in the footer.
  assert.doesNotMatch(html, /data-slot="discussion-state-text"|Summary: /)
  assert.equal(html.match(/Approve the Sandbox launch/g)?.length, 1)
  assert.match(html, /What you need to do<\/h3><p class="font-medium text-contrast">Approve the Sandbox launch, in <button[^>]*>Orbit<\/button><\/p>/)
  for (const text of ["What you need to do", "Approve the Sandbox launch", "Overview", "The eval is ready to launch in the Sandbox.",
    "What’s next", "The eval runs once approved.", "Updated", "Orbit"])
    assert.ok(html.includes(text), text)
  assert.doesNotMatch(html, /Orchestrated|No summary yet|discussion-state-square|--morph-color/)
  assert.doesNotMatch(html, /accent-gold|amber|domain-presence|<i /)
})

test("orchestrated: the details carry its state and next Heartbeat check, then the Heartbeat's decision", async () => {
  const dueAt = "2026-11-28T17:05:00.000Z"
  const orchestrated = { ...discussionBase, orchestrated: true, orchestration: { state: "ongoing" as const, dueAt, chain: 2 } }
  const decision: DiscussionSummary = {
    ...needsYou, source: "agent",
    text: { status: "waiting", label: "Waits on the launch", overview: "Paused until the launch plan lands.", nextStep: "Launch plan needs budget figures", userAction: null, waitingOn: "discussion:launch" },
  }
  const magenta = discussionState({ discussion: orchestrated, agentHasHeartbeat: true, titleOf: () => "Launch plan",
    summaryView: { ...resolvedView, via: null, summary: decision } })
  const html = await render(({ withDiscussionStateActivity, DiscussionStateDetails }, h) => {
    const group = withDiscussionStateActivity(null, {
      discussion: orchestrated, state: magenta, summary: decision,
      renderDetails: () => h(DiscussionStateDetails, { discussion: orchestrated, state: magenta, orchestration: "ongoing", summary: decision, titleOf: () => "Launch plan" }),
    })
    assert.equal(group.label, "Waiting on Launch plan")
    assert.deepEqual([group.icon, group.items[0].icon, group.items[0].title], [undefined, "ph-bold ph-heartbeat", "Orchestrated"])
    return group.items[0].renderDetails(() => {})
  })
  assert.ok(html.includes(">Waiting on Launch plan</p>"))
  assert.match(html, /data-slot="discussion-state-orchestration"/)
  assert.ok(html.includes("Ongoing · the Heartbeat keeps it moving · 2 steps since you last wrote"))
  assert.match(html, /Next Heartbeat check <time dateTime="2026-11-28T17:05:00.000Z">/)
  // No action block here, so the words lead; the footer only dates it.
  assert.match(html, /<p data-slot="discussion-state-text" class="font-medium text-contrast">Waiting on Launch plan<\/p>/)
  assert.doesNotMatch(html, /Summary: |What you need to do|id="summary-waiting-on"/)
  for (const text of ["Paused until the launch plan lands.", "Launch plan needs budget figures", "Updated"])
    assert.ok(html.includes(text), text)
  assert.match(html, /data-slot="discussion-state-details" data-state-colour="magenta"/)
})

test("delegated: the details carry what the one square stands for", async () => {
  const delegations: DiscussionDelegationActivity = {
    ongoingCount: 1, available: true, unknownCount: 0, linkedSessionIds: ["c1"],
    sessions: [{ sessionId: "c1", title: "Fix the flaky upload test", repositoryId: null, repository: null, status: "running", available: true }],
  }
  const state = discussionState({ discussion: discussionBase, delegations })
  const html = await render(({ DiscussionStateDetails }, h) =>
    h(DiscussionStateDetails, { discussion: discussionBase, state, summary: null }, h("section", { "data-slot": "delegations-info" }, "Fix the flaky upload test")))
  assert.ok(html.includes(">1 delegation running…</p>"))
  assert.match(html, /<section data-slot="delegations-info">Fix the flaky upload test<\/section>/)
})

test("without a summary, the details still say the state and what to do", async () => {
  const asked = discussionState({ discussion: discussionBase, awaitingAnswer: "question" })
  const html = await render(({ DiscussionStateDetails }, h) => h(DiscussionStateDetails, { discussion: discussionBase, state: asked, summary: null }))
  assert.match(html, /What you need to do<\/h3><p class="font-medium text-contrast">Answer the question<\/p>/)
  assert.equal(html.match(/Answer the question/g)?.length, 1)
  assert.ok(html.includes("No summary yet."))
  const confidential = await render(({ DiscussionStateDetails }, h) => h(DiscussionStateDetails, {
    discussion: { ...discussionBase, confidential: true }, state: discussionState({ discussion: discussionBase }),
  }))
  assert.ok(confidential.includes("Confidential discussions are not summarised."))
  assert.doesNotMatch(confidential, /What you need to do/)
})
