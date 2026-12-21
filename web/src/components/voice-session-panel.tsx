import type { TakeWakeInput } from "../lib/voice-wake-input"
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type RefObject } from "react"
import { ChatPanel, MarkdownRenderer, rebuildBlocks, type RenderEventDetails, type ToolDetailProps, type TranscriptPayloadLoader, type TranscriptPayloadRef } from "@redbamboo/chat"
import { Button, DialogHeader, DialogTitle, PanelHeader, UiEnvironmentProvider, useUiEnvironment } from "@redbamboo/ui"
import type { useVoiceSession, VoiceSessionPhase } from "../hooks/use-voice-session"
import {
  resolveVoiceSessionVisualState,
  voiceSessionStatusLabel,
} from "./voice-session-visual"
import { projectVoiceMessages, voiceSenders } from "./voice-session-messages"
import { useVoiceCaptionReveal } from "./use-voice-caption-reveal"
import type { VoiceCaptionState, VoiceTranscriptRow } from "../hooks/voice-session-events"
import { VoiceCallSettings, useVoiceCallSettings } from "./voice-call-settings"
import type { LiveVoiceSettings, VoiceCallSelection } from "../lib/voice-call-options"
import type { VoiceVisualMode, VoiceVisualSurface } from "../lib/voice-visuals"
import { ServerIcon, VoiceDestinationPicker } from "./voice-destination-picker"
import type { VoiceDestination, VoiceRoomAddressInput } from "../lib/voice-rooms"
import { VoiceVisualImage } from "./voice-visual-image"
import { VoiceHome } from "./voice-home"
import { useUiText } from "../localization"
import { useCallElapsed, useVoiceMeter } from "./use-voice-meter"
import { voiceBandCount } from "../lib/voice-playback-spectrum"

interface Props {
  toolDetails?: ToolDetailProps
  loadTranscriptPayload?: TranscriptPayloadLoader
  getTranscriptPayloadDownloadUrl?: (ref: TranscriptPayloadRef) => string
  agentName: string
  avatarUrl?: string | null
  visualSurface?: VoiceVisualSurface
  readPlaybackSpectrum?: ReturnType<typeof useVoiceSession>["readPlaybackSpectrum"]
  visualModes?: VoiceVisualMode[]
  visualError?: string | null
  phase: VoiceSessionPhase
  muted: boolean
  startedAt: number | null
  delegating: boolean
  error: string | null
  userCaption: string
  assistantCaption: string
  captionSpeaker: VoiceCaptionState['speaker']
  transcriptRows: VoiceTranscriptRow[]
  transcriptLegacy?: boolean
  transcriptAnnouncement?: string
  inlineHome?: boolean
  returnFocusRef?: RefObject<HTMLButtonElement | null>
  discussionId?: string | null
  discussionName?: string
  rooms?: VoiceDestination[]
  roomAddresses?: VoiceRoomAddressInput[]
  destination?: VoiceDestination | null
  setDestination?: (room: VoiceDestination | null) => void
  activeSelection?: VoiceCallSelection | null
  activeAvatarMode?: VoiceVisualMode
  onApplyVoice?: (settings: LiveVoiceSettings) => Promise<string | undefined>
  onStart: (selection?: VoiceCallSelection, avatarMode?: VoiceVisualMode) => void
  onHomeStart?: (selection: VoiceCallSelection, wake?: TakeWakeInput) => void
  onMute: () => void
  onEnd: () => void
  onClose: () => void
  onMinimize?: () => void
  /** Pops the dock panel out as the overlay; run straight from the click. */
  onPopOut?: () => void
  /**
   * auto: beside the chat on a wide screen, over everything on a narrow one. fill: fills its container (an
   * anchored pane's chat). dock: the Leaf Voice dock panel, whose header joins the dock's row.
   */
  layout?: "auto" | "fill" | "dock"
  /** The dock panel is in the overlay window: the compact presentation. */
  overlay?: boolean
  onOpenDiscussion?: () => void
}

