import test from "node:test"
import assert from "node:assert/strict"
import { isHomePresentable, isHomeRoute, type HomeBootInputs } from "./home-boot.ts"

const ready: HomeBootInputs = {
  agentResolved: true, livesAnswered: true, voiceSettingsLoading: false,
  portraitUrl: "/api/assets/nova.png", portraitDecode: "ready",
}

test("Home is presentable once the Agent, the LIVE, its voice options and the portrait are settled", () => {
  assert.equal(isHomePresentable(ready), true)
  assert.equal(isHomePresentable({ ...ready, agentResolved: false }), false)
  assert.equal(isHomePresentable({ ...ready, livesAnswered: false }), false)
  assert.equal(isHomePresentable({ ...ready, voiceSettingsLoading: true }), false)
  assert.equal(isHomePresentable({ ...ready, portraitDecode: "pending" }), false)
})

test("failures settle Home rather than hold it", () => {
  // A failed live read answers lives as [], a failed agent read resolves the directory, and a
  // portrait that cannot decode releases too.
  assert.equal(isHomePresentable({ ...ready, portraitDecode: "failed" }), true)
  assert.equal(isHomePresentable({ ...ready, portraitUrl: null, portraitDecode: "pending" }), true)
})

test("Ambience or no avatar never waits for a portrait", () => {
  // The dashboard passes no portrait URL with Ambience, without an avatar, or without the Home package's host.
  assert.equal(isHomePresentable({ ...ready, portraitUrl: null, portraitDecode: "pending" }), true)
  assert.equal(isHomePresentable({ ...ready, portraitUrl: null, voiceSettingsLoading: true }), false)
})

test("Home routes", () => {
  assert.equal(isHomeRoute("/home"), true)
  assert.equal(isHomeRoute("/apps/home"), true)
  assert.equal(isHomeRoute("/apps/nova"), false)
  assert.equal(isHomeRoute("/home/settings"), false)
})
