import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const panelSource = readFileSync(new URL("./voice-session-panel.tsx", import.meta.url), "utf8")
const hookSource = readFileSync(new URL("../hooks/use-voice-session.ts", import.meta.url), "utf8")
const lifecycleSource = readFileSync(new URL("../lib/voice-session-lifecycle.ts", import.meta.url), "utf8")
const wakeLockSource = readFileSync(new URL("../hooks/use-screen-wake-lock.ts", import.meta.url), "utf8")
const cssSource = readFileSync(new URL("../plugin.css", import.meta.url), "utf8")
const chatViewSource = readFileSync(new URL("../panels/ChatView.tsx", import.meta.url), "utf8")
const callServiceSource = readFileSync(new URL("./voice-call-service.tsx", import.meta.url), "utf8")
// The centre and every anchored pane start the call and show its panel through these, each for its own discussion.
const discussionVoiceSource = readFileSync(new URL("./discussion-voice-panel.tsx", import.meta.url), "utf8")
const anchoredSource = readFileSync(new URL("../panels/AnchoredPane.tsx", import.meta.url), "utf8")
const menuSource = readFileSync(new URL("./discussion/discussion-actions.ts", import.meta.url), "utf8")

test("voice mode has a docked pane and an immersive modal with the active Agent portrait", () => {
  assert.match(panelSource, /fixed inset-0/)
  assert.match(panelSource, /role=\{immersive \? "dialog" : "complementary"\}/)
  assert.match(panelSource, /aria-modal=\{immersive \|\| undefined\}/)
  assert.match(chatViewSource, /data-slot="nova-discussion-pane"[\s\S]*\{voicePane\}/)
  assert.match(panelSource, /data-presentation=\{fills \? layout : docked \? "pane" : "focus"\}/)
  assert.doesNotMatch(panelSource, /fullscreen|Show full screen/i)
  assert.match(panelSource, /aria-label="Minimize call"/)
  assert.match(panelSource, /nova-voice-stage__portrait/)
  assert.match(panelSource, /data-visual-state=\{visualState\}/)
  assert.match(panelSource, /if \(event\.key === "Escape"\)/)
  assert.match(panelSource, /const target = event\.target as Node\s+if \(!panelRef\.current\?\.contains\(target\) \|\| settingsPortal\?\.contains\(target\)\) return\s+if \(event\.key === "Escape"\)/)
  assert.match(panelSource, /returnFocusRef\.current/)
  assert.match(panelSource, /returnTarget\?\.focus/)
  assert.doesNotMatch(panelSource, /GPT-Live · Nova memory and tools/)
})

test("voice controls and surfaces use the Leaf design language", () => {
  assert.match(panelSource, /import\s*\{[^}]*\bButton\b[^}]*\}\s*from "@redbamboo\/ui"/)
  assert.match(panelSource, /<Button[\s\S]*variant="outline"/)
  assert.match(panelSource, /canStart \? "default" : connecting \? "outline" : "destructive"/)
  assert.match(panelSource, /const callAction = canStart \? "Start voice call" : connecting \? "Cancel call" : "End voice session"/)
  assert.match(panelSource, /canStart \? "ph-phone" : "ph-phone-disconnect"/)
  assert.doesNotMatch(panelSource, /ph-fill ph-phone-disconnect/)
  assert.match(cssSource, /--nova-voice-accent: var\(--primary\)/)
  assert.match(cssSource, /\.nova-voice-stage__wash img \{[\s\S]*filter: blur/)
  assert.match(cssSource, /border-radius: 999px/)
  assert.match(cssSource, /nova-voice-mode-enter 220ms cubic-bezier\(0\.16, 1, 0\.3, 1\)/)
})

