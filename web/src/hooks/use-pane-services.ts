import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate } from "react-router-dom"
import { useMaintenanceStatus, type MessageBlock, type ParsedEvent } from "@redbamboo/chat"
import { useToast } from "@redbamboo/ui"
import { translateUi, useUiText } from "../localization"
import { api, novaExecution } from "../lib/api"
import { setSettings } from "../lib/settings-store"
import { createNovaSpeechBackend } from "../lib/speech"
import { useVoiceCallSurface } from "../lib/voice-call-surface"
import { useDiscussionThumbnailCache } from "../components/discussion/discussion-thumbnail"
import { AGENT_NOTE_KEY } from "../lib/agent-note"
import { delegationEventPath, delegationSessionPath } from "../lib/delegation-session-link"
import { WRAP_UP_START_TIMEOUT_MS, focusPendingPrompt, wrapUpStep, type WrapUpPhase } from "../lib/discussion-state-action"
import type { StateAction } from "../lib/discussion-state"
import { lastPersonRequest } from "../lib/last-person-request"
import { createDiscussionTitleResolver } from "../lib/discussion-display-title"
import { useDiscussionDisplayDay } from "../components/discussion/discussion-display-day"
import type { AgentInfo, DiscussionInfo } from "../lib/types"

/**
 * What a discussion pane needs from the app around it, whoever hosts the pane: the page's centre (ChatView)
 * or the panes service. Every value keeps its identity until its own input changes, so a memoised pane
 * re-renders for nothing else.
 */

export const speechBackend = createNovaSpeechBackend()
const loadNovaMaintenanceStatus = () => api.get<unknown>("/api/apps/nova/maintenance")

export interface ProviderInfo {
  slug: string
  name: string
  backend: string
  icon?: string
  iconSvgPath?: string
  color?: string
  models?: { id: string; name: string }[]
  /** The model each quality tier runs on this provider. */
  modes?: Record<string, string>
}

export function navigateCodeRed(path: string) {
  // CodeRed is a plugin on this origin now: the kernel bridges codered.navigate
  // onto /ws and the shell routes to /apps/codered client-side.
  novaExecution.fetch(`/api/apps/codered/navigate?path=${encodeURIComponent(path)}`, {
    method: "POST",
    credentials: "include",
  }).catch(() => {})
}

export type OpenFile = (agent: AgentInfo | undefined, filePath: string, opts?: { line?: number }) => Promise<void>

/** Opens a file link: in CodeRed when it lies in a repository, else through Nova's file opener. */
export function useOpenFile(): OpenFile {
  const navigate = useNavigate()
  const { toast } = useToast()
  const [fileRepositories, setFileRepositories] = useState<Array<{ path: string }>>([])
  useEffect(() => {
    api.get<{ items: Array<{ path: string }> }>("/api/apps/codered/repositories")
      .then((catalog) => setFileRepositories(catalog.items))
      .catch(() => setFileRepositories([]))
  }, [])

  return useCallback(async (agent, filePath, opts) => {
    const normalizedPath = filePath.replace(/\\/g, "/")
    const lowerPath = normalizedPath.toLowerCase()
    const repository = fileRepositories
      .map((item) => item.path.replace(/\\/g, "/").replace(/\/+$/, ""))
      .filter((root) => lowerPath === root.toLowerCase() || lowerPath.startsWith(`${root.toLowerCase()}/`))
      .sort((left, right) => right.length - left.length)[0]

    if (repository) {
      const relativePath = normalizedPath.slice(repository.length).replace(/^\/+/, "")
      const file = relativePath ? `/${encodeURIComponent(relativePath)}` : ""
      const line = opts?.line ? `?line=${opts.line}` : ""
      navigateCodeRed(`/code/${encodeURIComponent(repository)}${file}${line}`)
      return
    }

    try {
      const result = await api.post<{ action: "markdown" | "workspace" | "explorer"; path: string }>(
        "/api/apps/nova/file/open",
        { path: filePath, agentId: agent?.id ?? null },
      )
      if (result.action === "markdown" && agent) {
        setSettings({ agentFilter: agent.id })
        const routePath = result.path.split("/").map(encodeURIComponent).join("/")
        navigate(`/apps/nova/journal/${routePath}`)
      } else if (result.action === "workspace" && agent?.workspaceId) {
        navigate(`/workspace/${agent.workspaceId}`)
      }
    } catch (error) {
      toast({
        variant: "error",
        title: translateUi("couldNotOpenFile"),
        description: error instanceof Error ? error.message : "Unknown error",
      })
    }
  }, [fileRepositories, navigate, toast])
}

/** Maintenance status, configured providers, the thumbnail cache, the speech backend and the open-file action. */
export function usePaneEnvironment(discussions: DiscussionInfo[]) {
  const maintenance = useMaintenanceStatus({
    load: loadNovaMaintenanceStatus,
    refreshEvent: "nova:maintenance-refresh",
  })
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  useEffect(() => {
    api.get<ProviderInfo[]>("/ai-session/providers/configured")
      .then(data => setProviders(Array.isArray(data) ? data : []))
      .catch(() => {})
  }, [])
  const thumbnails = useDiscussionThumbnailCache(discussions)
  // While a voice call holds the microphone no chat dictates.
  const microphoneReserved = useVoiceCallSurface()?.microphoneReserved
  const openFile = useOpenFile()
  return { maintenance, providers, thumbnails, speechBackend: microphoneReserved ? undefined : speechBackend, openFile }
}

