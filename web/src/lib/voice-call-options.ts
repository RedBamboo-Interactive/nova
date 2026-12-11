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
  preferences?: VoicePreferenceScopes | null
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

export interface VoicePreferenceScopes {
  discussion: VoiceCallDraft
  agent: VoiceCallDraft
}

export function inheritVoicePreferences(inherited: VoiceCallDraft, overrides: VoiceCallDraft): VoiceCallDraft {
  const sameProvider = !overrides.provider || overrides.provider === inherited.provider
  const sameSpeech = !overrides.speechProvider || overrides.speechProvider === inherited.speechProvider
  const avatarMode = overrides.avatarMode ?? inherited.avatarMode
  return {
    language: overrides.language ?? inherited.language,
    listeningLanguage: overrides.listeningLanguage ?? inherited.listeningLanguage,
    provider: overrides.provider ?? inherited.provider,
    speechProvider: overrides.speechProvider ?? (sameProvider ? inherited.speechProvider : undefined),
    voice: overrides.voice ?? (sameProvider && sameSpeech ? inherited.voice : undefined),
    customVoice: overrides.customVoice ?? (sameProvider && sameSpeech ? inherited.customVoice : undefined),
    ...(avatarMode && { avatarMode }),
    talkQualityTier: overrides.talkQualityTier ?? inherited.talkQualityTier,
  }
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

export function voiceChange(active: VoiceCallSelection, requested: VoiceCallSelection) {
  if (active.provider !== requested.provider || active.speechProvider !== requested.speechProvider) return "reconnect"
  if (active.language !== requested.language || active.listeningLanguage !== requested.listeningLanguage) return "reconnect"
  if (active.voice === requested.voice) return "unchanged"
  return requested.speechProvider ? "reply" : "reconnect"
}
