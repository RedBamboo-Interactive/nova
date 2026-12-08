import { useEffect, useState } from "react"
import { Button } from "@redbamboo/ui"
import { api, ApiError } from "../lib/api"
import {
  CUSTOM_VOICE, resolveVoiceCall, voiceChange,
  type VoiceCallCatalog, type VoiceCallDraft, type VoiceCallSelection,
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

const fieldClass = "w-full min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm text-foreground"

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
            <label className="grid gap-1">
              Call provider
              <select className={fieldClass} aria-label="Call provider" value={provider?.id ?? ""} disabled={applying}
                onChange={event => edit({ provider: event.target.value })}>
                {providers.map(option => (
                  <option key={option.id} value={option.id}>{option.name}{option.unavailableReason ? " · Needs setup" : ""}</option>
                ))}
              </select>
            </label>
            {engines && (
              <label className="grid gap-1">
                Speech provider
                <select className={fieldClass} aria-label="Speech provider" value={speech?.id ?? ""} disabled={applying || engines.length === 0}
                  onChange={event => edit({ provider: provider?.id, speechProvider: event.target.value })}>
                  {engines.length === 0 && <option value="">No speech providers configured</option>}
                  {engines.map(option => (
                    <option key={option.id} value={option.id}>{option.name}{option.unavailableReason ? " · Needs setup" : ""}</option>
                  ))}
                </select>
              </label>
            )}
            {source && (
              <>
                <label className="grid gap-1">
                  Voice
                  <select className={fieldClass} aria-label="Voice" value={voice} disabled={applying}
                    onChange={event => edit({ ...draft, voice: event.target.value, customVoice: "" })}>
                    {source.voices.map(option => (
                      <option key={option.id} value={option.id}>{option.name}{option.id === source.agentVoice ? " · Agent default" : ""}</option>
                    ))}
                    <option value={CUSTOM_VOICE}>Use a voice ID</option>
                  </select>
                </label>
                {custom && (
                  <label className="grid gap-1">
                    Voice ID
                    <input className={fieldClass} aria-label="Voice ID" value={draft.customVoice ?? ""} maxLength={160} disabled={applying}
                      onChange={event => edit({ ...draft, customVoice: event.target.value })} />
                  </label>
                )}
              </>
            )}
            {reason && (
              <div className="text-muted-foreground">
                <p role="status">{reason}</p>
                <div className="flex flex-wrap items-center gap-x-2">
                  <a className="underline" href="/extensions" target="_blank" rel="noreferrer">Open Extensions</a>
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
