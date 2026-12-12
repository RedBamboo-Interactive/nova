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
    case "ended": return "Call ended"
    case "closing": return "Ending"
    default: return call.muted ? (call.destination ? "Paused" : "Muted") : "On call"
  }
}

export function VoiceCallIdentity({ call, showDiscussion }: { call: Call; showDiscussion: boolean }) {
  if (!call.origin) return null
  const title = call.destination ? call.destination.server + " / " + call.destination.channel : call.origin.discussionName
  return (
    <span className="nova-voice-call-identity">
      {call.origin.avatarUrl ? <VoiceVisualImage fallback={call.origin.avatarUrl} surface={call.visualSurface} /> : (
        <span className="nova-voice-call-identity__placeholder"><i className="ph-bold ph-waveform" aria-hidden="true" /></span>
      )}
      <span className="nova-voice-call-identity__labels">
        <strong>{call.origin.agentName}</strong>
        {showDiscussion && (
          <span className="nova-voice-call-identity__discussion" title={title}>
            {title}
          </span>
        )}
        <span role="status" className="nova-voice-call-status" data-muted={call.muted || undefined} data-state={call.phase}>
          {callStatus(call)}
        </span>
      </span>
    </span>
  )
}

export function VoiceCallControls({ call }: { call: Call }) {
  const canMute = call.phase === "connected" || call.phase === "degraded"
  const action = call.destination ? (call.muted ? "Resume listening" : "Pause listening") : undefined
  return (
    <>
      {call.phase !== "paused" && call.phase !== "error" && (
        <Button type="button" variant="ghost" size="icon" className="nova-voice-call-bar__mute" disabled={!canMute}
          aria-label={action ?? (call.muted ? "Unmute microphone" : "Mute microphone")} aria-pressed={call.muted}
          title={action ?? (call.muted ? "Unmute" : "Mute")} onClick={call.toggleMute}>
          <i className={call.destination ? (call.muted ? "ph-bold ph-play" : "ph-bold ph-pause")
            : call.muted ? "ph-bold ph-microphone-slash" : "ph-bold ph-microphone"} aria-hidden="true" />
        </Button>
      )}
      <Button type="button" variant="destructive" size="icon"
        aria-label={call.destination ? "Leave channel" : "End voice session"}
        title={call.destination ? "Leave channel" : "End call"} onClick={call.stop}>
        <i className="ph-bold ph-phone-disconnect" aria-hidden="true" />
      </Button>
    </>
  )
}
