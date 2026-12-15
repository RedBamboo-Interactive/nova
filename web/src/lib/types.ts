import type { SkillAttachment, SkillRequest } from "./discussion-skills"
import type { RecoverySession } from "./provider-authentication-recovery"

export interface DelegationSessionActivity {
  sessionId: string
  title: string | null
  repositoryId: string | null
  repository: string | null
  /** The branch the session was started on; null for a plain checkout session. */
  branch?: string | null
  /** The worktree folder the session runs in; null when it runs in the repository checkout. */
  worktreePath?: string | null
  status: "running" | "queued" | "starting" | "waiting_to_resume" | "blocked" | "failed" | "unavailable"
  available: boolean
  lastKnownStatus?: Exclude<DelegationSessionActivity["status"], "unavailable"> | null
  blockedReason?: string | null
  errorCode?: string | null
}

export interface DiscussionDelegationActivity {
  ongoingCount: number
  sessions: DelegationSessionActivity[]
  available: boolean
  unknownCount: number
  linkedSessionIds: string[]
}

export type DelegationActivitySnapshot = Record<string, DiscussionDelegationActivity>

/** A repository worktree (or checkout) a discussion works in; the discussion itself stays in its Agent workspace. */
export interface WorktreeAttachment {
  repositoryId: string
  repositoryName: string
  branch: string
  path: string
  attachedAt: string
}

export type OrchestrationState = "ongoing" | "settled"
/** complete or needs_you: its summary said so; heartbeat: its Heartbeat settled it, with a note. */
export type OrchestrationSettledReason = "complete" | "needs_you" | "no_decision" | "heartbeat"

export interface DiscussionInfo {
  id: string
  entityId: string
  title: string | null
  titleSource: "fallback" | "session" | "generated" | "manual" | "system" | "legacy-locked" | null
  sessionId: string | null
  /** "archiving" = archive intent committed server-side, session stop not yet
   * confirmed. Treated exactly like "archived" everywhere in the UI. */
  status: "idle" | "thinking" | "stopped" | "archiving" | "archived"
  /** "heartbeat" = the agent's standing background-participant discussion:
   * LIVE-rendered, no chat input, no unread/badge accounting. */
  type: "chat" | "live" | "heartbeat"
  createdAt: string
  lastActivity: string
  messageCount: number
  lastReadAt: string | null
  conversationRevision: number
  readConversationRevision: number
  agentId: string | null
  qualityTier?: string | null
  provider?: string | null
  confidential?: boolean
  /** Whether its context carries the recent LIVE timeline events: the effective value. */
  liveTimeline?: boolean
  /** "explicit" when someone chose it; "default" when it follows the type (on for LIVE and Heartbeat). */
  liveTimelineSource?: "explicit" | "default"
  /** "Run on": the node its next sessions run on (a /compute/nodes id); null or absent follows the session default. */
  nodeId?: string | null
  /** Orchestrated: whenever it goes idle, its Agent's Heartbeat decides whether to continue it. */
  orchestrated?: boolean
  /**
   * While Orchestrated: ongoing (kept moving) or settled (done, needs its person, or its Heartbeat gave no decision;
   * left alone until someone writes), why it settled, when the sweeper next acts on it, and hand-offs since the person
   * last wrote. What it means in words (the step sent, what it waits on, the action needed) is its summary, which the
   * Heartbeat's decision writes. An older server sends no state: ongoing.
   */
  orchestration?: {
    state?: OrchestrationState
    dueAt: string | null
    chain: number
    settledReason?: OrchestrationSettledReason | null
    settledBy?: string | null
    settledAt?: string | null
  } | null
  /**
   * Set when its last turn ended in an error (a provider error, a crash; never a person's Stop): a short reason and when
   * it ended. The server clears it once a later turn did not fail. Absent on an older server.
   */
  lastTurnError?: { reason: string; kind?: string | null; at: string } | null
  /** Worktrees this discussion works in, newest last. */
  worktrees?: WorktreeAttachment[]
  /** Skills attached to this discussion only, beside the Agent's defaults, newest last. */
  skills?: SkillAttachment[]
  /** The Agent's requests to attach a Skill: pending ones wait for the person's tap. */
  skillRequests?: SkillRequest[]
  /** MCP servers attached to this discussion only (kind mcp); RedLeaf's MCP gateway serves their tools. */
  mcpServers?: SkillAttachment[]
  /** The Agent's requests to attach an MCP server. */
  mcpServerRequests?: SkillRequest[]
  /** Internal first-turn identity. Raw RedCompute history includes this turn;
   * clients hide it while retaining the real session and its tool trace. */
  setupBootstrapMessageUid?: string | null
  /** Set when another app owns the discussion. Nova shows it read-only: the owner
   * admits into its session and owns its lifecycle. */
  ownedBy?: { app: string | null } | null
}

