import { useEffect, useId, useRef, useState, type ReactNode } from "react"
import {
  Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger,
  DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger,
  EntityIdentity, Input, SettingRow,
  Tabs, TabsContent, TabsList, TabsTrigger, UiEnvironmentProvider, useUiEnvironment,
  useEntityPickerResolution,
} from "@redbamboo/ui"
import { api, ApiError } from "../lib/api"
import { visualModeLabels, type VoiceVisualMode } from "../lib/voice-visuals"
import { VoiceLanguageMark } from "./voice-language-mark"
import {
  CUSTOM_VOICE, inheritVoicePreferences, resolveVoiceCall, validVoiceId, voiceChange,
  type VoiceCallCatalog, type VoiceCallDraft, type VoiceCallSelection, type VoiceOption, type VoicePreferenceScopes,
} from "../lib/voice-call-options"

const emptyPreferences: VoicePreferenceScopes = { discussion: {}, agent: {} }
const keys = ["language", "listeningLanguage", "provider", "speechProvider", "voice"] as const
type PreferenceScope = keyof VoicePreferenceScopes

function editablePreferences(data: VoicePreferenceScopes | undefined | null): VoicePreferenceScopes {
  const clean = (draft: VoiceCallDraft) =>
    Object.fromEntries(keys.flatMap(key => draft[key] == null ? [] : [[key, draft[key]]]))
  return data ? { discussion: clean(data.discussion), agent: clean(data.agent) } : emptyPreferences
}

function preferencesEqual(a: VoiceCallDraft, b: VoiceCallDraft) {
  return keys.every(key => (a[key] ?? null) === (b[key] ?? null))
}

export function useVoiceCallSettings(discussionId: string | null) {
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
  const preferences = editablePreferences(current?.catalog?.preferences)
  const choice = resolveVoiceCall(current?.catalog ?? null, inheritVoicePreferences(preferences.agent, preferences.discussion))

  const save = async (draft: VoicePreferenceScopes) => {
    if (!discussionId) return
    const base = `/api/apps/nova/discussions/${encodeURIComponent(discussionId)}/voice-preferences`
    for (const scope of ["agent", "discussion"] as const) {
      if (preferencesEqual(preferences[scope], draft[scope])) continue
      const body = Object.fromEntries(keys.map(key => [key, draft[scope][key] ?? null]))
      const saved = await api.put<VoiceCallDraft>(`${base}/${scope}`, body)
      setLoaded(previous => {
        if (previous?.id !== discussionId || !previous.catalog) return previous
        const old = editablePreferences(previous.catalog.preferences)
        return { ...previous, catalog: { ...previous.catalog, preferences: { ...old, [scope]: saved } } }
      })
    }
  }

  return {
    ...choice, catalog: current?.catalog ?? null, preferences, save,
    loading: !!discussionId && !current, error: current?.error, legacy: current?.legacy,
    canCall: !!current?.legacy || (!!choice.selection && !choice.reason),
    retry: () => { setLoaded(null); setReload(value => value + 1) },
  }
}
const inheritOption = "@inherit"