test("opening voice mode is free and only the green Call control starts admission", () => {
  assert.match(hookSource, /const open = useCallback\(\(callOrigin: VoiceCallOrigin\) => \{[\s\S]*setPhase\("ready"\)/)
  assert.match(callServiceSource, /const call = useVoiceSession\(\)/)
  assert.doesNotMatch(chatViewSource, /useVoiceSession\(/)
  assert.match(discussionVoiceSource, /return \{\s*discussionId: discussion\.id/)
  assert.match(chatViewSource, /voiceSurface\?\.open\(voiceCallOrigin\(activeDiscussion, /)
  assert.match(anchoredSource, /voiceSurface\?\.open\(voiceCallOrigin\(discussion, /)
  assert.match(menuSource, /onVoice: can\.offersVoice \? callbacks\.voice : undefined,/)
  assert.doesNotMatch(anchoredSource, /useVoiceSession\(/)
  assert.match(panelSource, /onClick=\{canStart \? \(\) => onStart\(settings.selection, settings.avatarMode\) : connecting \? onClose : onEnd\}/)
  assert.match(cssSource, /--nova-voice-call: #22c55e/)
  assert.match(cssSource, /\.nova-voice-mode__control--call[\s\S]*background: var\(--nova-voice-call\)/)
})

test("the call transcript uses Leaf chat without feed-through from canonical discussion rows", () => {
  assert.match(panelSource, /import \{[^}]*\bChatPanel\b[^}]*\} from "@redbamboo\/chat"/)
  assert.match(panelSource, /data-slot="voice-session-transcript"/)
  assert.match(panelSource, /<ChatPanel[\s\S]*messages=\{displayMessages\}/)
  assert.match(panelSource, /sessionId=\{null\}/)
  assert.match(panelSource, /persistQueue=\{false\}/)
  assert.match(panelSource, /hideComposer/)
  assert.doesNotMatch(panelSource, /fetch\(|useChatStream|WebSocket/)
  assert.match(discussionVoiceSource, /<VoiceSessionPanel\s+\{\.\.\.voiceSessionPanelProps\(call\)\}/)
  assert.match(chatViewSource, /<DiscussionVoicePanel\b/)
  assert.match(anchoredSource, /<DiscussionVoicePanel\b/)
  assert.match(panelSource, /useVoiceCaptionReveal\(transcriptRows, ui\.window, ended\)/)
  assert.match(panelSource, /projectVoiceMessages\(visibleRows, rebuildBlocks\)/)
  assert.match(panelSource, /renderEventDetails=\{renderVoiceEventDetails\}/)
  assert.match(panelSource, /aria-live="polite"/)
})

test("Portrait Stage uses the theme contract's pane tokens for the frame and reserves a separate transcript scroller", () => {
  assert.match(cssSource, /:scope\[data-panes\][\s\S]*border-radius: var\(--panel-radius\)/)
  assert.match(cssSource, /backdrop-filter: var\(--panel-filter\)/)
  assert.match(cssSource, /\.nova-voice-stage__transcript \{[\s\S]*min-height:/)
  assert.match(cssSource, /\.nova-voice-stage__history \{[\s\S]*min-height: 0/)
})

test("voice mode keeps the closing phase mounted for its exit", () => {
  assert.match(hookSource, /const VOICE_MODE_EXIT_MS = 160/)
  assert.match(hookSource, /setPhase\("closing"\)/)
  assert.match(hookSource, /finishCloseAfterTransition\(\)/)
  assert.match(cssSource, /\.nova-voice-mode\[data-state="closing"\]/)
  assert.match(cssSource, /nova-voice-mode-exit 160ms/)
})

test("voice mode keeps the visible screen awake and preserves desktop multitasking", () => {
  assert.match(hookSource, /useScreenWakeLock\(keepScreenAwake\)/)
  assert.match(hookSource, /phase === "starting" \|\| phase === "connected" \|\| phase === "degraded"/)
  assert.match(wakeLockSource, /navigator\.wakeLock/)
  assert.match(wakeLockSource, /request\("screen"\)/)
  assert.match(wakeLockSource, /generation !== this\.generation/)
  assert.match(hookSource, /shouldCloseVoiceWhenHidden\(document\.visibilityState\)\) disconnect\("pause"\)/)
  assert.match(lifecycleSource, /visibilityState === "hidden" && isMobileClient\(targetNavigator\)/)
  assert.match(hookSource, /window\.addEventListener\("pagehide", closeWhenPageLeaves\)/)
})

test("voice motion has a reduced-motion path", () => {
  assert.match(cssSource, /@media \(prefers-reduced-motion: reduce\)/)
  assert.match(cssSource, /\.nova-voice-mode__meter span \{\s*animation: none;\s*transition: none;/)
})

test("Home mounts one owned Leaf Voice transcript, with no second media session or caption feed", () => {
  const dashboard = readFileSync(new URL("./home-dashboard.tsx", import.meta.url), "utf8")
  const home = readFileSync(new URL("./voice-home.tsx", import.meta.url), "utf8")
  assert.match(dashboard, /ownsCall && <VoiceSessionPanel \{\.\.\.voiceSessionPanelProps\(call\)\} inlineHome/)
  assert.doesNotMatch(dashboard, /useVoiceSession\(|captions\./)
  assert.match(panelSource, /if \(inlineHome\) return \(\s+<div className="nova-voice-mode nova-voice-stage nova-home-call"/)
  assert.equal(panelSource.match(/<ChatPanel\b/g)?.length, 1)
  assert.match(home, /const controls = !idle \? children :/)
  assert.doesNotMatch(home, /<ChatPanel|captionSpeaker|\.captions\b/)
})

test("turning off standby retains the device acknowledgment, and cancel does not opt in", () => {
  const dashboard = readFileSync(new URL("./home-dashboard.tsx", import.meta.url), "utf8")
  const home = readFileSync(new URL("./voice-home.tsx", import.meta.url), "utf8")
  const settings = readFileSync(new URL("./home-agent-settings.tsx", import.meta.url), "utf8")
  assert.match(settings, /wakeConfirmed: wakeConfirmed === true \|\| wakeOnHome === true/)
  assert.match(dashboard, /store.set\(\{ wakeOnHome: value, wakeConfirmed: true \}\)/)
  assert.match(home, /if \(armed \|\| pending\) disableWake\(\)\s+else if \(wakePreference\.confirmed\) enableWake\(\)\s+else wake.confirm\(\)/)
  assert.match(home, /onClick=\{wake.stop\}>\{t\("cancel"\)\}/)
})
