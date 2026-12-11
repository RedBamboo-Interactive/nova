import { Button } from "@redbamboo/ui"
import type { useVoiceSession } from "../hooks/use-voice-session"
import { VoiceVisualImage } from "./voice-visual-image"

type Call = ReturnType<typeof useVoiceSession>

function callStatus(call: Call) {
  switch (call.phase) {
    case "paused": return "Call paused"
    case "starting": return "Connecting"
    case "degraded": return "Connection interrupted"
    case "error": return "Could not connect"
    case "closing": return "Ending"
    default: return call.muted ? "Muted" : "On call"
  }
}

export function VoiceCallIdentity({ call, discussion = false }: { call: Call; discussion?: boolean }) {
  if (!call.origin) return null
  return (
    <span className="nova-voice-call-identity">
      {call.origin.avatarUrl ? <VoiceVisualImage fallback={call.origin.avatarUrl} surface={call.visualSurface} /> : (
        <span className="nova-voice-call-identity__placeholder"><i className="ph-bold ph-waveform" aria-hidden="true" /></span>
      )}
      <span className="nova-voice-call-identity__labels">
        <strong>{call.origin.agentName}</strong>
        {discussion && <span className="nova-voice-call-identity__discussion">{call.origin.discussionName}</span>}
        <span role="status" className="nova-voice-call-status" data-muted={call.muted || undefined} data-state={call.phase}>
          {callStatus(call)}
        </span>
      </span>
    </span>
  )
}

export function VoiceCallControls({ call, onEnd, compact, children }: {
  call: Call
  onEnd: () => void
  compact?: boolean
  children?: React.ReactNode
}) {
  const canMute = call.phase === "connected" || call.phase === "degraded"
  return (
    <>
      {call.phase !== "paused" && call.phase !== "error" && (
        <Button type="button" variant="outline" size="icon" disabled={!canMute}
          aria-label={call.muted ? "Unmute microphone" : "Mute microphone"} aria-pressed={call.muted}
          title={call.muted ? "Unmute" : "Mute"} onClick={call.toggleMute}>
          <i className={call.muted ? "ph-bold ph-microphone-slash" : "ph-bold ph-microphone"} aria-hidden="true" />
        </Button>
      )}
      {children}
      <Button type="button" variant="destructive" size={compact ? "icon" : "sm"}
        aria-label="End voice session" title="End call" onClick={onEnd}>
        <i className="ph-bold ph-phone-disconnect" aria-hidden="true" />
        {!compact && <span>End call</span>}
      </Button>
    </>
  )
}

export function FloatingVoiceCall({ call, onReturn, onEnd }: { call: Call; onReturn: () => void; onEnd: () => void }) {
  const caption = call.captions.speaker === "user" ? call.captions.user : call.captions.assistant
  return (
    <section className="nova-float-voice" data-slot="floating-voice-call" aria-label="Leaf Voice in Float">
      <VoiceCallIdentity call={call} discussion />
      <div className="nova-float-voice__caption">
        <h2><i className="ph-bold ph-closed-captioning" aria-hidden="true" /> Live captions</h2>
        <p aria-live="polite">{caption || "Waiting for speech…"}</p>
      </div>
      {call.error && <p className="text-xs text-destructive" role="alert">{call.error}</p>}
      <div className="nova-float-voice__actions">
        <VoiceCallControls call={call} onEnd={onEnd}>
          <Button type="button" variant="outline" size="sm" className="min-w-0 flex-1" onClick={onReturn}>
            <i className="ph-bold ph-chat-circle" aria-hidden="true" /> Conversation
          </Button>
        </VoiceCallControls>
      </div>
    </section>
  )
}
