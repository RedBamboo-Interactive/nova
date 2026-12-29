import { translateUi, useUiText } from "../../localization"
import { memo, useCallback, useId, useMemo, useRef, useState } from "react"
import type { ComponentProps, PointerEvent as ReactPointerEvent } from "react"
import { ItemList, ItemListRow, RowActionsMenu, ScrollArea, useContextTarget, type ContextMenuEntry } from "@redbamboo/ui"
import { MorphSpinner, OfflineSessionNodeIcon, type OfflineSessionNode } from "@redbamboo/chat"
import type { BackgroundTaskInfo } from "@redbamboo/chat"
import type { DelegationActivitySnapshot, DiscussionInfo, AgentInfo } from "../../lib/types"
import type { DiscussionIconMode } from "../../lib/settings-store"
import type { DiscussionListLoadState } from "../../lib/discussion-list-store"
import { resolveArchiveSearchEscape, type ArchiveDiscussionItem } from "../../lib/archive-discussion-store"

import { resolveLiveSidebarSelection } from "../../lib/live-heartbeat"
import { isDiscussionUnread } from "../../lib/discussion-unread"
import { discussionActionEntries, type DiscussionActionHandlers } from "./discussion-actions"
import { DiscussionBehaviourMarks } from "./discussion-behaviour"
import { LiveQuotaBorder } from "./live-quota-ring"
import { DiscussionThumbnail } from "./discussion-thumbnail"
import { discussionLabel, discussionSections, groupingIcon, sidebarDiscussionTitle, type DiscussionGroupingSort, type DiscussionGroupingView } from "../../lib/discussion-grouping"
import { formatOwningApp } from "../../lib/discussion-owner"
import { createDiscussionTitleResolver, discussionTitleLookup } from "../../lib/discussion-display-title"
import { useDiscussionDisplayDay } from "./discussion-display-day"
import type { DiscussionSummaryView } from "../../lib/discussion-summaries"
import { STATE_COLOURS, discussionStateResolver, strongestState, type AwaitingAnswer, type DiscussionState } from "../../lib/discussion-state"
import { ANCHOR_ICON } from "../../lib/anchor-slots"

/** Row actions that act through the open discussion's header, so they open it first. */
export type DiscussionRowAction = "voice" | "info" | "artifacts" | "rename" | "share"

/**
 * The row's one state signal at the avatar's corner, colour only (discussionState decides it); its words live in the
 * accessible name and tooltip. Moving states (gold, magenta) keep the animated morph marker. Still states are a plain
 * square with no frame or glow, or Done's bare check: the morph marker jumps to a random shape on every colour change and would freeze there.
 */
function DiscussionStateSquare({ state }: { state: DiscussionState }) {
  return (
    <span data-slot="discussion-state" data-state-colour={state.colour} data-state-moving={state.moving || undefined}
      role="img" aria-label={state.label} title={state.label} className="inline-flex shrink-0">
      {state.moving
        ? <MorphSpinner color={STATE_COLOURS[state.colour]} />
        : state.mark === "check"
          ? <i aria-hidden="true" data-slot="discussion-state-check" className="ph-bold ph-check" style={{ fontSize: 10, lineHeight: 1, color: STATE_COLOURS[state.colour] }} />
          : <span aria-hidden="true" data-slot="discussion-state-square" className="size-2.5 rounded-[2px]" style={{ backgroundColor: STATE_COLOURS[state.colour] }} />}
    </span>
  )
}

function DiscussionUnreadDot() {
  const { t: uiText } = useUiText()
  return <span aria-label={uiText("unread")} className="w-2 h-2 rounded-full bg-accent-teal shrink-0" />
}

function DiscussionRowTitle({ title, anchored }: { title: string; anchored: boolean }) {
  if (!anchored) return title
  const label = translateUi("alreadyAnchored")
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <i role="img" aria-label={label} title={label} className={`${ANCHOR_ICON} shrink-0 text-text-muted`} />
      <span className="truncate">{title}</span>
    </span>
  )
}

