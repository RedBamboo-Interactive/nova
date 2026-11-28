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
  discussionId: "a", enabled: true, override: null, version: "x", stale: false, summary: needsYou,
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
    const components = await server.ssrLoadModule("/src/components/discussion/discussion-summary.tsx")
    const React = await import("react")
    const { renderToStaticMarkup } = await import("react-dom/server")
    return renderToStaticMarkup(build(components, React.createElement) as any)
  } finally {
    await server.close()
  }
}

const red = { colour: "red", moving: false, label: "Needs you: approve the Sandbox launch", word: "Needs you" } as const
const stoppedRed = { colour: "red", moving: false, label: "Needs you: stopped before it finished: tell it to continue, or close it", word: "Needs you" } as const

test("the list row no longer carries a summary glyph: the square is its only state signal", () => {
  assert.doesNotMatch(summarySource, /SummaryStatusIcon|discussion-summary-status/)
  assert.doesNotMatch(sidebarSource, /SummaryStatusIcon|currentDiscussionSummary|summary\.text/)
})

test("inside a discussion the chip wears the row's colour and short word, and opens the summary", async () => {
  const chip = await render(({ StatusChipButton }, h) => h(StatusChipButton, { state: red, expanded: false, onClick: () => {} }))
  assert.match(chip, /<button type="button" aria-haspopup="dialog" aria-expanded="false" aria-label="Status: Needs you: approve the Sandbox launch\. Show summary"/)
  assert.equal(chip.replace(/<[^>]+>/g, "").trim(), "Needs you")
  assert.match(chip, /data-state-colour="red"/)
  assert.match(chip, /border-accent-red-a30 bg-accent-red-a10 text-accent-red font-semibold/)
  // The row's square, at the chip's size, in the same colour: no icon glyph.
  assert.match(chip, /data-slot="discussion-state-square" data-state-colour="red"/)
  assert.match(chip, /--morph-color:var\(--color-accent-red\)/)
  assert.doesNotMatch(chip, /<i |accent-gold|amber|text-primary|domain-presence/)
  // Closed, the modal's content is not on the page.
  assert.doesNotMatch(chip, /Approve the Sandbox launch/)
  assert.doesNotMatch(chip, /The eval is ready/)

  const words: [string, string, string][] = [
    ["gold", "Working", "var(--color-accent-gold)"],
    ["magenta", "In progress", "var(--color-accent-magenta, rgb(236 72 153))"],
    ["teal", "Idle", "var(--color-accent-teal)"],
    ["teal", "Done", "var(--color-accent-teal)"],
    ["grey", "Sleeping", "var(--color-text-disabled)"],
  ]
  for (const [colour, word, css] of words) {
    const html = await render(({ StatusChipButton }, h) => h(StatusChipButton, {
      state: { colour, moving: colour === "gold", label: word, word }, expanded: true, onClick: () => {},
    }))
    assert.equal(html.replace(/<[^>]+>/g, "").trim(), word)
    assert.match(html, new RegExp(`data-state-colour="${colour}"`))
    assert.ok(html.includes(`--morph-color:${css}`), word)
    assert.equal(/animation-play-state:paused/.test(html), colour !== "gold", word)
    assert.doesNotMatch(html, /accent-red|amber|domain-presence/)
  }

  // Clicking opens the shared Dialog (base-ui; exercised in the browser) with the details below.
  assert.match(summarySource, /<StatusChipButton state=\{state\} expanded=\{open\} onClick=\{\(\) => setOpen\(true\)\} \/>/)
  assert.match(summarySource, /<Dialog open=\{open\} onOpenChange=\{setOpen\}>/)
  assert.match(summarySource, /import \{ Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, cn \} from "@redbamboo\/ui"/)
  assert.match(summarySource, /w-\[calc\(100vw-2rem\)\] max-w-md/)
  assert.match(summarySource, /<StateSquare state=\{state\} \/>\s*\{state\.word\}/)

  const details = await render(({ DiscussionSummaryDetails }, h) => h(DiscussionSummaryDetails, {
    summary: needsYou, state: red, view: resolvedView, onOpenDiscussion: () => {},
  }))
  for (const text of ["What you need to do", "Approve the Sandbox launch", "Overview", "The eval is ready to launch in the Sandbox.",
    "What’s next", "The eval runs once approved.", "Updated", "Orbit", "Summary: Needs you"])
    assert.ok(details.includes(text), text)
  assert.match(details, /data-slot="discussion-summary-open-via"/)
  assert.match(details, /<time dateTime="2026-11-28T09:04:00Z">/)
  // The action block wears the chip's red, never amber, the brand or magenta.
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

  // ChatView shows the chip with the state discussionState gives it, not the old card.
  assert.match(chatViewSource, /<DiscussionStatusChip key=\{activeDiscussion\.id\} summary=\{activeSummary\} state=\{activeState\} view=\{summaryView\}/)
  assert.match(chatViewSource, /const activeState = activeDiscussion \? discussionStateResolver\(/)
  assert.match(chatViewSource, /onOpenDiscussion=\{handleSelectDiscussion\}/)
  assert.doesNotMatch(chatViewSource, /DiscussionSummaryCard/)
})
