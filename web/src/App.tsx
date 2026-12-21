import { useUiText } from "./localization"
import { useEffect, useRef, useMemo, useState, createContext, useContext } from "react"
import { useRoutes, useLocation } from "react-router-dom"
import {
  useWsSubscribe,
  usePluginBreadcrumbs,
} from "@redbamboo/utility"
import { fetchRunOnNodes, parseRunOnNodes, useUiEnvironment } from "@redbamboo/ui"
import { AppShell } from "./components/layout/app-shell"
import { DiscussionDisplayDayProvider, useDiscussionDisplayDay } from "./components/discussion/discussion-display-day"
import { useDiscussions } from "./hooks/use-discussions"
import { useEventTypes } from "./hooks/use-event-types"
import { useDiscussionGrouping } from "./hooks/use-discussion-grouping"
import { useLocalSettings } from "./hooks/use-local-settings"
import { discussionGroupingMode, metadataDiscussionGroup, type DiscussionGroupingMode, type DiscussionGroupingSort } from "./lib/discussion-grouping"
import { discussionGroupPreferences } from "./lib/settings-store"
import { useAgents } from "./hooks/use-agents"
import type { WsEvent } from "./lib/types"
import { createRoutes } from "./routes"
import { resolveKnownDiscussion } from "./lib/archive-discussion-store"
import { createDiscussionTitleResolver } from "./lib/discussion-display-title"
import { usePendingVisibleContext, type PendingVisibleContextController } from "./hooks/use-pending-visible-context"
import { useLeafBootHold } from "./lib/leaf-boot-hold"

type DiscussionsHook = ReturnType<typeof useDiscussions>

interface AppContext {
  disc: DiscussionsHook
  grouping: ReturnType<typeof useDiscussionGrouping>
  groupSort: DiscussionGroupingSort
  groupingMode: DiscussionGroupingMode
  collapsedGroups: readonly (string | null)[]
  agentDirectory: ReturnType<typeof useAgents>
  pendingContext: PendingVisibleContextController
}

const AppContextValue = createContext<AppContext>(null!)

export function useDisc(): DiscussionsHook {
  return useContext(AppContextValue).disc
}

export function useSidebarGrouping() {
  const { grouping, groupSort, groupingMode, collapsedGroups } = useContext(AppContextValue)
  return { grouping, groupSort, groupingMode, collapsedGroups }
}

export function useNovaAgents() {
  return useContext(AppContextValue).agentDirectory
}

const emptyNodeNames: ReadonlyMap<string, string> = new Map()

function useGroupingNodeNames(enabled: boolean, connected: boolean) {
  const [names, setNames] = useState(emptyNodeNames)
  const [revision, setRevision] = useState(0)
  useWsSubscribe(event => {
    if (enabled && event.type === "node.updated") setRevision(value => value + 1)
  })

  useEffect(() => {
    if (!enabled || !connected || !fetchRunOnNodes || !parseRunOnNodes) return
    const controller = new AbortController()
    void fetchRunOnNodes(controller.signal)
      .then(body => {
        if (!controller.signal.aborted) setNames(new Map(parseRunOnNodes(body).map(node => [node.id, node.name])))
      })
      .catch(() => { /* Keep names from the last successful directory read. */ })
    return () => controller.abort()
  }, [enabled, connected, revision])

  return names
}

export function useNovaPendingContext(): PendingVisibleContextController {
  return useContext(AppContextValue).pendingContext
}

function WsDiscussionBridge({ discRef }: { discRef: React.RefObject<DiscussionsHook> }) {
  const environment = useUiEnvironment()
  useWsSubscribe((event) => {
    if (event.type === "upstream.disconnected" || event.type === "websocket.disconnected") {
      discRef.current.handleUpstreamDisconnect()
    } else if (event.type === "upstream.connected" || event.type === "websocket.connected") {
      discRef.current.handleUpstreamReconnect()
    } else {
      if (event.type === "agent.avatar-changed") window.dispatchEvent(new Event("nova:avatar-changed"))
      if (event.type === "maintenance.updated") environment.window.dispatchEvent(new Event("nova:maintenance-refresh"))
      discRef.current.handleWsEvent(event as WsEvent)
    }
  })
  return null
}

