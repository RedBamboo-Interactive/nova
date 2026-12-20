import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useLocation, useNavigate } from "react-router-dom"
import { Button, useAppearanceTheme, useToast } from "@redbamboo/ui"
import { runUiSurfaceAction, useAuth } from "@redbamboo/utility"
import { useVoiceSession, type VoiceCallOrigin } from "../hooks/use-voice-session"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { OPEN_CHAT_STATE } from "../lib/new-discussion-draft"
import { getVoiceCallSurface, hasVoiceTransport, publishVoiceCallSurface, type VoiceCallSurface } from "../lib/voice-call-surface"
import { getFloatingNovaSupport, isMobileClient } from "./floating-nova-support"
import { VoiceCallControls, VoiceCallIdentity } from "./voice-call-controls"

type Placement =
  | { kind: "bar" }
  | { kind: "opening-float" }
  | { kind: "float" }
  | { kind: "panel"; pathname: string; returnOnMinimize: boolean }

const BAR: Placement = { kind: "bar" }

export function VoiceCallService() {
  const call = useVoiceSession()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { user } = useAuth()
  const { toast } = useToast()
  const [placement, setPlacement] = useState<Placement>(BAR)
  const [panelMounted, setPanelMounted] = useState(false)
  const lastPath = useRef(pathname)
  const lastUser = useRef(user?.id)
  const mobile = useMemo(() => isMobileClient(), [])
  const support = useMemo(getFloatingNovaSupport, [])
  const canFloat = support.supported && (hasVoiceTransport(call.phase) || call.phase === "ended")
  const showPanel = placement.kind === "panel" && pathname === placement.pathname && call.phase !== "paused"
  const inFloat = placement.kind === "float" && call.phase !== "paused"
  const microphoneReserved = call.phase === "ready" || hasVoiceTransport(call.phase)

  const { open: openCall, getOpenOrigin, stop } = call
  const getFloatOrigin = useCallback(() => support.supported ? getOpenOrigin() : null, [getOpenOrigin, support.supported])
  const open = useCallback((origin: VoiceCallOrigin) => {
    if (!openCall(origin)) {
      if (getVoiceCallSurface()?.inFloat) void runUiSurfaceAction("nova:floating-chat", "focus")
      return
    }
    const fallback = () => {
      if (getOpenOrigin() !== origin) return
      if (window.location.pathname !== pathname) {
        stop()
        return
      }
      setPlacement({ kind: "panel", pathname, returnOnMinimize: false })
    }
    if (!support.supported) {
      fallback()
      return
    }
    setPlacement({ kind: "opening-float" })
    // Request the window now, while Alt+V or the Voice menu still grants user activation.
    void runUiSurfaceAction("nova:floating-chat", "open-call").then(result => {
      if (!result.ok) fallback()
    }, fallback)
  }, [getOpenOrigin, openCall, pathname, stop, support.supported])

  const openHere = useCallback((origin: VoiceCallOrigin) => {
    if (!openCall(origin)) return false
    setPlacement({ kind: "panel", pathname, returnOnMinimize: false })
    return true
  }, [openCall, pathname])

  const openConversation = useCallback(() => {
    if (!call.origin || call.phase === "paused" || call.phase === "closing") return
    const target = "/apps/nova/chat/" + encodeURIComponent(call.origin.discussionId)
    setPlacement({ kind: "panel", pathname: target, returnOnMinimize: mobile && target !== pathname })
    if (target !== pathname) void navigate(target, { state: OPEN_CHAT_STATE })
  }, [call.origin, call.phase, mobile, navigate, pathname])

  const reopen = useCallback(() => {
    if (!canFloat) {
      openConversation()
      return
    }
    void runUiSurfaceAction("nova:floating-chat", "open-call").then(result => {
      if (!result.ok) openConversation()
    }, openConversation)
  }, [canFloat, openConversation])

  const minimize = useCallback(() => {
    setPlacement(BAR)
    if (placement.kind === "panel" && placement.returnOnMinimize && pathname === placement.pathname)
      void navigate(-1)
  }, [navigate, pathname, placement])

  const popOut = useCallback(() => {
    // Document PiP must be requested in the original click task.
    void runUiSurfaceAction("nova:floating-chat", "open-call").then(result => {
      if (!result.ok) toast({ variant: "error", title: "Could not open Float", description: result.error?.message })
    })
  }, [toast])

  const showInFloat = useCallback((origin: VoiceCallOrigin) => {
    if (getFloatOrigin() !== origin) return false
    setPlacement({ kind: "float" })
    return true
  }, [getFloatOrigin])

  const floatClosed = useCallback(() => {
    setPlacement(current => current.kind === "float" ? BAR : current)
  }, [])

  const mountPanel = useCallback(() => {
    setPanelMounted(true)
    return () => setPanelMounted(false)
  }, [])

  useLayoutEffect(() => {
    if (lastPath.current === pathname) return
    lastPath.current = pathname
    if (placement.kind !== "panel" || placement.pathname === pathname) return
    setPlacement(BAR)
    if (call.phase === "ready") stop()
  }, [call.phase, pathname, placement, stop])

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
    call, showPanel, inFloat, canFloat, microphoneReserved,
    open, openHere, openConversation, minimize, popOut, getFloatOrigin, showInFloat, floatClosed, mountPanel,
  }
  useLayoutEffect(() => { publishVoiceCallSurface(surface) })
  useLayoutEffect(() => () => { publishVoiceCallSurface(null) }, [])

  if (!call.origin || inFloat || (showPanel && panelMounted)
    || (!hasVoiceTransport(call.phase) && call.phase !== "paused")) return null

  const header = mobile || pathname === "/home" || pathname === "/apps/home" ? null : document.querySelector<HTMLElement>('[data-slot="app-header-voice-controls"]')
  // The shell row also keeps calls reachable with older Leaf shells that have no header outlet.
  const host = header ?? document.querySelector<HTMLElement>('[data-slot="app-shell"]')
  const showDiscussion = !header && pathname !== "/apps/nova/chat/" + encodeURIComponent(call.origin.discussionId)
  const bar = <VoiceCallBar call={call} inHeader={!!header} showDiscussion={showDiscussion} onOpen={reopen} />
  return host ? createPortal(bar, host) : bar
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
