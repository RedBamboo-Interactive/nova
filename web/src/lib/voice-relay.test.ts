import assert from "node:assert/strict"
import test from "node:test"
import { hasRelayCandidate, isRemoteVoiceOrigin, voiceRelayConfig } from "./voice-relay.ts"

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
