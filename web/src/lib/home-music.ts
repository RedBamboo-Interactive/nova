interface Song {
  title: string
  artist: string
  album?: string
  trackUri?: string
  uri?: string
  duration?: number
  albumArtUri?: string
  absoluteAlbumArtUri?: string
}

interface Room { uuid: string; roomName: string }
export interface Zone {
  coordinator: Room & { state: { playbackState: string; elapsedTime?: number; currentTrack?: Song } }
  members?: Room[]
}

// Sonos commonly supplies a relative /getaa as well as a proxyable full URL.
export function albumCover(track: Pick<Song, "absoluteAlbumArtUri" | "albumArtUri">) {
  for (const source of [track.absoluteAlbumArtUri, track.albumArtUri]) {
    if (source?.startsWith("https://i.scdn.co/")) return source
    if (source?.startsWith("http://")) return "/api/apps/smart-home/sonos/art?url=" + encodeURIComponent(source)
  }
  return null
}

function group(zone: Zone) {
  return zone.members?.map(room => room.uuid).sort().join("|")
}

export function samePlayback(before: Zone, after: Zone) {
  const a = before.coordinator, b = after.coordinator
  const one = a.state.currentTrack, two = b.state.currentTrack
  return a.uuid === b.uuid && a.roomName === b.roomName && group(before) === group(after)
    && a.state.playbackState === b.state.playbackState && !!one && !!two
    && one.title === two.title && one.artist === two.artist && one.album === two.album
    && (one.trackUri || one.uri) === (two.trackUri || two.uri)
}