function DiscussionRowVisual({ state, icon, mode, agent, preview, dimmed }: {
  state: DiscussionState
  icon: string
  mode: DiscussionIconMode
  agent?: AgentInfo
  preview?: { discussion: DiscussionInfo; target?: string | null }
  dimmed?: boolean
}) {
  const [failedAvatar, setFailedAvatar] = useState<string>()
  const avatar = mode === "agent-avatar" && agent?.avatarUrl && agent.avatarUrl !== failedAvatar ? agent : undefined
  const showThumbnail = mode === "thumbnail" && preview
  if (mode === "no-icon") return <DiscussionStateSquare state={state} />
  return (
    <div className="relative flex h-full w-full items-center justify-center">
      {avatar ? (
        <img src={avatar.avatarUrl} alt={avatar.name} loading="lazy"
          className={`absolute inset-0 h-full w-full rounded-lg object-cover ${dimmed ? "opacity-70" : ""}`}
          onError={() => setFailedAvatar(avatar.avatarUrl)} />
      ) : showThumbnail ? (
        <DiscussionThumbnail id={preview.discussion.id} icon={icon} target={preview.target} discussion={preview.discussion} />
      ) : (
        <i aria-hidden="true" className={`ph ph-${icon} text-base text-text-muted`} />
      )}
      <div data-slot="discussion-state-corner" className="absolute -bottom-1 right-0 origin-bottom-right scale-75">
        <DiscussionStateSquare state={state} />
      </div>
    </div>
  )
}

/** With no icon, the slot narrows to the state square, which then stands on the row itself instead of an icon tile. */
function rowIconSlotClass(mode: DiscussionIconMode) {
  return mode === "no-icon"
    ? "[&_[data-slot=item-list-icon]]:size-4 [&_[data-slot=item-list-icon]]:bg-transparent"
    : "[&_[data-slot=item-list-icon]]:relative [&_[data-slot=item-list-icon]]:overflow-visible"
}

/** A collapsed group: the strongest state among its open discussions, and the unread dot when any is unread. */
function CollapsedGroupStatus({ discussions, stateOf }: {
  discussions: readonly DiscussionInfo[]
  stateOf: (discussion: DiscussionInfo) => DiscussionState
}) {
  const open = discussions.filter(discussion => discussion.status !== "archived" && discussion.status !== "archiving")
  const state = strongestState(open.map(stateOf))
  const unread = open.some(isDiscussionUnread)
  if (!state && !unread) return null
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {state && <span className="inline-flex shrink-0 scale-75"><DiscussionStateSquare state={state} /></span>}
      {unread && <DiscussionUnreadDot />}
    </span>
  )
}

/** A sidebar row whose right-click and long-press menu is its ⋮ menu's entries. */
function DiscussionRowTarget({ entries, ...props }: { entries: ContextMenuEntry[] } & ComponentProps<"div">) {
  const ref = useRef<HTMLDivElement>(null)
  useContextTarget(ref, () => entries)
  return <div ref={ref} {...props} />
}

