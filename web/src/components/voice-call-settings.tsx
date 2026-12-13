import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger,
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
  EntityIdentity, Icon, Input, SettingRow,
  UiEnvironmentProvider, useUiEnvironment,
  useEntityPickerResolution,
} from "@redbamboo/ui"
import { api, ApiError } from "../lib/api"
import { isVisualMode, selectableVisualModes, visualModeLabels, type VoiceVisualMode, type VoiceVisualOptions } from "../lib/voice-visuals"
import { VoiceLanguageMark } from "./voice-language-mark"
import {
  CUSTOM_VOICE, editableVoiceSettings, liveVoiceSettings, rememberedVoice, resolveVoiceCall, validVoiceId, voiceSettingsChanges,
  type LiveVoiceSettings, type VoiceCallCatalog, type VoiceCallDraft, type VoiceCallSelection, type VoiceOption,
} from "../lib/voice-call-options"

const settingsPath = "/api/apps/nova/voice-settings"
const savedEvent = "nova:voice-settings-saved"

export function useVoiceCallSettings(discussionId?: string | null) {
  const path = discussionId === undefined ? settingsPath : discussionId
    ? `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-options` : null
  const [reload, setReload] = useState(0)
  const [loaded, setLoaded] = useState<{ path: string; catalog: VoiceCallCatalog | null; error?: string; legacy?: boolean } | null>(null)
  const refresh = () => setReload(value => value + 1)

  useEffect(() => {
    window.addEventListener(savedEvent, refresh)
    return () => window.removeEventListener(savedEvent, refresh)
  }, [])

  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    void api.get<VoiceCallCatalog>(path, controller.signal).then(
      catalog => {
        if (!controller.signal.aborted) setLoaded({ path, catalog })
      },
      error => {
        if (!controller.signal.aborted) setLoaded({
          path, catalog: null,
          legacy: discussionId != null && error instanceof ApiError && error.status === 404,
          error: error instanceof Error ? error.message : "Could not load Voice settings.",
        })
      },
    )
    return () => controller.abort()
  }, [path, discussionId, reload])

  const current = loaded?.path === path ? loaded : null
  const preferences = editableVoiceSettings(current?.catalog?.settings)
  const choice = resolveVoiceCall(current?.catalog ?? null, preferences)
  const supportsSettings = current?.catalog?.settings != null

  const save = async (patch: ReturnType<typeof voiceSettingsChanges>) => {
    const saved = await api.put<VoiceCallCatalog["settings"]>(settingsPath, patch)
    setLoaded(previous => previous?.path === path && previous.catalog
      ? { ...previous, catalog: { ...previous.catalog, settings: saved } } : previous)
    window.dispatchEvent(new Event(savedEvent))
  }

  return {
    ...choice, catalog: supportsSettings ? current?.catalog ?? null : null, preferences, save,
    avatarMode: preferences.avatarMode ?? "portrait",
    loading: !!path && !current, error: current?.error,
    legacy: current?.legacy || (!!current?.catalog && !supportsSettings),
    canCall: !!current?.legacy || (!!choice.selection && !choice.reason),
    refresh,
    retry: () => { setLoaded(null); refresh() },
  }
}
const inheritOption = "@inherit"

type VoiceChoiceItem = { value: string; content: ReactNode; title?: string; previewAudioUrl?: string }

