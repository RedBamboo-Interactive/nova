import { useEffect, useLayoutEffect, useState } from "react"
import { createPortal } from "react-dom"
import { Link, useLocation } from "react-router-dom"
import { useAuth } from "@redbamboo/utility"
import { useAgents } from "../hooks/use-agents"
import { api } from "../lib/api"
import { versionedAvatarSrc } from "../lib/agent-directory-sync"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import type { DiscussionInfo } from "../lib/types"
import { useVoiceCallSurface, type VoiceCallSurface } from "../lib/voice-call-surface"
import { useUiText } from "../localization"
import { useVoiceCallSettings } from "./voice-call-settings"
import { VoiceHome } from "./voice-home"
import { resolveVoiceSessionVisualState, voiceSessionStatusLabel } from "./voice-session-visual"

// The shell owns navigation and startup. It can also run without Nova.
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
      <Dashboard key={user.id} surface={surface} storageKey={`nova-home-discussion:${user.id}`} />
    </div>, target,
  )
}

function Dashboard({ surface, storageKey }: { surface: VoiceCallSurface; storageKey: string }) {
  const { t } = useUiText()
  const { user } = useAuth()
  const { defaultAgentId, getAgent, avatarRevision } = useAgents()
  const [choices, setChoices] = useState<DiscussionInfo[] | null>(null)
  const [selected, setSelected] = useState(() => {
    try { return localStorage.getItem(storageKey) ?? "" } catch { return "" }
  })
  useEffect(() => {
    const controller = new AbortController()
    void api.get<DiscussionInfo[]>("/api/apps/nova/discussions", controller.signal).then(rows => {
      if (!controller.signal.aborted) setChoices(rows.filter(row => !row.confidential
        && row.type !== "heartbeat" && row.status !== "archived" && row.status !== "archiving"))
    }, () => { if (!controller.signal.aborted) setChoices([]) })
    return () => controller.abort()
  }, [])

  const { call, showPanel, mountPanel } = surface
  const current = choices?.find(row => row.id === selected)
  const agent = getAgent(current?.agentId ?? defaultAgentId)
  const settings = useVoiceCallSettings(current?.id ?? null)
  const { phase, captions, muted, delegating } = call
  const ownsCall = showPanel && !!current && call.origin?.discussionId === current.id
  const busy = !!call.origin && !ownsCall
  const active = ownsCall && phase !== "ended" && phase !== "error"
  useLayoutEffect(() => ownsCall ? mountPanel() : undefined, [mountPanel, ownsCall])
  const state = resolveVoiceSessionVisualState({ phase, muted, delegating,
    assistantActive: captions.speaker === "assistant", userActive: captions.speaker === "user" })
  const title = current?.title || t("discussion")
  const avatarUrl = versionedAvatarSrc(agent?.avatarUrl ?? "/api/apps/nova/avatar", avatarRevision)
  const agentName = agent?.name ?? "Nova"
  const selection = settings.canCall && settings.selection?.provider === "voice-pipeline" ? settings.selection : null
  const unavailable = busy ? t("homeOtherCall") : !choices ? t("loading")
    : !current ? t("homeChoose") : settings.loading ? t("loading") : !selection ? t("homeProvider") : null

  function choose(id: string) {
    if (ownsCall) call.stop()
    setSelected(id)
    try { localStorage.setItem(storageKey, id) } catch { /* selection remains in memory */ }
  }

  return (
    <VoiceHome key={selected} agentName={agentName} welcomeName={user?.name?.trim().split(/\s+/)[0]} avatarUrl={avatarUrl} discussionName={title}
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
      header={<>
        <div className="min-w-0 flex-1">
          <h2>{agentName}</h2>
          <select className="w-full truncate" aria-label={t("homeChoose")} disabled={active || busy}
            value={current?.id ?? ""} onChange={event => choose(event.target.value)}>
            <option value="">{t("homeChoose")}</option>
            {choices?.map(row => <option key={row.id} value={row.id}>{row.title || t("discussion")}</option>)}
          </select>
        </div>
        <Link className="nova-home__chat" aria-label={t("homeChat")} title={t("homeChat")}
          to={current ? "/apps/nova/chat/" + encodeURIComponent(current.id) : "/apps/nova/chat"}>
          <i className="ph-bold ph-chat-circle" aria-hidden="true" />
        </Link>
      </>}
    />
  )
}
