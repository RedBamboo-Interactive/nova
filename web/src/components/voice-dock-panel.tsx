import { useCallback, useLayoutEffect, useRef } from "react"
import { DockPanel, useDockController, useIsInDockOverlay, useUiEnvironment } from "@redbamboo/ui"
import type { useVoiceSession } from "../hooks/use-voice-session"
import { useDiscussionToolFields } from "../hooks/use-discussion-tool-fields"
import { VOICE_PANEL_ID } from "../lib/voice-call-placement"
import { useTranscriptPayloadLinks } from "../panels/DiscussionPane"
import { VoiceSessionPanel, voiceSessionPanelProps } from "./voice-session-panel"

type Call = ReturnType<typeof useVoiceSession>

/** A shell older than the dock overlay has no such hook: its panel is never in the overlay. */
const useInOverlay: () => boolean = typeof useIsInDockOverlay === "function" ? useIsInDockOverlay : () => false

/**
 * The call's full view as a dock panel (desktop, where the shell docks): it moves, docks and pops out as the
 * overlay like any panel, its content staying mounted throughout, so the call's audio, captions and controls
 * carry on. Right, beside the chat, as the call stage always stood, at the stage's own portrait width.
 */
/** The first overlay of a call: tall, like the portrait call view (a size the user saves wins). */
const VOICE_OVERLAY_SIZE = { width: 576, height: 1024 }

export function VoiceDockPanel({ call, onClose, onMinimize, onOverlayWindow, onOpenDiscussion }: {
  call: Call
  /** The dock's close, Escape, Cancel and Close: a talking call minimises, any other closes. */
  onClose: () => void
  onMinimize: () => void
  /** The overlay window while the panel is in it, else null. */
  onOverlayWindow: (view: Window | null) => void
  /** Absent while the call's discussion is the page under the panel. */
  onOpenDiscussion?: () => void
}) {
  return (
    <DockPanel id={VOICE_PANEL_ID} title="Leaf Voice" icon="ph-bold ph-waveform" defaultZone="right" defaultSize={384}
      minSize={280} tabs={false} overlaySize={VOICE_OVERLAY_SIZE} onClose={onClose}>
      <VoiceDockContent call={call} onClose={onClose} onMinimize={onMinimize} onOverlayWindow={onOverlayWindow}
        onOpenDiscussion={onOpenDiscussion} />
    </DockPanel>
  )
}

function VoiceDockContent({ call, onClose, onMinimize, onOverlayWindow, onOpenDiscussion }: Parameters<typeof VoiceDockPanel>[0]) {
  const inOverlay = useInOverlay()
  const environment = useUiEnvironment()
  const dock = useDockController()
  const returnFocusRef = useRef<HTMLButtonElement>(null)
  const discussionId = call.origin?.discussionId ?? null
  // The panel stands alone, not beside a chat: the tool details of the call's own Sol records.
  const toolEpoch = call.transcript.rows.findLast(row => row.role === "activity" && row.activity?.records.some(record => !!record.epoch))
  const epoch = toolEpoch?.role === "activity" ? toolEpoch.activity?.records.find(record => !!record.epoch)?.epoch : undefined
  const toolDetails = useDiscussionToolFields(discussionId, call.origin?.aiSessionId ?? null, epoch ?? undefined)
  const { loadTranscriptPayload, getTranscriptPayloadDownloadUrl } = useTranscriptPayloadLinks(discussionId)

  useLayoutEffect(() => {
    onOverlayWindow(inOverlay ? environment.window : null)
  }, [environment.window, inOverlay, onOverlayWindow])
  useLayoutEffect(() => () => onOverlayWindow(null), [onOverlayWindow])

  const canPopOut = !inOverlay && !!dock?.panels.find(panel => panel.id === VOICE_PANEL_ID)?.canPopOut
  // Straight from the click: the overlay window needs the user's activation, so nothing is awaited first.
  const popOut = useCallback(() => { dock?.popOutToOverlay?.(VOICE_PANEL_ID) }, [dock])
  const openDiscussion = onOpenDiscussion ?? (inOverlay ? () => undefined : undefined)

  return (
    <VoiceSessionPanel
      {...voiceSessionPanelProps(call)}
      layout="dock"
      overlay={inOverlay}
      onClose={onClose}
      toolDetails={toolDetails}
      loadTranscriptPayload={loadTranscriptPayload}
      getTranscriptPayloadDownloadUrl={getTranscriptPayloadDownloadUrl}
      returnFocusRef={returnFocusRef}
      onMinimize={call.phase === "ready" || call.phase === "closing" ? undefined : onMinimize}
      onPopOut={canPopOut ? popOut : undefined}
      onOpenDiscussion={openDiscussion && (() => {
        // From the overlay, the discussion opens in the RedLeaf window behind it.
        if (inOverlay) window.focus()
        openDiscussion()
      })}
    />
  )
}