function VoiceChoice({ label, checked, selected, items, onChange, disabled }: {
  label: string
  checked: string
  selected: ReactNode
  items: VoiceChoiceItem[]
  onChange: (value?: string) => void
  disabled?: boolean
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  const activePreview = useRef<{ value: string; audio: HTMLAudioElement } | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const [previewError, setPreviewError] = useState<string | null>(null)

  const stopPreview = useCallback(() => {
    const audio = activePreview.current?.audio
    activePreview.current = null
    if (!audio) return
    audio.pause()
    audio.removeAttribute("src")
    audio.load()
  }, [])

  useEffect(() => stopPreview, [stopPreview])

  const togglePreview = (item: VoiceChoiceItem, url: string) => {
    const wasPlaying = activePreview.current?.value === item.value
    stopPreview()
    setPlaying(null)
    setPreviewError(null)
    if (wasPlaying) return

    const audio = triggerRef.current?.ownerDocument.createElement("audio")
    if (!audio) return
    const finish = (failed: boolean) => {
      if (activePreview.current?.audio !== audio) return
      stopPreview()
      setPlaying(null)
      if (failed) setPreviewError(item.title ?? item.value)
    }
    activePreview.current = { value: item.value, audio }
    setPlaying(item.value)
    audio.addEventListener("ended", () => finish(false), { once: true })
    audio.addEventListener("error", () => finish(true), { once: true })
    audio.src = url
    void audio.play().catch(() => finish(true))
  }

  return (
    <DropdownMenu modal={false} onOpenChange={(open, details) => {
      if (open) return
      stopPreview()
      setPlaying(null)
      setPreviewError(null)
      if (details.reason === "escape-key") triggerRef.current?.focus({ preventScroll: true })
    }}>
      <DropdownMenuTrigger ref={triggerRef} aria-label={label} disabled={disabled}
        className="nova-voice-settings__select bg-overlay-6 enabled:hover:bg-overlay-10 disabled:opacity-55 focus-visible:ring-2 focus-visible:ring-primary/50">
        {selected}
        <i className="ph-bold ph-caret-down ms-auto shrink-0 text-[10px] text-text-muted" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent finalFocus={triggerRef} align="end" sideOffset={4} aria-label={label}
        className="w-max min-w-[var(--anchor-width)] max-w-[var(--available-width)] max-h-[var(--available-height)] overflow-y-auto">
        <DropdownMenuRadioGroup value={checked} onValueChange={value => onChange(value === inheritOption ? undefined : value)}>
          {items.map(item => {
            const previewUrl = item.previewAudioUrl
            const isPlaying = playing === item.value
            const previewLabel = (isPlaying ? "Stop " : "Play ") + (item.title ?? item.value) + " preview"
            return (
              <div key={item.value} role="presentation" className="flex items-center gap-1">
                <DropdownMenuRadioItem value={item.value} title={item.title} closeOnClick
                  className="min-w-0 flex-1 data-checked:text-primary data-checked:focus:text-primary">
                  {item.content}
                </DropdownMenuRadioItem>
                {previewUrl && (
                  <DropdownMenuItem closeOnClick={false} aria-label={previewLabel} title={previewLabel}
                    data-playing={isPlaying || undefined} onClick={() => togglePreview(item, previewUrl)}
                    className="size-8 shrink-0 justify-center p-0 text-text-muted hover:text-primary data-playing:text-primary">
                    <i className={isPlaying ? "ph-fill ph-stop" : "ph-fill ph-play"} aria-hidden="true" />
                  </DropdownMenuItem>
                )}
              </div>
            )
          })}
        </DropdownMenuRadioGroup>
        {previewError && <p role="status" className="px-2 py-1 text-xs text-destructive">
          Could not play the preview for {previewError}.
        </p>}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

type CallFieldOption = VoiceOption & { unavailableReason?: string | null }

function CallReferenceField({ label, type, options, value, inherited, disabled, defaultValue, allowCustom, onChange }: {
  label: string
  type: "provider" | "voice" | "voice-session-voice"
  options: CallFieldOption[]
  value?: string
  inherited?: string | null
  disabled: boolean
  defaultValue?: string | null
  allowCustom?: boolean
  onChange: (value: string | undefined) => void
}) {
  const referencesFor = (target: typeof type) =>
    options.flatMap(option => (option.entityType ?? type) === target && option.entityId ? [option.entityId] : [])
  const resolved = useEntityPickerResolution({
    type: type === "provider" ? "provider" : "voice",
    references: referencesFor(type === "provider" ? "provider" : "voice"),
  })
  const legacy = useEntityPickerResolution({
    type: "voice-session-voice",
    references: referencesFor("voice-session-voice"),
  })
  const subtitle = (option: CallFieldOption) => option.unavailableReason ? "Needs setup"
    : option.id === defaultValue ? "Default" : undefined
  const resolvedItem = (option: CallFieldOption) => {
    const items = (option.entityType ?? type) === "voice-session-voice" ? legacy : resolved
    const resolution = option.entityId ? items.get(option.entityId) : null
    return resolution?.status === "resolved" ? resolution.item : undefined
  }
  const identity = (option: CallFieldOption, inMenu = false) => {
    const item = resolvedItem(option)
    const description = inMenu && type !== "provider" ? option.description : undefined
    const language = inMenu && type !== "provider" ? option.language : undefined
    return <EntityIdentity entity={item?.entity ?? { id: option.entityId ?? option.id, typeSlug: option.entityType ?? type, name: option.name }}
      visual={item?.visual ?? { src: option.fallbackAvatar ?? undefined,
        icon: type === "provider" ? "ph ph-plugs-connected" : "ph ph-waveform", color: "var(--primary)" }}
      badge={language && <span className="text-[11px] font-normal text-muted-foreground">{language}</span>}
      subtitle={description
        ? <span className="block max-w-[36ch] whitespace-normal leading-snug">{description}</span>
        : subtitle(option)} />
  }

  if (!options.length && !allowCustom) return <span className="text-xs text-muted-foreground">No choices available</span>
  const selected = options.find(entry => entry.id === (value ?? inherited))
  const items = [
    ...(inherited ? [{ value: inheritOption, content: "Use default" }] : []),
    ...options.map(option => ({
      value: option.id, content: identity(option, true), title: option.name,
      previewAudioUrl: type === "provider" ? undefined : resolvedItem(option)?.previewAudioUrl,
    })),
    ...(allowCustom ? [{ value: CUSTOM_VOICE, content: "Enter voice ID" }] : []),
  ]
  return <VoiceChoice label={label} checked={value ?? (inherited ? inheritOption : "")}
    selected={selected ? identity(selected) : `Choose ${label.toLowerCase()}`}
    items={items} disabled={disabled} onChange={onChange} />
}

const replyLanguages = { en: "English", fr: "French", zh: "Chinese", ja: "Japanese", ko: "Korean" }
const listeningLanguages = { auto: "Auto-detect", ...replyLanguages }

function LanguageField({ label, value, inherited, items, onChange, disabled }: {
  label: string
  value?: string
  inherited?: string | null
  items: Readonly<Record<string, string>>
  onChange: (value?: string) => void
  disabled?: boolean
}) {
  const defaultLabel = inherited ? items[inherited] ?? inherited : "Use default"
  const selected = value ?? inherited
  const labelFor = (code: string | null | undefined, text: string) => <span className="nova-voice-settings__option"><VoiceLanguageMark language={code} />{text}</span>
  return <VoiceChoice label={label} checked={value ?? inheritOption} disabled={disabled}
    selected={labelFor(selected, (selected && items[selected]) || defaultLabel)}
    items={[
      { value: inheritOption, content: labelFor(inherited, "Use default") },
      ...Object.entries(items).map(([code, name]) => ({ value: code, content: labelFor(code, name), title: name })),
    ]}
    onChange={onChange} />
}

function VoicePreferencesForm({ draft, catalog, update, retry, avatarModes, inCall, active, activeAvatarMode }: {
  draft: VoiceCallDraft
  catalog: VoiceCallCatalog
  update: (values: VoiceCallDraft) => void
  retry: () => void
  avatarModes: VoiceVisualMode[]
  inCall: boolean
  active?: VoiceCallSelection | null
  activeAvatarMode?: VoiceVisualMode
}) {
  const values = active ? { ...draft, provider: active.provider, speechProvider: active.speechProvider } : draft
  const pipeline = active?.provider === "voice-pipeline"
  const requiresNewCall = Boolean(active && !pipeline)
  const newCallHint = "Available when you start a new call."
  const { provider, providers, engines, source, reason } = resolveVoiceCall(catalog, values)
  const defaultCall = resolveVoiceCall(catalog, {})
  const defaultSpeech = resolveVoiceCall(catalog, { provider: values.provider }).speech
  const defaultVoice = resolveVoiceCall(catalog, { provider: values.provider, speechProvider: values.speechProvider }).voice
  const languageLabel = "Default reply language"
  const custom = values.voice === CUSTOM_VOICE
  const voices = source?.voices ?? []
  const inheritedVoice = defaultVoice === CUSTOM_VOICE ? null : defaultVoice
  const set = (change: VoiceCallDraft) => update({ ...draft, ...change })
  const qualityTiers = catalog.qualityTiers ?? []
  const talkTiers = qualityTiers.filter(tier => provider?.talkQualityTiers?.includes(tier.slug))
  const qualityValue = (slug: string) => {
    const tier = qualityTiers.find(option => option.slug === slug)
    return <>
      <Icon name={tier?.icon} aria-hidden="true" className="size-4 shrink-0"
        style={tier?.color ? { color: tier.color } : undefined} />
      <span className="min-w-0 truncate">{tier?.label ?? slug}</span>
    </>
  }
  const discussionQuality = catalog.discussionQualityTier
  const canSetTalkQuality = talkTiers.length > 0 || (provider?.talkQualityTiers != null && values.talkQualityTier != null)
  const talkQuality = values.talkQualityTier ?? (talkTiers.some(tier => tier.slug === "fast") ? "fast" : undefined)

  return (
    <div className="nova-voice-settings__groups">
      <section className="nova-voice-settings__group" aria-label="Language">
        <h3><i className="ph ph-translate" aria-hidden="true" />Language</h3>
        <SettingRow label={languageLabel} hint={requiresNewCall ? newCallHint
          : pipeline ? "Used for the next spoken reply and saved for future replies." : "Used for replies in chat and calls."}>
          <LanguageField label={languageLabel} items={replyLanguages} disabled={requiresNewCall}
            value={requiresNewCall ? active?.language : values.language}
            onChange={language => set({ language })} />
        </SettingRow>
        {provider?.defaultListeningLanguage && (
          <SettingRow label="Listening language" hint={requiresNewCall ? newCallHint
            : "Used to recognize what you say. Auto-detect follows the language you speak."}>
            <LanguageField label="Listening language" items={listeningLanguages} disabled={requiresNewCall}
              value={requiresNewCall ? active?.listeningLanguage : values.listeningLanguage} inherited={provider.defaultListeningLanguage}
              onChange={listeningLanguage => set({ listeningLanguage })} />
          </SettingRow>
        )}
      </section>
      <section className="nova-voice-settings__group" aria-label="Call audio">
        <h3><i className="ph ph-headphones" aria-hidden="true" />Call audio</h3>
        <SettingRow label="Call provider" hint={active ? "The connection uses this provider until the call ends." : "Handles the connection and microphone."}>
          <CallReferenceField label="Call provider" type="provider" options={providers} value={values.provider}
            inherited={defaultCall.provider?.id} disabled={!!active}
            onChange={provider => set({ provider, speechProvider: undefined, voice: provider ? rememberedVoice(catalog, provider) : undefined, customVoice: undefined })} />
        </SettingRow>
        {engines && (
          <SettingRow label="Speech provider" hint={active ? newCallHint : "Turns replies into audio."}>
            <CallReferenceField label="Speech provider" type="provider" options={engines} value={values.speechProvider}
              inherited={defaultSpeech?.id} disabled={!!active}
              onChange={speechProvider => set({ speechProvider, voice: speechProvider ? rememberedVoice(catalog, values.provider, speechProvider) : undefined, customVoice: undefined })} />
          </SettingRow>
        )}
        {source && (
          <>
            <SettingRow label="Voice" hint={requiresNewCall ? newCallHint : pipeline ? "Applies to the next spoken reply." : undefined}>
              {custom && !requiresNewCall ? <Input aria-label="Voice ID" value={values.customVoice ?? ""} maxLength={160}
                className="nova-voice-settings__select"
                onChange={event => set({ customVoice: event.target.value })} /> :
                <CallReferenceField label="Voice" type={engines ? "voice" : "voice-session-voice"}
                  options={values.voice && !voices.some(option => option.id === values.voice)
                    ? [...voices, { id: values.voice, name: values.voice }] : voices}
                  value={requiresNewCall ? active?.voice : values.voice} inherited={inheritedVoice} defaultValue={inheritedVoice}
                  disabled={requiresNewCall} allowCustom onChange={voice => set({
                    voice, customVoice: undefined,
                    ...(voice && { provider: provider?.id, speechProvider: engines ? source.id : undefined }),
                  })} />}
            </SettingRow>
            {custom && !requiresNewCall && <Button variant="ghost" size="sm"
              onClick={() => set({ voice: undefined, customVoice: undefined })}>
              Use default voice
            </Button>}
          </>
        )}
      </section>
      {((inCall && discussionQuality) || canSetTalkQuality) && (
        <section className="nova-voice-settings__group" aria-label="Inference quality">
          <h3><i className="ph ph-brain" aria-hidden="true" />Inference quality</h3>
          {inCall && discussionQuality && (
            <SettingRow label="Discussion quality" hint="Used when the discussion takes over a request.">
              <Button type="button" variant="ghost" disabled
                className="nova-voice-settings__select justify-start bg-overlay-6 text-muted-foreground disabled:opacity-100">
                <span className="sr-only">Discussion quality </span>
                {qualityValue(discussionQuality)}
              </Button>
            </SettingRow>
          )}
          {canSetTalkQuality && (
            <SettingRow label="Talk quality" hint="Used for direct spoken replies. Applies to the next call.">
              <VoiceChoice label="Talk quality" disabled={!!active} checked={values.talkQualityTier ?? inheritOption}
                selected={talkQuality ? qualityValue(talkQuality) : "Provider default"}
                items={[
                  { value: inheritOption, content: "Use default" },
                  ...talkTiers.map(tier => ({ value: tier.slug, content: qualityValue(tier.slug), title: tier.label })),
                ]}
                onChange={talkQualityTier => set({ talkQualityTier })} />
            </SettingRow>
          )}
        </section>
      )}
      <AvatarPreference value={values.avatarMode} modes={avatarModes} activeMode={active ? activeAvatarMode : undefined}
        onChange={avatarMode => set({ avatarMode })} />
      {reason && <div role="status" className="text-sm text-muted-foreground">
        {reason} {inCall && <a className="underline" href="/extensions/cap-voice-session" target="_blank" rel="noreferrer">Voice Session settings</a>}
        <Button variant="ghost" size="sm" onClick={retry}>Reload options</Button>
      </div>}
    </div>
  )
}

function forSave(values: VoiceCallDraft): VoiceCallDraft {
  if (values.voice !== CUSTOM_VOICE) return values
  const voice = values.customVoice?.trim()
  if (!validVoiceId(voice)) throw new Error("Enter a valid voice ID.")
  return { ...values, voice }
}

const avatarDescriptions: Record<VoiceVisualMode, string> = {
  portrait: "Shows the current portrait. Audio plays directly.",
  liveportrait: "Shows facial expressions during replies. Audio plays directly.",
}

function AvatarPreference({ value, modes, onChange, activeMode }: {
  value?: VoiceVisualMode
  modes: VoiceVisualMode[]
  activeMode?: VoiceVisualMode
  onChange: (mode?: VoiceVisualMode) => void
}) {
  const mode = value ?? "portrait"
  const unavailable = mode !== "portrait" && !modes.includes(mode)
  const description = unavailable ? "Leaf Voice uses Portrait while this renderer is unavailable." : avatarDescriptions[mode]
  const current = activeMode && activeMode !== mode ? ` This call is using ${visualModeLabels[activeMode]}.` : ""
  const choices = (["portrait", "liveportrait"] as const)
    .filter(choice => choice === "portrait" || choice === mode || modes.includes(choice))

  return (
    <section className="nova-voice-settings__group" aria-label="Avatar">
      <h3><i className="ph ph-user-circle" aria-hidden="true" />Avatar</h3>
      <SettingRow label="Avatar mode" hint={description + current}>
        <VoiceChoice label="Avatar mode" checked={mode}
          selected={visualModeLabels[mode]}
          items={[
            ...choices.map(choice => ({
              value: choice, title: visualModeLabels[choice],
              content: <span className="grid gap-1">
                <span>{visualModeLabels[choice]}</span>
                <span className="max-w-60 whitespace-normal text-xs text-muted-foreground">{avatarDescriptions[choice]}</span>
              </span>,
            })),
          ]}
          onChange={choice => onChange(isVisualMode(choice) ? choice : undefined)} />
      </SettingRow>
    </section>
  )
}

type CallSettings = ReturnType<typeof useVoiceCallSettings>

function useVoiceSettingsEditor(settings: CallSettings) {
  const [edited, setEdited] = useState<{ baseline: VoiceCallDraft; values: VoiceCallDraft } | null>(null)
  const [working, setWorking] = useState(false)
  const busy = useRef(false)
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean } | null>(null)
  const draft = edited?.values ?? settings.preferences
  const baseline = edited?.baseline ?? settings.preferences
  const dirty = Object.keys(voiceSettingsChanges(baseline, draft)).length > 0
    || baseline.customVoice !== draft.customVoice

  const reset = () => { setEdited(null); setFeedback(null) }
  const update = (values: VoiceCallDraft) => {
    setFeedback(null)
    setEdited(previous => ({ baseline: previous?.baseline ?? settings.preferences, values }))
  }
  const run = async (action: () => Promise<void>, fallback: string) => {
    if (busy.current) return
    busy.current = true
    setWorking(true)
    setFeedback(null)
    try { await action() }
    catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : fallback, error: true })
    } finally {
      busy.current = false
      setWorking(false)
    }
  }
  const save = (onSaved?: () => void, apply?: (values: VoiceCallDraft, changes: ReturnType<typeof voiceSettingsChanges>) => Promise<string | undefined>) =>
    run(async () => {
      const values = forSave(draft)
      const changes = voiceSettingsChanges(baseline, values)
      const notice = await apply?.(values, changes)
      await settings.save(changes)
      setEdited(null)
      if (onSaved) onSaved()
      else setFeedback({ message: notice ?? "Voice settings saved." })
    }, "Could not save Voice settings.")
  return { draft, dirty, working, feedback, reset, update, save, run, setFeedback }
}

