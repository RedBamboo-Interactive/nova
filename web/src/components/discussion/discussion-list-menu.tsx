import { useUiText } from "../../localization"
import type { MessageKey } from "../../locales/catalogue"
import { useId, useState, type ReactNode } from "react"
import {
  Button, Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger, Select,
  SelectContent, SelectItem, SelectTrigger, SelectValue, Separator,
} from "@redbamboo/ui"
import { useLocalSettings } from "../../hooks/use-local-settings"
import { discussionGroupingMode, discussionGroupingOptions, discussionGroupSortOptions, groupedDiscussionSortOptions } from "../../lib/discussion-grouping"
import { discussionIconMode, discussionIconOptions, setDiscussionIconMode, setSettings } from "../../lib/settings-store"

type OptionKey = Extract<MessageKey, `option.${string}`>
type OptionValue = OptionKey extends `option.${infer Value}` ? Value : never

export function DiscussionSettingSelect<Value extends OptionValue>({ label, options, value, onChange, disabled }: {
  label: string
  options: readonly { value: Value }[]
  value: Value
  onChange: (value: Value) => void
  disabled?: boolean
}) {
  const { t } = useUiText()
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={next => {
        const option = options.find(option => option.value === next)
        if (option) onChange(option.value)
      }}
    >
      <SelectTrigger className="ml-auto min-h-8 w-max min-w-[min(10rem,100%)] max-w-full shrink-0 whitespace-normal py-1 text-start data-[size=default]:h-auto" aria-label={label}>
        <SelectValue className="min-w-0 wrap-anywhere">{t(`option.${value}`)}</SelectValue>
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} className="min-w-(--anchor-width)">
        {options.map(option => <SelectItem key={option.value} value={option.value}>{t(`option.${option.value}`)}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

/**
 * Label and control in two columns. Every row has the same control width and the menu is as wide as its longest
 * label, so the controls line up in every language.
 */
const MENU_ROW = "grid min-h-10 grid-cols-[minmax(0,1fr)_12.5rem] items-center gap-x-3 py-1 text-sm leading-snug text-text-muted"

function MenuSettingRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div data-slot="menu-setting-row" className={`${MENU_ROW} [&>[data-slot=select-trigger]]:w-full`}>
      <span className="wrap-break-word">{label}</span>
      {children}
    </div>
  )
}

export function DiscussionListMenu({ archiveMode, onToggleArchive }: {
  archiveMode: boolean
  onToggleArchive: () => void
}) {
  const { t: uiText } = useUiText()
  const [open, setOpen] = useState(false)
  const titleId = useId()
  const settings = useLocalSettings()
  const grouping = discussionGroupingMode(settings)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button variant="ghost" size="icon-sm" />}
        className="text-text-muted @max-[229px]/dock-header:w-6"
        aria-label={uiText("moreDiscussionOptions")}
        title={uiText("more")}
      >
        <i aria-hidden="true" className="ph-bold ph-dots-three-vertical text-base" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-labelledby={titleId}
        className="max-h-(--available-height) w-max max-w-[calc(100vw-1.5rem)] overflow-y-auto"
      >
        <PopoverHeader className="px-1">
          <PopoverTitle id={titleId} className="text-base font-semibold">{archiveMode ? uiText("archives") : uiText("discussionList")}</PopoverTitle>
        </PopoverHeader>
        {!archiveMode && (
          <>
            <div className="px-1">
              <MenuSettingRow label={uiText("discussionIcon")}>
                <DiscussionSettingSelect
                  label={uiText("discussionIcon")}
                  options={discussionIconOptions}
                  value={discussionIconMode(settings)}
                  onChange={setDiscussionIconMode}
                />
              </MenuSettingRow>
              <label className={`${MENU_ROW} has-disabled:opacity-50`}
                title={grouping === "project" ? undefined : uiText("availableWhenGroupingByProject")}
              >
                <span className="wrap-break-word">{uiText("refineTitles")}</span>
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  checked={settings.refineDiscussionTitles}
                  disabled={grouping !== "project"}
                  onChange={event => setSettings({ refineDiscussionTitles: event.currentTarget.checked })}
                />
              </label>
            </div>
            <Separator className="h-px w-full bg-overlay-10" />
            <div role="group" aria-label={uiText("grouping")} className="px-1">
              <div aria-hidden="true" className="mb-1 text-xs font-medium text-text-muted">{uiText("grouping")}</div>
              <MenuSettingRow label={uiText("groupBy")}>
                <DiscussionSettingSelect label={uiText("groupBy")} options={discussionGroupingOptions} value={grouping}
                  onChange={discussionGrouping => setSettings({ discussionGrouping })} />
              </MenuSettingRow>
              {grouping !== "none" && (
                <MenuSettingRow label={uiText("sortGroups")}>
                  <DiscussionSettingSelect label={uiText("sortGroups")} options={discussionGroupSortOptions} value={settings.discussionGroupSort}
                    onChange={discussionGroupSort => setSettings({ discussionGroupSort })} />
                </MenuSettingRow>
              )}
            </div>
            <Separator className="h-px w-full bg-overlay-10" />
            <div className="px-1">
              <MenuSettingRow label={uiText("sortDiscussions")}>
                <DiscussionSettingSelect label={uiText("sortDiscussions")} options={groupedDiscussionSortOptions} value={settings.groupedDiscussionSort}
                  onChange={groupedDiscussionSort => setSettings({ groupedDiscussionSort })} />
              </MenuSettingRow>
            </div>
            <Separator className="h-px w-full bg-overlay-10" />
          </>
        )}
        <Button variant="ghost" className="justify-start px-1" onClick={() => {
          setOpen(false)
          onToggleArchive()
        }}>
          <i aria-hidden="true" className={archiveMode ? "ph-bold ph-arrow-left" : "ph-bold ph-archive"} />
          {archiveMode ? uiText("backToDiscussions") : uiText("browseArchives")}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
