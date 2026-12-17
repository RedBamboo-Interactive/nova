import { useEffect, useId, useState } from "react"
import { KeyCaptureInput, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SettingRow, SectionHeader, Switch, useToast, useUiEnvironment } from "@redbamboo/ui"
import { composerFocusSettingsStore, normalizePushToTalkKey, pushToTalkSettingsStore, useComposerFocusSettings, usePushToTalkSettings, type ComposerAutoFocusMode } from "@redbamboo/chat"
import { useLocalSettings } from "../hooks/use-local-settings"
import { discussionGroupingMode, discussionGroupingOptions, discussionGroupSortOptions, groupedDiscussionSortOptions } from "../lib/discussion-grouping"
import { discussionIconMode, discussionIconOptions, setDiscussionIconMode, setSettings as setLocalSettings } from "../lib/settings-store"
import { DiscussionSettingSelect } from "./discussion/discussion-list-menu"
import { VoiceDeviceSettings } from "./VoiceDeviceSettings"
import { FriezeMarkerSettings } from "./FriezeMarkerSettings"
import { normalizeFriezeDensity } from "../lib/frieze-marker-settings"
import { apiFetch, createExecutionTokenClient } from "@redbamboo/utility"
import { SUMMARY_SETTINGS_CHANGED } from "../lib/discussion-summaries"

const summarySettingsExecution = createExecutionTokenClient("redleaf")
const summarySettingsPath = "/api/apps/nova/discussion-summaries/settings"

const WORK_STEP_OPTIONS = [["detailed", "Detailed"], ["quiet", "Quiet"], ["minimal", "Minimal"], ["pulse", "Pulse"]] as const