function VoiceSettingsFields({ settings, editor, modes, inCall = false, active, activeAvatarMode }: {
  settings: CallSettings
  editor: ReturnType<typeof useVoiceSettingsEditor>
  modes: VoiceVisualMode[]
  inCall?: boolean
  active?: VoiceCallSelection | null
  activeAvatarMode?: VoiceVisualMode
}) {
  if (settings.catalog) return <fieldset disabled={editor.working} className="min-w-0">
    <VoicePreferencesForm catalog={settings.catalog} draft={editor.draft}
      update={editor.update} retry={settings.retry} avatarModes={modes} inCall={inCall} active={active}
      activeAvatarMode={activeAvatarMode} />
  </fieldset>
  if (settings.loading) return <p role="status">Loading Voice settings…</p>
  if (!settings.error && !settings.legacy) return null
  return (
    <div>
      <p role="status">{settings.legacy ? "Voice settings require a newer Nova build." : settings.error}</p>
      {!settings.legacy && <Button variant="ghost" size="sm" onClick={settings.retry}>Reload options</Button>}
    </div>
  )
}

function VoiceSettingsFeedback({ feedback }: { feedback: ReturnType<typeof useVoiceSettingsEditor>["feedback"] }) {
  return feedback && <p role={feedback.error ? "alert" : "status"}
    className={feedback.error ? "text-destructive" : "text-muted-foreground"}>{feedback.message}</p>
}

