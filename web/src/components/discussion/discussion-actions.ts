// Descriptor builder only (no runtime imports), so node tests load it directly.
import type { ContextMenuEntry } from "@redbamboo/ui"
import {
  CONVERSATION_SHORTCUTS,
  conversationActionEntries,
  conversationShortcut,
  type ConversationActionHandlers,
} from "@redbamboo/chat/conversation-actions"
import { FLOATING_NOVA_SHORTCUT } from "../../lib/floating-navigation.ts"
import type { DiscussionInfo } from "../../lib/types.ts"

/**
 * Keyboard shortcuts for the open discussion: the shared conversation map plus Nova's own Voice,
 * Float and Reset timeline, registered as commands by the chat view.
 */
export const DISCUSSION_SHORTCUTS = {
  voice: "Alt+V",
  ...CONVERSATION_SHORTCUTS,
  float: FLOATING_NOVA_SHORTCUT,
  reset: "Alt+Shift+L",
} as const

export interface DiscussionActionHandlers extends Omit<ConversationActionHandlers, "leading" | "afterShare" | "trailing" | "onInfo"> {
  /** Opens Session Info. Absent in an anchored pane, whose Session Info stays with the centre. */
  onInfo?: () => void
  onVoice?: () => void
  voiceDisabled?: boolean
  /** Opens the Skill picker: a Skill for this discussion only. */
  onAttachSkill?: () => void
  /** Opens the MCP server picker: its tools for this discussion only. */
  onAttachMcpServer?: () => void
  onFloat?: () => void
  onReset?: () => void
  /**
   * Pins the discussion in a pane beside the centre. The caller translates the label, and gives the
   * reason it is unavailable (already anchored, every slot taken) to disable it.
   */
  anchor?: { label: string; disabledReason: string | null; run: () => void }
  /** An anchored pane's own discussion: moves it back to the centre. The caller translates the label. */
  openInCentre?: { label: string; run: () => void }
  /** An anchored pane's own discussion: frees its pane without closing it. The caller translates the label. */
  unanchor?: { label: string; run: () => void }
}

const noInfo = () => {}

/** One layout for the discussion header, sidebar actions, and context menu. */
export function discussionActionEntries({ onVoice, voiceDisabled = false, onAttachSkill, onAttachMcpServer, onFloat, onReset, anchor, openInCentre, unanchor, onInfo, ...handlers }: DiscussionActionHandlers): ContextMenuEntry[] {
  const shortcut = (keys: string) => conversationShortcut(keys, handlers.showShortcuts)
  const session: ContextMenuEntry[] = []
  if (onVoice) {
    session.push({
      id: "voice", label: "Voice", icon: "ph-bold ph-waveform", disabled: voiceDisabled,
      shortcut: shortcut(DISCUSSION_SHORTCUTS.voice), run: () => onVoice(), attributes: { "aria-haspopup": "dialog" },
    })
  }
  if (onAttachSkill) {
    session.push({
      id: "attach-skill", label: "Attach Skill…", icon: "ph-bold ph-puzzle-piece",
      run: () => onAttachSkill(), attributes: { "aria-haspopup": "dialog" },
    })
  }
  if (onAttachMcpServer) {
    session.push({
      id: "attach-mcp-server", label: "Attach MCP server…", icon: "ph-bold ph-plugs-connected",
      run: () => onAttachMcpServer(), attributes: { "aria-haspopup": "dialog" },
    })
  }
  const windowActions: ContextMenuEntry[] = []
  if (anchor) {
    windowActions.push({
      id: "anchor",
      label: anchor.label,
      icon: "ph-bold ph-push-pin",
      disabled: anchor.disabledReason !== null,
      run: () => anchor.run(),
      // A menu item has no description: the reason is its tooltip and its accessible description.
      attributes: anchor.disabledReason !== null ? { title: anchor.disabledReason, "aria-description": anchor.disabledReason } : undefined,
    })
  }
  if (openInCentre) {
    windowActions.push({ id: "open-in-centre", label: openInCentre.label, icon: "ph-bold ph-arrow-square-left", run: () => openInCentre.run() })
  }
  if (unanchor) {
    windowActions.push({ id: "unanchor", label: unanchor.label, icon: "ph-bold ph-push-pin-slash", run: () => unanchor.run() })
  }
  if (onFloat) {
    windowActions.push({
      id: "float",
      label: "Float",
      icon: "ph-bold ph-picture-in-picture",
      shortcut: shortcut(DISCUSSION_SHORTCUTS.float),
      // Runs inside the click: opening Document Picture-in-Picture needs the user activation.
      run: () => onFloat(),
      className: "nova-chat-menu-float",
      attributes: { "data-slot": "floating-surface-trigger", "data-ui-surface": "nova:floating-chat", "data-ui-action": "open" },
    })
  }
  // The shared builder always lists Info; without an opener it is left out below.
  const common = new Map(conversationActionEntries({ ...handlers, onInfo: onInfo ?? noInfo }).map((entry) => [entry.id, entry]))
  const entriesFor = (...ids: string[]) => ids.flatMap((id) => {
    const entry = common.get(id)
    return entry ? [entry] : []
  })

  const footer = entriesFor("stop", "close")
  if (onReset) {
    footer.unshift({ id: "reset", label: "Reset timeline", icon: "ph-bold ph-arrows-clockwise", shortcut: shortcut(DISCUSSION_SHORTCUTS.reset), run: () => onReset() })
  }

  const discussion = entriesFor(...(onInfo ? ["info"] : []), "artifacts", "share", "rename", "update-title")
  const entries: ContextMenuEntry[] = []
  // A separator only between sections that have items.
  const section = (separator: string, ...items: ContextMenuEntry[]) => {
    if (entries.length) entries.push({ id: separator, separator: true })
    entries.push(...items)
  }
  if (discussion.length) section("discussion-separator", { id: "discussion-actions", label: "Discussion", group: true, children: discussion })
  if (session.length) section("session-separator", { id: "session-actions", label: "Session", group: true, children: session })
  if (windowActions.length) section("window-separator", ...windowActions)
  if (footer.length) section("footer-separator", ...footer)
  return entries
}

