import assert from "node:assert/strict"
import test from "node:test"
import { isMobileClient, type ClientNavigator } from "./mobile-client.ts"

const desktopNavigator: ClientNavigator = { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" }

test("mobile detection recognizes client hints and mobile user agents", () => {
  assert.equal(isMobileClient(desktopNavigator), false)
  assert.equal(isMobileClient({ userAgent: desktopNavigator.userAgent, userAgentData: { mobile: true } }), true)
  assert.equal(isMobileClient({ userAgent: "Mozilla/5.0 (Linux; Android 16) Mobile" }), true)
  assert.equal(isMobileClient({ userAgent: "Mozilla/5.0 (iPhone) Mobile" }), true)
})
