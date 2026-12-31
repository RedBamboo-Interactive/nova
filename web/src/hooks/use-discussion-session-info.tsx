import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useToast, useUiEnvironment } from "@redbamboo/ui"
import { createProviderUsageReset, createSessionNodeSettingsClient, providerTierModels, type AccessLevel, type MessageBlock, type ProviderUsageSnapshot, type SessionInferenceSettingsClient, type SessionInfoSkills } from "@redbamboo/chat"
import { getEntityHref } from "@redbamboo/utility"
import { translateUi, useUiText } from "../localization"
import { useDisc, useNovaAgents, useSidebarGrouping } from "../App"
import { api } from "../lib/api"
import { useDiscussionUsage } from "./use-discussion-usage"
import { useSessionInfoSources } from "./use-session-info-sources"
import { useFullAccessEnabled } from "./use-full-access-enabled"
import { useLocalSettings } from "./use-local-settings"
import type { SessionStatsState } from "./use-session-stats"
import type { ProviderInfo } from "./use-pane-services"
import { FULL_ACCESS_SETTINGS_HREF, changeAccessLevel, raiseAccessCap } from "../lib/session-access"
import { capabilityPath, infoAttachments, infoRequests, skillRequestPath } from "../lib/discussion-skills"
import { discussionLabel, groupingIcon } from "../lib/discussion-grouping"
import { BEHAVIOUR_ICONS, agentsWithHeartbeat, effectiveBehaviours, hasIntrinsicBehaviours } from "../lib/discussion-behaviours"
import { recordingUsageLoader, usageKey } from "../lib/provider-usage-store"
import { modelDigestClient } from "../lib/model-digest"
import type { AttachKind, SessionInfoTab } from "../lib/discussion-surfaces"
import type { DiscussionInfo } from "../lib/types"
import { providerUsageStore } from "../components/discussion/live-quota-ring"
import { DiscussionThumbnail } from "../components/discussion/discussion-thumbnail"
import { DiscussionRunOnSetting, runOnAvailable } from "../components/run-on"
import { WorktreeChips } from "../components/discussion/worktree-chips"
import { DelegationsInfo } from "../components/delegation-activity"
import { DiscussionBehaviourList, OrchestrationStatus, orchestrationAccent, type BehaviourItem } from "../components/discussion/discussion-behaviour"
import { discussionQueueTransport } from "../panels/DiscussionPane"

const nodeSettingsClient = createSessionNodeSettingsClient(api)
const resetProviderUsage = createProviderUsageReset(api)
const inferenceSettingsClient: SessionInferenceSettingsClient = {
  load: sessionId => api.get(`/ai-session/sessions/${encodeURIComponent(sessionId)}/inference-settings`),
  set: (sessionId, change) => api.put(`/ai-session/sessions/${encodeURIComponent(sessionId)}/inference-settings`, change),
}

/** A provider's usage, as Session Info and the Live quota ring read it. */
export function loadProviderUsage(provider: string, forceRefresh = false) {
  return api.get<ProviderUsageSnapshot>(`/ai-session/providers/${encodeURIComponent(provider)}/usage${forceRefresh ? "?refresh=true" : ""}`)
}

interface QualityTierInfo { slug: string; label: string; color?: string; icon?: string }
/** The quality modes, read once per page load and shared by every Session Info. A failed read is retried next time. */
let qualityTiersRequest: Promise<QualityTierInfo[]> | null = null
function loadQualityTiers(): Promise<QualityTierInfo[]> {
  if (!qualityTiersRequest) {
    qualityTiersRequest = api.get<{ tiers: QualityTierInfo[] }>("/ai-session/quality-modes").then(data => data.tiers ?? [])
    qualityTiersRequest.catch(() => { qualityTiersRequest = null })
  }
  return qualityTiersRequest
}

export interface DiscussionSessionInfoInput {
  /** The discussion Session Info is about: the centre's, or an anchored pane's own. */
  discussion: DiscussionInfo | null | undefined
  /** Its loaded messages, from the runtime that shows it. */
  messages: MessageBlock[]
  hasEarlierMessages: boolean
  /** Its session, from the chat that shows it (the same read its health pill uses). */
  session: SessionStatsState
  /** Open on this tab; null when closed. */
  tab: SessionInfoTab | null
  onTabChange: (tab: SessionInfoTab | null) => void
  /** The Capabilities tab's Attach: opens the picker for this discussion. */
  onAttach: (kind: AttachKind) => void
  providers: readonly ProviderInfo[]
}

/**
 * Everything Session Info shows and changes for one discussion: its session, cost, access, node, Skills,
 * workspace, behaviours and delegations. The centre calls it for its discussion and an anchored pane for its
 * own, each from the runtime that shows that discussion, and both render the same SessionInfoButton with it.
 */
