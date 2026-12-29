import type { SessionStats } from "@redbamboo/chat"
import { readAccessLevel, readAccessLevels } from "../lib/session-access.ts"

/** What GET /ai-session/sessions/{id} returns that Nova reads. */
export interface RedComputeSession {
  provider?: string
  providerEntity?: string
  qualityTier?: string
  model?: string
  status?: string
  startedAt?: string
  costUsd?: number
  costEstimated?: boolean
  messageCount?: number
  outputTokens?: number
  cachedInputTokens?: number
  /** Passed on whole, members this client does not know included; null when unknown. */
  promptCache?: SessionStats["promptCache"]
  /** Null after a compaction or a model change, until the next request. */
  contextTokens?: number | null
  contextWindow?: number
  /** Successful compactions; null when the provider cannot observe them. */
  compactionCount?: number | null
  effort?: string
  jobId?: string
  accessLevel?: unknown
  maxAccessLevel?: unknown
  supportedAccessLevels?: unknown
  /** The node the session runs on (Phase 1); absent from an older RedCompute. */
  nodeId?: string | null
  /** The folder the session works in (an Agent's workspace for a Nova discussion). */
  projectPath?: string | null
}

export interface DiscussionRef {
  id: string
  title: string | null
  provider?: string | null
  qualityTier?: string | null
}

export function mapSessionStats(session: RedComputeSession, sessionId: string, discussion?: DiscussionRef | null): SessionStats {
  return {
    name: discussion?.title || undefined,
    sessionId,
    discussionId: discussion?.id,
    jobHash: session.jobId,
    model: session.model,
    status: session.status,
    startedAt: session.startedAt,
    costUsd: session.costUsd,
    costEstimated: session.costEstimated,
    messageCount: session.messageCount,
    outputTokens: session.outputTokens,
    cachedInputTokens: session.cachedInputTokens,
    promptCache: session.promptCache,
    contextTokens: session.contextTokens,
    contextWindow: session.contextWindow,
    compactionCount: session.compactionCount,
    effort: session.effort,
    provider: discussion?.provider ?? session.provider,
    providerEntity: discussion?.provider ?? session.providerEntity,
    qualityTier: discussion?.qualityTier ?? session.qualityTier,
    accessLevel: readAccessLevel(session.accessLevel),
    maxAccessLevel: readAccessLevel(session.maxAccessLevel),
    supportedAccessLevels: readAccessLevels(session.supportedAccessLevels),
  }
}
