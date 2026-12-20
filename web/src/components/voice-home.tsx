import { useEffect, useState, type ReactNode } from "react"
import { Button } from "@redbamboo/ui"
import { useRoomWake } from "../hooks/use-room-wake"
import { useScreenWakeLock } from "../hooks/use-screen-wake-lock"
import type { VoiceSessionPhase } from "../hooks/use-voice-session"
import { examplesNeeded } from "../lib/voice-wake"
import { useUiText } from "../localization"
import { HomeMusic, HomeWeather } from "./home-media"

interface Props {
  agentName: string
  discussionName: string
  avatarUrl?: string | null
  phase: VoiceSessionPhase
  muted: boolean
  status: string
  error: string | null
  caption: string
  onStart: (wake: boolean) => void
  onStop: () => void
  onMute: () => void
  onBack?: () => void
  options?: ReactNode
  place?: string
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

export function VoiceHome({ agentName, discussionName, avatarUrl, phase, muted, status, error, caption,
  onStart, onStop, onMute, onBack, options, place, unavailable }: Props) {
  const { t, locale } = useUiText()
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const clock = window.setInterval(() => setNow(new Date()), 5000)
    return () => window.clearInterval(clock)
  }, [])

  const idle = phase === "ready" || phase === "ended" || phase === "error"
  const wake = useRoomWake(phase, !unavailable, () => onStart(true))
  const standby = wake.state !== "off" && wake.state !== "failed"
  useScreenWakeLock(standby && idle)
  const training = wake.state === "training" || wake.state === "retry"
  const phrase = `Hey ${agentName}`
  const off = idle ? !standby || wake.state === "confirm" : muted
  const label = training ? t("homeTraining", { count: wake.count, total: examplesNeeded, phrase })
    : wake.state === "request" ? t("homeOpening")
    : wake.state === "confirm" ? t("homeConfirm")
    : wake.state === "failed" ? t("homeFailed") : null
  const hint = wake.state === "retry" ? t("homeRetry")
    : training ? t("homePause")
    : wake.state === "confirm" ? t("homeCost")
    : wake.state === "failed" ? t("homePermission") : null
  const micLabel = idle ? standby ? t("homeStop") : t("homeTrain", { phrase })
    : muted ? t("homeUnmute") : t("homeMute")

  function stop() {
    wake.stop()
    if (!idle) onStop()
  }

  return (
    <section className="nova-home" aria-label={t("homeMode")}>
      {avatarUrl && <img className="nova-home__portrait" alt="" src={avatarUrl} />}
      <div className="nova-home__content">
        <header className="nova-home__top">
          <h2 title={discussionName}>
            <svg viewBox="0 0 36 36" aria-hidden="true">
              <path fill="#ffb184" d="M16 2C18 14 21 17 32 19C21 21 18 24 16 36C14 24 11 21 0 19C11 17 14 14 16 2Z" />
              <path fill="#ffe5d1" d="M28 0Q29 6 35 7Q29 8 28 14Q27 8 21 7Q27 6 28 0Z" />
            </svg>
            {agentName}
          </h2>
          <span className="nova-home__place">{place || discussionName}</span>
          <Button type="button" variant="ghost" className="nova-home__round"
            disabled={!!unavailable || phase === "starting"} aria-label={micLabel} title={micLabel}
            onClick={idle ? standby ? stop : wake.train : onMute}>
            <i aria-hidden="true" className={off ? "ph ph-microphone-slash" : "ph ph-microphone"} />
          </Button>
          {options ?? (
            <Button type="button" variant="ghost" className="nova-home__round" onClick={onBack}
              title={t("homeBack")} aria-label={t("homeBack")} autoFocus>
              <i aria-hidden="true" className="ph ph-arrow-left" />
            </Button>
          )}
        </header>
        {idle && <>
          <div className="nova-home__time">
            <time dateTime={now.toISOString()}>{locale.date(now, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}</time>
            <p>{locale.date(now, { weekday: "long", day: "numeric", month: "long" })}
              {options && <HomeWeather />}
            </p>
          </div>
          <div className="nova-home__rest">
            {options && !label && <HomeMusic />}
            {label && <div role="status"><strong>{label}</strong>{hint && <p>{hint}</p>}</div>}
            {wake.state === "confirm" && <Button className="nova-home__wake" variant="ghost" onClick={wake.arm}>
              <Wave />{t("homeArm")}
            </Button>}
            {!label && <Button type="button" variant="ghost" className="nova-home__wake"
              popoverTarget={unavailable ? "nova-home-choices" : undefined}
              title={unavailable || discussionName}
              onClick={() => {
                if (!unavailable) { wake.stop(); onStart(false) }
              }}>
              <Wave />{unavailable || (wake.state === "armed" ? t("homeSay", { phrase }) : t("homeCallAgent", { agent: agentName }))}
            </Button>}
            {wake.state === "armed" && <span className="sr-only" role="status">{t("homeCue")}</span>}
            {standby && label && <Button variant="ghost" className="nova-home__wake" onClick={stop}>{t("homeStop")}</Button>}
            {wake.state === "failed" && <Button variant="ghost" className="nova-home__wake" onClick={wake.train}>
              {t("homeTrain", { phrase })}
            </Button>}
          </div>
        </>}
        {!idle && (
          <div className="nova-home__rest">
            <div role="status"><strong>{status}</strong>{caption && <p>{caption}</p>}</div>
            <Button type="button" variant="ghost" className="nova-home__wake" onClick={stop}>
              <i className="ph-fill ph-stop" aria-hidden="true" />{t("homeStop")}
            </Button>
          </div>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
    </section>
  )
}