export function useDiscussionSessionInfo({
  discussion, messages, hasEarlierMessages, session, tab, onTabChange, onAttach, providers,
}: DiscussionSessionInfoInput) {
  const { t: uiText } = useUiText()
  const { toast } = useToast()
  const environment = useUiEnvironment()
  const { discussions, delegationActivity, refreshDelegationActivity, setConfidential, setLiveTimeline, setOrchestrated, setRunOnNode } = useDisc()
  const { getAgent } = useNovaAgents()
  const { grouping, groupingMode } = useSidebarGrouping()
  const settings = useLocalSettings()
  const open = tab !== null
  const discussionId = discussion?.id ?? null
  const agent = discussion ? getAgent(discussion.agentId) : undefined
  const closed = discussion?.status === "archived" || discussion?.status === "archiving"
  const owned = !!discussion?.ownedBy
  const { stats, applyAccessSettings, refresh: refreshSession, nodeId: sessionNodeId, projectPath: sessionProjectPath } = session

  // Opening Info reads the session and the delegations again, so what it shows is current.
  useEffect(() => {
    if (open) refreshSession()
  }, [open, refreshSession])
  useEffect(() => {
    if (open) void refreshDelegationActivity(true)
  }, [open, refreshDelegationActivity])

  const [qualityTiers, setQualityTiers] = useState<QualityTierInfo[]>([])
  useEffect(() => {
    let cancelled = false
    loadQualityTiers().then(tiers => { if (!cancelled) setQualityTiers(tiers) }, () => {})
    return () => { cancelled = true }
  }, [])

  const providersRef = useRef(providers)
  providersRef.current = providers
  // Session Info's own reads also feed the Live quota ring, so the ring adds no provider calls.
  const recordedUsageLoader = useMemo(() => recordingUsageLoader(
    providerUsageStore,
    loadProviderUsage,
    provider => usageKey(provider, providersRef.current),
  ), [])

  const discussionUsage = useDiscussionUsage(discussion?.id, discussion?.sessionId, open)
  // Read RedLeaf's policy each time Info opens, so Full turned on in Settings shows next time.
  const fullAccessEnabled = useFullAccessEnabled(open)
  const sessionId = discussion?.sessionId ?? null
  // A read-only discussion changes nothing.
  const accessChangeable = !!sessionId && !closed && !owned
  const handleAccessLevelChange = useCallback(async (requested: AccessLevel) => {
    if (!sessionId) throw new Error("This discussion has no session yet.")
    // A refusal rejects with RedCompute's message, shown under the Permissions row.
    const level = await changeAccessLevel(api.post, sessionId, requested)
    applyAccessSettings(sessionId, { accessLevel: level })
  }, [sessionId, applyAccessSettings])
  const handleAccessCapRaise = useCallback(async (requested: AccessLevel) => {
    if (!sessionId) throw new Error("This discussion has no session yet.")
    const cap = await raiseAccessCap(api.post, sessionId, requested)
    applyAccessSettings(sessionId, { maxAccessLevel: cap })
  }, [sessionId, applyAccessSettings])
  const delegations = discussionId ? delegationActivity[discussionId] : undefined

  // Skills, workspace, memory and node: read ahead with the discussion, and again each time Info opens.
  const infoSources = useSessionInfoSources({
    open,
    discussionId,
    agentId: agent?.id,
    workspaceId: agent?.workspaceId,
    sessionNodeId,
    folder: sessionProjectPath,
  })
  const infoNode = infoSources.node
  // A Skill for this discussion only: any open discussion a person talks in, LIVE included.
  const canAttachSkills = !!discussion && discussion.type !== "heartbeat" && !closed && !owned
  // The Capabilities tab: the agent's own, plus what this discussion attaches and the agent asks for. The
  // attachments come from the discussion itself, so an attach or a decision shows while the modal is open.
  const attachedSkills = discussion?.skills
  const attachedServers = discussion?.mcpServers
  const skillRequests = discussion?.skillRequests
  const serverRequests = discussion?.mcpServerRequests
  const onAttachRef = useRef(onAttach)
  onAttachRef.current = onAttach
  const infoSkills = useMemo<SessionInfoSkills | null>(() => {
    const own = infoSources.skills
    const defaultSkillIds = new Set(own?.items.filter(item => item.kind !== "mcp").map(item => item.id))
    const attached = infoAttachments(attachedSkills, attachedServers, infoSources.capabilityAbout, agent?.name)
      .filter(item => item.kind === "mcp" || !defaultSkillIds.has(item.id))
    if (!discussionId || (!own && attached.length === 0 && !canAttachSkills)) return own
    return {
      items: own?.items ?? [],
      manageHref: own?.manageHref,
      manageLabel: own?.manageLabel,
      collections: own?.collections,
      attached,
      requests: canAttachSkills ? infoRequests(skillRequests, serverRequests) : [],
      onAttach: canAttachSkills ? kind => onAttachRef.current(kind === "mcp" ? "mcp" : "skill") : undefined,
      onDetach: canAttachSkills
        ? async attachment => { await api.delete(`${capabilityPath(discussionId, attachment.kind)}/${encodeURIComponent(attachment.id)}`) }
        : undefined,
      onDecide: canAttachSkills
        ? async (request, decision) => {
          await api.post(skillRequestPath(discussionId, request.id), { decision: decision === "deny" ? "decline" : "approve" })
        }
        : undefined,
    }
  }, [agent?.name, discussionId, attachedServers, attachedSkills, canAttachSkills, infoSources.capabilityAbout,
    infoSources.skills, serverRequests, skillRequests])

  // Session Info follows the same queue updates as the chat.
  const queueTransport = useMemo(() => discussionId
    ? discussionQueueTransport(discussionId, environment.window)
    : undefined, [discussionId, environment.window])

  const [runOnPending, setRunOnPending] = useState(false)
  const handleRunOnChange = useCallback(async (nodeId: string | null) => {
    if (!discussionId || runOnPending) return
    setRunOnPending(true)
    try {
      await setRunOnNode(discussionId, nodeId)
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotChangeWhereNewSessionsRun"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    } finally {
      setRunOnPending(false)
    }
  }, [discussionId, runOnPending, setRunOnNode, toast])

  // Discussion grouping, as the sidebar row uses it: no label (grouping off, confidential, closed or a
  // stale title) changes nothing in the hero.
  const groupLabel = discussion && groupingMode === "project" ? discussionLabel(discussion, grouping.view) : undefined
  const groupVisual = groupLabel?.group ? grouping.view?.groups?.find(group => group.name === groupLabel.group) : undefined

  const sessionInfoProps = {
    stats,
    messages,
    agent: agent ? {
      id: agent.id,
      name: agent.name,
      avatarUrl: agent.avatarUrl,
      href: getEntityHref("agent", agent.id),
    } : null,
    qualityTierOptions: qualityTiers.map(t => ({ value: t.slug, label: t.label, color: t.color, icon: t.icon })),
    providerOptions: providers.map(p => ({
      value: p.slug,
      aliases: [p.backend],
      label: p.name,
      color: p.color,
      icon: p.icon,
      iconSvgPath: p.iconSvgPath,
      tierModels: providerTierModels(p),
    })),
    loadProviderUsage: recordedUsageLoader,
    resetProviderUsage,
    // Present while there is a discussion, even undefined: the modal reads the key's presence as
    // "loading" (undefined) or "failed" (null). Without a discussion it shows the session alone.
    ...(discussion ? { discussionUsage } : {}),
    open,
    initialTab: tab ?? undefined,
    onOpenChange: (next: boolean) => onTabChange(next ? "overview" : null),
    inferenceSettingsClient: accessChangeable ? inferenceSettingsClient : undefined,
    nodeSettingsClient: accessChangeable ? nodeSettingsClient : undefined,
    modelDigestClient,
    subscribeInferenceSettings: queueTransport?.subscribe,
    onAccessLevelChange: accessChangeable ? handleAccessLevelChange : undefined,
    onAccessCapRaise: accessChangeable ? handleAccessCapRaise : undefined,
    fullAccessEnabled,
    fullAccessSettingsHref: FULL_ACCESS_SETTINGS_HREF,
    subtitle: groupLabel && settings.refineDiscussionTitles && groupLabel.label ? groupLabel.label : undefined,
    titleLeading: discussion && groupLabel ? (
      <DiscussionThumbnail id={discussion.id} icon={groupingIcon(groupLabel.icon)}
        target={settings.useDiscussionThumbnails ? groupLabel.thumbnailTarget : undefined} />
    ) : undefined,
    group: groupLabel?.group ? { name: groupLabel.group, icon: `ph ph-${groupingIcon(groupVisual?.icon)}` } : undefined,
    skills: infoSkills,
    node: infoNode,
    workspace: infoSources.workspace,
    memory: infoSources.memory,
    // The messages loaded so far are all the "used in this discussion" lists can count.
    historyPartial: hasEarlierMessages,
    // With a choice of nodes, the discussion's "run on" setting sits under the node. With one node
    // the node section already says every session runs there.
    nodeExtra: discussion && runOnAvailable && !owned && infoNode && !infoNode.onlyNode ? (
      <DiscussionRunOnSetting
        key={discussion.id}
        title={uiText("runNewSessionsOn")}
        nodeId={discussion.nodeId ?? null}
        sessionNodeId={sessionNodeId}
        hasSession={!!discussion.sessionId}
        disabled={runOnPending || closed}
        onChange={nodeId => void handleRunOnChange(nodeId)}
      />
    ) : undefined,
    workspaceExtra: discussion ? (
      <>
        {!!discussion.worktrees?.length && (
          <div>
            <h3 className="mb-2 text-xs font-medium text-text-muted">{uiText("worktrees")}</h3>
            <WorktreeChips worktrees={discussion.worktrees} />
          </div>
        )}
        <DelegationsInfo activity={delegations} />
      </>
    ) : undefined,
  }

  const behaviours = useDiscussionBehaviours(discussion, discussions, { setConfidential, setLiveTimeline, setOrchestrated })
  const sessionBehaviourProps = {
    behaviourSummary: behaviours,
    children: discussion && <DiscussionBehaviourList items={behaviours} closed={closed} />,
  }

  return { sessionInfoProps, sessionBehaviourProps }
}

