import { useUiText } from "../localization"
import { Collapsible, CollapsibleContent, CollapsibleTrigger, Switch } from "@redbamboo/ui"
import { useEventTypes } from "../hooks/use-event-types"
import { useLocalSettings } from "../hooks/use-local-settings"
import {
  activityMarkerRows,
  eventMarkerRows,
  normalizeHiddenFriezeMarkers,
  setFriezeMarkerShown,
  type FriezeMarkerScope,
  type FriezeMarkerSettingRow,
} from "../lib/frieze-marker-settings"
import { setSettings as setLocalSettings } from "../lib/settings-store"

const SCOPES = [
  { scope: "live", labelKey: "dailyDiscussion" },
  { scope: "discussions", labelKey: "discussions" },
] as const

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_4.5rem_5.5rem] items-center gap-x-2"

/**
 * One row per marker kind with a switch for Live and one for every other
 * discussion. Event rows come from the registered event types, so a new type
 * appears here by itself. Hiding is display only.
 */
export function FriezeMarkerSettings() {
  const { t, locale } = useUiText()
  const { hiddenFriezeMarkers } = useLocalSettings()
  const hidden = normalizeHiddenFriezeMarkers(hiddenFriezeMarkers)
  const { types } = useEventTypes()

  const setShown = (scope: FriezeMarkerScope, key: string, shown: boolean) =>
    setLocalSettings({ hiddenFriezeMarkers: setFriezeMarkerShown(hidden, scope, key, shown) })

  const hiddenSegments = [
    hidden.live.length && t("hiddenDaily", { count: hidden.live.length }),
    hidden.discussions.length && t("hiddenDiscussions", { count: hidden.discussions.length }),
  ].filter((segment): segment is string => Boolean(segment))

  const markerRow = (row: FriezeMarkerSettingRow, name: string) => {
    return (
      <div key={row.key} data-slot="frieze-marker-setting" data-marker-key={row.key} className={`${COLUMNS} py-1.5`}>
      <span className="flex min-w-0 items-center gap-2 text-sm text-text-muted">
        <span
          aria-hidden="true"
          className={`size-2.5 shrink-0 ${row.shape === "dot" ? "rounded-full" : "rounded-[2px]"}`}
          style={{ backgroundColor: row.color ?? "var(--color-text-disabled)" }}
        />
        <span className="truncate">{name}</span>
      </span>
      {SCOPES.map(({ scope, labelKey }) => (
        <span key={scope} className="flex justify-center">
          <Switch
            size="sm"
            checked={!hidden[scope].includes(row.key)}
            onCheckedChange={(shown) => setShown(scope, row.key, shown)}
            aria-label={t("inMarkerScope", { marker: name, scope: t(labelKey) })}
            data-marker-scope={scope}
          />
        </span>
      ))}
      </div>
    )
  }

  const group = <Row extends FriezeMarkerSettingRow>(title: string, rows: Row[], name: (row: Row) => string) => (
    <div className="pt-2">
      <div className={`${COLUMNS} pb-1 text-[11px] font-medium text-text-disabled`}>
        <span>{title}</span>
        {SCOPES.map(({ scope, labelKey }) => <span key={scope} className="text-center">{t(labelKey)}</span>)}
      </div>
      {rows.map(row => markerRow(row, name(row)))}
    </div>
  )

  return (
    <Collapsible data-setting-path="nova.timelineMarkers" className="py-2.5">
      <CollapsibleTrigger
        data-slot="frieze-marker-settings-toggle"
        className="group flex w-full items-center justify-between gap-3 text-left cursor-pointer"
      >
        <span className="text-sm text-text-muted">{t("timelineMarkers")}</span>
        <span className="flex items-center gap-2 text-xs text-text-disabled group-hover:text-text-muted">
          {hiddenSegments.length ? locale.list(hiddenSegments) : t("allMarkersShown")}
          <i aria-hidden="true" className="ph-bold ph-caret-down text-[10px] transition-transform group-data-[panel-open]:rotate-180" />
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <p className="text-xs text-muted-a60 mt-1 leading-relaxed">
          {t("markerVisibilityHelp")}
        </p>
        {group(t("events"), eventMarkerRows(types), row => row.name)}
        {group(t("activity"), activityMarkerRows(), row => t(`marker.${row.key}`))}
      </CollapsibleContent>
    </Collapsible>
  )
}

