import { useEffect, useLayoutEffect, useState } from "react"
import { createPortal } from "react-dom"
import { useLocation } from "react-router-dom"
import { useAuth, useWsSubscribe } from "@redbamboo/utility"
import { useHomeAgent } from "./home-agent-settings"
import { api } from "../lib/api"
import { isConnectionRecovered, versionedAvatarSrc } from "../lib/agent-directory-sync"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { homeLive } from "../lib/home-discussions"
import type { DiscussionInfo } from "../lib/types"
import { useVoiceCallSurface, type VoiceCallSurface } from "../lib/voice-call-surface"
import { useUiText } from "../localization"
import { useVoiceCallSettings } from "./voice-call-settings"
import { VoiceHome } from "./voice-home"
import { resolveVoiceSessionVisualState, voiceSessionStatusLabel } from "./voice-session-visual"

// The package hosts only the call controls. VoiceCallService remains the one call owner.
export function HomeConversation({ context }: { context: Readonly<Record<string, unknown>> }) {
  const { user } = useAuth()
  const surface = useVoiceCallSurface()
  if (!user || !surface) return null
  return <Dashboard key={user.id} surface={surface} widget={context} />
}

// Compatibility for shells that do not yet have the Home package.
export function HomeDashboard() {
  const { pathname } = useLocation()
  const { user } = useAuth()
  const [target, setTarget] = useState<HTMLElement | null>(null)
  useLayoutEffect(() => {
    setTarget(pathname === "/home" ? document.querySelector<HTMLElement>('[data-slot="home-dashboard"]') : null)
  }, [pathname])
  const surface = useVoiceCallSurface()
  if (!user || !target || pathname !== "/home" || !surface) return null
  return createPortal(
    <div data-plugin-css={NOVA_PLUGIN_CSS_SCOPE} className="flex h-full flex-col">
      <Dashboard key={user.id} surface={surface} />
    </div>, target,
  )
}

function Dashboard({ surface, widget }: { surface: VoiceCallSurface; widget?: Readonly<Record<string, unknown>> }) {
  const { t } = useUiText()
  // The dashboard mounts after the shell's outlets. Older shells keep the scene inline.
  const [backdrop] = useState(() => document.querySelector<HTMLElement>('[data-slot="home-backdrop"]'))
  const { selected, avatarRevision, useAmbience, wakeOnHome, store } = useHomeAgent()
  const { call, showPanel, mountPanel } = surface
  const { phase, captions, muted, delegating } = call
  const [lives, setLives] = useState<DiscussionInfo[] | null>(null)
  const [revision, setRevision] = useState(0)
  useWsSubscribe(event => {
    if (event.type === "discussion.rotated" || isConnectionRecovered(event.type)
      || (event.type === "discussion.created" && (event.data as { type?: string })?.type === "live")) {
      setRevision(value => value + 1)
    }
  })
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") setRevision(value => value + 1)
    }
    document.addEventListener("visibilitychange", refresh)
    window.addEventListener("focus", refresh)
    return () => {
      document.removeEventListener("visibilitychange", refresh)
      window.removeEventListener("focus", refresh)
    }
  }, [])

  // Keep an in-flight call and its controls bound to the original discussion.
  // Once it ends, read the current authorized list even if we missed rotation.
  const active = showPanel && !!call.origin && phase !== "ended" && phase !== "error"
  useEffect(() => {
    if (active) return
    const controller = new AbortController()
    void api.get<DiscussionInfo[]>("/api/apps/nova/discussions/live", controller.signal).then(rows => {
      if (!controller.signal.aborted) setLives(rows)
    }, () => { if (!controller.signal.aborted) setLives([]) })
    return () => controller.abort()
  }, [active, revision, selected?.id])

  const current = active
    ? lives?.find(row => row.id === call.origin?.discussionId)
    : homeLive(lives ?? [], selected?.id ?? null)
  const settings = useVoiceCallSettings(current?.id ?? null)
  const ownsCall = showPanel && !!current && call.origin?.discussionId === current.id
  const busy = !!call.origin && !ownsCall
  useEffect(() => {
    if (showPanel && busy && phase === "error") call.stop()
  }, [showPanel, busy, phase, call.stop])
  useLayoutEffect(() => ownsCall ? mountPanel() : undefined, [mountPanel, ownsCall])
  const state = resolveVoiceSessionVisualState({ phase, muted, delegating,
    assistantActive: captions.speaker === "assistant", userActive: captions.speaker === "user" })
  const title = t("homeLive")
  const avatarUrl = active ? call.origin?.avatarUrl ?? undefined
    : selected?.avatarUrl ? versionedAvatarSrc(selected.avatarUrl, avatarRevision) : undefined
  const agentName = (active ? call.origin?.agentName : selected?.name) ?? ""
  const selection = settings.canCall && settings.selection?.provider === "voice-pipeline" ? settings.selection : null
  const unavailable = busy ? t("homeOtherCall") : !lives ? t("loading")
    : !current ? t("homeNoLive")
    : settings.loading ? t("loading") : !selection ? t("homeProvider") : null

  return (
    <VoiceHome widget={widget} key={current?.id} agentName={agentName} backdrop={backdrop} useAmbience={useAmbience} avatarUrl={avatarUrl} discussionName={title}
      wakePreference={{ enabled: wakeOnHome, set: value => store.set({ wakeOnHome: value }) }}
      phase={ownsCall ? phase : "ready"} error={ownsCall ? call.error : null}
      muted={ownsCall && muted} status={voiceSessionStatusLabel(state)}
      caption={captions.speaker === "assistant" ? captions.assistant : captions.user}
      unavailable={active ? null : unavailable}
      onStart={wake => {
        if (!current || !selection || busy) return
        if (!ownsCall && !surface.openHere({ discussionId: current.id, discussionName: title,
          agentId: current.agentId ?? undefined, agentName, avatarUrl, aiSessionId: current.sessionId })) return
        void call.start(selection, false, "portrait", wake ? "wake" : "home")
      }}
      onMute={call.toggleMute} onStop={call.end}
    />
  )
}
