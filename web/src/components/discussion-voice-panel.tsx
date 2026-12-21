import { useLayoutEffect, type RefObject } from "react"
import { useDiscussionToolFields } from "../hooks/use-discussion-tool-fields"
import type { VoiceCallOrigin } from "../hooks/use-voice-session"
import { useVoiceCallSurface } from "../lib/voice-call-surface"
import { versionedAvatarSrc } from "../lib/agent-directory-sync"
import { useTranscriptPayloadLinks } from "../panels/DiscussionPane"
import type { AgentInfo, DiscussionInfo } from "../lib/types"
import { VoiceSessionPanel, voiceSessionPanelProps } from "./voice-session-panel"

/**
 * Where a Voice call for this discussion comes from: its id, session, name and Agent. The centre and an
 * anchored pane both start the call with it, each for its own discussion. Leaf runs one call at a time
 * (`useVoiceSession().open` refuses while another is open), whichever chat started it.
 */
export function voiceCallOrigin(
  discussion: DiscussionInfo,
  title: string | null | undefined,
  agent: AgentInfo | undefined,
  avatarRevision: number,
): VoiceCallOrigin {
  return {
    discussionId: discussion.id,
    aiSessionId: discussion.sessionId,
    discussionName: title || (discussion.type === "heartbeat" ? "Heartbeat" : "Untitled discussion"),
    agentName: agent?.name ?? "Nova",
    agentId: agent?.id ?? discussion.agentId ?? undefined,
    avatarUrl: versionedAvatarSrc(agent ? agent.avatarUrl : "/api/apps/nova/avatar", avatarRevision),
  }
}

/**
 * The call's panel shows in the chat that shows its discussion, on the route it was opened from, where the shell
 * does not dock (phones, narrow windows). Where it docks, the call has its own dock panel instead.
 */
export function useVoicePanelShown(discussionId: string | null, visible: boolean): boolean {
  const surface = useVoiceCallSurface()
  const origin = surface?.call.origin
  return Boolean(visible && discussionId && surface?.showPanel && origin && origin.discussionId === discussionId)
}

/**
 * The Voice panel for one discussion's call, beside that discussion's chat: the centre's, or an anchored
 * pane's. Render it only while `useVoicePanelShown` says so; it tells the call service the panel is up.
 */
export function DiscussionVoicePanel({ discussionId, sessionId, toolDetailView, returnFocusRef, onMount, fill = false }: {
  discussionId: string
  sessionId: string | null
  toolDetailView: { sessionId: string; epoch: string } | undefined
  /** Where focus goes back when the panel closes: the menu that opened Voice. */
  returnFocusRef: RefObject<HTMLButtonElement | null>
  /** Runs while the panel is up (the centre switches a phone to its chat tab). */
  onMount?: () => void
  /**
   * Fill the container instead of standing beside the chat: an anchored pane is too narrow for the side stage,
   * so its call covers the pane's chat, which stays mounted underneath.
   */
  fill?: boolean
}) {
  const surface = useVoiceCallSurface()
  // The voice panel shows the same tool outputs as the chat.
  const toolDetails = useDiscussionToolFields(discussionId, sessionId, toolDetailView?.sessionId === sessionId ? toolDetailView?.epoch : undefined)
  const { loadTranscriptPayload, getTranscriptPayloadDownloadUrl } = useTranscriptPayloadLinks(discussionId)
  const mountPanel = surface?.mountPanel
  useLayoutEffect(() => {
    onMount?.()
    return mountPanel?.()
  }, [mountPanel, onMount])
  const call = surface?.call
  if (!surface || !call) return null
  return (
    <VoiceSessionPanel
      {...voiceSessionPanelProps(call)}
      toolDetails={toolDetails}
      loadTranscriptPayload={loadTranscriptPayload}
      getTranscriptPayloadDownloadUrl={getTranscriptPayloadDownloadUrl}
      returnFocusRef={returnFocusRef}
      onMinimize={call.phase === "ready" || call.phase === "closing" ? undefined : surface.minimize}
      layout={fill ? "fill" : "auto"}
    />
  )
}
