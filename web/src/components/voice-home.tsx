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
  onStart: (wake: boolean) => void
  onStop: () => void
  onMute: () => void
  onBack?: () => void
  backdrop?: HTMLElement | null
  unavailable?: string | null
}

function Wave() {
  return (
    <span className="nova-home__wave" aria-hidden="true">
      {[16, 38, 65, 40, 93, 69, 28, 44, 78, 100, 55, 36, 65, 39, 18].map((height, i) =>
        <b key={i} style={{ height: height + "%" }} />)}
    </span>
  )
}

export function VoiceHome({ widget, agentName, discussionName, avatarUrl, useAmbience, phase, muted, status, error, caption,
  onStart, onStop, onMute, onBack, backdrop, unavailable }: Props) {
  const { t, locale } = useUiText()
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    if (widget) return
    const clock = window.setInterval(() => setNow(new Date()), 5000)
    return () => window.clearInterval(clock)
  }, [widget])

  const idle = phase === "ready" || phase === "ended" || phase === "error"
  const wake = useRoomWake(phase, !unavailable, () => onStart(true))
  const failed = wake.state === "failed" || wake.state === "unavailable"
  const standby = wake.state !== "off" && !failed
  useScreenWakeLock(standby && idle)
  const phrase = wakePhrase
  const off = idle ? wake.state !== "armed" && wake.state !== "request" : muted
  const label = wake.state === "loading" ? t("homeLoadingWake")
    : wake.state === "request" ? t("homeOpening")
    : wake.state === "confirm" ? t("homeConfirm", { phrase })
    : failed ? t("homeFailed") : null
  const hint = wake.state === "confirm" ? t("homeCost")
    : wake.state === "unavailable" ? t("homeWakeUnavailable")
    : wake.state === "failed" ? t("homePermission") : null
  const micLabel = idle ? standby ? t("homeStop") : t("homeSetWake", { phrase })
    : muted ? t("homeUnmute") : t("homeMute")

  function stop() {
    wake.stop()
    if (!idle) onStop()
  }

  const scene = (
    <div className="nova-home__scene" data-home-background={useAmbience ? "ambience" : "avatar"}>
      {!useAmbience && avatarUrl && <img className="nova-home__portrait" alt="" src={avatarUrl} />}
    </div>
  )
  const mic = (
    <Button type="button" variant="ghost" className="nova-home__round"
      disabled={!!unavailable || phase === "starting" || wake.state === "calling" && idle} aria-label={micLabel} title={micLabel}
      onClick={idle ? standby ? stop : wake.confirm : onMute}>
      <i aria-hidden="true" className={off ? "ph ph-microphone-slash" : "ph ph-microphone"} />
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
          {wake.state === "confirm" && <Button className="nova-home__wake" variant="ghost" onClick={wake.arm}>
            <Wave />{t("homeArm")}
          </Button>}
          {(!label || failed) && <Button disabled={!!unavailable || wake.state === "calling"} type="button" variant="ghost" className="nova-home__wake"
            title={unavailable || discussionName}
            onClick={() => {
              if (!unavailable) { wake.stop(); onStart(false) }
            }}>
            <Wave />{unavailable || (wake.state === "armed" ? t("homeSay", { phrase }) : t("homeCallAgent", { agent: agentName }))}
          </Button>}
          {wake.state === "armed" && <span className="sr-only" role="status">{t("homeCue")}</span>}
          {standby && label && <Button variant="ghost" className="nova-home__wake" onClick={stop}>{t("homeStop")}</Button>}
        </> : (
          <Button type="button" variant="ghost" className="nova-home__wake" onClick={stop}>
            <i className="ph-fill ph-stop" aria-hidden="true" />{t("homeStop")}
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
