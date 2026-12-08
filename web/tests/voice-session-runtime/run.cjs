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
          { id: "openai-live", entityId: "11111111-1111-4111-8111-111111111111", name: "GPT-Live", defaultVoice: "marin", voices: [{ id: "marin", entityId: "55555555-5555-4555-8555-555555555555", name: "Marin" }] },
          { id: "voice-pipeline", entityId: "22222222-2222-4222-8222-222222222222", name: "Voice Pipeline", defaultSpeechProvider: "tts-local", voices: [],
            speechProviders: [
              { id: "tts-local", entityId: "33333333-3333-4333-8333-333333333333", name: "Qwen", defaultVoice: "Serena", voices: [{ id: "Serena", entityId: "66666666-6666-4666-8666-666666666666", name: "Serena" }] },
              { id: "elevenlabs", entityId: "44444444-4444-4444-8444-444444444444", name: "ElevenLabs", agentVoice: "AgentVoice",
                unavailableReason: allowed ? null : "Allow this provider in Voice Pipeline settings.",
                voices: [{ id: "AgentVoice", entityId: "77777777-7777-4777-8777-777777777777", name: "Alexandra" }, { id: "SecondVoice", entityId: "88888888-8888-4888-8888-888888888888", name: "Second voice" }] },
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
    globalThis.fixtureChannels = []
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
      createDataChannel() {
        const channel = { close() {} }
        globalThis.fixtureChannels.push(channel)
        return channel
      }
      async createOffer() { return { sdp: "fixture-offer" } }
      async setLocalDescription(offer) { this.localDescription = offer }
      async setRemoteDescription() { this.connectionState = "connected"; this.onconnectionstatechange?.() }
      close() { ++counters.closed }
    }
  })
  const previewAvatar = process.env.VOICE_FIELD_PREVIEWS ? "&avatar=" + encodeURIComponent("http://127.0.0.1:18804/api/assets/0c6c4b2a-aeee-4481-9264-749ceabaf325.png") : ""
  await page.goto(`${url}?settings${previewAvatar}`)
  if (process.env.VOICE_FIELD_PREVIEWS && process.env.VOICE_SHELL_ICONS_ROOT) {
    await page.route("**/fixture-icons/**", route => {
      const [, weight, file] = new URL(route.request().url()).pathname.match(/\/fixture-icons\/(regular|bold)\/(style\.css|Phosphor(?:-Bold)?\.woff2?)$/) ?? []
      return weight && file
        ? route.fulfill({ path: path.join(process.env.VOICE_SHELL_ICONS_ROOT, weight, file) })
        : route.abort()
    })
    for (const weight of ["regular", "bold"]) await page.addStyleTag({ url: `/fixture-icons/${weight}/style.css` })
  }
  const open = page.getByRole("button", { name: "Open voice" })
  await open.click()
  const panel = page.getByRole(viewport.width >= 1024 ? "complementary" : "dialog", { name: "Voice conversation with Nova" })
  const field = label => panel.getByRole("group", { name: label, exact: true })
  const trigger = label => field(label).getByRole("combobox", { name: label, exact: true })
  const current = (label, name) => trigger(label).getByText(name, { exact: true })
  const picker = page.getByRole("listbox")
  async function choose(label, from, next) {
    await current(label, from).click()
    await picker.getByRole("option").filter({ has: page.getByText(next, { exact: true }) }).click({ timeout: 5000 })
  }
  const call = panel.getByRole("button", { name: "Start voice call" })
  const settings = panel.getByText("Call settings", { exact: true })
  await settings.click()
  await current("Call provider", "GPT-Live").waitFor({ timeout: 8000 }).catch(async error => {
    throw new Error(`${error.message}\n${await page.locator("body").innerText()}`)
  })
  assert.ok(await current("Call provider", "GPT-Live").isVisible())
  assert.equal(await field("Speech provider").count(), 0)
  await choose("Call provider", "GPT-Live", "Voice Pipeline")
  await current("Speech provider", "Qwen").waitFor()
  await current("Voice", "Serena").waitFor()
  await choose("Speech provider", "Qwen", "ElevenLabs")
  assert.ok(await call.isDisabled())
  await current("Voice", "Alexandra").waitFor()
  assert.ok(await panel.getByText("Allow this provider", { exact: false }).isVisible())

  allowed = true
  await panel.getByRole("button", { name: "Reload options" }).click()
  if (process.env.VOICE_FIELD_PREVIEWS) {
    await current("Speech provider", "ElevenLabs").waitFor()
    await panel.locator("img").first().evaluate(img => img.decode())
    if (process.env.VOICE_SHELL_ICONS_ROOT) {
      await page.evaluate(() => document.fonts.ready)
      assert.ok(await panel.locator('[data-slot="entity-media"] i').first()
        .evaluate(icon => getComputedStyle(icon, "::before").content !== "none"))
    }
    await page.screenshot({ path: path.join(process.env.VOICE_FIELD_PREVIEWS, `nova-call-fields-${viewport.width}.png`), animations: "disabled" })
    await current("Voice", "Alexandra").click()
    await picker.getByRole("option", { name: /Alexandra/ }).waitFor()
    await page.screenshot({ path: path.join(process.env.VOICE_FIELD_PREVIEWS, `nova-call-voice-picker-${viewport.width}.png`), animations: "disabled" })
    await page.keyboard.press("Escape")
    await picker.waitFor({ state: "hidden" })
    assert.ok(await trigger("Voice").evaluate(el => el === document.activeElement))
  }
  await call.click()
  await panel.getByRole("button", { name: "Mute microphone" }).click()
  if (await settings.locator("..").getAttribute("open") === null) await settings.click()

  await page.evaluate(() => {
    globalThis.fixtureChannels[0].onmessage({ data: JSON.stringify({
      type: "session.output_transcript.delta", event_id: "first-caption", caption_id: "one", caption_final: true, delta: "Spoken reply.",
    }) })
  })
  await panel.getByText("Spoken reply.", { exact: true }).waitFor()
  await choose("Voice", "Alexandra", "Second voice")
  await panel.getByRole("button", { name: "Apply to next reply" }).click()
  await panel.getByText("The next reply will use this voice.").waitFor()
  assert.equal(admissions.length, 1)
  assert.deepEqual(voiceUpdates, [{ pathname: `${base}/voice-sessions/test-1/voice`, voice: "SecondVoice" }])

  await choose("Call provider", "Voice Pipeline", "GPT-Live")
  await panel.getByRole("button", { name: "Reconnect call" }).click()
  await panel.getByRole("button", { name: "Unmute microphone" }).waitFor()
  await page.evaluate(() => {
    globalThis.fixtureChannels[0].onmessage({ data: JSON.stringify({
      type: "session.output_transcript.delta", event_id: "stale-caption", caption_id: "old", delta: "Late reply.",
    }) })
  })
  assert.equal(await panel.getByText("Spoken reply.", { exact: true }).count(), 1)
  assert.equal(await panel.getByText("Late reply.", { exact: true }).count(), 0)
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
  await settings.click()
  await current("Call provider", "GPT-Live").waitFor({ timeout: 8000 }).catch(async error => {
    throw new Error(`${error.message}\n${await page.locator("body").innerText()}`)
  })
  assert.ok(await current("Call provider", "GPT-Live").isVisible())
  await current("Voice", "Marin").waitFor()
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
    const { REDLEAF_EXECUTION_TOKEN: unused, ...browserEnv } = process.env
    browser = await chromium.launch({ headless: true, ...(process.env.VOICE_FIELD_PREVIEWS ? { channel: "msedge" } : {}), env: browserEnv })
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
        assert.equal(await initial.getByRole("region", { name: "Live transcript" }).count(), 1)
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
      const discussion = panel.getByRole("region", { name: "Live transcript" })
      await discussion.waitFor()
      assert.deepEqual(await page.evaluate(() => globalThis.__voiceWakeLock), { requests: 1, releases: 0 })
      await discussion.getByText("Compris.", { exact: true }).waitFor()
      assert.equal(await discussion.locator("[data-chat-user-bubble]").count(), 3)
      assert.equal(await discussion.getByText("Reply interrupted", { exact: true }).count(), 1)
      assert.equal(await discussion.locator("[data-slot=composer]").count(), 0)
      const bounds = await discussion.boundingBox()
      assert.ok(bounds && bounds.height >= 128 && bounds.y + bounds.height <= fixture.viewport.height)
      const layout = await discussion.evaluate(element => {
        const scroll = element.querySelector(".overflow-y-auto")
        return { height: scroll?.clientHeight, content: scroll?.scrollHeight }
      })
      assert.ok(layout.height > 0)
      await discussion.getByRole("button", { name: "Reply interrupted", exact: true }).last().click()
      const detail = page.getByRole("dialog", { name: "Reply interrupted", exact: true })
      await detail.waitFor()
      await page.keyboard.press("Escape")
      await detail.waitFor({ state: "hidden" })
      assert.equal(await page.getByTestId("end-count").textContent(), "0")
      assert.equal(paidRequests.length, 0)
      assert.deepEqual(pageErrors, [])
      assert.deepEqual(consoleErrors, [])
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
      results.push({ label: fixture.label, bounds, layout, wakeLock, paidRequests, pageErrors, consoleErrors })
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
