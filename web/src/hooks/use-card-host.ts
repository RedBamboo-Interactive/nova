import { useEffect, useMemo, useRef } from "react"
import { useWsSubscribe } from "@redbamboo/utility"
import { useToast } from "@redbamboo/ui"
import { formatCardValues, type CardHost } from "@redbamboo/chat"
import { api } from "../lib/api"
import { createCardStore, type CardRecord } from "../lib/card-store"

// One id per tab, so a tab ignores the echo of its own writes.
const CLIENT_ID = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `tab-${Date.now()}`

interface CardStateEvent {
  type: "discussion.card-state"
  data: CardRecord
}

/**
 * The CardHost for the open discussion: cards remember what the person chose (debounced writes to Nova),
 * follow other clients, and Send posts the person's own message with the card's values.
 */
export function useCardHost(discussionId: string | null, agentName: string | undefined, reply: (text: string) => void): CardHost | null {
  const replyRef = useRef(reply)
  replyRef.current = reply
  const { toast } = useToast()
  const toastRef = useRef(toast)
  toastRef.current = toast

  const store = useMemo(() => {
    if (!discussionId) return null
    const base = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/cards`
    return createCardStore({
      discussionId,
      clientId: CLIENT_ID,
      load: () => api.get<{ cards: CardRecord[] }>(base).then((data) => data.cards ?? []),
      put: (key, body) => api.put<CardRecord>(`${base}/${encodeURIComponent(key.messageKey)}/${encodeURIComponent(key.blockKey)}`, body),
      reply: (text) => replyRef.current(text),
      format: (values) => formatCardValues(values),
      onError: (title, error) => toastRef.current({
        variant: "error",
        title,
        description: error instanceof Error ? error.message : "Unknown error",
      }),
    })
  }, [discussionId])

  useEffect(() => {
    if (!store) return
    const flush = () => { void store.flush() }
    window.addEventListener("pagehide", flush)
    return () => {
      window.removeEventListener("pagehide", flush)
      store.dispose()
    }
  }, [store])

  useWsSubscribe((event: unknown) => {
    const e = event as CardStateEvent
    if (e?.type !== "discussion.card-state" || !store) return
    store.applyRemote(e.data)
  })

  return useMemo<CardHost | null>(() => store && ({
    subscribe: store.subscribe,
    get: store.get,
    save: store.save,
    send: store.send,
    agentName: agentName || "Nova",
  }), [store, agentName])
}