/** The discussion fields the header menu reads to decide which actions apply. */
export type MenuDiscussion = Pick<DiscussionInfo, "type" | "status" | "sessionId" | "confidential" | "ownedBy">

export interface DiscussionCapabilities {
  closed: boolean
  /** Another app owns it: Nova shows it read-only. */
  owned: boolean
  /** Rename, Update title, Stop and Close: an open chat discussion Nova owns. */
  canManage: boolean
  canShare: boolean
  /** A Skill or MCP server for this discussion only: any open discussion a person talks in, LIVE included. */
  canAttach: boolean
  /** Voice is offered (not for an owned discussion). */
  offersVoice: boolean
  /** Voice can start now: one call at a time, never for a closed or stopped discussion. */
  voiceAvailable: boolean
  canStop: boolean
  isLive: boolean
}

/**
 * What the header menu, the shortcuts and the row actions may do with a discussion. One rule set for the
 * centre and every anchored pane. `voice.ready`: the voice surface is up; `voice.busy`: a call is open.
 */
export function discussionCapabilities(discussion: MenuDiscussion, voice: { ready: boolean; busy: boolean }): DiscussionCapabilities {
  const closed = discussion.status === "archived" || discussion.status === "archiving"
  const owned = !!discussion.ownedBy
  const canManage = discussion.type === "chat" && !closed && !owned
  return {
    closed,
    owned,
    canManage,
    canShare: !closed && !owned && !discussion.confidential,
    canAttach: discussion.type !== "heartbeat" && !closed && !owned,
    offersVoice: !owned,
    voiceAvailable: voice.ready && !closed && !owned && discussion.status !== "stopped" && !voice.busy,
    canStop: canManage && !!discussion.sessionId && discussion.status !== "stopped",
    isLive: discussion.type === "live",
  }
}

/** What a header menu runs; every callback acts on the menu's own discussion. */
export interface DiscussionMenuCallbacks {
  info: () => void
  artifacts: () => void
  voice: () => void
  attach: (kind: "skill" | "mcp") => void
  rename: () => void
  updateTitle: () => void
  updateTitlePending: boolean
  share: () => void
  /** Present while the floating chat can open. */
  float?: () => void
  /** Reset timeline, for a LIVE discussion. */
  reset: () => void
  stop: () => void
  close: () => void
  /** An anchored pane's own items; the caller translates the labels. */
  openInCentre?: { label: string; run: () => void }
  unanchor?: { label: string; run: () => void }
  showShortcuts?: boolean
}

/**
 * The header menu's handlers for one discussion: the same call for the centre and for every anchored pane,
 * so the two menus cannot drift. A pane adds Open in main chat and Unpin. Before its discussion has loaded a
 * pane offers only its window actions.
 */
export function discussionMenuHandlers(
  discussion: MenuDiscussion | null | undefined,
  capabilities: DiscussionCapabilities | null,
  callbacks: DiscussionMenuCallbacks,
): DiscussionActionHandlers {
  const windowItems = { openInCentre: callbacks.openInCentre, unanchor: callbacks.unanchor, onFloat: callbacks.float, showShortcuts: callbacks.showShortcuts }
  if (!discussion || !capabilities) return windowItems
  const can = capabilities
  return {
    ...windowItems,
    onVoice: can.offersVoice ? callbacks.voice : undefined,
    voiceDisabled: !can.voiceAvailable,
    onAttachSkill: can.canAttach ? () => callbacks.attach("skill") : undefined,
    onAttachMcpServer: can.canAttach ? () => callbacks.attach("mcp") : undefined,
    onInfo: callbacks.info,
    onArtifacts: callbacks.artifacts,
    onRename: can.canManage ? callbacks.rename : undefined,
    onUpdateTitle: can.canManage ? callbacks.updateTitle : undefined,
    updateTitlePending: callbacks.updateTitlePending,
    onShare: can.canShare ? callbacks.share : undefined,
    onReset: can.isLive ? callbacks.reset : undefined,
    onStop: can.canStop ? callbacks.stop : undefined,
    onClose: can.canManage ? callbacks.close : undefined,
  }
}
