import { useUiText } from "../localization"
import type { MessageKey } from "../locales/catalogue"
import { useCallback, useEffect, useState } from "react"
import { Button, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, SettingRow, Switch, cn } from "@redbamboo/ui"
import { useLocalSettings } from "../hooks/use-local-settings"
import { setSettings as setLocalSettings } from "../lib/settings-store"
import { supportsVoiceOutputSelection } from "../lib/voice-audio-devices"

const SYSTEM_DEFAULT_DEVICE = "__nova_system_default__"

function listedDevices(devices: MediaDeviceInfo[], kind: MediaDeviceKind): MediaDeviceInfo[] {
  const seen = new Set<string>()
  return devices.filter(device => {
    if (device.kind !== kind || !device.deviceId || device.deviceId === "default" || seen.has(device.deviceId)) return false
    seen.add(device.deviceId)
    return true
  })
}

export function VoiceDeviceSettings() {
  const { t, locale } = useUiText()
  const settings = useLocalSettings()
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([])
  const [deviceError, setDeviceError] = useState<MessageKey | null>(null)
  const [requestingAccess, setRequestingAccess] = useState(false)
  const mediaDevices = typeof navigator === "undefined" ? undefined : navigator.mediaDevices
  const outputSelectionSupported = supportsVoiceOutputSelection()

  const refreshDevices = useCallback(async () => {
    if (!mediaDevices?.enumerateDevices) {
      setDeviceError("cannotListAudio")
      return
    }
    try {
      setDevices(await mediaDevices.enumerateDevices())
      setDeviceError(null)
    } catch {
      setDeviceError("audioListError")
    }
  }, [mediaDevices])

  useEffect(() => {
    void refreshDevices()
    if (!mediaDevices?.addEventListener) return
    const onDeviceChange = () => { void refreshDevices() }
    mediaDevices.addEventListener("devicechange", onDeviceChange)
    return () => mediaDevices.removeEventListener("devicechange", onDeviceChange)
  }, [refreshDevices])

  const grantMicrophoneAccess = async () => {
    if (!mediaDevices?.getUserMedia) return
    setRequestingAccess(true)
    try {
      const stream = await mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach(track => track.stop())
      await refreshDevices()
    } catch {
      setDeviceError("microphoneAccessDenied")
    } finally {
      setRequestingAccess(false)
    }
  }

  const inputDevices = listedDevices(devices, "audioinput")
  const outputDevices = listedDevices(devices, "audiooutput")
  const audioDevices = devices.filter(device => device.kind === "audioinput" || device.kind === "audiooutput")
  const labelsHidden = audioDevices.some(device => !device.label)
  const selectedInput = inputDevices.find(device => device.deviceId === settings.voiceInputDeviceId)
  const selectedOutput = outputDevices.find(device => device.deviceId === settings.voiceOutputDeviceId)

  useEffect(() => {
    const labels: { voiceInputDeviceLabel?: string; voiceOutputDeviceLabel?: string } = {}
    if (selectedInput?.label && selectedInput.label !== settings.voiceInputDeviceLabel) {
      labels.voiceInputDeviceLabel = selectedInput.label
    }
    if (selectedOutput?.label && selectedOutput.label !== settings.voiceOutputDeviceLabel) {
      labels.voiceOutputDeviceLabel = selectedOutput.label
    }
    if (Object.keys(labels).length > 0) setLocalSettings(labels)
  }, [selectedInput?.label, selectedOutput?.label, settings.voiceInputDeviceLabel, settings.voiceOutputDeviceLabel])

  const deviceLabel = (device: MediaDeviceInfo, index: number, fallback: string) =>
    device.label || `${fallback} ${locale.number(index + 1)}`
  const inputValue = settings.voiceInputDeviceId || SYSTEM_DEFAULT_DEVICE
  const outputValue = settings.voiceOutputDeviceId || SYSTEM_DEFAULT_DEVICE
  const inputDisplayName = settings.voiceInputDeviceId
    ? selectedInput
      ? deviceLabel(selectedInput, inputDevices.indexOf(selectedInput), t("microphone"))
      : settings.voiceInputDeviceLabel || t("unavailableMicrophone")
    : t("systemDefault")
  const outputDisplayName = settings.voiceOutputDeviceId
    ? selectedOutput
      ? deviceLabel(selectedOutput, outputDevices.indexOf(selectedOutput), t("speaker"))
      : settings.voiceOutputDeviceLabel || t("unavailableSpeaker")
    : t("systemDefault")
  const hasInputDeviceName = settings.voiceInputDeviceId && (selectedInput ? selectedInput.label : settings.voiceInputDeviceLabel)
  const hasOutputDeviceName = settings.voiceOutputDeviceId && (selectedOutput ? selectedOutput.label : settings.voiceOutputDeviceLabel)
  const microphoneHint = deviceError ? `${t("microphoneHint")} ${t(deviceError)}` : t("microphoneHint")
  const speakerHint = outputSelectionSupported
    ? t("speakerHint")
    : t("speakerUnsupported")

  return (
    <div className="[&>[data-slot=setting-row]>div]:flex-wrap [&>[data-slot=setting-row]>div]:gap-y-2">
      <SettingRow label={t("microphone")} hint={microphoneHint}>
        <div className="ml-auto flex min-w-0 max-w-full items-center gap-2">
          {labelsHidden && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={requestingAccess}
              onClick={() => { void grantMicrophoneAccess() }}
            >
              {requestingAccess ? t("requestingAudio") : t("allowAudio")}
            </Button>
          )}
          <Select
            value={inputValue}
            disabled={!mediaDevices?.enumerateDevices}
            onValueChange={(value: unknown) => {
              const deviceId = typeof value === "string" && value !== SYSTEM_DEFAULT_DEVICE ? value : null
              const device = inputDevices.find(candidate => candidate.deviceId === deviceId)
              setLocalSettings({
                voiceInputDeviceId: deviceId,
                voiceInputDeviceLabel: device?.label || null,
              })
            }}
          >
            <SelectTrigger className="min-h-8 w-56 min-w-0 whitespace-normal py-1 text-start data-[size=default]:h-auto [&_[data-slot=select-icon]]:shrink-0" aria-label={t("microphone")}>
              <SelectValue className={cn("min-w-0", hasInputDeviceName ? "truncate" : "wrap-anywhere")} title={inputDisplayName}>
                {inputDisplayName}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end" className="max-w-[var(--available-width)] [overflow-wrap:anywhere]">
              <SelectItem value={SYSTEM_DEFAULT_DEVICE}>{t("systemDefault")}</SelectItem>
              {settings.voiceInputDeviceId && !selectedInput && (
                <SelectItem value={settings.voiceInputDeviceId}>
                  {t("deviceUnavailable", { name: settings.voiceInputDeviceLabel || t("savedMicrophone") })}
                </SelectItem>
              )}
              {inputDevices.map((device, index) => (
                <SelectItem key={device.deviceId} value={device.deviceId}>
                  {deviceLabel(device, index, t("microphone"))}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </SettingRow>
      <SettingRow label={t("speaker")} hint={speakerHint}>
        <Select
          value={outputValue}
          disabled={!outputSelectionSupported || !mediaDevices?.enumerateDevices}
          onValueChange={(value: unknown) => {
            const deviceId = typeof value === "string" && value !== SYSTEM_DEFAULT_DEVICE ? value : null
            const device = outputDevices.find(candidate => candidate.deviceId === deviceId)
            setLocalSettings({
              voiceOutputDeviceId: deviceId,
              voiceOutputDeviceLabel: device?.label || null,
            })
          }}
        >
          <SelectTrigger className="ml-auto max-w-full min-h-8 w-56 min-w-0 whitespace-normal py-1 text-start data-[size=default]:h-auto [&_[data-slot=select-icon]]:shrink-0" aria-label={t("speaker")}>
            <SelectValue className={cn("min-w-0", hasOutputDeviceName ? "truncate" : "wrap-anywhere")} title={outputDisplayName}>
              {outputDisplayName}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end" className="max-w-[var(--available-width)] [overflow-wrap:anywhere]">
            <SelectItem value={SYSTEM_DEFAULT_DEVICE}>{t("systemDefault")}</SelectItem>
            {settings.voiceOutputDeviceId && !selectedOutput && (
              <SelectItem value={settings.voiceOutputDeviceId}>
                {t("deviceUnavailable", { name: settings.voiceOutputDeviceLabel || t("savedSpeaker") })}
              </SelectItem>
            )}
            {outputDevices.map((device, index) => (
              <SelectItem key={device.deviceId} value={device.deviceId}>
                {deviceLabel(device, index, t("speaker"))}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow
        label={t("voiceProcessing")}
        hint={t("voiceProcessingHelp")}
      >
        <Switch
          checked={settings.voiceProcessing}
          onCheckedChange={voiceProcessing => setLocalSettings({ voiceProcessing })}
          aria-label={t("voiceProcessing")}
        />
      </SettingRow>
    </div>
  )
}
