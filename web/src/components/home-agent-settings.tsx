import { useMemo, useState } from "react"
import { EntityRefField, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SettingRow } from "@redbamboo/ui"
import { createLocalStore, useAuth, useLocalStore } from "@redbamboo/utility"
import { useAgents } from "../hooks/use-agents"
import { api, ApiError } from "../lib/api"
import { homeLive } from "../lib/home-discussions"
import type { DiscussionInfo } from "../lib/types"
import { useVoiceCallSurface } from "../lib/voice-call-surface"
import { useUiText } from "../localization"

export function useHomeAgent() {
  const { user } = useAuth()
  const store = useMemo(() => createLocalStore(`nova-home-agent:${user?.id}`, { agentId: "", useAmbience: false, wakeOnHome: false, wakeConfirmed: false }), [user?.id])
  const { agentId, useAmbience, wakeOnHome, wakeConfirmed } = useLocalStore(store)
  const directory = useAgents()
  const selected = directory.getAgent(agentId || directory.defaultAgentId)
  return { agents: directory.agents, selected, useAmbience: useAmbience === true, wakeOnHome: wakeOnHome === true,
    wakeConfirmed: wakeConfirmed === true || wakeOnHome === true, avatarRevision: directory.avatarRevision, store,
    agentResolved: !!selected || directory.loaded }
}

const discussions = "/api/apps/nova/discussions"

// Only a deliberate selection can create a missing LIVE. Do not start a provider or a call.
async function prepareLive(agentId: string) {
  const read = () => api.get<DiscussionInfo[]>(`${discussions}/live?agent=${encodeURIComponent(agentId)}`)
  const rows = await read()
  if (homeLive(rows, agentId)) return
  if (rows.length) throw new Error("LIVE unavailable")
  try {
    await api.post(discussions, { agentId, type: "live", deferSession: true })
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 409)) throw error
  }
  if (!homeLive(await read(), agentId)) throw new Error("LIVE unavailable")
}

export function HomeAgentSettings({ agentOnly = false }: { agentOnly?: boolean }) {
  const { t } = useUiText()
  const { agents, selected, useAmbience, store } = useHomeAgent()
  const surface = useVoiceCallSurface()
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const inCall = surface?.showPanel && surface.call.origin && !["ended", "error"].includes(surface.call.phase)

  async function choose(id: string | undefined) {
    if (!id || saving || inCall || !agents.some(agent => agent.id === id)) return
    setSaving(true)
    setFailed(false)
    try {
      await prepareLive(id)
      store.set({ agentId: id })
    } catch { setFailed(true) }
    finally { setSaving(false) }
  }

  return (
    <div>
      <SettingRow label={t("agent")} hint={t("homeAgentHint")}>
        <div className="min-w-0 flex-1" data-setting-path="home.agent">
          <EntityRefField
            targetType="agent"
            title={t("homeChooseAgent")}
            placeholder={t("homeNoLive")}
            value={selected?.id}
            onChange={choose}
            clearable={false}
            disabled={saving || !!inCall || !agents.length}
          />
        </div>
      </SettingRow>
      {failed && <p role="alert" className="text-sm text-destructive">{t("homeNoLive")}</p>}
      {!agentOnly && <SettingRow label={t("homeBackground")}>
        <Select value={useAmbience ? "ambience" : "avatar"} onValueChange={value => {
          if (value === "avatar" || value === "ambience") store.set({ useAmbience: value === "ambience" })
        }}>
          <SelectTrigger className="min-w-0 max-w-[72%]" aria-label={t("homeBackground")} data-setting-path="home.background">
            <SelectValue>{useAmbience ? t("homeAmbience") : t("homeAvatar")}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="avatar">{t("homeAvatar")}</SelectItem>
            <SelectItem value="ambience">{t("homeAmbience")}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>}
    </div>
  )
}
