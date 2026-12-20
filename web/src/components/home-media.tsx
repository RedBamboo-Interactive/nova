import { useEffect, useState } from "react"
import { Button } from "@redbamboo/ui"
import { api } from "../lib/api"
import { useUiText } from "../localization"

interface Weather {
  data: { fetched_at: string; temperature_c: number; weather_code: number; freshness: string }
}

interface Player {
  uuid: string
  roomName: string
  state: { playbackState: string; currentTrack?: { title: string; artist: string; albumArtUri: string } }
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
  const { data } = await api.get<Weather>("/api/extensions/presence/weather/current", signal)
  return data?.freshness === "fresh" && Number.isFinite(data.temperature_c)
    && Date.now() - Date.parse(data.fetched_at) < 2 * 3600_000 ? data : null
}

export function HomeWeather() {
  const [weather] = useVisibleReading(readWeather, 10 * 60_000)
  if (!weather) return null
  const code = weather.weather_code
  const icon = code === 0 ? "sun" : code >= 95 ? "cloud-lightning"
    : (code >= 71 && code <= 77) || code === 85 || code === 86 ? "cloud-snow"
    : code >= 51 ? "cloud-rain" : "cloud"
  return <span className="nova-home__weather">
    <i className={`ph ph-${icon}`} aria-hidden="true" />{Math.round(weather.temperature_c)}°
  </span>
}

async function readPlayer(signal: AbortSignal) {
  const zones = await api.get<{ coordinator: Player }[]>(sonos + "/zones", signal)
  const players = zones.map(z => z.coordinator).filter(p => p.state?.currentTrack?.title)
  const playing = players.filter(p => p.state.playbackState === "PLAYING")
  // Never guess the target of a transport button when several rooms are active.
  const choices = playing.length ? playing : players.filter(p => p.state.playbackState === "PAUSED_PLAYBACK")
  return choices.length === 1 ? choices[0] : null
}

export function HomeMusic() {
  const { t } = useUiText()
  const [player, refresh] = useVisibleReading(readPlayer, 15000)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const track = player?.state.currentTrack
  if (!player || !track) return null
  const playing = player.state.playbackState === "PLAYING"
  const art = track.albumArtUri
  const cover = art?.startsWith("https://i.scdn.co/") ? art : art?.startsWith("http://")
    ? sonos + "/art?url=" + encodeURIComponent(art) : null

  async function command(action: "play" | "pause" | "previous" | "next") {
    if (!player || busy) return
    setBusy(true)
    setFailed(false)
    try {
      const current = await readPlayer(AbortSignal.timeout(4000))
      if (current?.uuid !== player.uuid || current.roomName !== player.roomName
        || current.state.currentTrack?.title !== track?.title || current.state.playbackState !== player.state.playbackState) return
      await api.get(sonos + "/" + encodeURIComponent(player.roomName) + "/" + action, AbortSignal.timeout(5000))
    } catch { setFailed(true) }
    finally { setBusy(false); refresh() }
  }

  return (
    <div className="nova-home__music" title={player.roomName}>
      <div className="nova-home__album" aria-hidden="true">
        {cover && <img src={cover} alt="" referrerPolicy="no-referrer" onError={e => { e.currentTarget.hidden = true }} key={cover} />}
      </div>
      <div className="nova-home__artist">
        <span>{track.title}</span>
        <small>{failed ? t("homeMusicError") : track.artist || player.roomName}</small>
      </div>
      <Button type="button" variant="ghost" disabled={busy} aria-label={t("homePrevious")} onClick={() => command("previous")}>
        <i className="ph ph-skip-back" aria-hidden="true" />
      </Button>
      <Button type="button" variant="ghost" disabled={busy} aria-label={playing ? t("homePauseMusic") : t("homePlayMusic")}
        onClick={() => command(playing ? "pause" : "play")}>
        <i className={playing ? "ph ph-pause" : "ph ph-play"} aria-hidden="true" />
      </Button>
      <Button type="button" variant="ghost" disabled={busy} aria-label={t("homeNext")} onClick={() => command("next")}>
        <i className="ph ph-skip-forward" aria-hidden="true" />
      </Button>
    </div>
  )
}
