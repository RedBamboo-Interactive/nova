import type { TakeWakeInput } from "../lib/voice-wake-input"
import { useEffect, useLayoutEffect, useState } from "react"
import { createPortal } from "react-dom"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { Button } from "@redbamboo/ui"
import { useRoomWake } from "../hooks/use-room-wake"
import { useScreenWakeLock } from "../hooks/use-screen-wake-lock"
import type { VoiceSessionPhase } from "../hooks/use-voice-session"
import { wakePhrase } from "../lib/voice-wake"
import { useUiText } from "../localization"
import { HomeMusic, HomeWeather } from "./home-media"

interface Props {
  wakePreference?: { enabled: boolean; set: (value: boolean) => void }
  widget?: Readonly<Record<string, unknown>>
  agentName: string
  discussionName: string
  avatarUrl?: string | null
  useAmbience?: boolean
  phase: VoiceSessionPhase
  muted: boolean
  status: string
  error: string | null
  caption: string
  onStart: (wake?: TakeWakeInput) => void
  onStop: () => void
  onMute: () => void
  onBack?: () => void
  backdrop?: HTMLElement | null
  unavailable?: string | null
}

export function VoiceHome({ widget, wakePreference, agentName, discussionName, avatarUrl, useAmbience, phase, muted, status, error, caption,
  onStart, onStop, onMute, onBack, backdrop, unavailable }: Props) {
  const { t, locale } = useUiText()
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (widget) return
    const clock = window.setInterval(() => setNow(new Date()), 5000)
    return () => window.clearInterval(clock)
  }, [widget])

  const idle = phase === "ready" || phase === "ended" || phase === "error"
  const wake = useRoomWake(phase, !unavailable, onStart, wakePreference?.enabled)
  const failed = wake.state === "failed" || wake.state === "unavailable"
  const armed = wake.state === "armed"
  const pending = wake.state === "loading" || wake.state === "request"
  const restoring = pending && wakePreference?.enabled
  useScreenWakeLock((armed || pending) && idle)
  const phrase = wakePhrase
  const label = restoring ? null
    : wake.state === "loading" ? t("homeLoadingWake")
    : wake.state === "request" ? t("homeOpening")
    : wake.state === "confirm" ? t("homeConfirm", { phrase })
    : wake.state === "resume" ? t("homeResumeWake", { phrase })
    : failed ? t("homeFailed") : null
  const hint = wake.state === "confirm" ? t(wakePreference ? "homeRememberWake" : "homeCost")
    : wake.state === "unavailable" ? t("homeWakeUnavailable")
    : wake.state === "failed" ? t("homePermission") : null
  const micLabel = muted ? t("homeUnmute") : t("homeMute")

  function disableWake() {
    wake.stop()
    if (wakePreference?.enabled) wakePreference.set(false)
  }

  function toggleWake() {
    if (armed || pending) disableWake()
    else if (wakePreference?.enabled) wake.arm()
    else wake.confirm()
  }

  function hangUp() {
    wake.stop()
    onStop()
  }

  const scene = (
    <div className="nova-home__scene" data-home-background={useAmbience ? "ambience" : "avatar"}>
      {!useAmbience && avatarUrl && <img className="nova-home__portrait" alt="" src={avatarUrl} />}
    </div>
  )
  const mic = !idle && (
    <Button type="button" variant="ghost" className="nova-home__round"
      disabled={!!unavailable || phase === "starting"} aria-label={micLabel} title={micLabel}
      onClick={onMute}>
      <i aria-hidden="true" className={muted ? "ph ph-microphone-slash" : "ph ph-microphone"} />
    </Button>
  )

  const mode = !idle ? "call" : label ? "prompt" : "idle"
  const setMode = widget?.setMode
  useLayoutEffect(() => {
    if (typeof setMode !== "function") return
    setMode(mode)
    return () => setMode("idle")
  }, [mode, setMode])

  const controls = (
    <>
      {idle && label && <div role="status"><strong>{label}</strong>{hint && <p>{hint}</p>}</div>}
      {!idle && <div role="status"><strong>{status}</strong>{caption && <p>{caption}</p>}</div>}
      <div className="nova-home__actions">
        {idle ? <>
          {wake.state === "confirm" ? <>
            <Button type="button" className="nova-home__pill" onClick={() => wake.arm(() => wakePreference?.set(true))}>
              {t("homeArm")}
            </Button>
            <Button type="button" variant="ghost" className="nova-home__pill" onClick={wake.stop}>{t("cancel")}</Button>
          </> : <>
            <Button type="button" disabled={!!unavailable || wake.state === "calling" || (pending && !restoring)}
              className="nova-voice-mode__control nova-voice-mode__control--call nova-home__pill"
              title={unavailable || discussionName}
              onClick={() => { wake.stop(); onStart() }}>
              <i className="ph-bold ph-phone" aria-hidden="true" />
              <span>{unavailable || t("homeCallAgent", { agent: agentName })}</span>
            </Button>
            <Button type="button" variant="ghost" className="nova-home__pill nova-home__wake"
              role="switch" aria-checked={armed} aria-busy={pending} disabled={!!unavailable || wake.state === "calling"}
              title={pending ? t("cancel") : armed ? t("homeCue") : t("homeSetWake", { phrase })}
              onClick={toggleWake}>
              <span className="nova-home__wake-thumb" aria-hidden="true">
                {pending ? <i className="ph-bold ph-spinner motion-safe:animate-spin" /> : <>
                  <i className="ph-bold ph-microphone-slash" />
                  <i className="ph-fill ph-microphone" />
                </>}
              </span>
              <span className="nova-home__wake-label" onTransitionRun={event => {
                // Hide the lettering only while the moving microphone crosses it.
                if (event.nativeEvent.propertyName === "transform") event.currentTarget.animate([
                  { opacity: 1 }, { opacity: 0, offset: .19 }, { opacity: 0, offset: .51 }, { opacity: 1, offset: .91 },
                ], 320)
              }}>{phrase}</span>
            </Button>
            {armed && <span className="sr-only" role="status">{t("homeSay", { phrase })} {t("homeCue")}</span>}
            {!armed && wakePreference?.enabled && (failed || wake.state === "resume" || phase === "error") &&
              <Button type="button" variant="ghost" className="nova-home__pill" onClick={disableWake}>{t("homeDisableWake")}</Button>}
          </>}
        </> : (
          <Button type="button" variant="destructive" className="nova-voice-mode__control nova-voice-mode__control--end nova-home__pill" onClick={hangUp}>
            <i className="ph-bold ph-phone-disconnect" aria-hidden="true" />{t("homeHangUp")}
          </Button>
        )}
        {!onBack && mic}
      </div>
    </>
  )
  if (widget) {
    return (
      <div className="nova-home nova-home--widget">
        {widget.portrait instanceof HTMLElement && avatarUrl && createPortal(
          <img alt="" src={avatarUrl} />, widget.portrait,
        )}
        {controls}
        {error && <p role="alert">{error}</p>}
      </div>
    )
  }

  return (
    <section className="nova-home" aria-label={t("homeMode")}>
      {backdrop ? createPortal(
        <div data-plugin-css={NOVA_PLUGIN_CSS_SCOPE} className="h-full">{scene}</div>, backdrop,
      ) : scene}
      <div className="nova-home__content">
        {onBack && (
          <header className="nova-home__top">
            <h2 title={discussionName}>
              <svg viewBox="0 0 36 36" aria-hidden="true">
                <path fill="#ffb184" d="M16 2C18 14 21 17 32 19C21 21 18 24 16 36C14 24 11 21 0 19C11 17 14 14 16 2Z" />
                <path fill="#ffe5d1" d="M28 0Q29 6 35 7Q29 8 28 14Q27 8 21 7Q27 6 28 0Z" />
              </svg>
              {agentName}
            </h2>
            <span className="nova-home__place">{discussionName}</span>
            {mic}
            <Button type="button" variant="ghost" className="nova-home__round" onClick={onBack}
              title={t("homeBack")} aria-label={t("homeBack")} autoFocus>
              <i aria-hidden="true" className="ph ph-arrow-left" />
            </Button>
          </header>
        )}
        {idle && (
          <div className="nova-home__time">
            <time dateTime={now.toISOString()}>{locale.date(now, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</time>
            <p>{locale.date(now, { weekday: "long", day: "numeric", month: "long" })}
              {!onBack && <HomeWeather />}
            </p>
          </div>
        )}
        <div className="nova-home__rest">
          {idle && !onBack && !label && <HomeMusic backdrop={backdrop} />}
          {controls}
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  )
}
