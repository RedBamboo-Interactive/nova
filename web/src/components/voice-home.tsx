import type { TakeWakeInput } from "../lib/voice-wake-input"
import { useEffect, useLayoutEffect, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { Button } from "@redbamboo/ui"
import { useRoomWake } from "../hooks/use-room-wake"
import { useScreenWakeLock } from "../hooks/use-screen-wake-lock"
import type { VoiceSessionPhase } from "../hooks/use-voice-session"
import { wakePhrase } from "../lib/voice-wake"
import { useUiText } from "../localization"
import { HomeMusic, HomeWeather } from "./home-media"
import { HomePortrait } from "./home-portrait"

// The Home package sizes its portrait's images; layers of a crossfade sit on top of each other.
const widgetPortraitLayer = { position: "absolute", inset: 0 } as const

interface Props {
  wakePreference?: { enabled: boolean; confirmed: boolean; set: (value: boolean) => void }
  widget?: Readonly<Record<string, unknown>>
  agentName: string
  discussionName: string
  avatarUrl?: string | null
  useAmbience?: boolean
  phase: VoiceSessionPhase
  children: ReactNode
  error: string | null
  onStart: (wake?: TakeWakeInput) => void
  onBack?: () => void
  backdrop?: HTMLElement | null
  unavailable?: string | null
}

export function VoiceHome({ widget, wakePreference, agentName, discussionName, avatarUrl, useAmbience, phase, children, error,
  onStart, onBack, backdrop, unavailable }: Props) {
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
  // A discussion's temporary listening choice never opts this device into Home.
  const [confirmedHere, setConfirmedHere] = useState(false)
  function enableWake() {
    wake.arm(() => {
      if (wakePreference) wakePreference.set(true)
      else setConfirmedHere(true)
    })
  }

  function disableWake() {
    wake.stop()
    if (wakePreference?.enabled) wakePreference.set(false)
  }

  function toggleWake() {
    if (armed || pending) disableWake()
    else if (wakePreference?.confirmed || confirmedHere) enableWake()
    else wake.confirm()
  }

  const scene = (
    <div className="nova-home__scene" data-call={!idle || undefined} data-home-background={useAmbience ? "ambience" : "avatar"}>
      {!useAmbience && avatarUrl && <HomePortrait className="nova-home__portrait" src={avatarUrl} />}
    </div>
  )
  const mode = !idle ? "call" : label ? "prompt" : "idle"
  const setMode = widget?.setMode
  useLayoutEffect(() => {
    if (typeof setMode !== "function") return
    setMode(mode)
    return () => setMode("idle")
  }, [mode, setMode])

  const controls = !idle ? children : (
    <>
      {label && <div role="status"><strong>{label}</strong>{hint && <p>{hint}</p>}</div>}
      <div className="nova-home__actions">
        {wake.state === "confirm" ? <>
          <Button type="button" className="nova-home__pill" onClick={enableWake}>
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
      </div>
    </>
  )
  if (widget) {
    return (
      <div className="nova-home nova-home--widget">
        {widget.portrait instanceof HTMLElement && avatarUrl && createPortal(
          <HomePortrait src={avatarUrl} style={widgetPortraitLayer} />, widget.portrait,
        )}
        {controls}
        {idle && error && <p role="alert">{error}</p>}
      </div>
    )
  }

  return (
    <section className="nova-home" aria-label={t("homeMode")}>
      {backdrop ? createPortal(
        <div data-plugin-css={NOVA_PLUGIN_CSS_SCOPE} className="h-full">{scene}</div>, backdrop,
      ) : scene}
      <div className="nova-home__content" data-call={!idle || undefined}>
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
            <Button type="button" variant="ghost" className="nova-home__round" onClick={onBack}
              title={t("homeBack")} aria-label={t("homeBack")} autoFocus>
              <i aria-hidden="true" className="ph ph-arrow-left" />
            </Button>
          </header>
        )}
        {(idle || !onBack) && (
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
        {idle && error && <p role="alert">{error}</p>}
      </div>
    </section>
  )
}