type Setter = (id: string, value: boolean) => Promise<unknown>

/** The discussion's behaviour switches (Orchestrated, Daily timeline, Confidential), each with its pending state. */
function useDiscussionBehaviours(
  discussion: DiscussionInfo | null | undefined,
  discussions: DiscussionInfo[],
  { setConfidential, setLiveTimeline, setOrchestrated }: { setConfidential: Setter; setLiveTimeline: Setter; setOrchestrated: Setter },
): BehaviourItem[] {
  const { t: uiText } = useUiText()
  const { toast } = useToast()
  const discussionId = discussion?.id ?? null
  const [confidentialityPending, setConfidentialityPending] = useState(false)
  const [liveTimelinePending, setLiveTimelinePending] = useState(false)
  const [orchestratedPending, setOrchestratedPending] = useState(false)

  const toggle = (set: Setter, pending: boolean, setPending: (value: boolean) => void, failure: Parameters<typeof translateUi>[0]) =>
    async (checked: boolean) => {
      if (!discussionId || pending) return
      setPending(true)
      try {
        await set(discussionId, checked)
      } catch (error) {
        toast({ variant: "error", title: translateUi(failure), description: error instanceof Error ? error.message : "Unknown error" })
      } finally {
        setPending(false)
      }
    }
  const handleConfidentialToggle = toggle(setConfidential, confidentialityPending, setConfidentialityPending, "couldNotUpdateConfidentiality")
  const handleLiveTimelineToggle = toggle(setLiveTimeline, liveTimelinePending, setLiveTimelinePending, "couldNotUpdateTheDailyTimelineSetting")
  const handleOrchestratedToggle = toggle(setOrchestrated, orchestratedPending, setOrchestratedPending, "couldNotUpdateOrchestrated")

  // The Agent's Heartbeat is what picks an Orchestrated discussion up: without an open one, nothing would.
  const heartbeatAgents = useMemo(() => agentsWithHeartbeat(discussions), [discussions])
  const agentHasHeartbeat = !!discussion && heartbeatAgents.has(discussion.agentId)
  const effective = discussion ? effectiveBehaviours(discussion, agentHasHeartbeat) : null
  if (!discussion || !effective) return []
  return [
    ...(hasIntrinsicBehaviours(discussion) ? [] : [{
      key: "orchestrated",
      icon: BEHAVIOUR_ICONS.orchestrated,
      title: uiText("orchestrated"),
      accent: orchestrationAccent(discussion),
      description: uiText("whenItGoesIdleTheHeartbeatPicks"),
      checked: effective.orchestrated,
      pending: orchestratedPending,
      blocked: discussion.confidential ? "Not while Confidential: the Heartbeat would read it"
        : !agentHasHeartbeat ? "Its Agent has no Heartbeat, so nothing would pick it up"
        : null,
      status: <OrchestrationStatus discussion={discussion} />,
      settingPath: "discussion.orchestrated",
      onChange: handleOrchestratedToggle,
    }]),
    {
      key: "liveTimeline",
      icon: BEHAVIOUR_ICONS.liveTimeline,
      title: uiText("dailyTimeline"),
      accent: "var(--color-accent-teal)",
      description: uiText("includeRecentEventsFromTheDailyDiscussion"),
      checked: effective.liveTimeline,
      pending: liveTimelinePending,
      settingPath: "discussion.liveTimeline",
      onChange: handleLiveTimelineToggle,
    },
    {
      key: "confidential",
      icon: BEHAVIOUR_ICONS.confidential,
      title: uiText("confidential"),
      accent: "var(--color-accent-gold)",
      description: uiText("keptOutOfTheDailyDiscussionThe"),
      checked: effective.confidential,
      pending: confidentialityPending,
      settingPath: "discussion.confidential",
      onChange: handleConfidentialToggle,
    },
  ]
}
