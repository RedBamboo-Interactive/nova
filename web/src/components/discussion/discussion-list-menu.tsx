import { useId, useState } from "react"
import {
  Button, Popover, PopoverContent, PopoverHeader, PopoverTitle, PopoverTrigger, Select,
  SelectContent, SelectItem, SelectTrigger, SelectValue, Separator, SettingRow,
} from "@redbamboo/ui"
import { useLocalSettings } from "../../hooks/use-local-settings"
import { discussionGroupingMode, discussionGroupingOptions, discussionGroupSortOptions, groupedDiscussionSortOptions } from "../../lib/discussion-grouping"
import { discussionIconMode, discussionIconOptions, setDiscussionIconMode, setSettings } from "../../lib/settings-store"

export function DiscussionSettingSelect<Value extends string>({ label, options, value, onChange, disabled }: {
  label: string
  options: readonly { value: Value; label: string }[]
  value: Value
  onChange: (value: Value) => void
  disabled?: boolean
}) {
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={next => {
        const option = options.find(option => option.value === next)
        if (option) onChange(option.value)
      }}
    >
      <SelectTrigger className="w-40 max-w-[57%] shrink-0" aria-label={label}>
        <SelectValue className="min-w-0 truncate">{options.find(option => option.value === value)?.label}</SelectValue>
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} className="min-w-(--anchor-width)">
        {options.map(option => <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>)}
      </SelectContent>
    </Select>
  )
}

export function DiscussionListMenu({ archiveMode, onToggleArchive }: {
  archiveMode: boolean
  onToggleArchive: () => void
}) {
  const [open, setOpen] = useState(false)
  const titleId = useId()
  const settings = useLocalSettings()
  const grouping = discussionGroupingMode(settings)

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={<Button variant="ghost" size="icon-sm" />}
        className="text-text-muted @max-[229px]/dock-header:w-6"
        aria-label="More discussion options"
        title="More"
      >
        <i aria-hidden="true" className="ph-bold ph-dots-three-vertical text-base" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-labelledby={titleId}
        className="max-h-(--available-height) w-[min(18.5rem,calc(100vw-1.5rem))] overflow-y-auto [&_[data-slot=setting-row]]:py-1"
      >
        <PopoverHeader className="px-1">
          <PopoverTitle id={titleId} className="text-base font-semibold">{archiveMode ? "Archives" : "Discussion list"}</PopoverTitle>
        </PopoverHeader>
        {!archiveMode && (
          <>
            <div className="px-1">
              <SettingRow label="Discussion icon">
                <DiscussionSettingSelect
                  label="Discussion icon"
                  options={discussionIconOptions}
                  value={discussionIconMode(settings)}
                  onChange={setDiscussionIconMode}
                />
              </SettingRow>
              <label className="flex min-h-8 items-center justify-between gap-4 text-sm text-text-muted has-disabled:opacity-50"
                title={grouping === "project" ? undefined : "Available when grouping by project"}
              >
                Refine titles
                <input
                  type="checkbox"
                  className="me-2 size-4 shrink-0 accent-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  checked={settings.refineDiscussionTitles}
                  disabled={grouping !== "project"}
                  onChange={event => setSettings({ refineDiscussionTitles: event.currentTarget.checked })}
                />
              </label>
            </div>
            <Separator className="h-px w-full bg-overlay-10" />
            <div role="group" aria-label="Grouping" className="px-1">
              <div aria-hidden="true" className="mb-1 text-xs font-medium text-text-muted">Grouping</div>
              <SettingRow label="Group by">
                <DiscussionSettingSelect label="Group by" options={discussionGroupingOptions} value={grouping}
                  onChange={discussionGrouping => setSettings({ discussionGrouping })} />
              </SettingRow>
              {grouping !== "none" && (
                <SettingRow label="Sort groups">
                  <DiscussionSettingSelect label="Sort groups" options={discussionGroupSortOptions} value={settings.discussionGroupSort}
                    onChange={discussionGroupSort => setSettings({ discussionGroupSort })} />
                </SettingRow>
              )}
            </div>
            <Separator className="h-px w-full bg-overlay-10" />
            <div className="px-1">
              <SettingRow label="Sort discussions">
                <DiscussionSettingSelect label="Sort discussions" options={groupedDiscussionSortOptions} value={settings.groupedDiscussionSort}
                  onChange={groupedDiscussionSort => setSettings({ groupedDiscussionSort })} />
              </SettingRow>
            </div>
            <Separator className="h-px w-full bg-overlay-10" />
          </>
        )}
        <Button variant="ghost" className="justify-start px-1.5" onClick={() => {
          setOpen(false)
          onToggleArchive()
        }}>
          <i aria-hidden="true" className={archiveMode ? "ph-bold ph-arrow-left" : "ph-bold ph-archive"} />
          {archiveMode ? "Back to discussions" : "Browse archives"}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