interface Props {
  offlineSessionNodes?: ReadonlyMap<string, OfflineSessionNode>
  discussions: DiscussionInfo[]
  loadState: DiscussionListLoadState
  onRetryLoad: () => void
  delegationActivity: DelegationActivitySnapshot
  /** Live background tasks (subagents, shells) per discussion id. */
  backgroundTasks: Record<string, BackgroundTaskInfo[]>
  awaitingAnswer?: Record<string, AwaitingAnswer>
  summaryViews?: Record<string, DiscussionSummaryView>
  activeDiscussionId: string | null
  anchoredDiscussionIds?: ReadonlySet<string>
  onSelect: (id: string) => void
  onArchive: (id: string) => void
  onRotate: (id: string) => void
  onDismiss: (id: string) => void
  onRowAction: (id: string, action: DiscussionRowAction) => void
  onUpdateTitle: (id: string) => void
  /** Stops a running chat's session process; the next send resumes it. */
  onStop?: (id: string) => void
  /** The row menu's Anchor item for a discussion; absent where panes can't be anchored (narrow screens). */
  anchorFor?: (discussion: DiscussionInfo) => DiscussionActionHandlers["anchor"]
  /** A press on a row that may become a drag into the dock; a plain click still selects the row. */
  onRowPointerDown?: (event: ReactPointerEvent<HTMLDivElement>, discussion: DiscussionInfo) => void
  getAgent?: (id: string | null) => AgentInfo | undefined
  /** Agents with an open Heartbeat, from the unfiltered list: the sidebar's own list never holds Heartbeat discussions. */
  heartbeatAgents?: ReadonlySet<string | null>
  iconMode?: DiscussionIconMode
  grouping?: DiscussionGroupingView | null
  groupingEnabled?: boolean
  refineTitles: boolean
  groupingLoading?: boolean
  groupingUnavailable?: boolean
  groupingRetryPending?: boolean
  onRetryGrouping?: () => void
  collapsedGroups: readonly (string | null)[]
  onToggleGroup: (group: string | null) => void
  groupSort: DiscussionGroupingSort
  onReorderGroups: (source: string, target: string, visibleNames: readonly string[]) => void
  archiveMode?: boolean
  archiveQuery?: string
  archiveHasMore?: boolean
  onArchiveQueryChange?: (query: string) => void
  onExitArchiveMode?: () => void
  onLoadMoreArchived?: () => void
}

const NO_HEARTBEATS: ReadonlySet<string | null> = new Set()

