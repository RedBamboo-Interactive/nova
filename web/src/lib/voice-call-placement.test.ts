import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  BAR, DOCK, VOICE_PANEL_ID, chatPlacement, closeAction, dockShowsCall, pageShowsCall, settlePlacement, showsCallBar,
  type VoiceCallPlacement,
} from "./voice-call-placement.ts"

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n")
const chat = "/apps/nova/chat/d1"
const page = (pathname: string, owner: "chat" | "home" = "chat"): VoiceCallPlacement =>
  ({ kind: "page", pathname, owner, returnOnMinimize: false })

test("a chat's call opens in the dock panel where the shell docks, else on its page", () => {
  assert.equal(VOICE_PANEL_ID, "nova:voice")
  assert.equal(chatPlacement(true, chat), DOCK)
  assert.deepEqual(chatPlacement(false, chat), page(chat))
  assert.deepEqual(chatPlacement(false, chat, true), { ...page(chat), returnOnMinimize: true })
})

test("the dock panel follows navigation; leaving a page's call minimises it, as before", () => {
  assert.equal(settlePlacement(DOCK, "/apps/codered", true), DOCK)
  assert.equal(settlePlacement(DOCK, "/home", true), DOCK)
  const here = page(chat)
  assert.equal(settlePlacement(here, chat, false), here)
  assert.equal(settlePlacement(here, "/apps/codered", false), BAR)
  assert.equal(settlePlacement(page("/home", "home"), "/apps/nova/chat", false), BAR)
  assert.equal(settlePlacement(BAR, "/anywhere", true), BAR)
})

test("docking turning off minimises the dock panel; turning on moves a chat's call into it, never Home's", () => {
  assert.equal(settlePlacement(DOCK, chat, false), BAR)
  assert.equal(settlePlacement(page(chat), chat, true), DOCK)
  const home = page("/home", "home")
  assert.equal(settlePlacement(home, "/home", true), home)
})

test("each view shows only its own placement, and a mobile pause hides both", () => {
  assert.equal(pageShowsCall(page(chat), chat, "connected"), true)
  assert.equal(pageShowsCall(page(chat), "/apps/codered", "connected"), false)
  assert.equal(pageShowsCall(page(chat), chat, "paused"), false)
  assert.equal(pageShowsCall(DOCK, chat, "connected"), false)
  assert.equal(dockShowsCall(DOCK, true, "ready"), true)
  assert.equal(dockShowsCall(DOCK, true, "ended"), true)
  assert.equal(dockShowsCall(DOCK, false, "connected"), false)
  assert.equal(dockShowsCall(DOCK, true, "paused"), false)
  assert.equal(dockShowsCall(page(chat), true, "connected"), false)
})

test("closing the panel minimises a talking call and closes anything else", () => {
  assert.equal(closeAction("connected"), "minimize")
  assert.equal(closeAction("degraded"), "minimize")
  for (const phase of ["ready", "starting", "ended", "error", "closing"] as const) assert.equal(closeAction(phase), "stop", phase)
})

test("the call bar steps aside only for a call view in this window: the overlay keeps it in the header", () => {
  const live = { hasOrigin: true, phase: "connected" as const, transport: true, dockPanelInWindow: false, pagePanelMounted: false }
  assert.equal(showsCallBar(live), true)
  assert.equal(showsCallBar({ ...live, dockPanelInWindow: true }), false)
  assert.equal(showsCallBar({ ...live, pagePanelMounted: true }), false)
  assert.equal(showsCallBar({ ...live, hasOrigin: false }), false)
  assert.equal(showsCallBar({ ...live, phase: "ready", transport: false }), false)
  assert.equal(showsCallBar({ ...live, phase: "paused", transport: false }), true)
})

test("one call service owns the panel: Alt+V and Voice commit it, then pop it out in the same task", () => {
  const service = read("../components/voice-call-service.tsx")
  const open = service.slice(service.indexOf("const open = useCallback("), service.indexOf("const openHere = useCallback("))
  // The panel registers synchronously inside the key press or click, then the overlay is requested at once.
  assert.match(open, /flushSync\(\(\) => \{\s+opened = openCall\(origin\)\s+if \(opened\) setPlacement\(DOCK\)\s+\}\)/)
  assert.match(open, /controller\.popOutToOverlay\?\.\(VOICE_PANEL_ID\)/)
  assert.doesNotMatch(open, /await|\.then\(|setTimeout|requestAnimationFrame/)
  assert.ok(open.indexOf("flushSync(") < open.indexOf("popOutToOverlay"))
  // One controller: the service is the only caller of useVoiceSession; the dock panel only presents it.
  assert.equal(service.match(/useVoiceSession\(\)/g)?.length, 1)
  const panel = read("../components/voice-dock-panel.tsx")
  assert.doesNotMatch(panel, /useVoiceSession\(\)/)
  assert.match(panel, /<DockPanel id=\{VOICE_PANEL_ID\} title="Leaf Voice"[^>]*defaultZone="right"[^>]*onClose=\{onClose\}/)
  assert.match(panel, /layout="dock"\s+overlay=\{inOverlay\}/)
  // The panel's own pop out runs straight from its click.
  assert.match(panel, /const popOut = useCallback\(\(\) => \{ dock\?\.popOutToOverlay\?\.\(VOICE_PANEL_ID\) \}, \[dock\]\)/)
  // A shell without the overlay still docks the panel.
  assert.match(panel, /typeof useIsInDockOverlay === "function" \? useIsInDockOverlay : \(\) => false/)
})

test("the call bar's open action reveals the dock panel, or focuses the overlay it is in", () => {
  const service = read("../components/voice-call-service.tsx")
  const reopen = service.slice(service.indexOf("const reopen = useCallback("), service.indexOf("const minimize = useCallback("))
  assert.match(reopen, /if \(!dockOn\) \{\s+openConversation\(\)/)
  assert.match(reopen, /if \(placement\.kind === "dock" && focusOverlay\(\)\) return\s+setPlacement\(DOCK\)/)
})

test("Float is gone: no floating surface, command, shortcut, global input or floating presentation", () => {
  const sources = [
    "../plugin.ts", "../components/voice-call-service.tsx", "../components/voice-dock-panel.tsx",
    "../components/voice-session-panel.tsx", "../components/discussion-voice-panel.tsx", "../panels/ChatView.tsx",
    "../panels/AnchoredPane.tsx", "../components/nova-anchors.tsx", "../components/discussion/discussion-actions.ts",
    "../components/discussion/what-i-see.tsx", "../plugin.css", "../../../plugin.json",
  ].map(read).join("\n")
  for (const gone of [/floating-chat"|nova:floating-chat/, /nova:float-chat/, /Ctrl\+Alt\+N/, /global-input/, /presentation="floating"/, /\bonFloat\b/, /Float Nova/]) {
    assert.doesNotMatch(sources, gone)
  }
})
