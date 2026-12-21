import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal, flushSync } from "react-dom"
import { useLocation, useNavigate } from "react-router-dom"
import { Button, useAppearanceTheme, useDockController } from "@redbamboo/ui"
import { useAuth } from "@redbamboo/utility"
import { useVoiceSession, type VoiceCallOrigin } from "../hooks/use-voice-session"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/plugin-css-scope"
import { isMobileClient } from "../lib/mobile-client"
import { OPEN_CHAT_STATE } from "../lib/new-discussion-draft"
import { hasVoiceTransport, publishVoiceCallSurface, type VoiceCallSurface } from "../lib/voice-call-surface"
import {
  BAR, DOCK, VOICE_PANEL_ID, chatPlacement, closeAction, dockShowsCall, pageShowsCall, settlePlacement, showsCallBar,
  type VoiceCallPlacement,
} from "../lib/voice-call-placement"
import { VoiceCallControls, VoiceCallIdentity } from "./voice-call-controls"
import { VoiceDockPanel } from "./voice-dock-panel"

/**
 * The one Leaf Voice call of this window: one controller, one microphone, peer and sink, mounted by the shell
 * outside the routes. Its full view is the `nova:voice` dock panel where the shell docks (desktop), which pops
 * out as the overlay, else the chat or Home page that opened it, with the call bar everywhere else.
 */
export function VoiceCallService() {
  const call = useVoiceSession()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { user } = useAuth()
  const dock = useDockController()
  const dockOn = dock?.enabled === true
  const [placement, setPlacement] = useState<VoiceCallPlacement>(BAR)
  const [panelMounted, setPanelMounted] = useState(false)
  // The overlay window while the panel is in it (the panel reports it), to focus it from the call bar.
  const [overlayWindow, setOverlayWindow] = useState<Window | null>(null)
  const lastUser = useRef(user?.id)
  const dockRef = useRef(dock)
  dockRef.current = dock
  const placementRef = useRef(placement)
  placementRef.current = placement
  const mobile = useMemo(() => isMobileClient(), [])
  const showPanel = pageShowsCall(placement, pathname, call.phase)
  const showDock = dockShowsCall(placement, dockOn, call.phase)
  const microphoneReserved = call.phase === "ready" || hasVoiceTransport(call.phase)

  const { open: openCall, stop } = call

  const focusOverlay = useCallback(() => {
    if (!overlayWindow || overlayWindow.closed) return false
    try { overlayWindow.focus() } catch { return false }
    return true
  }, [overlayWindow])

  const open = useCallback((origin: VoiceCallOrigin) => {
    const controller = dockRef.current
    if (!controller?.enabled) {
      if (openCall(origin)) setPlacement(chatPlacement(false, pathname))
      return
    }
    let opened = false
    // Commit the panel now, inside the key press or click that asked, so it is registered with the dock
    // before the overlay window is requested in this same task: the browser grants it only there.
    flushSync(() => {
      opened = openCall(origin)
      if (opened) setPlacement(DOCK)
    })
    if (!opened) {
      // Leaf runs one call: Voice from another chat brings the current one forward.
      if (placementRef.current.kind === "dock") focusOverlay()
      return
    }
    // Pops out where the browser can (Alt+V, the Voice menu); the panel stays docked otherwise.
    controller.popOutToOverlay?.(VOICE_PANEL_ID)
  }, [focusOverlay, openCall, pathname])

  const openHere = useCallback((origin: VoiceCallOrigin) => {
    if (!openCall(origin)) return false
    setPlacement({ kind: "page", pathname, owner: "home", returnOnMinimize: false })
    return true
  }, [openCall, pathname])

  const openConversation = useCallback(() => {
    if (!call.origin || call.phase === "paused" || call.phase === "closing") return
    const target = "/apps/nova/chat/" + encodeURIComponent(call.origin.discussionId)
    setPlacement(chatPlacement(dockOn, target, mobile && target !== pathname))
    if (target !== pathname) void navigate(target, { state: OPEN_CHAT_STATE })
  }, [call.origin, call.phase, dockOn, mobile, navigate, pathname])

  // The call bar's open action: the dock panel (the overlay, focused, while the panel is there), else the chat.
  const reopen = useCallback(() => {
    if (!dockOn) {
      openConversation()
      return
    }
    if (placement.kind === "dock" && focusOverlay()) return
    setPlacement(DOCK)
  }, [dockOn, focusOverlay, openConversation, placement.kind])

  const minimize = useCallback(() => {
    setPlacement(BAR)
    if (placement.kind === "page" && placement.returnOnMinimize && pathname === placement.pathname)
      void navigate(-1)
  }, [navigate, pathname, placement])

  // Closing the dock panel (its close, Escape, Cancel): see closeAction.
  const dismiss = useCallback(() => {
    if (closeAction(call.phase) === "minimize") setPlacement(BAR)
    else stop()
  }, [call.phase, stop])

  const mountPanel = useCallback(() => {
    setPanelMounted(true)
    return () => setPanelMounted(false)
  }, [])

  // Navigation and docking turning on or off move the call between its views.
  useLayoutEffect(() => {
    const next = settlePlacement(placement, pathname, dockOn)
    if (next === placement) return
    setPlacement(next)
    // A call that never connected does not outlive its view.
    if (next.kind === "bar" && placement.kind === "page" && call.phase === "ready") stop()
  }, [call.phase, dockOn, pathname, placement, stop])

  useLayoutEffect(() => {
    if (call.phase === "paused" || call.phase === "closed") setPlacement(BAR)
    if (placement.kind === "bar" && (call.phase === "ready" || call.phase === "error" || call.phase === "ended")) stop()
    if (showPanel && !panelMounted && call.phase === "ended") stop()
  }, [call.phase, panelMounted, placement.kind, showPanel, stop])

  useLayoutEffect(() => {
    if (lastUser.current === user?.id) return
    lastUser.current = user?.id
    stop()
  }, [stop, user?.id])

  const surface: VoiceCallSurface = {
    call, showPanel, microphoneReserved, open, openHere, openConversation, minimize, mountPanel,
  }
  useLayoutEffect(() => { publishVoiceCallSurface(surface) })
  useLayoutEffect(() => () => { publishVoiceCallSurface(null) }, [])

  const panel = showDock && call.origin ? (
    <VoiceDockPanel call={call} onClose={dismiss} onMinimize={() => setPlacement(BAR)} onOverlayWindow={setOverlayWindow}
      onOpenDiscussion={pathname === "/apps/nova/chat/" + encodeURIComponent(call.origin.discussionId) ? undefined : () => {
        const discussionId = call.origin?.discussionId
        if (discussionId) void navigate("/apps/nova/chat/" + encodeURIComponent(discussionId), { state: OPEN_CHAT_STATE })
      }} />
  ) : null

  const barShown = showsCallBar({
    hasOrigin: !!call.origin,
    phase: call.phase,
    transport: hasVoiceTransport(call.phase),
    dockPanelInWindow: showDock && !overlayWindow,
    pagePanelMounted: showPanel && panelMounted,
  })
  if (!barShown || !call.origin) return panel

  const header = mobile || pathname === "/home" || pathname === "/apps/home" ? null : document.querySelector<HTMLElement>('[data-slot="app-header-voice-controls"]')
  // The shell row also keeps calls reachable with older Leaf shells that have no header outlet.
  const host = header ?? document.querySelector<HTMLElement>('[data-slot="app-shell"]')
  const showDiscussion = !header && pathname !== "/apps/nova/chat/" + encodeURIComponent(call.origin.discussionId)
  const bar = <VoiceCallBar call={call} inHeader={!!header} showDiscussion={showDiscussion} onOpen={reopen} />
  return <>{panel}{host ? createPortal(bar, host) : bar}</>
}