export function VoiceSessionSettingsPanel() {
  const settings = useVoiceCallSettings()
  const editor = useVoiceSettingsEditor(settings)
  const [modes, setModes] = useState<VoiceVisualMode[]>([])

  useEffect(() => {
    const controller = new AbortController()
    void api.get<VoiceVisualOptions>("/api/apps/nova/voice-visuals", controller.signal)
      .then(result => { if (!controller.signal.aborted) setModes(selectableVisualModes(result)) }, () => {})
    return () => controller.abort()
  }, [])

  return (
    <section aria-labelledby="nova-voice-settings-heading" className="nova-voice-settings__page">
      <h2 id="nova-voice-settings-heading" className="text-base font-semibold">Voice settings</h2>
      <VoiceSettingsFields settings={settings} editor={editor} modes={modes} />
      <div className="flex flex-wrap items-center justify-end gap-3">
        <VoiceSettingsFeedback feedback={editor.feedback} />
        <Button disabled={editor.working || !settings.catalog || !editor.dirty} onClick={() => void editor.save()}>Save changes</Button>
      </div>
    </section>
  )
}

export function VoiceCallSettings({ settings, agentName, avatarUrl, ready, disabled, active, activeAvatarMode, onApply,
  visualModes = [] }: {
  settings: CallSettings
  agentName: string
  avatarUrl?: string | null
  ready: boolean
  disabled?: boolean
  active?: VoiceCallSelection | null
  activeAvatarMode?: VoiceVisualMode
  onApply?: (settings: LiveVoiceSettings) => Promise<string | undefined>
  visualModes?: VoiceVisualMode[]
}) {
  const [open, setOpen] = useState(false)
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const editor = useVoiceSettingsEditor(settings)
  const environment = useUiEnvironment()

  const changeOpen = (next: boolean) => {
    if (editor.working) return
    editor.reset()
    if (next) settings.refresh()
    setOpen(next)
  }
  const save = () => editor.save(ready ? () => setOpen(false) : undefined, async (values, changes) => {
    if (!active || !settings.catalog || !onApply) return
    const update = liveVoiceSettings(settings.catalog, active, values, changes)
    if (Object.keys(update).length) return await onApply(update)
  })

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<Button type="button" variant="ghost" size="icon-sm" disabled={disabled}
        aria-label={`Voice settings for ${agentName}`} title="Voice settings" />}>
        <i className="ph ph-sliders-horizontal text-base" aria-hidden="true" />
      </DialogTrigger>
      <DialogContent className="nova-voice-settings">
        <div className="nova-voice-settings__identity">
          {avatarUrl && <img src={avatarUrl} alt="" />}
          <div>
            <DialogTitle>Voice settings</DialogTitle>
            <DialogDescription>{active ? "Save changes for this call and future calls." : "Applies to all your discussions."}</DialogDescription>
          </div>
        </div>
        <UiEnvironmentProvider document={environment.document} portalContainer={portal ?? environment.portalContainer}>
          <div className="nova-voice-settings__scroll">
            <VoiceSettingsFields settings={settings} editor={editor} modes={visualModes} inCall active={active}
              activeAvatarMode={activeAvatarMode} />
          </div>
          <div ref={setPortal} />
        </UiEnvironmentProvider>
        <VoiceSettingsFeedback feedback={editor.feedback} />
        <DialogFooter className="nova-voice-settings__footer">
          <Button variant="ghost" disabled={editor.working} onClick={() => changeOpen(false)}>Cancel</Button>
          <Button disabled={disabled || editor.working || !settings.catalog || !editor.dirty}
            onClick={() => void save()}>Save changes</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
