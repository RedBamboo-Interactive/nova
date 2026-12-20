import { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { NOVA_PLUGIN_CSS_SCOPE } from "../lib/floating-css-scope"
import { Link } from "react-router-dom"
import { Button } from "@redbamboo/ui"
import { api } from "../lib/api"
import { albumCover, samePlayback, type Zone } from "../lib/home-music"
import { useUiText } from "../localization"

interface CurrentPresence {
  facts?: { physical?: { place?: { id: string; name: string } | null } }
}

interface Weather {
  data: { place: string; fetched_at: string; temperature_c: number; weather_code: number; freshness: string }
}

const sonos = "/api/apps/smart-home/sonos"

// Optional, same-origin Leaf data. Hidden pages never keep polling the speakers.
function useVisibleReading<T>(read: (signal: AbortSignal) => Promise<T | null>, interval: number) {
  const [value, setValue] = useState<T | null>(null)
  const [revision, refresh] = useState(0)
  useEffect(() => {
    let request: AbortController | undefined
    let timer: number | undefined
    async function update() {
      window.clearTimeout(timer)
      request?.abort()
      if (document.visibilityState !== "visible") return
      const controller = new AbortController()
      request = controller
      const result = await read(controller.signal).catch(() => null)
      if (controller.signal.aborted) return
      setValue(result)
      timer = window.setTimeout(update, interval)
    }
    void update()
    document.addEventListener("visibilitychange", update)
    return () => {
      document.removeEventListener("visibilitychange", update)
      request?.abort()
      window.clearTimeout(timer)
    }
  }, [read, interval, revision])
  return [value, () => refresh(v => v + 1)] as const
}

async function readWeather(signal: AbortSignal) {
  const current = await api.get<CurrentPresence>("/api/extensions/presence/current", signal)
  const place = current?.facts?.physical?.place
  if (!place?.id) return null
  const { data } = await api.get<Weather>(`/api/extensions/presence/weather/current?place=${encodeURIComponent(place.id)}`, signal)
  return data?.place === place.id && data.freshness === "fresh" && Number.isFinite(data.temperature_c)
    && Date.now() - Date.parse(data.fetched_at) < 2 * 3600_000 ? { ...data, placeName: place.name } : null
}

export function HomeWeather() {
  const [weather] = useVisibleReading(readWeather, 10 * 60_000)
  if (!weather) return null
  const code = weather.weather_code
  const icon = code === 0 ? "sun" : code >= 95 ? "cloud-lightning"
    : (code >= 71 && code <= 77) || code === 85 || code === 86 ? "cloud-snow"
    : code >= 51 ? "cloud-rain" : "cloud"
  return <span className="nova-home__weather" title={weather.placeName}>
    <i className={`ph ph-${icon}`} aria-hidden="true" />{Math.round(weather.temperature_c)}°
  </span>
}

async function readPlayer(signal: AbortSignal) {
  const zones = await api.get<Zone[]>(sonos + "/zones", signal)
  const players = zones.filter(z => z.coordinator.state?.currentTrack?.title)
  const playing = players.filter(z => z.coordinator.state.playbackState === "PLAYING")
  // Never guess the target of a transport button when several rooms are active.
  const choices = playing.length ? playing : players.filter(z => z.coordinator.state.playbackState === "PAUSED_PLAYBACK")
  return choices.length === 1 ? { ...choices[0], readAt: Date.now() } : null
}

function clock(seconds: number) {
  return Math.floor(seconds / 60) + ":" + String(Math.floor(seconds % 60)).padStart(2, "0")
}

function Progress({ zone }: { zone: Zone & { readAt: number } }) {
  const { playbackState, elapsedTime, currentTrack } = zone.coordinator.state
  const duration = currentTrack?.duration
  const [now, setNow] = useState(Date.now)
  const playing = playbackState === "PLAYING"
  useEffect(() => {
    if (!playing || !duration) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [playing, duration])
  if (!duration || duration < 0 || typeof elapsedTime !== "number") return null
  const delta = playing ? Math.max(0, now - zone.readAt) / 1000 : 0
  const position = Math.max(0, Math.min(duration, elapsedTime + delta))
  return (
    <>
      <div className="nova-home__progress" aria-hidden="true">
        <b style={{ width: 100 * position / duration + "%" }} />
      </div>
      <span className="nova-home__duration">{clock(position)} <span>/</span> {clock(duration)}</span>
    </>
  )
}

// The dock clips its contents. Keep the soft edge on Home's backdrop and
// align it to the cover whenever the player reflows or the page scrolls.
function Album({ src, backdrop }: { src: string | null; backdrop?: HTMLElement | null }) {
  const album = useRef<HTMLSpanElement>(null)
  const glow = useRef<HTMLImageElement>(null)
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    const anchor = album.current, image = glow.current
    if (!anchor || !image || !backdrop) return
    const position = () => {
      const bounds = anchor.getBoundingClientRect()
      const origin = backdrop.getBoundingClientRect()
      image.style.left = bounds.left - origin.left + bounds.width / 2 + "px"
      image.style.top = bounds.top - origin.top + bounds.height / 2 + "px"
    }
    const observer = new ResizeObserver(position)
    observer.observe(backdrop)
    // Includes the transport, time and voice controls, which can wrap independently.
    const rest = anchor.closest(".nova-home__rest")
    if (rest) observer.observe(rest)
    const scroller = anchor.closest(".nova-home__content")
    scroller?.addEventListener("scroll", position)
    position()
    return () => {
      observer.disconnect()
      scroller?.removeEventListener("scroll", position)
    }
  }, [backdrop, failed])

  return (
    <span ref={album} className="nova-home__album" aria-hidden="true">
      {src && !failed ? <>
        <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
        {backdrop && createPortal(
          <div data-plugin-css={NOVA_PLUGIN_CSS_SCOPE} className="pointer-events-none absolute inset-0 overflow-hidden">
            <img ref={glow} className="nova-home__glow" src={src} alt="" referrerPolicy="no-referrer" />
          </div>, backdrop,
        )}
      </> : <i className="ph ph-music-notes" />}
    </span>
  )
}