function VoiceChoice({ label, checked, selected, items, onChange, disabled }: {
  label: string
  checked: string
  selected: ReactNode
  items: { value: string; content: ReactNode; title?: string }[]
  onChange: (value?: string) => void
  disabled?: boolean
}) {
  const triggerRef = useRef<HTMLButtonElement>(null)
  return (
    <DropdownMenu modal={false} onOpenChange={(open, details) => {
      if (!open && details.reason === "escape-key") triggerRef.current?.focus({ preventScroll: true })
    }}>
      <DropdownMenuTrigger ref={triggerRef} aria-label={label} disabled={disabled}
        className="nova-voice-settings__select bg-overlay-6 enabled:hover:bg-overlay-10 focus-visible:ring-2 focus-visible:ring-primary/50">
        {selected}
        <i className="ph-bold ph-caret-down ms-auto shrink-0 text-[10px] text-text-muted" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent finalFocus={triggerRef} align="end" sideOffset={4} aria-label={label}
        className="w-max min-w-[var(--anchor-width)] max-w-[var(--available-width)] max-h-[var(--available-height)] overflow-y-auto">
        <DropdownMenuRadioGroup value={checked} onValueChange={value => onChange(value === inheritOption ? undefined : value)}>
          {items.map(item => (
            <DropdownMenuRadioItem key={item.value} value={item.value} title={item.title} closeOnClick
              className="data-checked:text-primary data-checked:focus:text-primary">
              {item.content}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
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

  if (!options.length && !allowCustom) return <span className="text-xs text-muted-foreground">No choices available</span>
  const selected = options.find(entry => entry.id === (value ?? inherited))
  const items = [
    ...(inherited ? [{ value: inheritOption, content: "Use default" }] : []),
    ...options.map(option => ({ value: option.id, content: identity(option), title: option.name })),
    ...(allowCustom ? [{ value: CUSTOM_VOICE, content: "Enter voice ID" }] : []),
  ]
  return <VoiceChoice label={label} checked={value ?? (inherited ? inheritOption : "")}
    selected={selected ? identity(selected) : `Choose ${label.toLowerCase()}`}
    items={items} disabled={disabled} onChange={onChange} />
}

const replyLanguages = { en: "English", fr: "French", zh: "Chinese", ja: "Japanese", ko: "Korean" }
const listeningLanguages = { auto: "Auto-detect", ...replyLanguages }

function LanguageField({ label, value, inherited, items, onChange }: {
  label: string
  value?: string
  inherited?: string | null
  items: Readonly<Record<string, string>>
  onChange: (value?: string) => void
}) {
  const defaultLabel = inherited ? items[inherited] ?? inherited : "Use default"
  const selected = value ?? inherited
  const labelFor = (code: string | null | undefined, text: string) => <span className="nova-voice-settings__option"><VoiceLanguageMark language={code} />{text}</span>
  return <VoiceChoice label={label} checked={value ?? inheritOption}
    selected={labelFor(selected, (selected && items[selected]) || defaultLabel)}
    items={[
      { value: inheritOption, content: labelFor(inherited, "Use default") },
      ...Object.entries(items).map(([code, name]) => ({ value: code, content: labelFor(code, name), title: name })),
    ]}
    onChange={onChange} />
}

function VoicePreferencesForm({ scope, draft, catalog, update, retry }: {
  scope: PreferenceScope
  draft: VoicePreferenceScopes
  catalog: VoiceCallCatalog
  update: (scope: PreferenceScope, change: VoiceCallDraft) => void
  retry: () => void
}) {
  const values = draft[scope]
  const isDiscussion = scope === "discussion"
  const effective = isDiscussion ? inheritVoicePreferences(draft.agent, values) : values
  const { provider, providers, speech, engines, source, voice, reason } = resolveVoiceCall(catalog, effective)
  const inheritedChoices = resolveVoiceCall(catalog, isDiscussion ? draft.agent : {})
  const languageLabel = isDiscussion ? "Discussion language" : "Default reply language"
  const inheritedLanguage = isDiscussion ? draft.agent.language : undefined
  const inheritedListening = (isDiscussion ? draft.agent.listeningLanguage : undefined) ?? provider?.defaultListeningLanguage
  const custom = values.voice === CUSTOM_VOICE
  const voices = source?.voices ?? []
  const inheritedVoice = voice === CUSTOM_VOICE ? null : voice
  const voiceIsDefault = isDiscussion && values.voice === undefined
    && (draft.agent.voice === voice || source?.agentVoice === voice)
  const set = (change: VoiceCallDraft) => update(scope, { ...values, ...change })

  return (
    <div className="nova-voice-settings__groups">
      <section className="nova-voice-settings__group" aria-label="Language">
        <h3><i className="ph ph-translate" aria-hidden="true" />Language</h3>
        <SettingRow label={languageLabel} hint={isDiscussion
          ? "Used for replies in chat and calls." : "Used by discussions that follow this agent’s defaults."}>
          <LanguageField label={languageLabel} items={replyLanguages} value={values.language}
            inherited={inheritedLanguage} onChange={language => set({ language })} />
        </SettingRow>
        {provider?.defaultListeningLanguage && (
          <SettingRow label="Listening language" hint="Auto-detect lets you switch languages as you speak.">
            <LanguageField label="Listening language" items={listeningLanguages}
              value={values.listeningLanguage} inherited={inheritedListening}
              onChange={listeningLanguage => set({ listeningLanguage })} />
          </SettingRow>
        )}
      </section>
      <section className="nova-voice-settings__group" aria-label="Call audio">
        <h3><i className="ph ph-headphones" aria-hidden="true" />Call audio</h3>
        <SettingRow label="Call provider" hint="Handles the connection and microphone.">
          <CallReferenceField label="Call provider" type="provider" options={providers} value={values.provider}
            inherited={inheritedChoices.provider?.id} disabled={false}
            onChange={provider => set({ provider, speechProvider: undefined, voice: undefined, customVoice: undefined })} />
        </SettingRow>
        {engines && (
          <SettingRow label="Speech provider" hint="Turns replies into audio.">
            <CallReferenceField label="Speech provider" type="provider" options={engines} value={values.speechProvider}
              inherited={speech?.id} disabled={false}
              onChange={speechProvider => set({ speechProvider, voice: undefined, customVoice: undefined })} />
          </SettingRow>
        )}
        {source && (
          <>
            <SettingRow label="Voice" hint={voiceIsDefault ? "Uses the voice saved for this agent." : undefined}>
              {custom ? <Input aria-label="Voice ID" value={values.customVoice ?? ""} maxLength={160}
                className="nova-voice-settings__select"
                onChange={event => set({ customVoice: event.target.value })} /> :
                <CallReferenceField label="Voice" type={engines ? "voice" : "voice-session-voice"}
                  options={voices.some(option => option.id === voice) || !inheritedVoice
                    ? voices : [...voices, { id: inheritedVoice, name: inheritedVoice }]}
                  value={values.voice} inherited={inheritedVoice} defaultValue={source.agentVoice}
                  disabled={false} allowCustom onChange={voice => set({ voice, customVoice: undefined })} />}
            </SettingRow>
            {custom && <Button variant="ghost" size="sm"
              onClick={() => set({ voice: undefined, customVoice: undefined })}>
              Use default voice
            </Button>}
          </>
        )}
      </section>
      {reason && <div role="status" className="text-sm text-muted-foreground">
        {reason} <a className="underline" href="/extensions/cap-voice-session" target="_blank" rel="noreferrer">Voice Session extensions</a>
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
  liveportrait: "Creates expressions from what Nova says. Audio plays directly.",
  locavatar: "Animates the portrait as Nova speaks. Adds about 2 seconds of audio delay to keep speech and video in sync.",
}

function AvatarModeChoices({ modes, value, disabled, onChange }: {
  modes: VoiceVisualMode[]
  value: VoiceVisualMode
  disabled: boolean
  onChange: (mode: VoiceVisualMode) => void
}) {
  const id = useId()
  return (
    <fieldset disabled={disabled} className="min-w-0">
      <legend className="sr-only">Avatar mode</legend>
      {modes.map(mode => {
        const choice = id + "-" + mode
        return (
          <label key={mode} className="flex items-start gap-3 border-b border-border-subtle py-3 last:border-0">
            <input type="radio" name={id} checked={mode === value} onChange={() => onChange(mode)}
              aria-labelledby={choice} aria-describedby={choice + "-description"}
              className="mt-1 size-4 shrink-0 accent-primary" />
            <span className="grid gap-1">
              <span id={choice} className="text-sm font-medium">{visualModeLabels[mode]}</span>
              <span id={choice + "-description"} className="text-xs leading-relaxed text-muted-foreground">
                {avatarDescriptions[mode]}
              </span>
            </span>
          </label>
        )
      })}
    </fieldset>
  )
}

export function VoiceCallSettings({ settings, agentName, avatarUrl, discussionName, ready, disabled, active, onApply,
  visualMode, visualModes, onChooseVisualMode }: {
  settings: ReturnType<typeof useVoiceCallSettings>
  agentName: string
  avatarUrl?: string | null
  discussionName?: string | null
  ready: boolean
  disabled?: boolean
  active?: VoiceCallSelection | null
  onApply?: (selection: VoiceCallSelection) => Promise<void>
  visualMode?: VoiceVisualMode
  visualModes?: VoiceVisualMode[]
  onChooseVisualMode?: (mode: VoiceVisualMode) => void
}) {
  const [open, setOpen] = useState(false)
  const [portal, setPortal] = useState<HTMLDivElement | null>(null)
  const [edited, setEdited] = useState<VoicePreferenceScopes | null>(null)
  const [editedVisual, setEditedVisual] = useState<VoiceVisualMode | null>(null)
  const [working, setWorking] = useState(false)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [feedbackIsError, setFeedbackIsError] = useState(false)
  const environment = useUiEnvironment()
  const { catalog, preferences, selection, canCall } = settings
  const draft = edited ?? preferences
  const audioDirty = !preferencesEqual(draft.agent, preferences.agent)
    || !preferencesEqual(draft.discussion, preferences.discussion)
  const avatarModes = (["portrait", "liveportrait", "locavatar"] as const)
    .filter(mode => mode === "portrait" || visualModes?.includes(mode))
  const avatarAvailable = avatarModes.length > 1 && !!onChooseVisualMode
  const savedAvatar = visualMode && avatarModes.includes(visualMode) ? visualMode : "portrait"
  const selectedAvatar = editedVisual && avatarModes.includes(editedVisual) ? editedVisual : savedAvatar
  const avatarDirty = avatarAvailable && ready && selectedAvatar !== savedAvatar
  const dirty = audioDirty || avatarDirty
  const change = !ready && active && selection ? voiceChange(active, selection) : null

  const changeOpen = (next: boolean) => {
    if (working) return
    if (next) {
      setEdited(null)
      setEditedVisual(null)
    }
    setFeedback(null)
    setOpen(next)
  }
  const update = (scope: PreferenceScope, values: VoiceCallDraft) => {
    setFeedback(null)
    setEdited(previous => ({ ...(previous ?? preferences), [scope]: values }))
  }
  const save = async () => {
    if (working) return
    setWorking(true)
    setFeedback(null)
    try {
      if (audioDirty) {
        const saved = { discussion: forSave(draft.discussion), agent: forSave(draft.agent) }
        await settings.save(saved)
      }
      if (avatarDirty) onChooseVisualMode?.(selectedAvatar)
      setEdited(null)
      setEditedVisual(null)
      if (ready) setOpen(false)
      else {
        setFeedbackIsError(false)
        setFeedback("Saved for future calls.")
      }
    } catch (error) {
      setFeedbackIsError(true)
      setFeedback(error instanceof Error ? error.message : "Could not save Voice settings.")
    } finally { setWorking(false) }
  }
  const apply = async () => {
    if (!selection || !onApply || working) return
    setWorking(true)
    setFeedback(null)
    try {
      await onApply(selection)
      setFeedbackIsError(false)
      if (change === "reply") setFeedback("The next reply will use this voice.")
    } catch (error) {
      setFeedbackIsError(true)
      setFeedback(error instanceof Error ? error.message : "Could not change this call.")
    } finally { setWorking(false) }
  }

  const catalogStatus = settings.loading ? <p role="status">Loading Voice settings…</p> : settings.error ? (
    <div>
      <p role="status">{settings.legacy ? "Voice settings require a newer Nova build." : settings.error}</p>
      {!settings.legacy && <Button variant="ghost" size="sm" onClick={settings.retry}>Reload options</Button>}
    </div>
  ) : null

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
            <DialogDescription>{agentName}</DialogDescription>
          </div>
        </div>
        <UiEnvironmentProvider document={environment.document} portalContainer={portal ?? environment.portalContainer}>
          {catalog || avatarAvailable ? (
            <Tabs defaultValue="discussion" className="nova-voice-settings__tabs">
              <TabsList variant="settings">
                <TabsTrigger value="discussion"><i className="ph ph-chat-circle" aria-hidden="true" />This discussion</TabsTrigger>
                {catalog && <TabsTrigger value="agent"><i className="ph ph-user-circle" aria-hidden="true" />{agentName} defaults</TabsTrigger>}
                {avatarAvailable && <TabsTrigger value="avatar">Avatar</TabsTrigger>}
              </TabsList>
              <TabsContent value="discussion">
                {discussionName && <p className="nova-voice-settings__scope"><i className="ph ph-chat-circle-text" aria-hidden="true" />{discussionName}</p>}
                {catalog ? <VoicePreferencesForm scope="discussion" draft={draft} catalog={catalog}
                  update={update} retry={settings.retry} /> : catalogStatus}
              </TabsContent>
              {catalog && <TabsContent value="agent">
                <p className="nova-voice-settings__scope">Used when a discussion follows {agentName}’s defaults.</p>
                <VoicePreferencesForm scope="agent" draft={draft} catalog={catalog} update={update} retry={settings.retry} />
              </TabsContent>}
              {avatarAvailable && <TabsContent value="avatar">
                <p className="nova-voice-settings__scope">{ready ? "Saved for calls on this device." : "Choose a mode before starting a call."}</p>
                <AvatarModeChoices modes={avatarModes} value={selectedAvatar} disabled={!ready || working}
                  onChange={setEditedVisual} />
              </TabsContent>}
            </Tabs>
          ) : catalogStatus}
          <div ref={setPortal} />
        </UiEnvironmentProvider>
        {feedback && <p role={feedbackIsError ? "alert" : "status"} className={feedbackIsError ? "text-destructive" : "text-muted-foreground"}>{feedback}</p>}
        <DialogFooter className="nova-voice-settings__footer">
          <Button variant="ghost" disabled={working} onClick={() => changeOpen(false)}>Cancel</Button>
          {change && change !== "unchanged" && onApply && (
            <Button variant="outline" disabled={working || dirty || !canCall} onClick={() => void apply()}>
              {change === "reconnect" ? "Reconnect call" : "Apply to next reply"}
            </Button>
          )}
          <Button disabled={working || !dirty || (audioDirty && !catalog)} onClick={() => void save()}>Save changes</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
