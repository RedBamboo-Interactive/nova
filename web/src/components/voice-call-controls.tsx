import { useCallElapsed, useVoiceMeter } from "./use-voice-meter"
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

function VoiceSignal({ call }: { call: Call }) {
  const elapsed = useCallElapsed(call.startedAt)
  const { meterRef, playbackActive } = useVoiceMeter<HTMLSpanElement>(call.destination ? undefined : call.readPlaybackSpectrum)
  return (
    <>
      <span aria-hidden="true" className="nova-header-wave" data-speaking={playbackActive || undefined} ref={meterRef}>
        {Array.from({ length: 19 }, (_, i) => (
          <i key={i} style={{ transform: "scaleY(calc(.15 + .85 * var(--voice-band-" + Math.floor(Math.abs(9 - i) / 2) + ", 0)))" }} />
        ))}
      </span>
      <span className="nova-header-time" aria-hidden="true">{elapsed.padStart(5, "0")}</span>
    </>
  )
}

export function VoiceCallIdentity({ call, showDiscussion, inHeader }: { call: Call; showDiscussion: boolean; inHeader?: boolean }) {
  if (!call.origin) return null
  const title = call.destination ? call.destination.server + " / " + call.destination.channel : call.origin.discussionName
  const picture = call.origin.avatarUrl ? <VoiceVisualImage fallback={call.origin.avatarUrl} surface={call.visualSurface} /> : (
    <span className="nova-voice-call-identity__placeholder"><i className="ph-bold ph-waveform" aria-hidden="true" /></span>
  )
  if (inHeader) {
    const live = call.phase === "connected" && !call.muted
    return (
      <>
        <span data-activity-picture="">{picture}</span>
        <span data-activity-copy="">
          <strong data-activity-title="">{call.origin.agentName}</strong>
          <span data-activity-status="">
            <span role="status" className={live ? "sr-only" : undefined}>{callStatus(call)}</span>
            {live && <VoiceSignal call={call} />}
          </span>
        </span>
      </>
    )
  }
  return (
    <span className="nova-voice-call-identity">
      {picture}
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

export function VoiceCallControls({ call, inHeader }: { call: Call; inHeader?: boolean }) {
  const canMute = call.phase === "connected" || call.phase === "degraded"
  const action = call.destination ? (call.muted ? "Resume listening" : "Pause listening") : undefined
  return (
    <>
      {call.phase !== "paused" && call.phase !== "error" && (
        <Button type="button" variant="ghost" size="icon" className="nova-voice-call-bar__mute" data-transport="mute" disabled={!canMute}
          aria-label={action ?? (call.muted ? "Unmute microphone" : "Mute microphone")} aria-pressed={call.muted}
          title={action ?? (call.muted ? "Unmute" : "Mute")} onClick={call.toggleMute}>
          <i className={call.destination ? (call.muted ? "ph-bold ph-play" : "ph-bold ph-pause")
            : call.muted ? "ph-bold ph-microphone-slash" : "ph-bold ph-microphone"} aria-hidden="true" />
        </Button>
      )}
      <Button type="button" variant="destructive" size="icon" data-transport="hangup"
        aria-label={call.destination ? "Leave channel" : "End voice session"}
        title={call.destination ? "Leave channel" : "End call"} onClick={call.stop}>
        <i className={inHeader ? "ph-fill ph-phone rotate-[135deg]" : "ph-bold ph-phone-disconnect"} aria-hidden="true" />
      </Button>
    </>
  )
}