export function HomeMusic({ backdrop }: { backdrop?: HTMLElement | null }) {
  const { t } = useUiText()
  const [zone, refresh] = useVisibleReading(readPlayer, 15000)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const player = zone?.coordinator
  const track = player?.state.currentTrack
  if (!zone || !player || !track) return null
  const playing = player.state.playbackState === "PLAYING"
  const cover = albumCover(track)
  const rooms = zone.members?.map(member => member.roomName).join(" + ") || player.roomName
  const description = [track.artist, track.album].filter(Boolean).join(" · ")

  async function command(action: "play" | "pause" | "previous" | "next") {
    if (!zone || !player || busy) return
    setBusy(true)
    setFailed(false)
    try {
      const current = await readPlayer(AbortSignal.timeout(4000))
      if (!current || !samePlayback(zone, current)) return
      await api.get(sonos + "/" + encodeURIComponent(player.roomName) + "/" + action, AbortSignal.timeout(5000))
    } catch { setFailed(true) }
    finally { setBusy(false); refresh() }
  }

  return (
    <div className="nova-home__music">
      <Link className="nova-home__track" to="/apps/smart-home/music"
        title={[track.title, description, t("homeOpenMusic")].filter(Boolean).join(" · ")}>
        <Album key={cover} src={cover} backdrop={backdrop} />
        <span className="nova-home__artist">
          <strong>{track.title}</strong>
          {track.artist && <span>{track.artist}</span>}
          {track.album && <small>{track.album}</small>}
        </span>
        <span className="sr-only">{t("homeOpenMusic")}</span>
      </Link>
      <div className="nova-home__transport">
        <Button type="button" variant="ghost" disabled={busy} aria-label={t("homePrevious")} onClick={() => command("previous")}>
          <i className="ph-fill ph-skip-back" aria-hidden="true" />
        </Button>
        <Button type="button" variant="ghost" className="nova-home__play" disabled={busy}
          aria-label={playing ? t("homePauseMusic") : t("homePlayMusic")}
          onClick={() => command(playing ? "pause" : "play")}>
          <i className={playing ? "ph-fill ph-pause" : "ph-fill ph-play"} aria-hidden="true" />
        </Button>
        <Button type="button" variant="ghost" disabled={busy} aria-label={t("homeNext")} onClick={() => command("next")}>
          <i className="ph-fill ph-skip-forward" aria-hidden="true" />
        </Button>
      </div>
      <Progress zone={zone} />
      <Link className="nova-home__rooms" to="/apps/smart-home/music" title={rooms}>
        <i className="ph ph-speaker-hifi" aria-hidden="true" />
        <span>{failed ? t("homeMusicError") : rooms}</span>
        <i className="ph ph-caret-right" aria-hidden="true" />
      </Link>
    </div>
  )
}
