import { test } from "node:test"
import assert from "node:assert/strict"
import { albumCover, samePlayback, type Zone } from "./home-music.ts"

test("Home proxies the full Sonos URL even when the short cover field is relative", () => {
  const absoluteAlbumArtUri = "http://192.168.1.5:1400/getaa?s=1&u=x-sonos-spotify%3atrack"
  const albumArtUri = "/getaa?s=1&u=track"
  assert.equal(albumCover({ absoluteAlbumArtUri, albumArtUri }),
    "/api/apps/smart-home/sonos/art?url=" + encodeURIComponent(absoluteAlbumArtUri))
  assert.equal(albumCover({ albumArtUri: absoluteAlbumArtUri }), albumCover({ absoluteAlbumArtUri }))
  assert.equal(albumCover({ albumArtUri }), null)
  assert.equal(albumCover({ albumArtUri: "https://i.scdn.co/image/a" }), "https://i.scdn.co/image/a")
  assert.equal(albumCover({ albumArtUri: "https://i.scdn.co.example.org/a" }), null)
})

test("Home transport is tied to the displayed room group and recording", () => {
  const room = { uuid: "a", roomName: "Kitchen" }
  const other = { uuid: "b", roomName: "Living Room" }
  const song = { title: "Live", artist: "Artist", trackUri: "first" }
  const state = { playbackState: "PLAYING", currentTrack: song }
  const zone: Zone = { coordinator: { ...room, state }, members: [room, other] }
  assert.ok(samePlayback(zone, { ...zone, members: [other, room] }))
  assert.ok(!samePlayback(zone, { ...zone, members: [room] }))
  for (const next of [{ ...state, playbackState: "PAUSED_PLAYBACK" },
    { ...state, currentTrack: { ...song, trackUri: "different" } }]) {
    assert.ok(!samePlayback(zone, { ...zone, coordinator: { ...room, state: next } }))
  }
})
