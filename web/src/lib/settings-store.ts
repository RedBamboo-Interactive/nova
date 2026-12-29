import type { FriezeDensity } from "@redbamboo/chat"
import { createLocalStore } from "@redbamboo/utility"
import { discussionGroupingMode, type DiscussionGroupingMode, type DiscussionGroupSortMode, type GroupedDiscussionSortMode, type MetadataGroupingMode } from "./discussion-grouping"
import type { HiddenFriezeMarkers } from "./frieze-marker-settings"
import { DEFAULT_WORK_STEPS, NOVA_SETTINGS_KEY } from "./work-step-preference"

export const discussionIconOptions = [
  { value: "agent-avatar", label: "Agent Avatar" },
  { value: "thumbnail", label: "Thumbnail" },
  { value: "icon", label: "Icon" },
  { value: "no-icon", label: "None" },
] as const

export type DiscussionIconMode = typeof discussionIconOptions[number]["value"]

export type LocalSettings = {
  showAvatar: boolean
  discussionIcon?: DiscussionIconMode
  /** Legacy visual flags, also read by discussion details. */
  showDiscussionAvatars: boolean
  /** Previous project toggle, read when a saved profile has no grouping mode yet. */
  groupDiscussions: boolean
  discussionGrouping?: DiscussionGroupingMode
  metadataGroupPreferences: Partial<Record<MetadataGroupingMode, {
    order: string[]
    collapsed: (string | null)[]
  }>>
  refineDiscussionTitles: boolean
  useDiscussionThumbnails: boolean
  discussionGroupSort: DiscussionGroupSortMode
  discussionGroupOrder: string[]
  groupedDiscussionSort: GroupedDiscussionSortMode
  collapsedDiscussionGroups: (string | null)[]
  agentFilter: string | null
  lastUsedAgentId: string | null
  voiceInputDeviceId: string | null
  voiceInputDeviceLabel: string | null
  voiceOutputDeviceId: string | null
  voiceOutputDeviceLabel: string | null
  voiceProcessing: boolean
  /** Timeline marker kinds hidden in Live and in other discussions (display only). */
  hiddenFriezeMarkers: HiddenFriezeMarkers
  friezeDensity: FriezeDensity
  /** The marks beside a discussion, one per message the person wrote. */
  showConversationTimeline: boolean
}

export const settingsStore = createLocalStore<LocalSettings>(NOVA_SETTINGS_KEY, {
  showAvatar: true,
  showDiscussionAvatars: true,
  groupDiscussions: false,
  metadataGroupPreferences: {},
  refineDiscussionTitles: true,
  useDiscussionThumbnails: true,
  discussionGroupSort: "activity",
  discussionGroupOrder: [],
  groupedDiscussionSort: "activity",
  collapsedDiscussionGroups: [],
  agentFilter: null,
  lastUsedAgentId: null,
  voiceInputDeviceId: null,
  voiceInputDeviceLabel: null,
  voiceOutputDeviceId: null,
  voiceOutputDeviceLabel: null,
  voiceProcessing: true,
  hiddenFriezeMarkers: { live: [], discussions: [] },
  friezeDensity: DEFAULT_WORK_STEPS,
  showConversationTimeline: true,
})

export function discussionIconMode(settings: LocalSettings): DiscussionIconMode {
  if (settings.discussionIcon && discussionIconOptions.some(option => option.value === settings.discussionIcon)) {
    return settings.discussionIcon
  }
  if (!settings.showDiscussionAvatars) return "icon"
  if (discussionGroupingMode(settings) === "project") return settings.useDiscussionThumbnails ? "thumbnail" : "icon"
  return "agent-avatar"
}

export function setDiscussionIconMode(discussionIcon: DiscussionIconMode) {
  settingsStore.set({
    discussionIcon,
    showDiscussionAvatars: discussionIcon !== "icon" && discussionIcon !== "no-icon",
    useDiscussionThumbnails: discussionIcon === "thumbnail",
  })
}

const emptyGroupPreferences = { order: [], collapsed: [] }

export function discussionGroupPreferences(settings: LocalSettings, mode: DiscussionGroupingMode) {
  return mode === "agent" || mode === "node"
    ? settings.metadataGroupPreferences[mode] ?? emptyGroupPreferences
    : { order: settings.discussionGroupOrder, collapsed: settings.collapsedDiscussionGroups }
}

export function saveDiscussionGroupPreferences(
  settings: LocalSettings,
  mode: DiscussionGroupingMode,
  preferences: { order: string[]; collapsed: (string | null)[] },
) {
  if (mode === "agent" || mode === "node") {
    settingsStore.set({ metadataGroupPreferences: { ...settings.metadataGroupPreferences, [mode]: preferences } })
  } else {
    settingsStore.set({ discussionGroupOrder: preferences.order, collapsedDiscussionGroups: preferences.collapsed })
  }
}

export const getSettings = settingsStore.get
export const setSettings = settingsStore.set