function VoiceCallBar({ call, inHeader, showDiscussion, onOpen }: {
  call: VoiceCallSurface["call"]; inHeader: boolean; showDiscussion: boolean; onOpen: () => void
}) {
  const theme = useAppearanceTheme()
  const paused = call.phase === "paused"

  return (
    <div className="nova-voice-call-bar-scope" data-theme={theme.id} data-plugin-css={NOVA_PLUGIN_CSS_SCOPE} data-in-header={inHeader || undefined}>
      <aside className="nova-voice-call-bar" data-slot="leaf-voice-call-bar" data-header-activity={inHeader ? "voice" : undefined} data-in-header={inHeader || undefined} data-state={call.phase} aria-label="Leaf Voice controls">
        {paused ? (
          <span data-activity-open={inHeader || undefined} className={inHeader ? undefined : "contents"}>
            <VoiceCallIdentity call={call} showDiscussion={showDiscussion} inHeader={inHeader} />
          </span>
        ) : (
          <Button type="button" variant="ghost" className="nova-voice-call-bar__open" data-activity-open={inHeader || undefined}
            aria-label="Open voice conversation" aria-description={call.origin?.discussionName} onClick={onOpen}>
            <VoiceCallIdentity call={call} showDiscussion={showDiscussion} inHeader={inHeader} />
            {!inHeader && <i className="ph-bold ph-caret-up" aria-hidden="true" />}
          </Button>
        )}
        {paused && (
          <Button type="button" size="sm" onClick={call.resume}>Resume call</Button>
        )}
        <VoiceCallControls call={call} inHeader={inHeader} />
      </aside>
    </div>
  )
}
