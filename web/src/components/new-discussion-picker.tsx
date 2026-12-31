import { useUiText } from "../localization"
import { useState, useEffect, useMemo, useRef } from "react"
import { ModelDigestMenu, providerTierModels, useModelDigest, type SessionConfigOption } from "@redbamboo/chat"
import { api } from "../lib/api"
import { modelDigestClient } from "../lib/model-digest"
import type { AgentInfo } from "../lib/types"
import { getSettings, setSettings } from "../lib/settings-store"
import {
  getInitialAgentIndex,
  listChanged,
  loadPickerCache,
  orderAgentsByName,
  reconcileHighlightedAgentId,
  resolveDefaultProvider,
  resolveDefaultTier,
  savePickerCache,
  shouldAutoFocusNewDiscussionFilter,
} from "../lib/new-discussion-picker"
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogSearchField,
  DialogTitle,
  Icon,
  RunOnChoice,
  useUiEnvironment,
} from "@redbamboo/ui"
import { AI_SESSION, RUN_ON_COMPACT, loadDiscussionRunOnNodes, runOnCompactAvailable } from "./run-on"

interface QualityTierInfo { slug: string; label: string; color?: string; icon?: string; isDefault: boolean }
interface ProviderInfo {
  profile?: { extensionId?: string; version: number; modes: Record<string, string>; permissions: string; nodeId?: string; error?: string }
  models?: { id: string; name: string }[]
  /** The model each quality tier runs on this provider. */
  modes?: Record<string, string>
  slug: string
  name: string
  backend: string
  icon?: string
  iconSvgPath?: string
  color?: string
  isDefault: boolean
  defaultModel?: string
  hasApiKey: boolean
  description?: string
}

// Last known lists, shared by every opening (and persisted per tab) so the chips render on the first frame.
let pickerCache = loadPickerCache<QualityTierInfo, ProviderInfo>(
  typeof sessionStorage === "undefined" ? undefined : sessionStorage,
)
function updatePickerCache(patch: Partial<typeof pickerCache>) {
  pickerCache = { ...pickerCache, ...patch }
  savePickerCache(typeof sessionStorage === "undefined" ? undefined : sessionStorage, pickerCache)
}
function initialAgentOf(agents: AgentInfo[]): AgentInfo | undefined {
  return agents[getInitialAgentIndex(agents, getSettings().lastUsedAgentId)]
}

const DIGEST_MENU_WIDTH = "w-[600px] max-w-[var(--available-width)]"

interface Props {
  open: boolean
  onClose: () => void
  /** `nodeId` is the node picked in "Run on"; null uses the session default. */
  onSelect: (agentId: string, qualityTier: string, provider?: string, nodeId?: string | null) => void
}