export function NovaSettingsPanel() {
  const localSettings = useLocalSettings()
  const groupingMode = discussionGroupingMode(localSettings)
  const groupingEnabled = groupingMode !== "none"
  const projectGrouping = groupingMode === "project"
  const groupingHeadingId = useId()
  const workStepsName = useId()
  const pushToTalk = usePushToTalkSettings()
  const composerFocus = useComposerFocusSettings()
  const { toast } = useToast()
  const environment = useUiEnvironment()
  const [summaryDefault, setSummaryDefault] = useState<boolean | null>(null)
  const [summarySaving, setSummarySaving] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<{ enabled: boolean }>(summarySettingsPath, { execution: summarySettingsExecution, signal: controller.signal })
      .then(settings => { if (!controller.signal.aborted) setSummaryDefault(settings.enabled) }).catch(() => {})
    return () => controller.abort()
  }, [])

  async function changeSummaryDefault(enabled: boolean) {
    setSummarySaving(true)
    try {
      const saved = await apiFetch<{ enabled: boolean }>(summarySettingsPath, { execution: summarySettingsExecution, method: "PUT", json: { enabled } })
      setSummaryDefault(saved.enabled)
      environment.window.dispatchEvent(new Event(SUMMARY_SETTINGS_CHANGED))
    } catch {
      toast({ variant: "error", title: "Could not save the Auto-summary default" })
    } finally {
      setSummarySaving(false)
    }
  }

  return (
    <div>
      <SectionHeader>Appearance</SectionHeader>
      <SettingRow label="Show avatar">
        <Switch
          checked={localSettings.showAvatar}
          onCheckedChange={(v) => setLocalSettings({ showAvatar: v })}
        />
      </SettingRow>
      <SettingRow label="Discussion icon">
        <DiscussionSettingSelect label="Discussion icon" options={discussionIconOptions} value={discussionIconMode(localSettings)}
          onChange={setDiscussionIconMode} />
      </SettingRow>
      <div role="group" aria-labelledby={groupingHeadingId} className="mb-2 mt-2 rounded-lg bg-overlay-4 px-3 py-2.5">
        <h3 id={groupingHeadingId} className="text-sm font-medium text-contrast">Grouping</h3>
        <SettingRow label="Group by" hint="Project uses titles and conversation excerpts. Node follows the discussion’s Run on setting.">
          <DiscussionSettingSelect label="Group by" options={discussionGroupingOptions} value={groupingMode}
            onChange={discussionGrouping => setLocalSettings({ discussionGrouping })} />
        </SettingRow>
        <SettingRow label="Refine titles" hint="Show concise labels when grouped by project.">
          <Switch
            aria-label="Refine titles"
            checked={localSettings.refineDiscussionTitles}
            disabled={!projectGrouping}
            onCheckedChange={refineDiscussionTitles => setLocalSettings({ refineDiscussionTitles })}
          />
        </SettingRow>
        {groupingEnabled && (
          <SettingRow label="Sort groups" hint="Choose how group headings are ordered. In Manual, drag a heading or use its move buttons.">
            <DiscussionSettingSelect label="Sort groups" options={discussionGroupSortOptions} value={localSettings.discussionGroupSort}
              onChange={discussionGroupSort => setLocalSettings({ discussionGroupSort })} />
          </SettingRow>
        )}
      </div>
      <SettingRow label="Sort discussions" hint="Choose the order of discussions in the list or within each group.">
        <DiscussionSettingSelect label="Sort discussions" options={groupedDiscussionSortOptions} value={localSettings.groupedDiscussionSort}
          onChange={groupedDiscussionSort => setLocalSettings({ groupedDiscussionSort })} />
      </SettingRow>
      <SectionHeader>Chat</SectionHeader>
      <SettingRow label="Composer autofocus" hint="Choose when opening or switching a discussion moves focus to the message field.">
        <Select
          value={composerFocus.autoFocusMode}
          onValueChange={(value: unknown) => composerFocusSettingsStore.set({ autoFocusMode: value as ComposerAutoFocusMode })}
        >
          <SelectTrigger className="w-40">
            <SelectValue>
              {composerFocus.autoFocusMode === "desktop-only" ? "Desktop only" : composerFocus.autoFocusMode === "always" ? "Always" : "Never"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="desktop-only">Desktop only</SelectItem>
            <SelectItem value="always">Always</SelectItem>
            <SelectItem value="never">Never</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow label="Work steps" hint="How much of Nova's work shows under each reply.">
        <div role="radiogroup" aria-label="Work steps" data-setting-path="friezeDensity"
          className="flex shrink-0 gap-0.5 rounded-lg bg-overlay-6 p-0.5">
          {WORK_STEP_OPTIONS.map(([value, label]) => (
            <label key={value} className="cursor-pointer">
              <input type="radio" name={workStepsName} value={value} className="peer sr-only"
                checked={normalizeFriezeDensity(localSettings.friezeDensity) === value}
                onChange={() => setLocalSettings({ friezeDensity: value })} />
              <span className="block rounded-md px-2 py-1 text-xs text-text-muted hover:text-text-primary peer-checked:bg-overlay-10 peer-checked:text-text-primary peer-focus-visible:outline-2 peer-focus-visible:outline-ring">
                {label}
              </span>
            </label>
          ))}
        </div>
      </SettingRow>
      <FriezeMarkerSettings />
      <SettingRow label="Auto-summary by default" hint="Applies to every discussion. Fast summarizes after three minutes idle if Heartbeat hasn’t resumed the work.">
        <Switch checked={summaryDefault === true} disabled={summaryDefault === null || summarySaving}
          onCheckedChange={changeSummaryDefault} aria-label="Auto-summary by default" />
      </SettingRow>
      <SectionHeader>Voice</SectionHeader>
      <VoiceDeviceSettings />
      <SettingRow label="Push-to-talk key" hint="Hold this key to record a voice reply. Float Nova leases the same key globally while open.">
        <KeyCaptureInput
          value={pushToTalk.key}
          onChange={(key) => pushToTalkSettingsStore.set({ key })}
          normalizeKey={normalizePushToTalkKey}
        />
      </SettingRow>
    </div>
  )
}