export interface PaneActionsInput {
  discussions: DiscussionInfo[]
  sendMessage: (discussionId: string, content: string) => Promise<unknown> | unknown
  /** Brings a discussion up: the page's selection, or in the panes service a pane's focus or a trip to Nova. */
  selectDiscussion: (id: string) => void
  /** Closes (archives) a discussion, however the host does it. */
  closeDiscussion: (id: string) => void
}

/** Event links, and the state row's button with the wrap-up it can start. */
export function usePaneActions({ discussions, sendMessage, selectDiscussion, closeDiscussion }: PaneActionsInput) {
  const navigate = useNavigate()

  // Semantic events navigate only this router/client. Never round-trip through
  // the global codered.navigate WebSocket event for delegation markers.
  const resolveEventLink = useCallback((event: ParsedEvent) => {
    if (event.key === "discussion" || event.key === AGENT_NOTE_KEY) {
      const discussionId = event.data?.discussionId
      if (typeof discussionId !== "string" || !discussionId) return undefined
      return () => selectDiscussion(discussionId)
    }
    // The marker and the delegated-session notices (status, approval waiting) both open the worker.
    if (event.key === "delegation" || event.key === "delegate") {
      const path = delegationEventPath(event.key, event.data)
      return path ? () => navigate(path) : undefined
    }
    return undefined
  }, [selectDiscussion, navigate])

  // The state row's one button. "send" posts the prepared message as the person's own through the composer's send
  // path; "wrap_up" does the same, then closes the discussion through the archive path once that turn has completed.
  // The close lives in this tab: if the tab or the chat view goes away mid wrap-up, nothing is half done. The message
  // was already sent, and the discussion simply stays open and Done, with its button still there (it is not
  // closed, archived or hidden until the close itself runs).
  const [wrapUp, setWrapUp] = useState<{ id: string; phase: WrapUpPhase } | null>(null)
  const [actionBusyFor, setActionBusyFor] = useState<string | null>(null)
  // Any pane runs its state action here. One wrap-up is watched at a time: starting another hands the watch over,
  // and the first discussion stays open and Done with its button, as an interrupted wrap-up does.
  const runStateAction = useCallback(async (discussionId: string, messages: MessageBlock[], action: StateAction, root?: ParentNode) => {
    switch (action.kind) {
      case "answer": focusPendingPrompt(root); return
      case "open_discussion": selectDiscussion(action.discussionId); return
      case "open_session": {
        const path = delegationSessionPath({ sessionId: action.sessionId })
        if (path) navigate(path)
        return
      }
      case "retry": {
        // Resends the person's own last message through the composer's send path.
        const request = lastPersonRequest(messages)
        if (request) await sendMessage(discussionId, request)
        return
      }
      case "send":
      case "wrap_up": {
        const id = discussionId
        setActionBusyFor(id)
        if (action.kind === "wrap_up") setWrapUp({ id, phase: "sent" })
        try { await sendMessage(id, action.message) }
        catch { setWrapUp(current => current?.id === id ? null : current) }
        finally { setActionBusyFor(current => current === id ? null : current) }
      }
    }
  }, [selectDiscussion, navigate, sendMessage])
  const stateActionBusyFor = useCallback((id: string) => actionBusyFor === id || wrapUp?.id === id, [actionBusyFor, wrapUp])
  const wrapUpStatus = wrapUp ? discussions.find(d => d.id === wrapUp.id)?.status : undefined
  useEffect(() => {
    if (!wrapUp) return
    const step = wrapUpStep(wrapUp.phase, wrapUpStatus)
    if (step.next === "close") { setWrapUp(null); closeDiscussion(wrapUp.id) }
    else if (step.next === "cancel") setWrapUp(null)
    else if (step.phase !== wrapUp.phase) setWrapUp({ id: wrapUp.id, phase: step.phase })
    else if (step.phase === "sent") {
      const timer = window.setTimeout(() => setWrapUp(current => current === wrapUp ? null : current), WRAP_UP_START_TIMEOUT_MS)
      return () => window.clearTimeout(timer)
    }
  }, [wrapUp, wrapUpStatus, closeDiscussion])

  return { resolveEventLink, runStateAction, stateActionBusyFor }
}

/** Resolves a discussion's title the way the list does, for every pane of a host. */
export function useDiscussionTitleOf(discussions: DiscussionInfo[], archivedDiscussions: DiscussionInfo[]) {
  const { language, t } = useUiText()
  const now = useDiscussionDisplayDay()
  const dailyLabel = t("dailyDiscussion")
  const titleOf = useMemo(() => createDiscussionTitleResolver([...discussions, ...archivedDiscussions], { now, locale: language, dailyLabel }),
    [discussions, archivedDiscussions, now, language, dailyLabel])
  return { titleOf, dailyLabel }
}