/**
 * Nova as a Leaf plugin page. The host shell owns auth, theme, the WebSocket
 * provider, and the command palette. This component mounts Nova's chat routes and
 * the discussion state shared across them.
 */
function NovaRoutes() {
  const { language, t } = useUiText()
  const { discussions, archivedDiscussions, activeDiscussion, discussionListLoadState } = useDisc()
  // Mounts in the first commit of /apps/nova, before the index redirect mounts the chat, which then
  // holds on its own selection and first page while this one still covers the list.
  useLeafBootHold("nova:app", discussionListLoadState === "loading")
  const now = useDiscussionDisplayDay()
  const routes = useMemo(() => {
    const titleOf = createDiscussionTitleResolver([...discussions, ...archivedDiscussions], { now, locale: language, dailyLabel: t("dailyDiscussion") })
    return createRoutes(id => {
      // Selection can get ahead of the router. Resolve the title for this route's own ID.
      const discussion = activeDiscussion?.id === id
        ? activeDiscussion
        : resolveKnownDiscussion(discussions, archivedDiscussions, id)
      if (!discussion) return t("discussion")
      if (discussion.type === "heartbeat") return "Heartbeat"
      return titleOf(discussion) || t("newDiscussion")
    })
  }, [discussions, archivedDiscussions, activeDiscussion, now, language, t])
  const element = useRoutes(routes)
  const { pathname } = useLocation()
  usePluginBreadcrumbs(routes, "/apps/nova", pathname)

  return (
    <AppShell>
      <div className="h-full overflow-hidden">{element}</div>
    </AppShell>
  )
}

export function NovaRuntimeProvider({
  children,
}: {
  children: React.ReactNode
}) {
  const { resolve: resolveEventType } = useEventTypes()
  const disc = useDiscussions(resolveEventType)
  const settings = useLocalSettings()
  const groupingMode = discussionGroupingMode(settings)
  const activeGroupingMode = disc.archiveMode ? "none" : groupingMode
  const grouping = useDiscussionGrouping(activeGroupingMode === "project", disc.discussions)
  const agentDirectory = useAgents()
  const agentNames = useMemo(() => new Map(agentDirectory.agents.map(agent => [agent.id, agent.name])), [agentDirectory.agents])
  const nodeNames = useGroupingNodeNames(activeGroupingMode === "node", disc.upstreamConnected)
  const { order, collapsed: collapsedGroups } = discussionGroupPreferences(settings, groupingMode)
  const { discussionGroupSort, groupedDiscussionSort, refineDiscussionTitles } = settings
  const groupSort = useMemo<DiscussionGroupingSort>(() => {
    const groupFor: DiscussionGroupingSort["groupFor"] =
      activeGroupingMode === "agent" || activeGroupingMode === "node"
        ? discussion => metadataDiscussionGroup(discussion, activeGroupingMode, activeGroupingMode === "agent" ? agentNames : nodeNames)
        : undefined
    return {
      mode: discussionGroupSort,
      manualOrder: order,
      discussionMode: groupedDiscussionSort,
      refineTitles: refineDiscussionTitles,
      groupFor,
    }
  }, [activeGroupingMode, agentNames, nodeNames, order, discussionGroupSort, groupedDiscussionSort, refineDiscussionTitles])
  const discRef = useRef(disc)
  discRef.current = disc
  const pendingContext = usePendingVisibleContext()

  const appCtx = useMemo<AppContext>(() => ({
    disc, grouping, groupSort, groupingMode, collapsedGroups, agentDirectory, pendingContext,
  }), [disc, grouping, groupSort, groupingMode, collapsedGroups, agentDirectory, pendingContext])
  return (
    <>
      <WsDiscussionBridge discRef={discRef} />
      <AppContextValue.Provider value={appCtx}>
        <DiscussionDisplayDayProvider>{children}</DiscussionDisplayDayProvider>
      </AppContextValue.Provider>
    </>
  )
}

// Toasts render in the shell's single stack; the plugin mounts none of its own.
export function NovaApp() {
  return (
    <NovaRuntimeProvider>
      <NovaRoutes />
    </NovaRuntimeProvider>
  )
}
