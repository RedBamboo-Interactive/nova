import { useEffect, useState } from "react"
import {
  Button, EntityIdentity, Input, Label, Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
  useEntityPickerResolution,
} from "@redbamboo/ui"
import { api, ApiError } from "../lib/api"
import {
  CUSTOM_VOICE, resolveVoiceCall, voiceChange,
  type VoiceCallCatalog, type VoiceCallDraft, type VoiceCallSelection, type VoiceOption,
} from "../lib/voice-call-options"

export function useVoiceCallSettings(discussionId: string | null) {
  const [draft, setDraft] = useState<VoiceCallDraft>({})
  const [reload, setReload] = useState(0)
  const [loaded, setLoaded] = useState<{ id: string; catalog: VoiceCallCatalog | null; error?: string; legacy?: boolean } | null>(null)

  useEffect(() => {
    if (!discussionId) return
    const controller = new AbortController()
    const path = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-options`
    void api.get<VoiceCallCatalog>(path, controller.signal).then(
      catalog => {
        if (!controller.signal.aborted) setLoaded({ id: discussionId, catalog })
      },
      error => {
        if (!controller.signal.aborted) setLoaded({
          id: discussionId, catalog: null,
          legacy: error instanceof ApiError && error.status === 404,
          error: error instanceof Error ? error.message : "Could not load call options",
        })
      },
    )
    return () => controller.abort()
  }, [discussionId, reload])

  const current = loaded?.id === discussionId ? loaded : null
  const choice = resolveVoiceCall(current?.catalog ?? null, draft)
  return {
    ...choice, catalog: current?.catalog ?? null, draft, setDraft, loading: !!discussionId && !current, error: current?.error, legacy: current?.legacy,
    canCall: !!current?.legacy || (!!choice.selection && !choice.reason),
    retry: () => { setLoaded(null); setReload(value => value + 1) },
  }
}

type CallFieldOption = VoiceOption & { unavailableReason?: string | null }

function CallReferenceField({ label, type, options, value, disabled, defaultValue, onChange }: {
  label: string
  type: "provider" | "voice" | "voice-session-voice"
  options: CallFieldOption[]
  value?: string
  disabled: boolean
  defaultValue?: string | null
  onChange: (value: string) => void
}) {
  const resolved = useEntityPickerResolution({
    type,
    references: options.flatMap(option => option.entityId ? [option.entityId] : []),
  })
  const subtitle = (option: CallFieldOption) => option.unavailableReason ? "Needs setup"
    : option.id === defaultValue ? "Agent default" : undefined
  const identity = (option: CallFieldOption) => {
    const resolution = option.entityId ? resolved.get(option.entityId) : null
    const item = resolution?.status === "resolved" ? resolution.item : null
    return <EntityIdentity entity={item?.entity ?? { id: option.entityId ?? option.id, typeSlug: type, name: option.name }}
      visual={item?.visual ?? { icon: type === "provider" ? "ph ph-plugs-connected" : "ph ph-waveform", color: "var(--primary)" }}
      subtitle={subtitle(option)} />
  }

  return (
    <fieldset className="grid min-w-0 gap-1.5">
      <legend className="text-sm font-medium text-foreground">{label}</legend>
      {options.length ? (
        <Select items={Object.fromEntries(options.map(option => [option.id, option.name]))}
          value={value ?? null} onValueChange={next => { if (typeof next === "string") onChange(next) }}
          modal={false} disabled={disabled}>
          <SelectTrigger aria-label={label} className="h-auto! min-h-9 w-full min-w-0">
            <SelectValue placeholder={`Choose ${label.toLowerCase()}`}>
              {(id: string | null) => {
                const option = options.find(entry => entry.id === id)
                return option ? identity(option) : `Choose ${label.toLowerCase()}`
              }}
            </SelectValue>
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} className="max-h-(--available-height) w-(--anchor-width)">
            {options.map(option => (
              <SelectItem key={option.id} value={option.id} label={option.name} className="[&>[data-slot=select-item-text]]:min-w-0">
                {identity(option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : <p className="text-xs text-muted-foreground">No {label.toLowerCase()} choices configured.</p>}
    </fieldset>
  )
}

export function VoiceCallSettings({ settings, ready, active, onApply }: {
  settings: ReturnType<typeof useVoiceCallSettings>
  ready: boolean
  active?: VoiceCallSelection | null
  onApply?: (selection: VoiceCallSelection) => Promise<void>
}) {
  const [applying, setApplying] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const { provider, providers, speech, engines, source, draft, setDraft, voice, selection, reason } = settings
  const change = !ready && active && selection ? voiceChange(active, selection) : null
  const custom = voice === CUSTOM_VOICE
  const selected = active && !ready ? resolveVoiceCall(settings.catalog, active) : settings
  const directVoice = selected.source?.voices.find(choice => choice.id === selected.voice)?.name ?? selected.selection?.voice
  const summary = [selected.speech?.name ?? selected.provider?.name, directVoice].filter(Boolean).join(" · ")
  const edit = (next: VoiceCallDraft) => {
    setFeedback(null)
    setDraft(next)
  }

  const apply = async () => {
    if (!selection || !onApply || applying) return
    setApplying(true)
    setFeedback(null)
    try {
      await onApply(selection)
      if (change === "reply") setFeedback("The next reply will use this voice.")
    } catch (error) {
      setFeedback(error instanceof Error ? error.message : "Could not change the call voice")
    } finally {
      setApplying(false)
    }
  }

  return (
    <details className="nova-voice-mode__settings nova-voice-stage__settings text-left text-sm">
      <summary className="nova-voice-stage__settings-summary">
        <i className="ph ph-sliders-horizontal text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0">
          <span className="block font-semibold">Call settings</span>
          {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
        </span>
        <i className="ph ph-caret-down ms-auto text-muted-foreground" aria-hidden="true" />
      </summary>
      <div className="nova-voice-stage__fields grid gap-2.5">
        {settings.loading ? <p role="status">Loading call options…</p> : settings.error ? (
          <div>
            <p role="status">{settings.legacy ? "Provider choices are unavailable on this build. Call uses your saved settings." : settings.error}</p>
            <Button variant="ghost" size="sm" onClick={settings.retry}>Reload options</Button>
          </div>
        ) : providers.length === 0 ? (
          <p role="status">No call providers are configured. <a className="underline" href="/extensions" target="_blank" rel="noreferrer">Open Extensions</a></p>
        ) : (
          <>
            <CallReferenceField label="Call provider" type="provider" options={providers} value={provider?.id}
              disabled={applying} onChange={id => edit({ provider: id })} />
            {engines && (
              <CallReferenceField label="Speech provider" type="provider" options={engines} value={speech?.id}
                disabled={applying} onChange={id => edit({ provider: provider?.id, speechProvider: id })} />
            )}
            {source && (
              <>
                {!custom && (
                  <CallReferenceField label="Voice" type={engines ? "voice" : "voice-session-voice"}
                    options={source.voices} value={voice} defaultValue={source.agentVoice}
                    disabled={applying} onChange={id => edit({ ...draft, voice: id, customVoice: "" })} />
                )}
                {custom && (
                  <div className="grid gap-1.5">
                    <Label htmlFor="nova-call-custom-voice">Voice ID</Label>
                    <Input id="nova-call-custom-voice" value={draft.customVoice ?? ""} maxLength={160} disabled={applying}
                      onChange={event => edit({ ...draft, customVoice: event.target.value })} />
                  </div>
                )}
                {source.voices.length > 0 && (
                  <Button variant="ghost" size="sm" className="justify-self-start" disabled={applying}
                    onClick={() => edit({ ...draft, voice: custom ? undefined : CUSTOM_VOICE, customVoice: "" })}>
                    {custom ? "Choose a listed voice" : "Use a voice ID"}
                  </Button>
                )}
              </>
            )}
            {reason && (
              <div className="text-muted-foreground">
                <p role="status">{reason}</p>
                <div className="flex flex-wrap items-center gap-x-2">
                  <a className="underline" href="/extensions/cap-voice-session" target="_blank" rel="noreferrer">Voice Session settings</a>
                  <Button variant="ghost" size="sm" onClick={settings.retry}>Reload options</Button>
                </div>
              </div>
            )}
            {change && change !== "unchanged" && onApply && (
              <Button size="sm" onClick={() => void apply()} disabled={applying || !settings.canCall}>
                {change === "reconnect" ? "Reconnect call" : "Apply to next reply"}
              </Button>
            )}
            {feedback && <p role="status">{feedback}</p>}
          </>
        )}
      </div>
    </details>
  )
}
