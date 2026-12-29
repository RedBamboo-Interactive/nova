import { projectCompactRecord } from "./discussion-tool-activity.ts"
import type { DiscussionHistoryPageResponse } from "./types"

export const COMPACT_HISTORY = "compact-v1"
type HistoryProfile = typeof COMPACT_HISTORY | "standard"
/** `around` takes a message's uid instead of a cursor. */
type Direction = "newest" | "before" | "after" | "around"
type Get = (path: string) => Promise<unknown>

const novaDiscussion = "/api/apps/nova/discussions/{id}"
const computeSession = "/ai-session/sessions/{id}"

async function supportsRoutes(get: Get, catalog: string, page: string, base: string) {
  const document = await get(catalog).catch((error: unknown) => {
    if (error && typeof error === "object" && "status" in error && (error.status === 404 || error.status === 405))
      return { paths: {} }
    throw error
  })
  const paths = (document as { paths?: Record<string, { get?: unknown }> } | null)?.paths
  if (!paths || typeof paths !== "object" || Array.isArray(paths)) throw new Error("History route discovery returned an invalid catalog.")

  return [base + page, base + "/messages/{recordId}/arguments", base + "/messages/{recordId}/result"].every(path => {
    const operation = paths[path]?.get
    return !!operation && typeof operation === "object" && !Array.isArray(operation)
  })
}

export class CompactHistoryUnavailable extends Error {
  readonly code = "history_compact_unavailable"

  constructor() {
    super("Compact discussion history is unavailable. Try again after the services have updated.")
  }
}

/** A shell chooses a profile after discovery and keeps it for all subsequent pages and resets. */
export function createDiscussionHistoryReader(get: Get, isPage: (value: unknown) => value is DiscussionHistoryPageResponse) {
  let selection: Promise<HistoryProfile> | undefined
  const discover = async (): Promise<HistoryProfile> =>
    await supportsRoutes(get, "/openapi.json", "/history-page/compact", novaDiscussion)
    && await supportsRoutes(get, "/compute/openapi.json", "/transcript-page/compact", computeSession)
      ? COMPACT_HISTORY : "standard"

  return {
    profile: () => selection ??= discover().catch(error => { selection = undefined; throw error }),
    async read(profile: HistoryProfile, id: string, limit: number, direction: Direction, cursor?: string) {
      const compact = profile === COMPACT_HISTORY
      const suffix = compact ? "/compact" : ""
      const query = `limit=${limit}` + (cursor && direction !== "newest" ? `&${direction}=${encodeURIComponent(cursor)}` : "")
      const value = await get(`/api/apps/nova/discussions/${encodeURIComponent(id)}/history-page${suffix}?${query}`).catch((error: unknown) => {
        if (compact && error && typeof error === "object" && "status" in error
          && (error.status === 405 || (error.status === 404 && (!("code" in error) || !error.code || error.code === "Not Found"))))
          throw new CompactHistoryUnavailable()
        throw error
      })
      if (!compact) return value
      if (!isPage(value)) throw new Error("Nova returned an invalid compact history page.")
      if (value.page.projection !== COMPACT_HISTORY) throw new CompactHistoryUnavailable()
      if (value.page.direction !== direction) throw new Error("Nova returned the wrong history page direction.")
      const questionCalls = new Set(value.messages.flatMap(record => {
        const association = record.toolUseId ?? record.messageId
        return record.toolName === "AskUserQuestion" && association ? [association] : []
      }))
      return { ...value, messages: value.messages.map(record => projectCompactRecord(record, questionCalls)) }
    },
  }
}
