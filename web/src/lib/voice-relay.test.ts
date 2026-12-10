import assert from "node:assert/strict"
import test from "node:test"
import { hasRelayCandidate, isRemoteVoiceOrigin, voiceRelayConfig, waitForIceGathering } from "./voice-relay.ts"

test("loopback calls stay direct across browser hostname spellings", () => {
  for (const host of ["localhost", "LOCALHOST.", "app.localhost", "127.2", "0x7f000001",
    "[0:0:0:0:0:0:0:1]", "[::ffff:127.0.0.1]"]) {
    assert.equal(isRemoteVoiceOrigin(new URL(`http://${host}:18804`).hostname), false, host)
  }
  for (const host of ["localhost.example", "192.168.0.1", "[2001:db8::1]", "nova.example"]) {
    assert.equal(isRemoteVoiceOrigin(new URL(`https://${host}`).hostname), true, host)
  }
})

test("only a current preflight with credentials can configure relay-only ICE", () => {
  const iceServers = [{ urls: ["turn:example.invalid"], username: "fixture", credential: "fixture" }]
  const expiresAt = new Date(Date.now() + 60_000).toISOString()
  assert.deepEqual(voiceRelayConfig({ relayTicket: "ticket", iceServers, expiresAt }),
    { iceServers, iceTransportPolicy: "relay" })
  assert.equal(voiceRelayConfig({ provider: "openai-live" }), undefined)
  assert.throws(() => voiceRelayConfig({ provider: "voice-pipeline" }), /unavailable or expired/)
  assert.throws(() => voiceRelayConfig({ relayTicket: "ticket", iceServers, expiresAt: "2020-01-01" }), /expired/)
})

test("an SDP offer must contain a gathered relay candidate", () => {
  assert.equal(hasRelayCandidate("v=0\r\na=candidate:1 1 udp 100 192.0.2.1 12345 typ relay\r\n"), true)
  assert.equal(hasRelayCandidate("a=candidate:1 1 udp 100 192.0.2.1 12345 typ host\r\n"), false)
  assert.equal(hasRelayCandidate("a=mid:typ relay\r\n"), false)
})

const relayCandidate = "a=candidate:1 1 udp 100 192.0.2.1 12345 typ relay\r\n"
const secondCandidate = "a=candidate:2 1 udp 100 192.0.2.2 12346 typ relay\r\n"

class GatheringPeer extends EventTarget {
  iceGatheringState: RTCIceGatheringState = "gathering"
  localDescription: RTCSessionDescription | null = null

  setSdp(sdp: string) {
    this.localDescription = { type: "offer", sdp, toJSON: () => ({ type: "offer", sdp }) }
  }

  complete() {
    this.iceGatheringState = "complete"
    this.dispatchEvent(new Event("icegatheringstatechange"))
  }
}

test("a relay already in the offer starts one grace period and keeps concurrent candidates", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const peer = new GatheringPeer()
  peer.setSdp(relayCandidate)
  const offer = waitForIceGathering(peer, new AbortController().signal, true)
  mock.timers.tick(100)
  peer.setSdp(relayCandidate + secondCandidate)
  peer.dispatchEvent(new Event("icecandidate"))
  mock.timers.tick(150)
  assert.equal(await offer, relayCandidate + secondCandidate)
})

test("candidate events read current SDP and completion skips the relay grace period", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const peer = new GatheringPeer()
  const signal = new AbortController().signal
  const relay = waitForIceGathering(peer, signal, true)
  const direct = waitForIceGathering(peer, signal, false)
  peer.setSdp(relayCandidate)
  peer.dispatchEvent(new Event("icecandidate"))
  peer.complete()
  assert.equal(await relay, relayCandidate)
  assert.equal(await direct, relayCandidate)
})

test("a relay present at the original deadline succeeds even when the grace period extends past it", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const peer = new GatheringPeer()
  const offer = waitForIceGathering(peer, new AbortController().signal, true)
  mock.timers.tick(9_999)
  peer.setSdp(relayCandidate)
  peer.dispatchEvent(new Event("icecandidate"))
  mock.timers.tick(1)
  assert.equal(await offer, relayCandidate)
})

test("full gathering waits for completion even when candidates are already available", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const peer = new GatheringPeer()
  peer.setSdp(relayCandidate)
  const offer = waitForIceGathering(peer, new AbortController().signal, false)
  mock.timers.tick(500)
  peer.setSdp(relayCandidate + secondCandidate)
  peer.complete()
  assert.equal(await offer, relayCandidate + secondCandidate)
})

test("relay gathering distinguishes complete without a relay, timeout, and cancellation", async ({ mock }) => {
  mock.timers.enable({ apis: ["setTimeout"] })
  const peer = new GatheringPeer()
  const controller = new AbortController()
  const timeout = assert.rejects(waitForIceGathering(peer, controller.signal, true),
    /^Error: Remote Local Voice timed out gathering a TURN relay candidate \(\d+ ms\)\.$/)
  mock.timers.tick(10_000)
  await timeout

  const pending = waitForIceGathering(peer, controller.signal, true)
  peer.complete()
  await assert.rejects(pending, /finished gathering without a TURN relay candidate/)
  await assert.rejects(waitForIceGathering(peer, controller.signal, true), /finished gathering without a TURN relay candidate/)

  peer.iceGatheringState = "gathering"
  peer.setSdp(relayCandidate)
  const cancelled = waitForIceGathering(peer, controller.signal, true)
  const reason = new Error("Fixture cancellation")
  controller.abort(reason)
  mock.timers.tick(10_000)
  await assert.rejects(cancelled, error => error === reason)
  await assert.rejects(waitForIceGathering(peer, controller.signal, true), error => error === reason)
})
