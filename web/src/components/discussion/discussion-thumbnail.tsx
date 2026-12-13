import { createContext, useContext, useEffect, useRef, useState } from "react"
import type { Artifact } from "@redbamboo/chat"
import { api, novaExecution } from "../../lib/api"
import { groupingIcon } from "../../lib/discussion-grouping"
import type { DiscussionInfo } from "../../lib/types"

const imageLimit = 10 * 1024 * 1024
const cacheLimit = 32 * 1024 * 1024
const thumbnailLimit = 32

class DiscussionThumbnailCache {
  private entries = new Map<string, { id: string; url: string; size: number }>()
  private artifactTargets = new Map<string, { revision: string; target: string | null }>()
  private size = 0

  getArtifactTarget(id: string, revision: string) {
    const entry = this.artifactTargets.get(id)
    return entry?.revision === revision ? entry.target : undefined
  }

  setArtifactTarget(id: string, revision: string, target: string | null) {
    this.artifactTargets.set(id, { revision, target })
  }

  get(key: string) { return this.entries.get(key)?.url }

  store(key: string, id: string, blob: Blob) {
    const existing = this.get(key)
    if (existing) return existing
    while (this.size + blob.size > cacheLimit || this.entries.size >= thumbnailLimit) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      this.delete(oldest.value)
    }
    const url = URL.createObjectURL(blob)
    this.entries.set(key, { id, url, size: blob.size })
    this.size += blob.size
    return url
  }

  delete(id: string, expectedUrl?: string) {
    const entry = this.entries.get(id)
    if (!entry || (expectedUrl && expectedUrl !== entry.url)) return
    URL.revokeObjectURL(entry.url)
    this.entries.delete(id)
    this.size -= entry.size
  }

  retain(ids: ReadonlySet<string>) {
    for (const [key, entry] of this.entries) if (!ids.has(entry.id)) this.delete(key)
    for (const id of this.artifactTargets.keys()) if (!ids.has(id)) this.artifactTargets.delete(id)
  }
}

export const DiscussionThumbnailCacheContext = createContext<DiscussionThumbnailCache | null>(null)

/** ChatView owns the cache while the mobile sidebar mounts and unmounts. */
export function useDiscussionThumbnailCache(discussions: DiscussionInfo[]) {
  const [cache] = useState(() => new DiscussionThumbnailCache())
  useEffect(() => {
    const available = discussions.filter(d => d.type === "chat" && !d.confidential
      && d.status !== "archived" && d.status !== "archiving")
    cache.retain(new Set(available.map(d => d.id)))
  }, [cache, discussions])
  useEffect(() => () => cache.retain(new Set()), [cache])
  return cache
}

function allowedThumbnailTarget(target: string, route: string) {
  return (target.startsWith("/api/assets/") || target.startsWith(route + "/messages/"))
    && !target.includes("\\") && !target.includes("..")
}

/** Read authorized artifacts lazily, sharing cached images across discussion surfaces. */
export function useDiscussionThumbnailSource<T extends HTMLElement>(
  id: string,
  target?: string | null,
  artifactRevision?: string,
) {
  const cache = useContext(DiscussionThumbnailCacheContext)
  const ref = useRef<T>(null)
  const cachedTarget = artifactRevision ? cache?.getArtifactTarget(id, artifactRevision) : undefined
  const resolvedTarget = target ?? cachedTarget
  const key = id + "\n" + (resolvedTarget ?? artifactRevision ?? "")
  const [loaded, setLoaded] = useState<{ key: string; url: string } | null>(null)
  const source = cache?.get(key) ?? (loaded?.key === key ? loaded.url : null)
  useEffect(() => {
    const element = ref.current
    if (!element || (!resolvedTarget && (!artifactRevision || cachedTarget === null)) || cache?.get(key)) return
    let started = false
    let temporaryUrl: string | null = null
    const abort = new AbortController()
    const load = async () => {
      if (started) return
      started = true
      const route = "/api/apps/nova/discussions/" + encodeURIComponent(id)
      try {
        let imageTarget = resolvedTarget
        if (!imageTarget && artifactRevision) {
          const query = "?kinds=image&origins=assistant-image,assistant-text&limit=8"
          const page = await api.get<{ items: Artifact[] }>(route + "/artifacts" + query, abort.signal)
          if (abort.signal.aborted) return
          imageTarget = page.items.find(item =>
            item.kind === "image" && allowedThumbnailTarget(item.target, route))?.target ?? null
          cache?.setArtifactTarget(id, artifactRevision, imageTarget)
        }
        if (!imageTarget || !allowedThumbnailTarget(imageTarget, route)) return
        const response = await novaExecution.fetch(imageTarget, { credentials: "include", signal: abort.signal })
        if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) return
        const blob = await response.blob()
        if (abort.signal.aborted || blob.size > imageLimit) return
        const imageKey = id + "\n" + imageTarget
        const url = cache ? cache.store(imageKey, id, blob) : (temporaryUrl = URL.createObjectURL(blob))
        setLoaded({ key: cache ? imageKey : key, url })
      } catch { /* An unavailable artifact keeps its icon. */ }
    }
    const observer = typeof IntersectionObserver !== "undefined" ? new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) { observer?.disconnect(); void load() }
    }) : null
    if (observer) observer.observe(element)
    else void load()
    return () => { abort.abort(); observer?.disconnect(); if (temporaryUrl) URL.revokeObjectURL(temporaryUrl) }
  }, [artifactRevision, cache, cachedTarget, id, key, resolvedTarget])
  return {
    ref, source,
    onError: () => { if (source) cache?.delete(key, source); setLoaded(null) },
  }
}

export function DiscussionThumbnail({ id, icon, target, discussion }: {
  id: string
  icon: string
  target?: string | null
  discussion?: DiscussionInfo
}) {
  const artifactRevision = discussion?.sessionId && !discussion.confidential && discussion.messageCount > 0
    && discussion.status !== "archived" && discussion.status !== "archiving"
    ? discussion.sessionId + ":" + discussion.conversationRevision
    : undefined
  const { ref, source, onError } = useDiscussionThumbnailSource<HTMLSpanElement>(id, target, artifactRevision)
  return <span ref={ref} className="absolute inset-0 flex items-center justify-center overflow-hidden rounded-lg" aria-hidden="true">
    {source ? <img src={source} alt="" className="h-full w-full object-cover" onError={onError} />
      : <i className={"ph ph-" + groupingIcon(icon) + " text-base text-text-muted"} />}
  </span>
}
