import { createElement } from "react"
import type { ActivityStatusGroup, ActivityStatusItem } from "@redbamboo/chat"
import type { DiscussionInfo } from "./types.ts"
import type { DiscussionSummary } from "./discussion-summaries.ts"
import { waitingDiscussionId } from "./discussion-summaries.ts"
import { BEHAVIOUR_ICONS, behaviourMarks, orchestrationStatusText } from "./discussion-behaviours.ts"
import { STATE_COLOURS } from "./discussion-state.ts"

/** The activity row's words for an Orchestrated discussion, in each state. */
export const ORCHESTRATION_ACTIVITY_LABELS = {
  ongoing: "Orchestrated · in progress",
  settled: "Orchestrated · paused until you write",
} as const

/** The waited-on discussion's title for the row's words; null when it isn't known here. */
export type DiscussionTitleLookup = (discussionId: string) => string | null | undefined

/**
 * The row's words, from the Heartbeat's decision when the current summary carries one: an ongoing orchestration that
 * waits on another discussion names it ("Orchestrated · waiting on Launch plan"), one that waits on delegated work
 * says so. The detail is the decision's line, what is awaited and why, for the tooltip.
 */
export function orchestrationActivityWords(
  state: keyof typeof ORCHESTRATION_ACTIVITY_LABELS,
  summary?: DiscussionSummary | null,
  titleOf?: DiscussionTitleLookup,
): { label: string; detail: string | null } {
  if (state !== "ongoing" || summary?.text.status !== "waiting") return { label: ORCHESTRATION_ACTIVITY_LABELS[state], detail: null }
  const waitedOn = waitingDiscussionId(summary)
  const title = waitedOn ? titleOf?.(waitedOn)?.trim() || "another discussion" : "delegated work"
  return { label: `Orchestrated · waiting on ${title}`, detail: summary.text.nextStep?.trim() || null }
}

/**
 * An Orchestrated discussion says so in the open discussion's activity row, as one more host entry: a still magenta
 * circle (it moves only when the Heartbeat picks it up) after the row's other host work, and its words after theirs,
 * as running jobs join it. Not a new bar: the row draws it exactly as it draws a delegation. Waiting on another
 * discussion or on delegated work is the same magenta entry, its words naming what it waits on.
 */
export function withOrchestrationActivity(
  host: ActivityStatusGroup | null,
  discussion: DiscussionInfo | null | undefined,
  agentHasHeartbeat: boolean,
  summary?: DiscussionSummary | null,
  titleOf?: DiscussionTitleLookup,
): ActivityStatusGroup | null {
  if (!discussion) return host
  const state = behaviourMarks(discussion, agentHasHeartbeat).orchestration
  if (!state) return host
  const { label, detail } = orchestrationActivityWords(state, summary, titleOf)
  const overview = summary?.text.overview.trim()
  const next = summary?.text.status === "needs_you"
    ? summary.text.userAction?.trim() || summary.text.nextStep?.trim()
    : detail || summary?.text.nextStep?.trim()
  const dueAt = discussion.orchestration?.dueAt
  const check = state === "ongoing" && dueAt && Number.isFinite(Date.parse(dueAt)) ? new Date(dueAt) : null
  const item: ActivityStatusItem = {
    key: "orchestration",
    title: "Orchestrated",
    label,
    color: STATE_COLOURS.magenta,
    shape: "circle",
    running: false,
    renderDetails: () => createElement("div", { className: "space-y-2 text-sm" },
      createElement("p", { className: "font-medium text-contrast" }, state === "ongoing" && summary?.text.status === "waiting" ? label : orchestrationStatusText(discussion)),
      overview && createElement("p", { className: "text-text-muted whitespace-pre-wrap" }, overview),
      next && next !== overview && createElement("p", { className: "text-text-muted whitespace-pre-wrap" }, next),
      check && createElement("p", { className: "text-xs text-text-muted" }, "Next Heartbeat check ",
        createElement("time", { dateTime: dueAt }, check.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }))),
    ),
  }
  const title = detail ? `${label}: ${detail}` : label
  if (!host) return { label, icon: BEHAVIOUR_ICONS.orchestrated, title, items: [item] }
  return {
    ...host,
    label: host.label ? `${host.label} · ${label}` : label,
    title: [host.title ?? host.label, title].filter(Boolean).join("\n"),
    items: [...host.items, item],
  }
}
