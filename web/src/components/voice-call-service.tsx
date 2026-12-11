import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useLocation, useNavigate } from "react-router-dom"
import { Button, useToast } from "@redbamboo/ui"
import { runUiSurfaceAction, useAuth } from "@redbamboo/utility"
import { useVoiceSession, type VoiceCallOrigin } from "../hooks/use-voice-session"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { OPEN_CHAT_STATE } from "../lib/new-discussion-draft"
import { getVoiceCallSurface, hasVoiceTransport, publishVoiceCallSurface, type VoiceCallSurface } from "../lib/voice-call-surface"
import { getFloatingNovaSupport, isMobileClient } from "./floating-nova-support"
import { VoiceCallControls, VoiceCallIdentity } from "./voice-call-controls"

type Placement =
  | { kind: "bar" }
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
  const canFloat = support.supported && hasVoiceTransport(call.phase)
  const showPanel = placement.kind === "panel" && pathname === placement.pathname && call.phase !== "paused"
  const inFloat = placement.kind === "float" && call.phase !== "paused"
  const microphoneReserved = call.phase === "ready" || hasVoiceTransport(call.phase)

  const { open: openCall, stop } = call
  const open = useCallback((origin: VoiceCallOrigin) => {
    if (openCall(origin)) setPlacement({ kind: "panel", pathname, returnOnMinimize: false })
  }, [openCall, pathname])

  const openConversation = useCallback(() => {
    if (!call.origin || call.phase === "paused" || call.phase === "closing") return
    const target = "/apps/nova/chat/" + encodeURIComponent(call.origin.discussionId)
    setPlacement({ kind: "panel", pathname: target, returnOnMinimize: mobile && target !== pathname })
    if (target !== pathname) void navigate(target, { state: OPEN_CHAT_STATE })
  }, [call.origin, call.phase, mobile, navigate, pathname])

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
    const current = getVoiceCallSurface()
    if (!current?.canFloat || current.call.origin !== origin) return false
    setPlacement({ kind: "float" })
    return true
  }, [])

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
  }, [call.phase])

  useLayoutEffect(() => {
    if (lastUser.current === user?.id) return
    lastUser.current = user?.id
    stop()
  }, [stop, user?.id])

  const surface: VoiceCallSurface = {
    call, showPanel, inFloat, canFloat, microphoneReserved,
    open, openConversation, minimize, popOut, showInFloat, floatClosed, mountPanel,
  }
  useLayoutEffect(() => { publishVoiceCallSurface(surface) })
  useLayoutEffect(() => () => { publishVoiceCallSurface(null) }, [])

  if (!call.origin || inFloat || (showPanel && panelMounted)
    || call.phase === "ready" || call.phase === "closing" || call.phase === "closed") return null

  // The shell's flex column gives mobile the bottom row without covering another app's composer.
  const host = mobile ? document.querySelector<HTMLElement>('[data-slot="app-shell"]') : null
  const bar = <VoiceCallBar surface={surface} inShell={!!host} />
  return host ? createPortal(bar, host) : bar
}

function VoiceCallBar({ surface, inShell }: { surface: VoiceCallSurface; inShell: boolean }) {
  const { call } = surface
  const paused = call.phase === "paused"

  return (
    <div className="nova-voice-call-bar-scope" data-plugin-css={NOVA_PLUGIN_CSS_SCOPE} data-in-shell={inShell || undefined}>
      <aside className="nova-voice-call-bar" data-slot="leaf-voice-call-bar" data-state={call.phase} aria-label="Leaf Voice controls">
        {paused ? <VoiceCallIdentity call={call} /> : (
          <Button type="button" variant="ghost" className="nova-voice-call-bar__open"
            aria-label="Open voice conversation" onClick={surface.openConversation}>
            <VoiceCallIdentity call={call} />
            <i className="ph-bold ph-caret-up" aria-hidden="true" />
          </Button>
        )}
        {paused && (
          <Button type="button" size="sm" onClick={call.resume}>Resume call</Button>
        )}
        {!paused && surface.canFloat && (
          <Button type="button" size="icon" variant="ghost" onClick={surface.popOut}
            aria-label="Pop out call" title="Pop out call"><i className="ph-bold ph-picture-in-picture" aria-hidden="true" /></Button>
        )}
        <VoiceCallControls call={call} onEnd={call.stop} compact />
      </aside>
    </div>
  )
}