export function voiceSessionPanelProps(call: ReturnType<typeof useVoiceSession>) {
  return {
    agentName: call.origin?.agentName ?? "Nova",
    avatarUrl: call.origin?.avatarUrl,
    discussionId: call.origin?.discussionId,
    discussionName: call.origin?.discussionName,
    rooms: call.rooms,
    roomAddresses: call.roomAddresses,
    destination: call.destination,
    setDestination: call.setDestination,
    phase: call.phase,
    muted: call.muted,
    startedAt: call.startedAt,
    delegating: call.delegating,
    error: call.error,
    userCaption: call.captions.user,
    assistantCaption: call.captions.assistant,
    captionSpeaker: call.captions.speaker,
    transcriptRows: call.transcript.rows,
    transcriptLegacy: call.transcript.legacy,
    transcriptAnnouncement: call.transcript.announcement,
    activeSelection: call.activeSelection,
    activeAvatarMode: call.activeAvatarMode,
    visualSurface: call.visualSurface,
    readPlaybackSpectrum: call.readPlaybackSpectrum,
    visualModes: call.visualModes,
    visualError: call.visualError,
    onApplyVoice: call.applyVoice,
    onStart: (selection?: VoiceCallSelection, avatarMode?: VoiceVisualMode) => void call.start(selection, false, avatarMode),
    onHomeStart: (selection: VoiceCallSelection, wake?: TakeWakeInput) => void call.start(selection, false, "portrait", wake ?? "home"),
    onMute: call.toggleMute,
    onEnd: call.end,
    onClose: call.stop,
  }
}

const homeStatus = {
  ready: "homeCallReady", listening: "homeListening", connecting: "homeConnecting",
  speaking: "homeSpeaking", working: "homeWorking", muted: "homeMuted",
  interrupted: "homeInterrupted", ending: "homeEnding", ended: "homeEnded", error: "homeFailed",
} as const

const ACTIVITY_TAIL_MS = 850
const VOICE_PANE_QUERY = "(min-width: 1024px)"

const renderVoiceEventDetails: RenderEventDetails = (event, { navigation }) => {
  if (event.key !== "voice-session" || event.data?.voiceWritten !== true) return null
  return (
    <>
      <DialogHeader className="flex-row items-center gap-2.5 px-4 py-3 border-b border-border-subtle shrink-0">
        <div className="size-3 rounded-[2px] bg-muted-foreground" aria-hidden="true" />
        <DialogTitle className="min-w-0 flex-1 truncate text-sm">Written reply</DialogTitle>
        {navigation && <div className="mr-7 shrink-0">{navigation}</div>}
      </DialogHeader>
      <div className="overflow-y-auto p-4 min-h-0 font-serif text-sm leading-relaxed markdown-body">
        <p className="mb-2 font-sans text-xs text-muted-foreground">Background work result</p>
        <MarkdownRenderer content={event.text} />
      </div>
    </>
  )
}

function useVoicePaneViewport() {
  const [wide, setWide] = useState(() => window.matchMedia(VOICE_PANE_QUERY).matches)
  useEffect(() => {
    const query = window.matchMedia(VOICE_PANE_QUERY)
    const update = () => setWide(query.matches)
    query.addEventListener("change", update)
    update()
    return () => query.removeEventListener("change", update)
  }, [])
  return wide
}

function useRecentActivity(value: string) {
  const [active, setActive] = useState(false)
  useEffect(() => {
    if (!value) {
      setActive(false)
      return
    }
    setActive(true)
    const timeout = window.setTimeout(() => setActive(false), ACTIVITY_TAIL_MS)
    return () => window.clearTimeout(timeout)
  }, [value])
  return active
}

