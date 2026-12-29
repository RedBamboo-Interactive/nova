import React, { useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import type { VoiceTranscriptRow } from "../../src/hooks/voice-session-events"
import { VoiceSessionPanel, voiceSessionPanelProps } from "../../src/components/voice-session-panel"
import { useVoiceSession, type VoiceSessionPhase } from "../../src/hooks/use-voice-session"
import { useScreenWakeLock } from "../../src/hooks/use-screen-wake-lock"
import "./shell-preflight.css"
import "../../src/plugin.css"

const portrait = "data:image/svg+xml," + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="900" height="1600"><rect width="900" height="1600" fill="#456"/></svg>')

const speechRows: VoiceTranscriptRow[] = [
  { id: "voice-replay-1", role: "user", text: "Please reply only with the words the Amber Library is open.",
    timestamp: "2026-12-08T15:40:59Z", final: true },
  { id: "voice-replay-2", role: "assistant", text: "the Amber Library is open",
    timestamp: "2026-12-08T15:41:02Z", final: true },
  { id: "voice-replay-3", role: "user", text: "Please plan 50 activities for a public library.",
    timestamp: "2026-12-08T15:41:10Z", final: true },
  { id: "voice-replay-cut", role: "interruption", timestamp: "2026-12-08T15:41:11Z" },
  { id: "voice-replay-4", role: "user", text: "S’il vous plaît, arrêtez de dire que nous pouvons continuer maintenant.",
    timestamp: "2026-12-08T15:41:15Z", final: true },
  { id: "voice-replay-5", role: "assistant", text: "Compris.",
    timestamp: "2026-12-08T15:41:27Z", final: true },
]

function Fixture() {
  const readyFixture = new URLSearchParams(window.location.search).has("ready")
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const [phase, setPhase] = useState<VoiceSessionPhase>(readyFixture ? "ready" : "connected")
  const [muted, setMuted] = useState(false)
  const [startCount, setStartCount] = useState(0)
  const [endCount, setEndCount] = useState(0)
  const [closeCount, setCloseCount] = useState(0)
  const [awake, setAwake] = useState(!readyFixture)
  useScreenWakeLock(awake)
  return (
    <div className="flex h-dvh">
      <aside aria-label="Discussions" className="hidden w-64 shrink-0 lg:block" />
      <section aria-label="Discussion" className="flex min-w-0 flex-1">
        <button ref={returnFocusRef}>Voice trigger</button>
      </section>
      <output data-testid="start-count" className="sr-only">{startCount}</output>
      <output data-testid="end-count" className="sr-only">{endCount}</output>
      <output data-testid="close-count" className="sr-only">{closeCount}</output>
      <VoiceSessionPanel
        agentName="Nova"
        avatarUrl={portrait}
        phase={phase}
        muted={muted}
        delegating={false}
        startedAt={phase === "connected" ? Date.now() - 83_000 : null}
        error={null}
        userCaption="Can you check what the real voice session is doing with my memory?"
        assistantCaption="Yes. I’m working through the real Nova session now."
        captionSpeaker="assistant"
        transcriptRows={readyFixture ? [] : speechRows}
        returnFocusRef={returnFocusRef}
        onStart={() => {
          setAwake(true)
          setStartCount(value => value + 1)
          setPhase("starting")
        }}
        onMute={() => setMuted(value => !value)}
        onMinimize={() => setStartCount(value => value + 1)}
        onClose={() => setCloseCount(value => value + 1)}
        onEnd={() => {
          setAwake(false)
          setEndCount(value => value + 1)
          setPhase("closing")
        }}
      />
    </div>
  )
}

function LifecycleFixture() {
  const voice = useVoiceSession()
  return (
    <main>
      <button type="button" onClick={() => voice.open({ discussionId: "lifecycle-fixture", discussionName: "Lifecycle", agentName: "Nova" })}>Open voice</button>
      <output data-testid="voice-phase">{voice.phase}</output>
    </main>
  )
}

function CallSettingsFixture() {
  const discussionId = "settings-fixture"
  const voice = useVoiceSession()
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <div className="flex h-dvh">
      <section aria-label="Discussion" className="flex min-w-0 flex-1">
        <button type="button" ref={triggerRef} onClick={() => voice.open({ discussionId, discussionName: "Settings", agentName: "Nova" })}>Open voice</button>
      </section>
      {voice.phase !== "idle" && voice.phase !== "closed" && (
        <VoiceSessionPanel
          {...voiceSessionPanelProps(voice)}
          avatarUrl={new URLSearchParams(window.location.search).get("avatar") ?? undefined}
          returnFocusRef={triggerRef}
        />
      )}
    </div>
  )
}

function RelayFixture() {
  const voice = useVoiceSession()
  return <main>
    <button onClick={() => voice.open({ discussionId: "relay-fixture", discussionName: "Relay", agentName: "Nova" })}>Open call</button>
    <button onClick={() => void voice.start({ provider: "voice-pipeline" })}>Local Voice</button>
    <button onClick={() => void voice.start({ provider: "openai-live" })}>GPT-Live</button>
    <button onClick={() => void voice.start({ provider: "voice-pipeline" }, true)}>Reconnect call</button>
    <button onClick={() => void voice.stop()}>End call</button>
    <output data-testid="phase">{voice.phase}</output>
    <output data-testid="error">{voice.error}</output>
    <output data-testid="session">{voice.sessionId}</output>
  </main>
}

const query = new URLSearchParams(window.location.search)
createRoot(document.getElementById("root")!).render(query.has("settings") ? <CallSettingsFixture />
  : query.has("relay") ? <RelayFixture /> : query.has("lifecycle") ? <LifecycleFixture /> : <Fixture />)