export function NewDiscussionPicker({ open, onClose, onSelect }: Props) {
  const { t: uiText } = useUiText()
  const environment = useUiEnvironment()
  const [agents, setAgents] = useState<AgentInfo[]>(() => pickerCache.agents)
  const [loading, setLoading] = useState(false)
  const [filter, setFilter] = useState("")
  const [starting, setStarting] = useState(false)
  const [highlightedAgentId, setHighlightedAgentId] = useState<string | null>(
    () => getSettings().lastUsedAgentId,
  )
  const [qualityTier, setQualityTierState] = useState(() =>
    resolveDefaultTier(pickerCache.tiers, initialAgentOf(pickerCache.agents)))
  const [tiers, setTiers] = useState<QualityTierInfo[]>(() => pickerCache.tiers)
  const [providers, setProviders] = useState<ProviderInfo[]>(() => pickerCache.providers)
  const [selectedProvider, setSelectedProviderState] = useState<string | undefined>(() =>
    resolveDefaultProvider(pickerCache.providers, initialAgentOf(pickerCache.agents)))
  // Set once the user picks a chip during this opening; background revalidation then leaves it alone.
  const tierTouched = useRef(false)
  const providerTouched = useRef(false)
  const setQualityTier = (slug: string) => { tierTouched.current = true; setQualityTierState(slug) }
  const setSelectedProvider = (slug: string | undefined) => { providerTouched.current = true; setSelectedProviderState(slug) }
  // An untouched picker follows the server’s session default.
  const [runOn, setRunOn] = useState<string | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const filterRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const autoFocusFilter = shouldAutoFocusNewDiscussionFilter(environment.window)
  // Loaded once per opening; null while loading and after any failure, which keeps the plain menus.
  const digest = useModelDigest(modelDigestClient, open)
  const providerOptions = useMemo<SessionConfigOption[]>(() => providers.map(p => ({
    value: p.slug, label: p.name, icon: p.icon, iconSvgPath: p.iconSvgPath, color: p.color,
    tierModels: providerTierModels(p),
  })), [providers])
  const tierOptions = useMemo<SessionConfigOption[]>(() => tiers.map(tier => ({
    value: tier.slug, label: tier.label, icon: tier.icon, color: tier.color,
  })), [tiers])

  useEffect(() => {
    if (!open) {
      setStarting(false)
      setFilter("")
      setHighlightedAgentId(getSettings().lastUsedAgentId)
      setRunOn(null)
      // Keep the chips populated (not blank) so the next opening paints them on its first frame.
      const initialAgent = initialAgentOf(pickerCache.agents)
      setQualityTierState(resolveDefaultTier(pickerCache.tiers, initialAgent))
      setSelectedProviderState(resolveDefaultProvider(pickerCache.providers, initialAgent))
      return
    }
    tierTouched.current = false
    providerTouched.current = false
    setLoading(pickerCache.agents.length === 0)
    let cancelled = false
    const applyTierDefault = () => {
      if (tierTouched.current || pickerCache.tiers.length === 0) return
      setQualityTierState(resolveDefaultTier(pickerCache.tiers, initialAgentOf(pickerCache.agents)))
    }
    const applyProviderDefault = () => {
      if (providerTouched.current || pickerCache.providers.length === 0) return
      setSelectedProviderState(resolveDefaultProvider(pickerCache.providers, initialAgentOf(pickerCache.agents)))
    }

    api.get<{ tiers: QualityTierInfo[] }>("/ai-session/quality-modes")
      .then(data => {
        if (cancelled || !data.tiers?.length || !listChanged(pickerCache.tiers, data.tiers)) return
        updatePickerCache({ tiers: data.tiers })
        setTiers(data.tiers)
        applyTierDefault()
      })
      .catch(() => {})
    api.get<ProviderInfo[]>("/ai-session/providers/configured")
      .then(data => {
        if (cancelled || !Array.isArray(data) || data.length === 0 || !listChanged(pickerCache.providers, data)) return
        updatePickerCache({ providers: data })
        setProviders(data)
        applyProviderDefault()
      })
      .catch(() => {})
    api.get<AgentInfo[]>("/api/apps/nova/agents")
      .catch(() => [] as AgentInfo[])
      .then(agentList => {
        if (cancelled) return
        setLoading(false)
        if (agentList.length === 0 && pickerCache.agents.length > 0) return
        const orderedAgents = orderAgentsByName(agentList)
        const changed = listChanged(pickerCache.agents, orderedAgents)
        if (changed) {
          updatePickerCache({ agents: orderedAgents })
          setAgents(orderedAgents)
        }
        const initialAgent = initialAgentOf(orderedAgents)
        setHighlightedAgentId(currentId => reconcileHighlightedAgentId(
          orderedAgents,
          currentId,
          initialAgent?.id ?? null,
        ))
        if (changed) { applyTierDefault(); applyProviderDefault() }
      })
    return () => { cancelled = true }
  }, [open])

  const filtered = agents.filter(a =>
    a.name.toLowerCase().includes(filter.toLowerCase())
  )

  const highlightedIndex = filtered.findIndex(agent => agent.id === highlightedAgentId)
  const highlighted = highlightedIndex >= 0 ? highlightedIndex : 0
  const highlightedAgent = filtered[highlighted]
  useEffect(() => {
    if (open && agents.length > 1 && autoFocusFilter) filterRef.current?.focus()
  }, [open, agents.length, autoFocusFilter])

  useEffect(() => {
    if (highlightedAgent) applyAgentDefaults(highlightedAgent)
  }, [highlightedAgent?.id])

  useEffect(() => {
    if (!open || filtered.length === 0) return
    listRef.current?.children[highlighted]?.scrollIntoView({ block: "nearest" })
  }, [open, filter, highlighted, filtered.length])

  function applyAgentDefaults(agent: AgentInfo) {
    if (agent.qualityTier && tiers.some(t => t.slug === agent.qualityTier))
      setQualityTierState(agent.qualityTier)
    if (agent.provider && providers.some(p => p.slug === agent.provider))
      setSelectedProviderState(agent.provider)
  }

  const selectAgent = (agentId: string) => {
    if (blocked) return
    setStarting(true)
    setHighlightedAgentId(agentId)
    setSettings({ lastUsedAgentId: agentId })
    const node = profile ? profile.nodeId : runOn
    if (node) onSelect(agentId, qualityTier, selectedProvider, node)
    else onSelect(agentId, qualityTier, selectedProvider)
    onClose()
  }

  const onInputKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault()
      const next = Math.min(highlighted + 1, filtered.length - 1)
      listRef.current?.children[next]?.scrollIntoView({ block: "nearest" })
      setHighlightedAgentId(filtered[next]?.id ?? null)
    } else if (e.key === "ArrowUp") {
      e.preventDefault()
      const next = Math.max(highlighted - 1, 0)
      listRef.current?.children[next]?.scrollIntoView({ block: "nearest" })
      setHighlightedAgentId(filtered[next]?.id ?? null)
    } else if (e.key === "Enter") {
      e.preventDefault()
      if (filtered.length > 0 && !starting) {
        selectAgent(filtered[highlighted]?.id ?? filtered[0]!.id)
      }
    } else if (e.key === "Escape") {
      e.preventDefault()
      onClose()
    }
  }

  const selectedTier = tiers.find(t => t.slug === qualityTier)
  const selectedProv = providers.find(p => p.slug === selectedProvider)
  const profile = selectedProv?.profile
  const modelName = (id: string) => selectedProv?.models?.find(m => m.id === id)?.name ?? id
  const blocked = !!profile && (!!profile.error || !profile.modes[qualityTier])
  const manage = (provider?: ProviderInfo) => {
    const extension = provider?.profile?.extensionId
    const slug = extension ? undefined : provider?.slug
    if (slug) sessionStorage.setItem("leaf.providerSettings", slug)
    else sessionStorage.removeItem("leaf.providerSettings")
    onClose()
    window.dispatchEvent(new CustomEvent("open-settings", { detail: { section: extension ? `auto:${extension}` : "auto:provider-acp" } }))
  }
  // Keep profiles that only have, for example, a Deep mapping reachable from Standard.
  const unavailable = providers.filter(p => p.profile && (p.profile.error || !p.profile.modes[qualityTier]))
  const available = providers.filter(p => !unavailable.includes(p))
  // A digest with nothing for the fixed side of a menu would only disable its rows: that menu stays plain.
  const providerDigest = digest && qualityTier && digest.entries.some(entry => entry.qualityTier === qualityTier) ? digest : null
  const tierDigest = !profile && digest && selectedProvider && digest.entries.some(entry => entry.provider === selectedProvider) ? digest : null

  return (
    <Dialog open={open} onOpenChange={nextOpen => { if (!nextOpen) onClose() }}>
      <DialogContent
        ref={dialogRef}
        initialFocus={autoFocusFilter ? undefined : dialogRef}
        motion="composed"
        showCloseButton={false}
        className="max-w-lg overflow-hidden"
      >
        <DialogHeader>
          <div className="flex items-center gap-3">
            <div className="flex size-10 items-center justify-center rounded-lg bg-primary-a10">
              <i className="ph-bold ph-chat-circle-dots text-lg text-primary" />
            </div>
            <div>
              <DialogTitle>{uiText("newDiscussion")}</DialogTitle>
              <DialogDescription>
                {loading
                  ? uiText("loadingAgents")
                  : `${agents.length} ${agents.length === 1 ? "agent" : "agents"} available`}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>
        {agents.length > 1 && (
          <div data-slot="new-discussion-search">
            <DialogSearchField>
              <input
                ref={filterRef}
                type="text"
                role="combobox"
                aria-expanded
                aria-controls="new-discussion-agent-listbox"
                aria-autocomplete="list"
                aria-activedescendant={highlightedAgent ? `new-discussion-agent-${highlightedAgent.id}` : undefined}
                value={filter}
                onChange={e => {
                  const value = e.target.value
                  setFilter(value)
                  const firstMatch = agents.find(agent =>
                    agent.name.toLowerCase().includes(value.toLowerCase()))
                  setHighlightedAgentId(firstMatch?.id ?? null)
                }}
                onKeyDown={onInputKeyDown}
                placeholder={uiText("filterAgents")}
                autoFocus={autoFocusFilter}
                className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
            </DialogSearchField>
          </div>
        )}
        <div
          ref={listRef}
          id="new-discussion-agent-listbox"
          role="listbox"
          data-slot="new-discussion-agent-list"
          className="-mx-5 min-h-0 max-h-80 overflow-y-auto border-t border-foreground-a10 p-2"
        >
          {loading && <p className="p-4 text-sm text-text-muted">{uiText("loading2")}</p>}
          {!loading && filtered.length === 0 && (
            <p className="p-4 text-sm text-text-muted">{uiText("noAgentsFound")}</p>
          )}
          {filtered.map((agent, i) => (
            <button
              key={agent.id}
              id={`new-discussion-agent-${agent.id}`}
              role="option"
              aria-selected={i === highlighted}
              data-slot="new-discussion-agent-item"
              data-selected={i === highlighted || undefined}
              disabled={starting}
              onClick={() => {
                if (highlightedAgent?.id === agent.id && !starting) selectAgent(agent.id)
                else setHighlightedAgentId(agent.id)
              }}
              onKeyDown={agents.length <= 1 ? onInputKeyDown : undefined}
              autoFocus={agents.length <= 1 && i === 0}
              className={`w-full rounded-lg px-3 py-2.5 text-left outline-none transition-colors ${
                i === highlighted ? "bg-accent text-accent-foreground" : "hover:bg-accent/50"
              }`}
            >
              <div className="flex items-center gap-3">
                <img
                  src={agent.avatarUrl}
                  alt=""
                  className="w-7 h-7 rounded-full object-cover flex-shrink-0"
                  onError={e => { e.currentTarget.style.display = "none" }}
                />
                <div className="min-w-0">
                  <span className="text-sm font-medium">{agent.name}</span>
                  {agent.description && (
                    <p className="text-xs text-text-muted truncate">{agent.description}</p>
                  )}
                  {!agent.workspaceId && (
                    <p className="text-[11px] text-text-muted/70 truncate">
                      {uiText("disposableStorageNoCrossDiscussionMemory")}
                    </p>
                  )}
                </div>
              </div>
            </button>
          ))}
        </div>
        <div className="-mx-5 -mb-5 flex flex-wrap gap-2 items-center justify-between border-t bg-muted-a50 px-3 py-3">
          <div className="flex items-center gap-2">
            {providers.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium text-text-muted hover:text-text hover:bg-overlay-5 transition-colors cursor-pointer">
                  <Icon
                    name={selectedProv?.icon}
                    svgPath={selectedProv?.iconSvgPath}
                    className="text-[10px]"
                    style={{ color: selectedProv?.color }}
                  />
                  <span className="truncate max-w-40">{selectedProv?.name ?? uiText("provider")}</span>
                  <Icon name="ph-bold ph-caret-down" className="text-[8px] opacity-50" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" side={profile ? "top" : undefined} sideOffset={4}
                  className={providerDigest ? DIGEST_MENU_WIDTH : undefined}>
                  {providerDigest ? (
                    <ModelDigestMenu mode="provider" entries={providerDigest.entries} sources={providerDigest.sources}
                      providerOptions={providerOptions.filter(o => available.some(p => p.slug === o.value))} qualityTierOptions={tierOptions} qualityTier={qualityTier}
                      value={selectedProvider ?? ""} onValueChange={setSelectedProvider} />
                  ) : available.map(p => (
                    <DropdownMenuItem
                      key={p.slug}
                      onClick={() => setSelectedProvider(p.slug)}
                      className={selectedProvider === p.slug ? "text-primary" : ""}
                    >
                      <Icon
                        name={p.icon}
                        svgPath={p.iconSvgPath}
                        className="size-4 text-center"
                        style={{ color: p.color }}
                      />
                      {p.name}
                    </DropdownMenuItem>
                  ))}
                  {unavailable.map(p => {
                    const tier = tiers.find(t => p.profile?.modes[t.slug])
                    const repair = !!p.profile?.error || !tier
                    return <DropdownMenuItem key={p.slug} onClick={() => {
                      if (repair || !tier) manage(p)
                      else { setQualityTier(tier.slug); setSelectedProvider(p.slug) }
                    }}>
                      {p.name}<span className="ml-auto text-xs text-accent-gold">
                        {repair ? (p.profile?.extensionId ? uiText("localSetup") : uiText("localSignIn")) : tier?.label}
                      </span>
                    </DropdownMenuItem>
                  })}
                  <DropdownMenuItem className="border-t border-border-subtle text-xs text-text-muted" onClick={() => manage(profile ? selectedProv : undefined)}>
                    <i className="ph-bold ph-gear-six" />{profile?.extensionId ? selectedProv?.name : uiText("localProviders")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {selectedTier && <DropdownMenu>
              <DropdownMenuTrigger className="flex items-center gap-1.5 px-2 py-1 rounded-md text-xs font-medium text-text-muted hover:text-text hover:bg-overlay-5 transition-colors cursor-pointer">
                <Icon name={selectedTier.icon} className="text-[10px]" style={{ color: selectedTier.color }} />
                <span>{selectedTier.label}</span>
                <Icon name="ph-bold ph-caret-down" className="text-[8px] opacity-50" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" side={profile ? "top" : undefined} sideOffset={4}
                className={tierDigest ? DIGEST_MENU_WIDTH : undefined}>
                {tierDigest ? (
                  <ModelDigestMenu mode="tier" entries={tierDigest.entries} sources={tierDigest.sources}
                    providerOptions={providerOptions} qualityTierOptions={tierOptions} provider={selectedProvider}
                    value={qualityTier} onValueChange={setQualityTier} />
                ) : tiers.map(tier => (
                  <DropdownMenuItem
                    key={tier.slug}
                    disabled={!!profile && !profile.modes[tier.slug]}
                    onClick={() => setQualityTier(tier.slug)}
                    className={qualityTier === tier.slug ? "text-primary" : ""}
                  >
                    <Icon name={tier.icon} className="size-4 text-center" style={{ color: tier.color }} />
                    {tier.label}
                    {profile && <span className="ml-auto pl-6 text-xs text-text-muted">
                      {modelName(profile.modes[tier.slug]) || uiText("localUnassigned")}
                    </span>}
                  </DropdownMenuItem>
                ))}
                {profile && <DropdownMenuItem className="border-t border-border-subtle text-xs text-text-muted" onClick={() => manage(selectedProv)}>
                  <i className="ph-bold ph-sliders-horizontal" />{uiText("localQuality")}
                </DropdownMenuItem>}
              </DropdownMenuContent>
            </DropdownMenu>}
            {/* Where its sessions run: the node's icon, its name in the tooltip, the list on click. Mounted per
                opening, so the node list is read fresh each time. */}
            {!profile && runOnCompactAvailable && open && (
              <RunOnChoice compact value={runOn} onChange={setRunOn} capability={AI_SESSION} disabled={starting}
                loadNodes={loadDiscussionRunOnNodes} className={RUN_ON_COMPACT} />
            )}
          </div>
          <div className="ml-auto flex items-center gap-2 shrink-0">
            <button
              onClick={onClose}
              className="px-3 py-1.5 text-sm text-text-muted hover:text-contrast transition-colors"
            >
              {uiText("cancel")}
            </button>
            <button
              disabled={blocked || starting || filtered.length === 0 || !selectedTier}
              onClick={() => { if (highlightedAgent) selectAgent(highlightedAgent.id) }}
              className="px-4 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-primary/90 transition-colors disabled:opacity-50"
            >
              {uiText("go")}
            </button>
          </div>
          {profile && <button type="button" onClick={() => manage(selectedProv)}
            className="flex basis-full min-w-0 items-center gap-2 px-2 text-xs text-text-muted hover:text-foreground">
            <i className={blocked ? "ph-bold ph-warning-circle text-accent-gold" : "ph-bold ph-check-circle text-accent-teal"} />
            <span className="truncate">{profile.error || modelName(profile.modes[qualityTier]) || uiText("localUnassigned")}</span>
            <span>· {profile.permissions}</span>
            <span className="ml-auto shrink-0">{uiText("localComputer")} · {profile.version}</span>
            <i className="ph-bold ph-caret-right" />
          </button>}
        </div>
      </DialogContent>
    </Dialog>
  )
}
