import { useEffect, useLayoutEffect, useState } from "react"
import { createPortal } from "react-dom"
import { Link, useLocation } from "react-router-dom"
import { Button } from "@redbamboo/ui"
import { useAuth, useWsSubscribe } from "@redbamboo/utility"
import { useAgents } from "../hooks/use-agents"
import { api } from "../lib/api"
import { isConnectionRecovered, versionedAvatarSrc } from "../lib/agent-directory-sync"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { homeDiscussions } from "../lib/home-discussions"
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
      <Dashboard key={user.id} surface={surface} storageKey={`nova-home-override:${user.id}`} />
    </div>, target,
  )
}

function Dashboard({ surface, storageKey }: { surface: VoiceCallSurface; storageKey: string }) {
  const { t } = useUiText()
  // The dashboard mounts after the shell's outlets. Older shells keep the scene inline.
  const [backdrop] = useState(() => document.querySelector<HTMLElement>('[data-slot="home-backdrop"]'))
  const { defaultAgentId, getAgent, avatarRevision } = useAgents()
  const { call, showPanel, mountPanel } = surface
  const { phase, captions, muted, delegating } = call
  const [choices, setChoices] = useState<DiscussionInfo[] | null>(null)
  // The old mandatory choice was not an opt-out from following today's LIVE.
  const [override, setOverride] = useState(() => {
    try { return localStorage.getItem(storageKey) ?? "" } catch { return "" }
  })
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
    void api.get<DiscussionInfo[]>("/api/apps/nova/discussions", controller.signal).then(rows => {
      if (!controller.signal.aborted) setChoices(rows)
    }, () => { if (!controller.signal.aborted) setChoices([]) })
    return () => controller.abort()
  }, [active, revision])

  const { current, chats, live } = homeDiscussions(choices ?? [], defaultAgentId, override)
  const liveLabel = t("homeLive")
  const agent = getAgent(current?.agentId ?? defaultAgentId)
  const settings = useVoiceCallSettings(current?.id ?? null)
  const ownsCall = showPanel && !!current && call.origin?.discussionId === current.id
  const busy = !!call.origin && !ownsCall
  useEffect(() => {
    if (showPanel && busy && phase === "error") call.stop()
  }, [showPanel, busy, phase, call.stop])
  useLayoutEffect(() => ownsCall ? mountPanel() : undefined, [mountPanel, ownsCall])
  const state = resolveVoiceSessionVisualState({ phase, muted, delegating,
    assistantActive: captions.speaker === "assistant", userActive: captions.speaker === "user" })
  const title = current?.type === "live" ? liveLabel : current?.title || t("discussion")
  const avatarUrl = versionedAvatarSrc(agent?.avatarUrl ?? "/api/apps/nova/avatar", avatarRevision)
  const agentName = agent?.name ?? "Nova"
  const selection = settings.canCall && settings.selection?.provider === "voice-pipeline" ? settings.selection : null
  const unavailable = busy ? t("homeOtherCall") : !choices ? t("loading")
    : !current ? (override ? t("homeChoose") : t("homeNoLive"))
    : settings.loading ? t("loading") : !selection ? t("homeProvider") : null

  function choose(id: string) {
    if (ownsCall) call.stop()
    setOverride(id)
    try {
      if (id) localStorage.setItem(storageKey, id)
      else localStorage.removeItem(storageKey)
    } catch { /* selection remains in memory */ }
  }

  return (
    <VoiceHome key={current?.id} agentName={agentName} backdrop={backdrop} avatarUrl={avatarUrl} discussionName={title}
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
      options={<>
        <Button type="button" variant="ghost" className="nova-home__round" popoverTarget="nova-home-choices"
          title={t("homeChoose")} aria-label={t("homeChoose")}>
          <i aria-hidden="true" className="ph ph-dots-three" />
        </Button>
        <div popover="auto" id="nova-home-choices" className="nova-home__choices">
          <label>
            {t("discussion")}
            <select aria-label={t("homeChoose")} disabled={active || busy}
              value={override} onChange={event => choose(event.target.value)}>
              <option value="">{choices && !live ? t("homeNoLive") : liveLabel}</option>
              {override && !current && <option value={override} disabled>{t("homeChoose")}</option>}
              {chats.map(row => <option key={row.id} value={row.id}>{row.title || t("discussion")}</option>)}
            </select>
          </label>
          <Link to={current ? "/apps/nova/chat/" + encodeURIComponent(current.id) : "/apps/nova/chat"}>
            <i className="ph ph-chat-circle" aria-hidden="true" /> {t("homeChat")}
          </Link>
          <Button variant="ghost" popoverTarget="nova-home-choices" popoverTargetAction="hide">
            {t("homeDone")}
          </Button>
        </div>
      </>}
    />
  )
}
