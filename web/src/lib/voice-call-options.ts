import type { VoiceVisualMode } from "./voice-visuals"

export interface VoiceCallSelection {
  provider: string
  speechProvider?: string
  voice?: string
  language?: string
  listeningLanguage?: string
}

export interface VoiceOption {
  id: string
  name: string
  entityId?: string | null
  entityType?: "voice" | "voice-session-voice" | null
  language?: string | null
  description?: string | null
  fallbackAvatar?: string | null
}

interface VoiceChoices extends VoiceOption {
  unavailableReason?: string | null
  defaultVoice?: string | null
  agentVoice?: string | null
  voices: VoiceOption[]
}

export interface CallProvider extends VoiceChoices {
  defaultListeningLanguage?: string | null
  defaultSpeechProvider?: string | null
  speechProviders?: VoiceChoices[] | null
  talkQualityTiers?: string[] | null
}

export interface VoiceCallCatalog {
  defaultProvider?: string | null
  providers: CallProvider[]
  settings?: (VoiceCallDraft & { voiceByProvider?: Record<string, string> | null }) | null
  discussionQualityTier?: string | null
  qualityTiers?: { slug: string; label: string; icon?: string | null; color?: string | null }[] | null
}

export interface VoiceCallDraft {
  provider?: string
  speechProvider?: string
  voice?: string
  customVoice?: string
  language?: string
  listeningLanguage?: string
  avatarMode?: VoiceVisualMode
  talkQualityTier?: string
}

const settingFields = ["language", "listeningLanguage", "provider", "speechProvider", "voice", "avatarMode", "talkQualityTier"] as const

export function editableVoiceSettings(values?: VoiceCallDraft | null): VoiceCallDraft {
  return Object.fromEntries(settingFields.flatMap(key => values?.[key] == null ? [] : [[key, values[key]]]))
}

export function voiceSettingsChanges(before: VoiceCallDraft, after: VoiceCallDraft) {
  return Object.fromEntries(settingFields.flatMap(key =>
    (before[key] ?? null) === (after[key] ?? null) ? [] : [[key, after[key] ?? null]]
  ))
}

export const CUSTOM_VOICE = "/custom"
export const validVoiceId = (id: string | undefined) => !!id && /^[A-Za-z0-9_.:-]{1,160}$/.test(id)

export function resolveVoiceCall(catalog: VoiceCallCatalog | null, draft: VoiceCallDraft) {
  const providers = catalog?.providers ?? []
  const provider = providers.find(option => option.id === (draft.provider ?? catalog?.defaultProvider)) ?? providers[0]
  const engines = provider?.speechProviders
  const speech = engines?.find(option => option.id === (draft.speechProvider ?? provider.defaultSpeechProvider)) ?? engines?.[0]
  const missing = draft.provider && draft.provider !== provider?.id ? "The saved call provider is unavailable. Choose another."
    : draft.speechProvider && draft.speechProvider !== speech?.id ? "The saved speech provider is unavailable. Choose another."
    : undefined
  const source = engines ? speech : provider
  const voice = draft.voice ?? source?.agentVoice ?? source?.defaultVoice ?? source?.voices[0]?.id ?? CUSTOM_VOICE
  const voiceId = voice === CUSTOM_VOICE ? draft.customVoice?.trim() : voice
  const selection: VoiceCallSelection | undefined = provider && (!engines || speech) && validVoiceId(voiceId)
    ? { provider: provider.id, speechProvider: speech?.id, voice: voiceId,
        ...(draft.language && { language: draft.language }),
        ...(provider.defaultListeningLanguage && draft.listeningLanguage && { listeningLanguage: draft.listeningLanguage }),
      } : undefined
  return { providers, provider, engines, speech, source, voice, selection,
    reason: missing ?? provider?.unavailableReason ?? speech?.unavailableReason }
}

export function rememberedVoice(catalog: VoiceCallCatalog, provider?: string, speechProvider?: string) {
  const source = resolveVoiceCall(catalog, { provider, speechProvider }).source
  const remembered = source && catalog.settings?.voiceByProvider?.[source.id]
  return remembered && source.voices.some(voice => voice.id === remembered) ? remembered : undefined
}

export interface LiveVoiceSettings {
  voice?: string
  replyLanguage?: string
  listeningLanguage?: string
  avatarMode?: VoiceVisualMode
}

export function liveVoiceSettings(catalog: VoiceCallCatalog, active: VoiceCallSelection, draft: VoiceCallDraft,
  changed: ReturnType<typeof voiceSettingsChanges>): LiveVoiceSettings {
  const update: LiveVoiceSettings = {}
  if ("avatarMode" in changed) update.avatarMode = draft.avatarMode ?? "portrait"
  if (active.provider !== "voice-pipeline") return update
  if ("language" in changed) update.replyLanguage = draft.language ?? ""
  if ("listeningLanguage" in changed) update.listeningLanguage = draft.listeningLanguage ?? ""
  if ("voice" in changed) {
    const selection = resolveVoiceCall(catalog, {
      ...draft, provider: active.provider, speechProvider: active.speechProvider,
    }).selection
    if (!selection?.voice) throw new Error("Select a valid voice for this call.")
    update.voice = selection.voice
  }
  return update
}
