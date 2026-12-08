const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const nova = path.resolve(__dirname, "../..")
const uiPackage = fs.realpathSync(path.join(nova, "node_modules/@redbamboo/ui"))
const shared = path.resolve(uiPackage, "../..")
const { chromium } = require(require.resolve("playwright", { paths: [path.join(shared, "packages/testing")] }))

async function verifyCallSettings(browser, url, viewport) {
  const page = await browser.newPage({ viewport })
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  let allowed = false
  let session = 0
  const admissions = []
  const voiceUpdates = []
  const closeRequests = []
  const base = "/api/apps/nova/discussions/settings-fixture"
  await page.route("**/api/auth/execution-token", route => route.fulfill({
    json: { accessToken: "fixture-only", expiresAt: new Date(Date.now() + 300_000).toISOString() },
  }))
  await page.route(`**${base}/**`, async route => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (pathname === `${base}/voice-options`) {
      return route.fulfill({ json: {
        defaultProvider: "openai-live", providers: [
          { id: "openai-live", name: "GPT-Live", defaultVoice: "marin", voices: [{ id: "marin", name: "Marin" }] },
          { id: "voice-pipeline", name: "Voice Pipeline", defaultSpeechProvider: "tts-local", voices: [],
            speechProviders: [
              { id: "tts-local", name: "Qwen", defaultVoice: "Serena", voices: [{ id: "Serena", name: "Serena" }] },
              { id: "elevenlabs", name: "ElevenLabs", agentVoice: "AgentVoice",
                unavailableReason: allowed ? null : "Allow this provider in Voice Pipeline settings.",
                voices: [{ id: "AgentVoice", name: "Nova" }, { id: "SecondVoice", name: "Second voice" }] },
            ] },
        ],
      } })
    }
    if (pathname === `${base}/voice-sessions` && request.method() === "POST") {
      const { selection } = request.postDataJSON()
      admissions.push(selection)
      session++
      return route.fulfill({ json: { id: `test-${session}`, provider: selection.provider, voice: selection.voice, answerSdp: "fake" } })
    }
    if (pathname.endsWith("/voice")) {
      voiceUpdates.push({ pathname, ...request.postDataJSON() })
      return route.fulfill({ json: { voice: "SecondVoice", effective: "next_reply" } })
    }
    assert.ok(pathname.endsWith("/close"), `Unexpected request ${pathname}`)
    closeRequests.push(pathname)
    return route.fulfill({ json: { closed: true } })
  })
  await page.addInitScript(() => {
    const counters = { microphone: 0, peer: 0, closed: 0, stopped: 0 }
    globalThis.fixtureCounters = counters
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      async getUserMedia() {
        ++counters.microphone
        const track = { enabled: true, stop() { ++counters.stopped } }
        return { getTracks: () => [track], getAudioTracks: () => [track] }
      },
    } })
    globalThis.RTCPeerConnection = class extends EventTarget {
      iceGatheringState = "complete"
      constructor() { super(); ++counters.peer }
      addTrack() {}
      createDataChannel() { return { close() {} } }
      async createOffer() { return { sdp: "fixture-offer" } }
      async setLocalDescription(offer) { this.localDescription = offer }
      async setRemoteDescription() { this.connectionState = "connected"; this.onconnectionstatechange?.() }
      close() { ++counters.closed }
    }
  })
  await page.goto(`${url}?settings`)
  const open = page.getByRole("button", { name: "Open voice" })
  await open.click()
  const panel = page.getByRole(viewport.width >= 1024 ? "complementary" : "dialog", { name: "Voice conversation with Nova" })
  const provider = panel.getByLabel("Call provider", { exact: true })
  const speech = panel.getByLabel("Speech provider", { exact: true })
  const voice = panel.getByLabel("Voice", { exact: true })
  const call = panel.getByRole("button", { name: "Start voice call" })
  await provider.waitFor({ timeout: 8000 }).catch(async error => {
    throw new Error(`${error.message}\n${await page.locator("body").innerText()}`)
  })
  assert.equal(await provider.inputValue(), "openai-live")
  assert.equal(await speech.count(), 0)
  await provider.selectOption("voice-pipeline")
  assert.equal(await speech.inputValue(), "tts-local")
  assert.equal(await voice.inputValue(), "Serena")
  await speech.selectOption("elevenlabs")
  assert.ok(await call.isDisabled())
  assert.equal(await voice.inputValue(), "AgentVoice")
  assert.ok(await panel.getByText("Allow this provider", { exact: false }).isVisible())

  allowed = true
  await panel.getByRole("button", { name: "Reload options" }).click()
  await call.click()
  await panel.getByRole("button", { name: "Mute microphone" }).click()
  await panel.getByText("Call settings", { exact: true }).click()
  await voice.selectOption("SecondVoice")
  await panel.getByRole("button", { name: "Apply to next reply" }).click()
  await panel.getByText("The next reply will use this voice.").waitFor()
  assert.equal(admissions.length, 1)
  assert.deepEqual(voiceUpdates, [{ pathname: `${base}/voice-sessions/test-1/voice`, voice: "SecondVoice" }])

  await provider.selectOption("openai-live")
  await panel.getByRole("button", { name: "Reconnect call" }).click()
  await panel.getByRole("button", { name: "Unmute microphone" }).waitFor()
  assert.deepEqual(admissions, [
    { provider: "voice-pipeline", speechProvider: "elevenlabs", voice: "AgentVoice" },
    { provider: "openai-live", voice: "marin" },
  ])
  assert.deepEqual(await page.evaluate(() => globalThis.fixtureCounters), { microphone: 1, peer: 2, closed: 1, stopped: 0 })
  const ending = page.waitForResponse(response => response.url().endsWith("test-2/close"))
  await panel.getByRole("button", { name: "End voice session" }).click()
  await ending
  await panel.waitFor({ state: "hidden" })
  assert.deepEqual(closeRequests, [`${base}/voice-sessions/test-2/close`])
  assert.deepEqual(await page.evaluate(() => globalThis.fixtureCounters), { microphone: 1, peer: 2, closed: 2, stopped: 1 })
  await open.click()
  await provider.waitFor({ timeout: 8000 }).catch(async error => {
    throw new Error(`${error.message}\n${await page.locator("body").innerText()}`)
  })
  assert.equal(await provider.inputValue(), "openai-live")
  assert.equal(await voice.inputValue(), "marin")
  assert.deepEqual(errors, [])
  await page.close()
  return { admissions, voiceUpdates, closeRequests }
}

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error("REDLEAF_SCRATCH_DIR required")
  const { createServer } = await import(pathToFileURL(require.resolve("vite", { paths: [nova] })))
  const { default: react } = await import(pathToFileURL(require.resolve("@vitejs/plugin-react", { paths: [nova] })))
  const { default: tailwindcss } = await import(pathToFileURL(require.resolve("@tailwindcss/vite", { paths: [nova] })))
  const output = path.join(scratch, "voice-session-runtime")
  fs.mkdirSync(output, { recursive: true })
  const server = await createServer({
    configFile: false,
    root: __dirname,
    cacheDir: path.join(output, "vite-cache"),
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        react: path.join(nova, "node_modules/react"),
        "react-dom": path.join(nova, "node_modules/react-dom"),
      },
    },
    server: {
      host: "127.0.0.1",
      port: 0,
      fs: { allow: [path.resolve(nova, ".."), shared, output] },
    },
  })
  let browser
  const results = []
  try {
    await server.listen()
    browser = await chromium.launch({ headless: true })
    for (const fixture of [
      { label: "desktop", viewport: { width: 1440, height: 1000 } },
      { label: "mobile", viewport: { width: 390, height: 844 } },
    ]) {
      const page = await browser.newPage({ viewport: fixture.viewport })
      const pageErrors = []
      const consoleErrors = []
      const paidRequests = []
      page.on("pageerror", error => pageErrors.push(error.message))
      page.on("console", message => {
        if (message.type() === "error") consoleErrors.push(message.text())
      })
      page.on("request", request => {
        const url = request.url()
        if (url.includes("/voice-session/sessions") || url.includes("api.openai.com")) paidRequests.push(url)
      })
      await page.addInitScript(() => {
        globalThis.__voiceWakeLock = { requests: 0, releases: 0 }
        Object.defineProperty(navigator, "wakeLock", {
          configurable: true,
          value: {
            request: async type => {
              if (type !== "screen") throw new Error(`unexpected wake lock ${type}`)
              globalThis.__voiceWakeLock.requests++
              let released = false
              let onRelease
              return {
                get released() { return released },
                async release() {
                  if (released) return
                  released = true
                  globalThis.__voiceWakeLock.releases++
                  onRelease?.()
                },
                addEventListener(_type, listener) { onRelease = listener },
              }
            },
          },
        })
      })
      await page.goto(server.resolvedUrls.local[0], { waitUntil: "networkidle" })
      const name = "Voice conversation with Nova"
      const panel = page.getByRole("dialog", { name })
      const isDesktop = fixture.label === "desktop"
      const initial = isDesktop ? page.getByRole("complementary", { name }) : panel
      await initial.waitFor()
      await initial.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)))
      assert.equal(await initial.getAttribute("data-presentation"), isDesktop ? "pane" : "focus")
      if (isDesktop) {
        const list = await page.getByRole("complementary", { name: "Discussions" }).boundingBox()
        const chat = await page.getByRole("region", { name: "Discussion", exact: true }).boundingBox()
        const voice = await initial.boundingBox()
        assert.ok(list && chat && voice && list.x < chat.x && chat.x < voice.x, "desktop: three panes")
        assert.equal(await initial.getByRole("region", { name: "Live discussion" }).count(), 0)
        await initial.getByRole("button", { name: "Show full screen" }).focus()
        await page.keyboard.press("Shift+Tab")
        assert.equal(await page.evaluate(() => document.activeElement.textContent), "Voice trigger")
      } else {
        await initial.getByRole("button", { name: "Show full screen" }).waitFor()
        const bounds = await initial.boundingBox()
        assert.ok(bounds && bounds.width >= fixture.viewport.width - 1 && bounds.height >= fixture.viewport.height - 1)
      }
      await initial.getByRole("button", { name: "Mute microphone" }).click()
      await initial.getByRole("button", { name: "Show full screen" }).click()
      await panel.waitFor()
      assert.equal(await panel.getAttribute("data-presentation"), "fullscreen")
      assert.equal(await panel.getByRole("button", { name: "Unmute microphone" }).count(), 1)
      await panel.getByRole("button", { name: "Exit full screen" }).focus()
      await page.keyboard.press("Shift+Tab")
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "End voice session")
      const discussion = page.getByRole("region", { name: "Live discussion" })
      await panel.waitFor()
      await discussion.waitFor()
      assert.deepEqual(await page.evaluate(() => globalThis.__voiceWakeLock), { requests: 1, releases: 0 })
      const discussionBody = discussion.locator(".nova-voice-mode__discussion-body")
      const discussionBodyStyle = await discussionBody.evaluate(element => {
        const style = getComputedStyle(element)
        return { maskImage: style.maskImage || style.webkitMaskImage }
      })
      assert.notEqual(discussionBodyStyle.maskImage, "none")
      assert.match(discussionBodyStyle.maskImage, /56px/)
      assert.equal(await discussion.getByText("Can you check what the real voice session is doing with my memory?").count(), 1)
      assert.equal(await discussion.getByText("I’m checking the canonical Nova session now.", { exact: false }).count(), 1)
      assert.equal(await discussion.getByText("Yes. This live voice is attached", { exact: false }).count(), 1)
      assert.equal(await discussion.getByText("voice-causal-context", { exact: false }).count(), 0,
        `${fixture.label}: private voice context must never render`)
      const acceptedUser = discussion.locator("[data-chat-user-bubble]")
        .filter({ hasText: "Can you check what the real voice session" })
      const assistantReply = discussion.locator(".markdown-body")
        .filter({ hasText: "I’m checking the canonical Nova session" })
      const assistantReplyHandle = await assistantReply.elementHandle()
      assert.ok(assistantReplyHandle)
      const userPrecedesReply = await acceptedUser.evaluate((user, reply) =>
        Boolean(user.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING), assistantReplyHandle)
      assert.ok(
        userPrecedesReply,
        `${fixture.label}: accepted voice user turn must precede its assistant response`,
      )
      const toolSquare = discussion.getByRole("button", { name: "Read" })
      assert.equal(await toolSquare.count(), 1)
      const toolSquareStyle = await toolSquare.evaluate(element => {
        const style = getComputedStyle(element)
        return { width: style.width, height: style.height, borderWidth: style.borderWidth, padding: style.padding }
      })
      assert.deepEqual(toolSquareStyle, { width: "10px", height: "10px", borderWidth: "0px", padding: "0px" })
      await toolSquare.click()
      const toolDialog = page.getByRole("dialog", { name: "Read", exact: true })
      await toolDialog.waitFor()
      assert.equal(await toolDialog.getByText("Loaded the relevant memory index and voice-session decisions.", { exact: false }).count(), 1)
      await page.keyboard.press("Escape")
      await toolDialog.waitFor({ state: "hidden" })
      assert.equal(await page.getByTestId("end-count").textContent(), "0", "closing tool detail must not end voice mode")
      await toolSquare.evaluate(element => element.blur())
      const voiceSquares = discussion.getByRole("button", { name: "voice-session" })
      assert.equal(await voiceSquares.count(), 2, `${fixture.label}: start and end markers must both render`)
      for (let index = 0; index < 2; index++) {
        const markerStyle = await voiceSquares.nth(index).evaluate(element => {
          const style = getComputedStyle(element)
          const marker = element.querySelector(".activity-marker-visual")
          return {
            width: style.width,
            height: style.height,
            borderRadius: style.borderRadius,
            borderWidth: style.borderWidth,
            backgroundColor: getComputedStyle(marker ?? element).backgroundColor,
          }
        })
        assert.equal(markerStyle.width, "10px")
        assert.equal(markerStyle.height, "10px")
        assert.equal(markerStyle.borderRadius, "2px")
        assert.equal(markerStyle.borderWidth, "0px")
        assert.notEqual(markerStyle.backgroundColor, "rgba(0, 0, 0, 0)")
      }
      await voiceSquares.first().click()
      const startDialog = page.getByRole("dialog", { name: "voice-session", exact: true })
      await startDialog.waitFor()
      assert.equal(await startDialog.getByText("Natural Voice started", { exact: true }).count(), 1)
      assert.equal(await startDialog.getByText('\"state\": \"started\"', { exact: false }).count(), 1)
      await startDialog.focus()
      await page.keyboard.press("Escape")
      await startDialog.waitFor({ state: "hidden" })
      await voiceSquares.last().click()
      const endDialog = page.getByRole("dialog", { name: "voice-session", exact: true })
      await endDialog.waitFor()
      assert.equal(await endDialog.getByText("Natural Voice ended", { exact: true }).count(), 1)
      assert.equal(await endDialog.getByText('\"reason\": \"ended_by_user\"', { exact: false }).count(), 1)
      await endDialog.focus()
      await page.keyboard.press("Escape")
      await endDialog.waitFor({ state: "hidden" })
      assert.equal(await page.getByTestId("end-count").textContent(), "0", "event detail must not end voice mode")
      await voiceSquares.last().evaluate(element => element.blur())
      assert.equal(paidRequests.length, 0)
      assert.deepEqual(pageErrors, [])
      assert.deepEqual(consoleErrors, [])
      const bounds = await discussion.boundingBox()
      assert.ok(bounds && bounds.height >= 128, `${fixture.label}: discussion must remain usefully tall`)
      assert.ok(bounds && bounds.y + bounds.height <= fixture.viewport.height, `${fixture.label}: discussion must remain inside the viewport`)
      const layout = await page.evaluate(() => {
        const rect = selector => {
          const element = document.querySelector(selector)
          if (!element) return null
          const bounds = element.getBoundingClientRect()
          return { top: bounds.top, bottom: bounds.bottom, height: bounds.height }
        }
        const scroller = Array.from(document.querySelectorAll("[data-slot='chat-panel'] *"))
          .find(element => getComputedStyle(element).overflowY === "auto")
        return {
          main: rect(".nova-voice-mode main"),
          identity: rect(".nova-voice-mode__identity"),
          discussion: rect(".nova-voice-mode__discussion"),
          footer: rect(".nova-voice-mode footer"),
          scroller: scroller ? {
            clientHeight: scroller.clientHeight,
            scrollHeight: scroller.scrollHeight,
            scrollTop: scroller.scrollTop,
          } : null,
        }
      })
      assert.ok(layout.identity && layout.identity.top >= 0, `${fixture.label}: portrait must remain inside the viewport`)
      assert.ok(layout.scroller, `${fixture.label}: discussion must expose its own scroller`)
      if (fixture.label === "mobile") {
        assert.ok(layout.scroller.scrollHeight > layout.scroller.clientHeight, "mobile: long discussion must scroll in place")
      }
      await page.screenshot({ path: path.join(output, `${fixture.label}.png`), fullPage: true })
      await panel.getByRole("button", { name: "Exit full screen" }).focus()
      await page.keyboard.press("Escape")
      await initial.getByRole("button", { name: "Show full screen" }).waitFor()
      assert.equal(await initial.getAttribute("data-presentation"), isDesktop ? "pane" : "focus")
      assert.equal(await initial.getByRole("button", { name: "Unmute microphone" }).count(), 1)
      assert.equal(await page.getByTestId("end-count").textContent(), "0", "changing presentation keeps the call active")
      await initial.getByRole("button", { name: "End voice session" }).focus()
      await page.keyboard.press("Escape")
      assert.equal(await page.getByTestId("end-count").textContent(), "1", "voice pane must retain Escape-to-end")
      await page.waitForFunction(() => globalThis.__voiceWakeLock.releases === 1)
      const wakeLock = await page.evaluate(() => globalThis.__voiceWakeLock)
      results.push({ label: fixture.label, bounds, layout, discussionBodyStyle, toolSquareStyle, wakeLock, paidRequests, pageErrors, consoleErrors })
      await page.close()
    }
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      results.push({ label: `call settings ${viewport.width}px`, ...await verifyCallSettings(browser, server.resolvedUrls.local[0], viewport) })
    }
  } finally {
    await browser?.close()
    await server.close()
  }
  fs.writeFileSync(path.join(output, "results.json"), JSON.stringify(results, null, 2))
  console.log(JSON.stringify(results, null, 2))
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
