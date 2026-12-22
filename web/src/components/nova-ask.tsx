import { useEffect, useRef, useSyncExternalStore } from "react"
import { useNavigate } from "react-router-dom"
import { useDockController, useToast, useUiEnvironment } from "@redbamboo/ui"
import { useUiText } from "../localization"
import { anchorsAvailable } from "../hooks/anchor-drag-source"
import { anchorStoreFor } from "../lib/anchor-slot-store"
import { anchorsHostStore } from "../lib/anchors-host"
import { api } from "../lib/api"
import { ASK_EVENT, askInDialog, askRequests, type AskRequest } from "../lib/ask-requests"
import { composerHandoffs } from "../lib/composer-handoff"
import { upsertDiscussion } from "../lib/discussion-list-store"
import { OPEN_CHAT_STATE, storeLinkedDraft } from "../lib/new-discussion-draft"
import { newDiscussionBody } from "../lib/new-discussion-request"
import type { DiscussionInfo } from "../lib/types"
import { NewDiscussionPicker } from "./new-discussion-picker"

/**
 * Answers `leaf:ask` in every app: the New Discussion dialog, then the discussion as an ordinary anchored pane
 * beside the page, its draft and files waiting in the composer. Where it can't be anchored it opens in Nova.
 */
export function NovaAskService() {
  const { t: uiText } = useUiText()
  const { document, window } = useUiEnvironment()
  const { toast, dismiss } = useToast()
  const navigate = useNavigate()
  const dock = useDockController()
  // Read when the discussion exists: the window may have been resized since Go.
  const dockEnabled = useRef(false)
  dockEnabled.current = dock?.enabled ?? false
  const asking = askInDialog(useSyncExternalStore(askRequests.subscribe, askRequests.getSnapshot, askRequests.getSnapshot))
  // Each ask gets a fresh picker, which stays mounted while it closes.
  const lastAsked = useRef<AskRequest | null>(null)
  if (asking) lastAsked.current = asking
  const failure = useRef<string | null>(null)

  useEffect(() => {
    const onAsk = (event: Event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      askRequests.receive((event as CustomEvent<unknown>).detail)
    }
    window.addEventListener(ASK_EVENT, onAsk)
    return () => window.removeEventListener(ASK_EVENT, onAsk)
  }, [window])

  const start = async (agentId: string, qualityTier: string, provider?: string, nodeId?: string | null) => {
    if (failure.current) dismiss(failure.current)
    failure.current = null
    try {
      await askRequests.start(async ask => {
        // Go again after a failure with the same choices finds the discussion the first request may have created.
        const idempotencyKey = ["nova-ask", ask.id, agentId, qualityTier, provider, nodeId].filter(Boolean).join(":")
        const discussion = await api.post<DiscussionInfo>("/api/apps/nova/discussions",
          newDiscussionBody(agentId, qualityTier, provider, { idempotencyKey, nodeId }))
        // Listed before it is anchored: the panes free a slot whose discussion they don't know.
        upsertDiscussion(discussion)
        storeLinkedDraft(window.localStorage, discussion.id, ask.text)
        composerHandoffs.put(discussion.id, ask.files)
        const panesInEveryApp = anchorsAvailable && dockEnabled.current && anchorsHostStore.getSnapshot().serviceInDock === true
        if (panesInEveryApp && anchorStoreFor(document).anchor(discussion.id)) return
        navigate(`/apps/nova/chat/${discussion.id}`, { state: OPEN_CHAT_STATE })
      })
    } catch (error) {
      failure.current = toast({
        variant: "error",
        title: uiText("couldntStartANewDiscussion"),
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }

  if (!lastAsked.current) return null
  return (
    <NewDiscussionPicker
      key={lastAsked.current.id}
      open={asking !== null}
      onClose={askRequests.cancel}
      onSelect={start}
    />
  )
}
