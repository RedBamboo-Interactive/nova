import { useEffect, useState, type ReactNode } from "react"
import { Button } from "@redbamboo/ui"
import { useRoomWake } from "../hooks/use-room-wake"
import { useScreenWakeLock } from "../hooks/use-screen-wake-lock"
import type { VoiceSessionPhase } from "../hooks/use-voice-session"
import { examplesNeeded } from "../lib/voice-wake"
import { useUiText } from "../localization"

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
  header?: ReactNode
  welcomeName?: string
  unavailable?: string | null
}

export function VoiceHome({ agentName, discussionName, avatarUrl, phase, muted, status, error, caption,
  onStart, onStop, onMute, onBack, header, unavailable, welcomeName }: Props) {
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
  const greeting = now.getHours() < 12 ? t("homeMorning") : now.getHours() < 18 ? t("homeAfternoon") : t("homeEvening")
  const label = unavailable || (!idle ? status
    : training ? t("homeTraining", { count: wake.count, total: examplesNeeded, phrase })
    : wake.state === "request" ? t("homeOpening")
    : wake.state === "confirm" ? t("homeConfirm")
    : wake.state === "armed" ? t("homeArmed", { phrase })
    : wake.state === "failed" ? t("homeFailed")
    : t("homeOff"))
  const hint = unavailable ? null : !idle ? caption
    : wake.state === "retry" ? t("homeRetry")
    : training ? t("homePause")
    : wake.state === "confirm" ? t("homeCost")
    : wake.state === "armed" ? t("homeCue")
    : wake.state === "failed" ? t("homePermission")
    : !standby ? t("homeLocal") : null

  function stop() {
    wake.stop()
    if (!idle) onStop()
  }

  return (
    <section className="nova-home" aria-label={t("homeMode")}>
      {avatarUrl && <img className="nova-home__portrait" alt="" src={avatarUrl} />}
      <div className="nova-home__content">
        <div className="nova-home__top">
          {header ?? <>
            <Button type="button" variant="ghost" size="icon" onClick={onBack}
              title={t("homeBack")} aria-label={t("homeBack")} autoFocus>
              <i aria-hidden="true" className="ph-bold ph-arrow-left" />
            </Button>
            <div className="min-w-0">
              <h2>{agentName} · {t("homeMode")}</h2>
              <p className="truncate" title={discussionName}>{discussionName}</p>
            </div>
          </>}
        </div>
        <div className="nova-home__time">
          {header && <p className="nova-home__welcome">{greeting}{welcomeName && !welcomeName.includes("@") ? ", " + welcomeName : ""}</p>}
          <time dateTime={now.toISOString()}>{locale.date(now, { hour: "2-digit", minute: "2-digit" })}</time>
          <p>{locale.date(now, { weekday: "long", day: "numeric", month: "long" })}</p>
        </div>
        <div className="nova-home__footer">
          <div role="status" aria-atomic="true">
            <h3>
              <i aria-hidden="true" className={(idle && !standby) || muted || wake.state === "confirm" ? "ph ph-microphone-slash" : "ph ph-waveform"} />
              {label}
            </h3>
            {hint && <p className={idle ? undefined : "line-clamp-3"}>{hint}</p>}
          </div>
          {error && <p role="alert">{error}</p>}
          {!unavailable && <div className="nova-home__actions">
            {idle && !standby && (
              <Button type="button" variant="ghost" onClick={wake.train}>
                <i aria-hidden="true" className="ph ph-ear" />{t("homeTrain", { phrase })}
              </Button>
            )}
            {idle && wake.state === "confirm" && (
              <Button type="button" variant="ghost" onClick={wake.arm}>{t("homeArm")}</Button>
            )}
            {idle && (!standby || wake.state === "armed") && (
              <Button type="button" variant="ghost" data-action="call" onClick={() => { wake.stop(); onStart(false) }}>
                <i aria-hidden="true" className="ph-fill ph-phone" />{t("homeCall")}
              </Button>
            )}
            {(phase === "connected" || phase === "degraded") && (
              <Button type="button" variant="ghost" onClick={onMute}>
                <i aria-hidden="true" className={muted ? "ph ph-microphone" : "ph ph-microphone-slash"} />
                {muted ? t("homeUnmute") : t("homeMute")}
              </Button>
            )}
            {(!idle || standby) && (
              <Button type="button" variant="ghost" data-action="stop" onClick={stop}>
                <i aria-hidden="true" className="ph-fill ph-stop" />{t("homeStop")}
              </Button>
            )}
          </div>}
        </div>
      </div>
    </section>
  )
}
