import { useUiText } from "../localization"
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

const WORK_STEP_OPTIONS = ["detailed", "quiet", "minimal", "pulse"] as const

export function NovaSettingsPanel() {
  const { t: uiText } = useUiText()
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
      toast({ variant: "error", title: uiText("couldNotSaveTheAutoSummaryDefault") })
    } finally {
      setSummarySaving(false)
    }
  }

  return (
    <div className="[&_[data-slot=setting-row]>div]:flex-wrap [&_[data-slot=setting-row]>div]:gap-y-2">
      <SectionHeader>{uiText("appearance")}</SectionHeader>
      <SettingRow label={uiText("showAvatar")}>
        <Switch
          checked={localSettings.showAvatar}
          onCheckedChange={(v) => setLocalSettings({ showAvatar: v })}
        />
      </SettingRow>
      <SettingRow label={uiText("discussionIcon")}>
        <DiscussionSettingSelect label={uiText("discussionIcon")} options={discussionIconOptions} value={discussionIconMode(localSettings)}
          onChange={setDiscussionIconMode} />
      </SettingRow>
      <div role="group" aria-labelledby={groupingHeadingId} className="mb-2 mt-2 rounded-lg bg-overlay-4 px-3 py-2.5">
        <h3 id={groupingHeadingId} className="text-sm font-medium text-contrast">{uiText("grouping")}</h3>
        <SettingRow label={uiText("groupBy")} hint={uiText("projectUsesTitlesAndConversationExcerptsNode")}>
          <DiscussionSettingSelect label={uiText("groupBy")} options={discussionGroupingOptions} value={groupingMode}
            onChange={discussionGrouping => setLocalSettings({ discussionGrouping })} />
        </SettingRow>
        <SettingRow label={uiText("refineTitles")} hint={uiText("showConciseLabelsWhenGroupedByProject")}>
          <Switch
            aria-label={uiText("refineTitles")}
            checked={localSettings.refineDiscussionTitles}
            disabled={!projectGrouping}
            onCheckedChange={refineDiscussionTitles => setLocalSettings({ refineDiscussionTitles })}
          />
        </SettingRow>
        {groupingEnabled && (
          <SettingRow label={uiText("sortGroups")} hint={uiText("chooseHowGroupHeadingsAreOrderedIn")}>
            <DiscussionSettingSelect label={uiText("sortGroups")} options={discussionGroupSortOptions} value={localSettings.discussionGroupSort}
              onChange={discussionGroupSort => setLocalSettings({ discussionGroupSort })} />
          </SettingRow>
        )}
      </div>
      <SettingRow label={uiText("sortDiscussions")} hint={uiText("chooseTheOrderOfDiscussionsInThe")}>
        <DiscussionSettingSelect label={uiText("sortDiscussions")} options={groupedDiscussionSortOptions} value={localSettings.groupedDiscussionSort}
          onChange={groupedDiscussionSort => setLocalSettings({ groupedDiscussionSort })} />
      </SettingRow>
      <SectionHeader>{uiText("chat")}</SectionHeader>
      <SettingRow label={uiText("composerAutofocus")} hint={uiText("chooseWhenOpeningOrSwitchingADiscussion")}>
        <Select
          value={composerFocus.autoFocusMode}
          onValueChange={(value: unknown) => composerFocusSettingsStore.set({ autoFocusMode: value as ComposerAutoFocusMode })}
        >
          <SelectTrigger aria-label={uiText("composerAutofocus")} className="ml-auto min-h-8 w-max min-w-[min(10rem,100%)] max-w-full shrink-0 whitespace-normal py-1 text-start data-[size=default]:h-auto">
            <SelectValue className="min-w-0 wrap-anywhere">
              {composerFocus.autoFocusMode === "desktop-only" ? uiText("desktopOnly") : composerFocus.autoFocusMode === "always" ? uiText("always") : uiText("never")}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="desktop-only">{uiText("desktopOnly")}</SelectItem>
            <SelectItem value="always">{uiText("always")}</SelectItem>
            <SelectItem value="never">{uiText("never")}</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow label={uiText("conversationTimeline")} hint={uiText("conversationTimelineHint")}>
        <Switch checked={localSettings.showConversationTimeline} data-setting-path="showConversationTimeline"
          onCheckedChange={showConversationTimeline => setLocalSettings({ showConversationTimeline })} aria-label={uiText("conversationTimeline")} />
      </SettingRow>
      <div className="[&>[data-slot=setting-row]>div]:flex-wrap [&>[data-slot=setting-row]>div]:gap-y-2">
        <SettingRow label={uiText("workSteps")} hint={uiText("howMuchOfNovasWorkShowsUnder")}>
          <div role="radiogroup" aria-label={uiText("workSteps")} data-setting-path="friezeDensity"
            className="ml-auto flex max-w-full flex-wrap justify-end gap-0.5 rounded-lg bg-overlay-6 p-0.5">
            {WORK_STEP_OPTIONS.map(value => (
              <label key={value} className="cursor-pointer">
                <input type="radio" name={workStepsName} value={value} className="peer sr-only"
                  checked={normalizeFriezeDensity(localSettings.friezeDensity) === value}
                  onChange={() => setLocalSettings({ friezeDensity: value })} />
                <span className="block rounded-md px-2 py-1 text-center text-xs text-text-muted hover:text-text-primary peer-checked:bg-overlay-10 peer-checked:text-text-primary peer-focus-visible:outline-2 peer-focus-visible:outline-ring">
                  {uiText(`work.${value}`)}
                </span>
              </label>
            ))}
          </div>
        </SettingRow>
      </div>
      <FriezeMarkerSettings />
      <SettingRow label={uiText("autoSummaryByDefault")} hint={uiText("appliesToEveryDiscussionFastSummarizesAfter")}>
        <Switch checked={summaryDefault === true} disabled={summaryDefault === null || summarySaving}
          onCheckedChange={changeSummaryDefault} aria-label={uiText("autoSummaryByDefault")} />
      </SettingRow>
      <SectionHeader>{uiText("voice")}</SectionHeader>
      <VoiceDeviceSettings />
      <SettingRow label={uiText("pushToTalkKey")} hint={uiText("holdThisKeyToRecordAVoice")}>
        <KeyCaptureInput
          value={pushToTalk.key}
          onChange={(key) => pushToTalkSettingsStore.set({ key })}
          normalizeKey={normalizePushToTalkKey}
        />
      </SettingRow>
    </div>
  )
}