export function VoiceSessionPanel({ agentName, avatarUrl, phase, muted, startedAt, error,
  delegating, userCaption, assistantCaption, captionSpeaker, transcriptRows, transcriptLegacy, transcriptAnnouncement,
  rooms = [], roomAddresses = [], destination = null, setDestination,
  inlineHome = false, returnFocusRef, discussionId, discussionName, activeSelection, activeAvatarMode, toolDetails, loadTranscriptPayload,
  getTranscriptPayloadDownloadUrl, onApplyVoice, onStart, onHomeStart, onMute, onEnd, onClose, onMinimize, onPopOut,
  visualSurface, visualModes, visualError, layout = "auto", overlay = false, onOpenDiscussion, readPlaybackSpectrum }: Props) {
  const settings = useVoiceCallSettings(inlineHome ? null : discussionId ?? null)
  const elapsed = useCallElapsed(startedAt)
  const ui = useUiEnvironment()
  const [settingsPortal, setSettingsPortal] = useState<HTMLDivElement | null>(null)
  const wide = useVoicePaneViewport()
  const { t } = useUiText()
  const [homeId, setHomeId] = useState<string | null>(null)
  const homeSelection = !destination && settings.canCall && settings.selection?.provider === "voice-pipeline"
    ? settings.selection : null
  const home = !!homeId && homeId === discussionId && !!homeSelection && !!onHomeStart
  const fills = layout !== "auto"
  const docked = wide && !fills && !home
  const immersive = !docked && !fills
  const panelRef = useRef<HTMLDivElement>(null)
  const endRef = useRef<HTMLButtonElement>(null)
  const assistantActive = useRecentActivity(assistantCaption)
  const { meterRef, playbackActive } = useVoiceMeter<HTMLDivElement>(
    phase === "connected" && !destination ? readPlaybackSpectrum : undefined,
  )
  const userActive = useRecentActivity(userCaption)

  useEffect(() => {
    if (inlineHome) return
    const previousFocus = panelRef.current?.ownerDocument.activeElement as HTMLElement | null
    const focusTarget = endRef.current?.disabled ? panelRef.current : endRef.current
    focusTarget?.focus({ preventScroll: true })
    return () => {
      const returnTarget = (returnFocusRef && returnFocusRef.current) ?? (previousFocus?.isConnected ? previousFocus : null)
      returnTarget?.focus({ preventScroll: true })
    }
  }, [returnFocusRef, inlineHome])

  const connected = phase === "connected"
  const ended = phase === "ended"
  const canStart = phase === "ready" || phase === "error" || ended
  const connecting = phase === "starting"
  const preCall = canStart || connecting
  const compact = ended || (!preCall && (connected || phase === "degraded" || startedAt !== null))
  const canConfigure = preCall || (!destination && (connected || phase === "degraded"))
  const callAction = canStart ? "Start voice call" : connecting ? "Cancel call" : "End voice session"
  const needsPipeline = destination && settings.selection && settings.selection.provider !== "voice-pipeline"
  const onHome = inlineHome || home
  const action = onHome ? t(connecting ? "cancel" : "homeHangUp")
    : destination && !connecting ? (canStart ? "Join room" : "Leave room") : callAction
  const listening = destination ? (muted ? "Resume listening" : "Pause listening") : undefined
  const micAction = onHome ? t(muted ? "homeUnmute" : "homeMute") : listening
  const roomTitle = destination && !canStart ? destination.server + " / " + destination.channel : null
  const visualState = resolveVoiceSessionVisualState({ phase, muted, delegating, assistantActive, userActive, playbackActive })
  const status = onHome ? t(homeStatus[visualState]) : destination && muted ? "Paused" : voiceSessionStatusLabel(visualState)
  const visibleRows = useVoiceCaptionReveal(transcriptRows, ui.window, ended)
  const displayMessages = useMemo(() => projectVoiceMessages(visibleRows, rebuildBlocks), [visibleRows])
  const resolveSpeaker = useMemo(() => voiceSenders(visibleRows), [visibleRows])
  const assistiveCaption = captionSpeaker === "assistant" ? assistantCaption : captionSpeaker === "user" ? userCaption : ""

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Tool and event details are portaled dialogs. Their React events still
    // bubble through this component even though their DOM lives outside the
    // voice panel; leave their own focus trap and Escape handling authoritative.
    const target = event.target as Node
    if (!panelRef.current?.contains(target) || settingsPortal?.contains(target)) return
    if (event.key === "Escape") {
      event.preventDefault()
      onClose()
      return
    }
    if (!immersive || event.key !== "Tab") return
    const controls = Array.from(panelRef.current?.querySelectorAll<HTMLElement>(
      'a[href], summary, button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ) ?? []).filter(control => control.getAttribute("aria-hidden") !== "true" && control.getClientRects().length > 0)
    if (controls.length === 0) return
    const currentIndex = controls.indexOf(panelRef.current?.ownerDocument.activeElement as HTMLElement)
    const nextIndex = event.shiftKey
      ? (currentIndex <= 0 ? controls.length - 1 : currentIndex - 1)
      : (currentIndex < 0 || currentIndex === controls.length - 1 ? 0 : currentIndex + 1)
    event.preventDefault()
    controls[nextIndex].focus()
  }

  const timer = compact && startedAt ? <span className="nova-voice-mode__timer font-mono text-xs tabular-nums">{elapsed}</span> : null

  // All presentations render the same call-only transcript, meter and controls.
  const stage = (
    <div className="nova-voice-stage__content relative z-10">
      <section className="nova-voice-stage__portrait" aria-label={onHome ? agentName : "Voice call"}>
        {avatarUrl ? <VoiceVisualImage className="nova-voice-stage__photo" fallback={avatarUrl} surface={visualSurface} /> : (
          <div className="nova-voice-stage__placeholder" aria-hidden="true"><i className="ph ph-waveform" /></div>
        )}
        {!onHome && timer}
        <div className="nova-voice-stage__overlay">
          {visualError && <p className="text-xs" role="status">{visualError}</p>}
          {canStart && needsPipeline && <p className="text-xs" role="status">Select Leaf Voice to join a room.</p>}
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-3">
              <h3 className="truncate text-2xl font-semibold tracking-tight">{agentName}</h3>
              {onHome && timer}
            </div>
            {canStart && setDestination && (rooms.length > 0 || roomAddresses.length > 0 || destination) ? (
              <VoiceDestinationPicker rooms={rooms} addresses={roomAddresses} selected={destination} onChange={setDestination} />
            ) : <div className="nova-voice-stage__status" role="status">
              <div className="nova-voice-mode__meter" ref={meterRef} aria-hidden="true">
                {Array.from({ length: voiceBandCount }, (_, band) => (
                  <span key={band} style={{
                    "--voice-bar": band,
                    "--voice-depth": 1 - Math.abs(band - 2) / 2,
                    "--voice-level": "var(--voice-band-" + band + ", 0)",
                  } as CSSProperties} />
                ))}
              </div>
              <span>{canStart && settings.reason ? "Check call settings" : status}</span>
            </div>}
          </div>
          <div className="nova-voice-stage__controls">
            {(compact || (onHome && connecting)) && !ended && (
              <Button type="button" variant="outline" size="icon-lg" onClick={onMute} disabled={!connected}
                className="nova-voice-mode__control nova-voice-mode__control--mute rounded-full"
                data-active={muted || undefined} aria-pressed={muted} aria-label={micAction ?? (muted ? "Unmute microphone" : "Mute microphone")}
                title={micAction ?? (muted ? "Unmute" : "Mute")}>
                <i className={`ph-bold ${destination ? (muted ? "ph-play" : "ph-pause") : muted ? "ph-microphone-slash" : "ph-microphone"} text-xl`} aria-hidden="true" />
              </Button>
            )}
            <Button
              ref={endRef}
              type="button"
              variant={canStart ? "default" : connecting ? "outline" : "destructive"}
              size={preCall ? "sm" : "icon-lg"}
              onClick={canStart ? () => onStart(settings.selection, settings.avatarMode) : connecting ? onClose : onEnd}
              disabled={canStart && !!discussionId && (!settings.canCall || !!needsPipeline)}
              className={`nova-voice-mode__control nova-voice-mode__control--${canStart ? "call" : connecting ? "cancel" : "end"} rounded-full`}
              aria-label={action}
              title={action}
            >
              <i className={`ph-bold ${canStart ? "ph-phone" : "ph-phone-disconnect"} text-lg`} aria-hidden="true" />
              {preCall && !onHome && <span>{connecting ? "Cancel" : destination ? "Join" : "Call"}</span>}
            </Button>
          </div>
        </div>
      </section>

      {(ended || !canStart || displayMessages.length > 0) && (
        <section className="nova-voice-stage__transcript" aria-label={t("homeTranscript")} data-slot="voice-session-transcript">
          {displayMessages.length > 0 ? (
            <div className="nova-voice-stage__history" tabIndex={0} aria-label={t("homeSpoken")}>
              <ChatPanel
                className="nova-voice-stage__chat"
                messages={displayMessages}
                resolveAgentInfo={resolveSpeaker}
                isStreaming={false}
                sessionId={null}
                persistQueue={false}
                hideComposer
                disabled
                placeholder=""
                {...toolDetails}
                loadTranscriptPayload={loadTranscriptPayload}
                getTranscriptPayloadDownloadUrl={getTranscriptPayloadDownloadUrl}
                renderEventDetails={renderVoiceEventDetails}
              />
            </div>
          ) : !(transcriptLegacy && assistiveCaption) && (
            <p className="nova-voice-stage__empty">{ended ? "No transcript for this call" : t("homeWaiting")}</p>
          )}
          {transcriptLegacy && assistiveCaption && (
            <p className="nova-voice-stage__caption" aria-live="polite">{assistiveCaption}</p>
          )}
          <p className="sr-only" aria-live="polite" aria-atomic="true">{transcriptAnnouncement}</p>
        </section>
      )}

      {error && <p className="nova-voice-mode__error rounded-xl border border-destructive-a30 bg-destructive-a10 px-3 py-2 text-sm text-destructive" role="alert">{error}</p>}
    </div>
  )
  const homeStage = onHome && (
    <div className="nova-voice-mode nova-voice-stage nova-home-call" data-presentation="home"
      data-state={phase} data-visual-state={visualState} data-compact={compact}>
      {stage}
    </div>
  )
  if (inlineHome) return homeStage

  const voiceTitle = (
    <div className={`flex min-w-0 items-center gap-2${layout === "dock" ? " flex-1" : ""}`}>
      <i className="ph-bold ph-waveform shrink-0 text-muted-foreground" aria-hidden="true" />
      <div className="min-w-0">
        <h2 className="text-sm font-semibold">Leaf Voice</h2>
        {roomTitle && destination ? (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <ServerIcon room={destination} /><span className="truncate">{roomTitle}</span>
          </p>
        ) : discussionName && (
          <p className={layout === "dock" ? "truncate text-xs text-muted-foreground" : "line-clamp-2 wrap-anywhere text-xs text-muted-foreground"}
            title={discussionName}>
            {discussionName}
          </p>
        )}
      </div>
    </div>
  )
  const voiceControls = (
    <div className="flex shrink-0 items-center gap-1">
      {discussionId && homeSelection && onHomeStart && canStart && (
        <Button type="button" variant="ghost" size="icon-sm" onClick={() => setHomeId(discussionId)}
          aria-label={t("homeMode")} title={t("homeMode")}>
          <i className="ph-bold ph-house text-base" aria-hidden="true" />
        </Button>
      )}
      {discussionId && canConfigure && (
        <UiEnvironmentProvider document={ui.document} portalContainer={(immersive && settingsPortal) || ui.portalContainer}>
          <VoiceCallSettings key={discussionId} settings={settings} agentName={agentName} avatarUrl={avatarUrl}
            ready={canStart} disabled={connecting} active={activeSelection} onApply={onApplyVoice}
            activeAvatarMode={activeAvatarMode} visualModes={visualModes} />
        </UiEnvironmentProvider>
      )}
      {onOpenDiscussion && (
        <Button type="button" variant="ghost" size="icon-sm" onClick={onOpenDiscussion}
          aria-label="Open call discussion" title="Open call discussion">
          <i className="ph-bold ph-chat-circle text-base" aria-hidden="true" />
        </Button>
      )}
      {onPopOut && (
        <Button type="button" variant="ghost" size="icon-sm" onClick={onPopOut} data-slot="voice-pop-out"
          aria-label="Pop out call" title="Pop out call">
          <i className="ph-bold ph-picture-in-picture text-base" aria-hidden="true" />
        </Button>
      )}
      {onMinimize && !preCall && (
        <Button type="button" variant="ghost" size="sm" onClick={onMinimize}
          className="nova-voice-stage__minimize" aria-label="Minimize call" title="Minimize call">
          <i className="ph-bold ph-caret-down" aria-hidden="true" />
          {!docked && layout !== "dock" && <span>Minimize</span>}
        </Button>
      )}
      {preCall && (
        <Button type="button" variant="ghost" size="icon-sm" onClick={onClose}
          aria-label="Close voice mode" title="Close voice mode">
          <i className="ph-bold ph-x text-base" aria-hidden="true" />
        </Button>
      )}
    </div>
  )

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      className={[
        "nova-voice-mode nova-voice-stage isolate flex min-h-0 flex-col overflow-hidden text-foreground",
        fills ? "relative size-full" : docked ? "relative shrink-0" : "fixed inset-0 z-[80]",
      ].join(" ")}
      data-slot="voice-session-panel"
      data-state={phase}
      data-visual-state={visualState}
      data-pre-call={preCall}
      data-compact={compact}
      data-presentation={fills ? layout : docked ? "pane" : "focus"}
      data-overlay={overlay || undefined}
      role={immersive ? "dialog" : "complementary"}
      aria-modal={immersive || undefined}
      aria-label={`Voice conversation with ${agentName}`}
      onKeyDown={handleKeyDown}
    >
      {home && homeSelection && onHomeStart ? (
        <VoiceHome key={discussionId} agentName={agentName} discussionName={discussionName || discussionId || ""}
          avatarUrl={avatarUrl} phase={phase} error={error}
          onStart={wake => onHomeStart(homeSelection, wake)}
          onBack={() => {
            setHomeId(null)
            panelRef.current?.focus({ preventScroll: true })
          }}>{homeStage}</VoiceHome>
      ) : <>
      {avatarUrl && <div className="nova-voice-stage__wash" aria-hidden="true"><img src={avatarUrl} alt="" /></div>}
      {layout === "dock" ? (
        // In the dock its header is the dock's row, with the grip (move, pop out) and, in the overlay, Dock back.
        <PanelHeader leading={voiceTitle}>{voiceControls}</PanelHeader>
      ) : (
        <header className="nova-voice-stage__header relative z-10 flex items-center justify-between gap-3">
          {voiceTitle}
          {voiceControls}
        </header>
      )}

      {stage}
      <div ref={setSettingsPortal} />
      </>}
    </div>
  )
}