export const DiscussionSidebar = memo(function DiscussionSidebar({ discussions, offlineSessionNodes, loadState, onRetryLoad, delegationActivity, backgroundTasks, awaitingAnswer = {}, summaryViews, activeDiscussionId, anchoredDiscussionIds, onSelect, onArchive, onRotate, onDismiss, onRowAction, onUpdateTitle, onStop, anchorFor, onRowPointerDown, getAgent, heartbeatAgents = NO_HEARTBEATS, iconMode = "agent-avatar", grouping = null, groupingEnabled = false, refineTitles, groupingLoading = false, groupingUnavailable = false, groupingRetryPending = false, onRetryGrouping, collapsedGroups, onToggleGroup, groupSort, onReorderGroups, archiveMode = false, archiveQuery = "", archiveHasMore = false, onArchiveQueryChange, onExitArchiveMode, onLoadMoreArchived }: Props) {
  const { t: uiText, language, locale } = useUiText()
  const sidebarSelectionId = resolveLiveSidebarSelection(discussions, activeDiscussionId)
  const { live, chat } = useMemo(() => {
    const live: DiscussionInfo[] = []
    const chat: DiscussionInfo[] = []
    for (const d of discussions) {
      if (d.type === "live") live.push(d)
      else if (d.type === "chat") chat.push(d)
    }
    return { live, chat }
  }, [discussions])
  const now = useDiscussionDisplayDay()
  const dailyLabel = uiText("dailyDiscussion")
  const titleOf = useMemo(() => createDiscussionTitleResolver(discussions, { now, locale: language, dailyLabel }),
    [discussions, now, language, dailyLabel])
  // Every row, chat or LIVE, and every collapsed group reads its state here and nowhere else.
  const stateOf = useMemo(() => discussionStateResolver({ delegationActivity, backgroundTasks, awaitingAnswer, summaryViews, heartbeatAgents,
    titleOf: discussionTitleLookup(discussions, { now, locale: language, dailyLabel }), offlineSessionNodes }),
  [delegationActivity, backgroundTasks, awaitingAnswer, summaryViews, heartbeatAgents, discussions, offlineSessionNodes, now, language, dailyLabel])
  const sections = useMemo(() => groupingEnabled
    ? discussionSections(chat, grouping, groupSort)
    : discussionSections(chat, null, { ...groupSort, groupFor: undefined }),
  [chat, grouping, groupingEnabled, groupSort])
  const groupNames = useMemo(() => sections.flatMap(section => section.key === null ? [] : [section.key]), [sections])
  const draggedGroup = useRef<string | null>(null)
  const [dropTarget, setDropTarget] = useState<string | null>(null)

  const clearGroupDrag = () => {
    draggedGroup.current = null
    setDropTarget(null)
  }
  const hasNamedSections = sections.some(section => section.name !== null)
  const groupListId = useId()
  const liveDividerAfter = chat.length > 0 ? live.at(-1)?.id : undefined

  const renderLiveItem = useCallback((discussion: DiscussionInfo) => {
    const title = titleOf(discussion) ?? dailyLabel
    const anchored = anchoredDiscussionIds?.has(discussion.id) ?? false
    const unread = isDiscussionUnread(discussion)
    const state = stateOf(discussion)
    const agent = getAgent?.(discussion.agentId)
    const entries = discussionActionEntries({
      showShortcuts: discussion.id === activeDiscussionId,
      onVoice: () => onRowAction(discussion.id, "voice"),
      voiceDisabled: discussion.status === "stopped",
      onInfo: () => onRowAction(discussion.id, "info"),
      onArtifacts: () => onRowAction(discussion.id, "artifacts"),
      onShare: !discussion.confidential ? () => onRowAction(discussion.id, "share") : undefined,
      onReset: () => onRotate(discussion.id),
      anchor: anchorFor?.(discussion),
    })
    return (
      <DiscussionRowTarget
        entries={entries}
        onPointerDown={onRowPointerDown && (event => onRowPointerDown(event, discussion))}
        data-discussion-id={discussion.id}
        data-discussion-type={discussion.type}
        data-discussion-status={discussion.status}
        data-discussion-unread={unread || undefined}
        data-discussion-selected={discussion.id === sidebarSelectionId || undefined}
      >
      <ItemListRow
        selected={discussion.id === sidebarSelectionId || anchored}
        onClick={() => onSelect(discussion.id)}
        icon={
          <LiveQuotaBorder discussion={discussion} discussionTitle={title}>
            {/* Live always shows its Agent: the discussion icon setting covers ordinary discussions only. */}
            <DiscussionRowVisual state={state} mode="agent-avatar" icon="broadcast" agent={agent} />
          </LiveQuotaBorder>
        }
        className={[
          "[&_[data-slot=item-list-icon]]:relative [&_[data-slot=item-list-icon]]:overflow-visible",
          discussion.id === liveDividerAfter ? "border-b-0" : "",
          unread ? "[&_[data-slot=item-list-title]]:font-semibold" : "",
        ].filter(Boolean).join(" ")}
        title={<span className="text-status-live"><DiscussionRowTitle title={title} anchored={anchored} /></span>}
        subtitle={locale.relativeFrom(new Date(discussion.lastActivity))}
        trailing={
          <div className="flex items-center gap-1.5">
            {unread && (
              <DiscussionUnreadDot />
            )}
            <OfflineSessionNodeIcon node={discussion.sessionId ? offlineSessionNodes?.get(discussion.sessionId) : undefined} />
            <RowActionsMenu label={translateUi("actionsFor", { v0: title })} entries={entries} />
          </div>
        }
      />
      </DiscussionRowTarget>
    )
  }, [sidebarSelectionId, activeDiscussionId, anchoredDiscussionIds, liveDividerAfter, onSelect, onRotate, onRowAction, anchorFor, onRowPointerDown, getAgent, stateOf, titleOf, dailyLabel, locale, offlineSessionNodes])

  const renderChatItem = useCallback((discussion: DiscussionInfo) => {
    const label = discussionLabel(discussion, grouping)
    // Only an archived row is dimmed: a stopped one says so with its grey square, the row's only state signal.
    const archived = discussion.status === "archived"
    const anchored = !archived && (anchoredDiscussionIds?.has(discussion.id) ?? false)
    const stoppable = discussion.status !== "archived" && discussion.status !== "stopped"
    const unread = !archived && isDiscussionUnread(discussion)
    const state = stateOf(discussion)
    const agent = getAgent?.(discussion.agentId)
    const entries: ContextMenuEntry[] = discussion.status === "archived"
      ? [{ id: "remove", label: translateUi("removeFromList"), icon: "ph-bold ph-x", run: () => onDismiss(discussion.id) }]
      : discussion.ownedBy
        ? discussionActionEntries({
            showShortcuts: discussion.id === activeDiscussionId,
            onInfo: () => onRowAction(discussion.id, "info"),
            onArtifacts: () => onRowAction(discussion.id, "artifacts"),
            anchor: anchorFor?.(discussion),
          })
        : discussionActionEntries({
            showShortcuts: discussion.id === activeDiscussionId,
            onVoice: () => onRowAction(discussion.id, "voice"),
            voiceDisabled: discussion.status === "stopped",
            onInfo: () => onRowAction(discussion.id, "info"),
            onArtifacts: () => onRowAction(discussion.id, "artifacts"),
            onRename: () => onRowAction(discussion.id, "rename"),
            onUpdateTitle: () => onUpdateTitle(discussion.id),
            onShare: !discussion.confidential ? () => onRowAction(discussion.id, "share") : undefined,
            onStop: onStop && stoppable && discussion.sessionId ? () => onStop(discussion.id) : undefined,
            onClose: () => onArchive(discussion.id),
            anchor: anchorFor?.(discussion),
          })
    return (
      <DiscussionRowTarget
        entries={entries}
        onPointerDown={onRowPointerDown && !archived ? (event => onRowPointerDown(event, discussion)) : undefined}
        title={sidebarDiscussionTitle(discussion)}
        data-discussion-id={discussion.id}
        data-discussion-type={discussion.type}
        data-discussion-status={discussion.status}
        data-discussion-unread={unread || undefined}
        data-discussion-selected={discussion.id === activeDiscussionId || undefined}
      >
      <ItemListRow
        selected={discussion.id === activeDiscussionId || anchored}
        onClick={() => onSelect(discussion.id)}
        icon={
          <DiscussionRowVisual state={state} mode={iconMode} icon={groupingIcon(label?.icon)} agent={agent}
            preview={{ discussion, target: label?.thumbnailTarget }} />
        }
        className={[
          rowIconSlotClass(iconMode),
          archived ? "[&_[data-slot=item-list-title]]:opacity-50"
          : state.kind === "done" ? "[&_[data-slot=item-list-title]]:text-text-muted"
          : unread ? "[&_[data-slot=item-list-title]]:text-contrast [&_[data-slot=item-list-title]]:font-semibold"
          : "",
        ].filter(Boolean).join(" ")}
        title={<DiscussionRowTitle title={sidebarDiscussionTitle(discussion, refineTitles ? label?.label : undefined)} anchored={anchored} />}
        badge={<DiscussionBehaviourMarks discussion={discussion} />}
        subtitle={<span className="flex min-w-0 items-baseline gap-1.5"><span className="shrink-0">{locale.relativeFrom(new Date(discussion.lastActivity))}</span>{label && iconMode !== "agent-avatar" && agent && <span>· {agent.name}</span>}{discussion.ownedBy && <span>· {formatOwningApp(discussion.ownedBy.app)}</span>}</span>}
        trailing={
          discussion.status !== "archived" ? (
            <div className="flex items-center gap-1.5">
              {unread && (
                <DiscussionUnreadDot />
              )}
              <OfflineSessionNodeIcon node={discussion.sessionId ? offlineSessionNodes?.get(discussion.sessionId) : undefined} />
              <RowActionsMenu label={translateUi("conversationActions")} entries={entries} />
            </div>
          ) : (
            <RowActionsMenu label={translateUi("conversationActions")} entries={entries} />
          )
        }
      />
      </DiscussionRowTarget>
    )
  }, [activeDiscussionId, anchoredDiscussionIds, onSelect, onArchive, onDismiss, onRowAction, onUpdateTitle, onStop, anchorFor, onRowPointerDown, getAgent, iconMode, stateOf, grouping, refineTitles, locale, offlineSessionNodes])

  const renderArchivedItem = useCallback((discussion: DiscussionInfo) => {
    const item = discussion as ArchiveDiscussionItem
    const agent = getAgent?.(discussion.agentId)
    // The archive list is the one place Closed is seen: the same grey square the open list uses, from the same state.
    const state = stateOf(discussion)
    return (
      <div
        data-discussion-id={discussion.id}
        data-discussion-type={discussion.type}
        data-discussion-status={discussion.status}
        data-discussion-selected={discussion.id === activeDiscussionId || undefined}
      >
        <ItemListRow
          selected={discussion.id === activeDiscussionId}
          onClick={() => onSelect(discussion.id)}
          className={iconMode === "no-icon" ? rowIconSlotClass(iconMode) : undefined}
          icon={<DiscussionRowVisual state={state} mode={discussion.type === "live" && iconMode !== "no-icon" ? "agent-avatar" : iconMode}
            icon={discussion.type === "live" ? "broadcast" : "archive"} agent={agent} dimmed />}
          title={
            <>
              {discussion.type === "live" && <i className="ph-bold ph-broadcast mr-1.5 text-[10px] text-status-live" />}
              {titleOf(discussion) || translateUi("untitledDiscussion")}
              {discussion.confidential && <i className="ph-bold ph-lock-simple ml-1.5 text-[10px] text-text-muted opacity-60" />}
            </>
          }
          subtitle={item.searchSnippet
            ? <span className="block truncate">{item.searchSnippet}</span>
            : locale.relativeFrom(new Date(discussion.lastActivity))}
        />
      </div>
    )
  }, [activeDiscussionId, getAgent, iconMode, onSelect, titleOf, stateOf])

  if (archiveMode) {
    return (
      <div className="flex h-full flex-col overflow-hidden" data-archive-mode="true">
        <div className="shrink-0 border-b border-overlay-6 p-3">
          <label className="relative block">
            <span className="sr-only">{uiText("searchArchivedDiscussions")}</span>
            <i aria-hidden="true" className="ph-bold ph-magnifying-glass absolute left-2.5 top-1/2 -translate-y-1/2 text-xs text-text-muted" />
            <input
              type="search"
              value={archiveQuery}
              onChange={event => onArchiveQueryChange?.(event.target.value)}
              onKeyDown={event => {
                if (event.key !== "Escape") return
                event.preventDefault()
                event.stopPropagation()
                if (resolveArchiveSearchEscape(archiveQuery) === "clear")
                  onArchiveQueryChange?.("")
                else
                  onExitArchiveMode?.()
              }}
              placeholder={uiText("searchArchives")}
              className="h-8 w-full rounded-md border border-overlay-10 bg-overlay-4 pl-8 pr-3 text-xs text-contrast outline-none placeholder:text-text-muted focus:border-accent-a40"
            />
          </label>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {discussions.length === 0 && loadState === "loading" ? (
            <p data-archive-list-state="loading" className="p-4 text-center text-sm text-text-muted">
              <i aria-hidden="true" className="ph-bold ph-spinner mr-1.5 animate-spin" />
              {uiText("loadingArchivedDiscussions")}
            </p>
          ) : discussions.length === 0 && loadState === "failed" ? (
            <div data-archive-list-state="failed" className="p-4 text-center text-sm text-text-muted">
              <p className="mb-3">{uiText("couldntLoadArchivedDiscussions")}</p>
              <button onClick={onRetryLoad} className="rounded bg-overlay-10 px-3 py-1.5 text-xs text-contrast hover:bg-overlay-15">
                <i aria-hidden="true" className="ph-bold ph-arrow-clockwise mr-1.5" />{uiText("retry")}
              </button>
            </div>
          ) : (
            <>
              <ItemList
                items={discussions}
                keyFn={discussion => discussion.id}
                emptyMessage={archiveQuery.trim() ? "No archived matches" : "No archived discussions"}
                renderItem={renderArchivedItem}
              />
              {archiveHasMore && (
                <div className="p-3 text-center">
                  <button
                    type="button"
                    onClick={onLoadMoreArchived}
                    disabled={loadState === "loading"}
                    className="rounded-md bg-overlay-8 px-3 py-1.5 text-xs text-text-muted hover:bg-overlay-12 hover:text-contrast disabled:opacity-50"
                  >
                    {loadState === "loading" ? uiText("loading") : uiText("loadMore")}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {live.length > 0 && (
        <div className="shrink-0">
          <ItemList
            items={live}
            keyFn={(d) => d.id}
            renderItem={renderLiveItem}
          />
          {liveDividerAfter && (
            <div className="border-b border-overlay-6 mx-3" />
          )}
        </div>
      )}
      <div className="flex-1 overflow-hidden">
        {discussions.length === 0 && loadState === "loading" ? (
          <p data-discussion-list-state="loading" className="text-text-muted text-sm p-4 text-center">
            <i aria-hidden="true" className="ph-bold ph-spinner animate-spin mr-1.5" />
            {uiText("loadingDiscussions")}
          </p>
        ) : discussions.length === 0 && loadState === "failed" ? (
          <div data-discussion-list-state="failed" className="text-text-muted text-sm p-4 text-center">
            <p className="mb-3">{uiText("couldntLoadDiscussions")}</p>
            <button
              onClick={onRetryLoad}
              className="text-xs px-3 py-1.5 rounded bg-overlay-10 hover:bg-overlay-15 text-contrast transition-colors"
            >
              <i aria-hidden="true" className="ph-bold ph-arrow-clockwise mr-1.5" />
              {uiText("retry")}
            </button>
          </div>
        ) : (
          groupingEnabled ? (
            <ScrollArea data-slot="item-list" className="h-full" data-discussion-grouping="true">
              <div className={hasNamedSections ? "flex flex-col gap-2 p-2" : "flex flex-col"}>
                {groupingLoading && !groupingUnavailable && !grouping?.assignments.length && <p role="status" className="px-4 py-2 text-[11px] text-text-muted">{uiText("organizingDiscussions")}</p>}
                {groupingUnavailable && <div className="flex items-center justify-between gap-2 px-4 py-2 text-[11px] text-text-muted">
                  <span role="status">{groupingLoading ? uiText("organizingDiscussions") : groupingRetryPending ? uiText("retryScheduled") : uiText("projectGroupingIsUnavailable")}</span>
                  <button type="button" className="hover:text-contrast" onClick={onRetryGrouping} disabled={groupingLoading || groupingRetryPending}>{uiText("retry")}</button>
                </div>}
                {sections.map((section, index) => {
                  const { key, name } = section
                  const heading = name ?? (hasNamedSections ? "Ungrouped" : null)
                  const reorderable = groupSort.mode === "manual" && key !== null && groupNames.length > 1
                  const collapsed = heading !== null && collapsedGroups.includes(key)
                  const containsSelection = collapsed && section.items.some(discussion => discussion.id === activeDiscussionId)
                  const listId = `${groupListId}-${index}`
                  return (
                    <section
                      className="flex flex-col gap-2"
                      key={JSON.stringify(key)}
                      aria-label={heading ?? uiText("otherDiscussions")}
                      data-discussion-group={section.name ?? "ungrouped"}
                    >
                      {heading && <div
                        className={`flex items-center rounded-md ${reorderable && dropTarget === key ? "outline outline-1 -outline-offset-1 outline-accent-teal" : ""}`}
                        onDragOver={reorderable ? event => {
                          if (!draggedGroup.current || draggedGroup.current === key) return
                          event.preventDefault()
                          event.dataTransfer.dropEffect = "move"
                          setDropTarget(key)
                        } : undefined}
                        onDragLeave={reorderable ? event => {
                          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null)
                        } : undefined}
                        onDrop={reorderable ? event => {
                          const source = draggedGroup.current
                          if (!source) return
                          event.preventDefault()
                          clearGroupDrag()
                          onReorderGroups(source, key, groupNames)
                        } : undefined}
                      >
                        <h3 className="min-w-0 flex-1">
                          <button
                            type="button"
                            aria-expanded={!collapsed}
                            aria-controls={listId}
                            onClick={() => onToggleGroup(key)}
                            className={`flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs font-medium transition-colors hover:bg-overlay-6 hover:text-contrast focus-visible:outline focus-visible:-outline-offset-2 focus-visible:outline-accent-teal ${containsSelection ? "text-contrast" : "text-text-muted"}`}
                          >
                            <i aria-hidden="true" className={`ph-bold ph-caret-${collapsed ? "right" : "down"} shrink-0 text-[10px]`} />
                            {section.name && <span className="relative h-6 w-6 shrink-0" data-group-visual={section.name}>
                              {iconMode === "thumbnail" && section.thumbnailDiscussionId && section.thumbnailTarget
                                ? <DiscussionThumbnail id={section.thumbnailDiscussionId} icon={section.icon} target={section.thumbnailTarget} />
                                : <i aria-hidden="true" className={`ph ph-${groupingIcon(section.icon)} absolute inset-0 flex items-center justify-center text-sm`} />}
                            </span>}
                            <span className="min-w-0 flex-1 truncate" title={heading}>{heading}</span>
                            {collapsed && (
                              <span className="inline-flex shrink-0 items-center gap-2">
                                <span data-slot="discussion-group-count" className="text-right tabular-nums">
                                  <span aria-hidden="true">{locale.number(section.items.length)}</span>
                                  <span className="sr-only">{uiText("discussionCount", { count: section.items.length })}</span>
                                </span>
                                <span data-slot="discussion-group-status" className="inline-flex h-4 min-w-4 shrink-0 items-center justify-center">
                                  <CollapsedGroupStatus discussions={section.items} stateOf={stateOf} />
                                </span>
                              </span>
                            )}
                          </button>
                        </h3>
                        {reorderable && (
                          <div className="flex shrink-0 items-center text-text-muted">
                            <span
                              aria-hidden="true"
                              title={uiText("dragToReorder")}
                              draggable
                              className="flex size-7 cursor-grab items-center justify-center active:cursor-grabbing"
                              onDragStart={event => {
                                draggedGroup.current = key
                                event.dataTransfer.effectAllowed = "move"
                                event.dataTransfer.setData("application/x-nova-discussion-group", "move")
                              }}
                              onDragEnd={clearGroupDrag}
                            >
                              <i className="ph-bold ph-dots-six-vertical" />
                            </span>
                            {([-1, 1] as const).map(direction => {
                              const target = groupNames[index + direction]
                              const move = direction === -1 ? "up" : "down"
                              return <button
                                key={direction}
                                type="button"
                                aria-label={uiText("move", { v0: name ?? "", v1: uiText("moveDirection", { direction: move }) })}
                                aria-disabled={!target}
                                title={uiText("move2", { v0: uiText("moveDirection", { direction: move }) })}
                                className="flex size-8 items-center justify-center rounded-md aria-disabled:opacity-40 aria-[disabled=false]:hover:bg-overlay-6 aria-[disabled=false]:hover:text-contrast focus-visible:outline focus-visible:outline-accent-teal"
                                onClick={() => { if (target) onReorderGroups(key, target, groupNames) }}
                              >
                                <i aria-hidden="true" className={`ph-bold ph-caret-${move}`} />
                              </button>
                            })}
                          </div>
                        )}
                      </div>}
                      <div
                        id={listId}
                        className={collapsed ? "hidden" : heading ? "flex flex-col gap-1" : "flex flex-col in-data-[theme=cozy]:gap-0.5"}
                        hidden={collapsed}
                      >
                        {!collapsed && section.items.map(discussion => <div key={discussion.id}>{renderChatItem(discussion)}</div>)}
                      </div>
                    </section>
                  )
                })}
                {chat.length === 0 && <p className="p-4 text-center text-sm text-text-muted">{uiText("noDiscussionsYet")}</p>}
              </div>
            </ScrollArea>
          ) : <ItemList
            items={sections[0]?.items ?? chat}
            keyFn={(d) => d.id}
            emptyMessage={uiText("noDiscussionsYet")}
            renderItem={renderChatItem}
          />
        )}
      </div>
    </div>
  )
})
