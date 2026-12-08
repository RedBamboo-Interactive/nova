import React, { useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import type { MessageBlock } from "@redbamboo/chat"
import { VoiceSessionPanel } from "../../src/components/voice-session-panel"
import { useVoiceSession, type VoiceSessionPhase } from "../../src/hooks/use-voice-session"
import { useScreenWakeLock } from "../../src/hooks/use-screen-wake-lock"
import "./shell-preflight.css"
import "../../src/plugin.css"

const messages: MessageBlock[] = [
  {
    id: "earlier-user-question",
    role: "user",
    timestamp: "2026-10-12T17:40:54Z",
    parts: [{ type: "text", content: "Is this still the same discussion while we’re speaking?" }],
  },
  {
    id: "earlier-assistant-turn",
    role: "assistant",
    timestamp: "2026-10-12T17:40:55Z",
    parts: [{
      type: "text",
      phase: "final_answer",
      content: "It is. Voice is another way into this discussion, so our written context stays visible while we talk.",
    }],
  },
  {
    id: "voice-session-started",
    role: "assistant",
    timestamp: "2026-10-12T17:40:59Z",
    metadata: { source: "event:voice-session" },
    parts: [{
      type: "tool_use",
      toolName: "event:voice-session",
      content: "Natural Voice started",
      toolInput: JSON.stringify({
        event: "Natural Voice started",
        icon: "ph-bold ph-waveform",
        color: "teal",
        data: { state: "started", voiceSessionId: "vs_fixture" },
        timestamp: "2026-10-12T17:40:59Z",
      }),
    }],
  },
  {
    id: "user-question",
    role: "user",
    timestamp: "2026-10-12T17:41:00Z",
    parts: [{ type: "text", content: "Can you check what the real voice session is doing with my memory?" }],
  },
  {
    id: "assistant-turn",
    role: "assistant",
    timestamp: "2026-10-12T17:41:01Z",
    parts: [
      {
        type: "text",
        phase: "commentary",
        content: "I’m checking the canonical Nova session now. You’ll see the work here while we keep talking.",
      },
      {
        type: "tool_use",
        toolName: "Read",
        toolInput: JSON.stringify({ path: "memory/index.md" }),
        content: "",
      },
      {
        type: "tool_result",
        toolName: "Read",
        content: "Loaded the relevant memory index and voice-session decisions.",
      },
      {
        type: "text",
        phase: "final_answer",
        content: "Yes. This live voice is attached to the same ongoing discussion, so I can use our context and hand real tool work to the canonical Nova session.",
      },
    ],
  },
  {
    id: "voice-session-ended",
    role: "assistant",
    timestamp: "2026-10-12T17:41:02Z",
    metadata: { source: "event:voice-session" },
    parts: [{
      type: "tool_use",
      toolName: "event:voice-session",
      content: "Natural Voice ended",
      toolInput: JSON.stringify({
        event: "Natural Voice ended",
        icon: "ph-bold ph-waveform",
        color: "teal",
        data: { state: "ended", voiceSessionId: "vs_fixture", reason: "ended_by_user" },
        timestamp: "2026-10-12T17:41:02Z",
      }),
    }],
  },
]

function Fixture() {
  const readyFixture = new URLSearchParams(window.location.search).has("ready")
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const [phase, setPhase] = useState<VoiceSessionPhase>(readyFixture ? "ready" : "connected")
  const [muted, setMuted] = useState(false)
  const [startCount, setStartCount] = useState(0)
  const [endCount, setEndCount] = useState(0)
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
      <VoiceSessionPanel
        agentName="Nova"
        avatarUrl="http://127.0.0.1:18804/api/assets/c0978012-eb6b-46a7-824e-170f2435ad79.png"
        phase={phase}
        muted={muted}
        delegating={false}
        startedAt={phase === "connected" ? Date.now() - 83_000 : null}
        error={null}
        userCaption="Can you check what the real voice session is doing with my memory?"
        assistantCaption="Yes. I’m working through the real Nova session now."
        captionSpeaker="assistant"
        messages={messages}
        isStreaming={false}
        returnFocusRef={returnFocusRef}
        onStart={() => {
          setAwake(true)
          setStartCount(value => value + 1)
          setPhase("starting")
        }}
        onMute={() => setMuted(value => !value)}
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
  const voice = useVoiceSession("lifecycle-fixture")
  return (
    <main>
      <button type="button" onClick={voice.open}>Open voice</button>
      <output data-testid="voice-phase">{voice.phase}</output>
    </main>
  )
}

function CallSettingsFixture() {
  const discussionId = "settings-fixture"
  const voice = useVoiceSession(discussionId)
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <div className="flex h-dvh">
      <section aria-label="Discussion" className="flex min-w-0 flex-1">
        <button type="button" ref={triggerRef} onClick={voice.open}>Open voice</button>
      </section>
      {voice.phase !== "idle" && voice.phase !== "closed" && (
        <VoiceSessionPanel
          agentName="Nova" discussionId={discussionId} activeSelection={voice.activeSelection}
          phase={voice.phase} muted={voice.muted} startedAt={voice.startedAt}
          delegating={voice.delegating} error={voice.error} captionSpeaker={voice.captions.speaker}
          userCaption={voice.captions.user} assistantCaption={voice.captions.assistant}
          messages={[]} isStreaming={false} returnFocusRef={triggerRef}
          onStart={selection => void voice.start(selection)} onMute={voice.toggleMute}
          onEnd={() => void voice.stop()} onApplyVoice={voice.applyVoice}
        />
      )}
    </div>
  )
}

const query = new URLSearchParams(window.location.search)
createRoot(document.getElementById("root")!).render(query.has("settings") ? <CallSettingsFixture />
  : query.has("lifecycle") ? <LifecycleFixture /> : <Fixture />)