export interface AgentInfo {
  id: string
  slug: string
  name: string
  description: string | null
  avatarUrl: string
  workspaceId?: string | null
  provider?: string | null
  qualityTier?: string | null
}

export interface DiscussionMessage {
  id: string
  /** Universal message identity (shared with the session-transcript copy of
   * the same message). Preferred over id as the block id when present. */
  messageUid?: string | null
  role: "user" | "assistant"
  parts: MessagePartDto[]
  timestamp: string
  senderAgentId?: string
  source?: string
  /** Who wrote it, when the server stated that from a signed identity. */
  stampedSender?: { agentId: string; discussionId?: string | null; title?: string | null } | null
  /** A user message's stored context (Nova Context fields and `novaContextBlock`); null otherwise. */
  metadata?: Record<string, unknown> | null
}

export interface EventType {
  key: string
  name: string
  icon: string | null
  color: string | null
  description: string | null
}

export interface MessagePartDto {
  type: "text" | "tool_use" | "tool_result" | "audio" | "event_data" | "image"
  content: string
  toolName?: string
  toolInput?: string
  url?: string
  base64?: string
  mediaType?: string
  attachments?: import("@redbamboo/chat").UploadedAttachment[]
  payloadRef?: import("@redbamboo/chat").TranscriptPayloadRef
  phase?: import("@redbamboo/chat").MessagePhase
}

/**
 * One product overlay returned beside a canonical RedCompute transcript page.
 * `source` is required on V2 so the browser can apply Nova presentation rules
 * without guessing from message content.
 */
export interface DiscussionHistoryOverlay extends DiscussionMessage {
  source: string
  /** True while the event waits for the session's next turn (delivery with-next). */
  held?: boolean | null
}

export interface DiscussionHistorySession extends RecoverySession {
  status: string
  stopReason?: string | null
  title?: string | null
  supportsSteering?: boolean
  supportsRollback?: boolean
  backgroundTasks?: import("@redbamboo/chat").BackgroundTaskInfo[]
}

/** The canonical transcript page metadata; Nova's outer cursors cover transcript + overlays. */
export type DiscussionHistoryPageMetadata = import("@redbamboo/chat").TranscriptPageMetadata & { projection?: string }

/** Additive V2 history contract. The outer cursors cover transcript + overlays. */
export interface DiscussionHistoryPageResponse {
  discussion: DiscussionInfo
  session: DiscussionHistorySession | null
  messages: import("@redbamboo/chat").PersistedMessage[]
  overlays: DiscussionHistoryOverlay[]
  /** Additive: each user message's stored context on this page, by uid. Absent on older servers. */
  messageContexts?: import("./message-context").DiscussionMessageContext[]
  page: DiscussionHistoryPageMetadata
}

export interface ClaudeStreamEvent {
  isPartial?: boolean
  /**
   * Open-ended on purpose: the backend keeps adding event kinds (most recently
   * the "question" / "question_resolved" control pair) and a narrower union
   * here would only push the drop one layer down, into the mapping in
   * use-discussions.
   */
  type: string
  content?: string | null
  toolName?: string | null
  toolInput?: unknown
  toolResult?: string | null
  payloadRef?: import("@redbamboo/chat").TranscriptPayloadRef | null
  toolInputRef?: import("@redbamboo/chat").ToolFieldRef | null
  toolResultRef?: import("@redbamboo/chat").ToolFieldRef | null
  toolActivity?: import("@redbamboo/chat").ToolActivity | null
  messageId?: string | null
  toolUseId?: string | null
  messageUid?: string | null
  phase?: import("@redbamboo/chat").MessagePhase | null
  /**
   * Correlation id for a tool call the session is parked on, carried by
   * "question" and echoed by "question_resolved". Live-only — it is not
   * persisted, so a reloaded conversation never has one.
   */
  requestId?: string | null
  /**
   * On "question": "permission" when a tool call waits for a person's
   * approval (see `permission`); absent or "question" for AskUserQuestion.
   */
  kind?: string | null
  /** On a "question" of kind permission: {toolName, toolUseId, summary, input, cwd, options}. */
  permission?: unknown
  /** On "question_resolved" for an approval, when the server names the decision here. */
  decision?: string | null
  /** Launching tool call of background work (a subagent); never a sign the turn is busy. */
  parentToolUseId?: string | null
  turnOrigin?: import("@redbamboo/chat").TurnOrigin | null
  epoch?: string | null
  sequence?: number | null
}

export interface WsEvent {
  type: string
  data: unknown
}
