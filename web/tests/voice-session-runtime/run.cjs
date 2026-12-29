const assert = require("node:assert/strict")
const fs = require("node:fs")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const nova = path.resolve(__dirname, "../..")
const uiPackage = fs.realpathSync(path.join(nova, "node_modules/@redbamboo/ui"))
const shared = path.resolve(uiPackage, "../..")
const { chromium } = require(require.resolve("playwright", { paths: [path.join(shared, "packages/testing")] }))

const failedRequests = []

async function verifyCallSettings(browser, url, viewport) {
  const page = await browser.newPage({ viewport })
  const errors = []
  page.on("requestfailed", request => failedRequests.push(`${request.url()} ${request.failure()?.errorText}`))
  page.on("pageerror", error => errors.push(error.message))
  let allowed = false
  let session = 0
  const admissions = []
  const settingsPath = "/api/apps/nova/voice-settings"
  let saved = { language: "en" }
  const saves = []
  const voiceUpdates = []
  const closeRequests = []
  const base = "/api/apps/nova/discussions/settings-fixture"
  await page.route("**/api/auth/execution-token", route => route.fulfill({
    json: { accessToken: "fixture-only", expiresAt: new Date(Date.now() + 300_000).toISOString() },
  }))
  // One set of Voice settings for every discussion (14852a7). A save sends only what changed.
  await page.route(`**${settingsPath}`, async route => {
    const change = route.request().postDataJSON()
    saves.push(change)
    saved = { ...saved, ...change }
    return route.fulfill({ json: saved })
  })
  await page.route(`**${base}/**`, async route => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (pathname === `${base}/voice-options`) {
      return route.fulfill({ json: {
        defaultProvider: "openai-live", settings: saved, providers: [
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
    if (pathname.endsWith("/settings")) {
      voiceUpdates.push({ pathname, ...request.postDataJSON() })
      return route.fulfill({ json: { effective: "next_reply" } })
    }
    if (pathname === `${base}/voice-rooms/destinations`) return route.fulfill({ json: { items: [] } })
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
  const modal = page.getByRole("dialog", { name: "Voice settings", exact: true })
  const settings = panel.getByRole("button", { name: "Voice settings for Nova", exact: true })
  const trigger = label => modal.getByRole("button", { name: label, exact: true })
  const current = (label, name) => trigger(label).getByText(name, { exact: true })
  const picker = page.getByRole("menu")
  async function choose(label, from, next) {
    await current(label, from).click()
    await picker.getByRole("menuitemradio").filter({ has: page.getByText(next, { exact: true }) }).click({ timeout: 8000 })
  }
  const save = modal.getByRole("button", { name: "Save changes", exact: true })
  const call = panel.getByRole("button", { name: "Start voice call" })
  await settings.click()
  await current("Call provider", "GPT-Live").waitFor({ timeout: 8000 })
  assert.equal(await trigger("Speech provider").count(), 0)
  await choose("Call provider", "GPT-Live", "Voice Pipeline")
  await current("Speech provider", "Qwen").waitFor()
  await choose("Speech provider", "Qwen", "ElevenLabs")
  await current("Voice", "Alexandra").waitFor()
  await modal.getByText("Allow this provider", { exact: false }).waitFor()
  allowed = true
  await modal.getByRole("button", { name: "Reload options" }).click()
  // Chat and calls share one language (e3152ba).
  await choose("Conversation language", "English", "French")
  assert.ok(await trigger("Conversation language").locator("svg").count())
  await save.click()
  await modal.waitFor({ state: "hidden" })
  assert.deepEqual(saves, [{ language: "fr", provider: "voice-pipeline", speechProvider: "elevenlabs" }])

  await panel.getByRole("button", { name: "Close voice mode" }).click()
  await panel.waitFor({ state: "hidden" })
  await open.click()
  await settings.click()
  await current("Conversation language", "French").waitFor()
  await current("Speech provider", "ElevenLabs").waitFor()
  if (process.env.VOICE_FIELD_PREVIEWS) {
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: path.join(process.env.VOICE_FIELD_PREVIEWS, `voice-preferences-${viewport.width}.png`), animations: "disabled" })
    await trigger("Conversation language").click()
    await picker.getByRole("menuitemradio", { name: "French" }).waitFor()
    await page.screenshot({ path: path.join(process.env.VOICE_FIELD_PREVIEWS, `voice-preferences-languages-${viewport.width}.png`), animations: "disabled" })
    await page.keyboard.press("Escape")
    await picker.waitFor({ state: "hidden" })
  }
  await trigger("Voice").click()
  await picker.getByRole("menuitemradio", { name: /Alexandra/ }).waitFor()
  await page.waitForFunction(() => !!document.activeElement?.closest('[role="menu"]'))
  await page.keyboard.press("Escape")
  await picker.waitFor({ state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Voice", null, { timeout: 5_000 })
    .catch(async error => {
      throw new Error(`${viewport.width} px menu focus: ${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 260))}\n${error.message}`)
    })
  await modal.getByRole("button", {name:"Cancel"}).click()
  await modal.waitFor({state:"hidden"})
  await call.click()
  await panel.getByRole("button", { name: "Mute microphone" }).click()
  await settings.click()
  await page.evaluate(() => {
    globalThis.fixtureChannels[0].onmessage({ data: JSON.stringify({
      type: "session.output_transcript.delta", event_id: "first-caption", caption_id: "one", caption_final: true, delta: "Spoken reply.",
    }) })
  })
  // The same words are also announced to screen readers, outside the visible messages.
  const spoken = panel.getByLabel("Spoken messages")
  await spoken.getByText("Spoken reply.", { exact: true }).waitFor()
  // The connection keeps its provider until the call ends; the voice changes for the next reply (713aa3a, 2b16edc).
  assert.ok(await trigger("Call provider").isDisabled())
  assert.ok(await trigger("Speech provider").isDisabled())
  await choose("Voice", "Alexandra", "Second voice")
  await save.click()
  await modal.getByText("Voice settings saved.").waitFor()
  assert.equal(admissions.length, 1)
  assert.deepEqual(voiceUpdates, [{ pathname: `${base}/voice-sessions/test-1/settings`, voice: "SecondVoice" }])
  assert.deepEqual(saves.slice(1), [{ voice: "SecondVoice" }])
  await modal.getByRole("button", { name: "Cancel" }).click()
  await modal.waitFor({ state: "hidden" })

  // End keeps the transcript, and a new call from that view can use another provider (0103633).
  const end = async id => {
    const ending = page.waitForResponse(response => response.url().endsWith(`${id}/close`))
    await panel.getByRole("button", { name: "End voice session" }).click()
    await ending
  }
  await end("test-1")
  await settings.click()
  await choose("Call provider", "Voice Pipeline", "GPT-Live")
  await save.click()
  await modal.waitFor({ state: "hidden" })
  await call.click()
  await panel.getByRole("button", { name: "Mute microphone" }).waitFor()
  await page.evaluate(() => {
    globalThis.fixtureChannels[0].onmessage({ data: JSON.stringify({
      type: "session.output_transcript.delta", event_id: "stale-caption", caption_id: "old", delta: "Late reply.",
    }) })
  })
  assert.equal(await spoken.getByText("Spoken reply.", { exact: true }).count(), 1)
  assert.equal(await panel.getByText("Late reply.", { exact: true }).count(), 0)
  assert.deepEqual(admissions, [
    { provider: "voice-pipeline", speechProvider: "elevenlabs", voice: "AgentVoice", language: "fr" },
    { provider: "openai-live", voice: "marin", language: "fr" },
  ])
  await end("test-2")
  await spoken.getByText("Spoken reply.", { exact: true }).waitFor()
  assert.deepEqual(closeRequests, [`${base}/voice-sessions/test-1/close`, `${base}/voice-sessions/test-2/close`])
  assert.deepEqual(await page.evaluate(() => globalThis.fixtureCounters), { microphone: 2, peer: 2, closed: 2, stopped: 2 })
  await panel.getByRole("button", { name: "Close voice mode" }).click()
  await panel.waitFor({ state: "hidden" })
  await open.click()
  await settings.click()
  await current("Call provider", "GPT-Live").waitFor({ timeout: 8000 })
  await current("Voice", "Marin").waitFor()
  assert.deepEqual(errors, [])
  await page.close()
  return { admissions, saves, voiceUpdates, closeRequests }
}

async function verifyRelay(browser, localUrl, remoteUrl) {
  const page = await browser.newPage()
  const errors = []
  page.on("requestfailed", request => failedRequests.push(`${request.url()} ${request.failure()?.errorText}`))
  page.on("pageerror", error => errors.push(error.message))
  const operations = []
  const admitted = []
  const alternatePortRequests = []
  let requests = 0
  let releasePreflight
  await page.route("**/api/auth/execution-token", route => route.fulfill({
    json: { accessToken: "fixture-only", expiresAt: new Date(Date.now() + 300_000).toISOString() },
  }))
  await page.route("**/api/apps/nova/discussions/relay-fixture/**", async route => {
    const operation = new URL(route.request().url()).pathname.split("/relay-fixture/")[1]
    // Opening the panel lists the rooms it could join. That is not part of admitting a call.
    if (operation === "voice-rooms/destinations") return route.fulfill({ json: { items: [] } })
    operations.push(operation)
    if (operation === "voice-relay-credentials") {
      alternatePortRequests.push(route.request().postDataJSON().supportsAlternateTurnPorts)
      const attempt = ++requests
      if (attempt === 1) await new Promise(resolve => { releasePreflight = resolve })
      if (attempt === 5) return route.fulfill({ status: 404, json: {} })
      await route.fulfill({ json: {
        relayTicket: `test-ticket-${attempt}`,
        iceServers: [{ urls: ["turn:fixture.invalid"], username: "fixture", credential: "fake" }],
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      } })
      return
    }
    if (operation === "voice-sessions") {
      const body = route.request().postDataJSON()
      admitted.push({
        relayTicket: body.relayTicket,
        relayCandidates: body.offerSdp.match(/\btyp relay\b/g)?.length ?? 0,
        gatheringState: await page.evaluate(() => globalThis.relayPeer.iceGatheringState),
        hasAlternatePortsFlag: Object.hasOwn(body, "supportsAlternateTurnPorts"),
      })
      await route.fulfill({ json: { id: `call-${admitted.length}`, provider: body.selection.provider, answerSdp: "fixture" } })
      return
    }
    await route.fulfill({ json: { closed: true } })
  })
  await page.addInitScript(() => {
    localStorage.setItem("leaf:installation-id", "relay-fixture-device")
    globalThis.relayConfigs = []
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: {
      async getUserMedia() {
        const track = { enabled: true, stop() {} }
        return { getTracks: () => [track], getAudioTracks: () => [track] }
      },
    } })
    globalThis.RTCPeerConnection = class extends EventTarget {
      constructor(config) {
        super()
        globalThis.relayConfigs.push(config ?? null)
        globalThis.relayPeer = this
        this.index = globalThis.relayConfigs.length
        this.iceGatheringState = this.index === 1 ? "complete" : "gathering"
      }
      addTrack() {}
      createDataChannel() { return { close() {} } }
      async createOffer() { return { sdp: "v=0\r\n" } }
      async setLocalDescription(offer) {
        this.localDescription = offer
        // The first working allocation is already visible before the wait starts.
        if (this.index === 2) this.addRelay()
        this.ready = true
      }
      addRelay() {
        this.localDescription = { sdp: this.localDescription.sdp + "a=candidate:1 1 udp 100 192.0.2.1 12345 typ relay\r\n" }
        this.dispatchEvent(new Event("icecandidate"))
      }
      complete() {
        this.iceGatheringState = "complete"
        this.dispatchEvent(new Event("icegatheringstatechange"))
      }
      async setRemoteDescription() { this.connectionState = "connected"; this.onconnectionstatechange?.() }
      close() {}
    }
  })
  const click = name => page.getByRole("button", { name, exact: true }).click()
  const state = (id, value) => page.waitForFunction(([id, value]) =>
    document.querySelector(`[data-testid="${id}"]`)?.textContent === value, [id, value], { timeout: 5_000 })
  try {
    await page.goto(`${remoteUrl}?relay`)
    await click("Open call")
    const preflight = page.waitForRequest("**/voice-relay-credentials")
    await click("Local Voice")
    await preflight
    await click("End call")
    await state("phase", "closed")
    releasePreflight()
    assert.deepEqual(await page.evaluate(() => globalThis.relayConfigs), [])
    assert.equal(admitted.length, 0)

    await click("Open call")
    await click("Local Voice")
    await page.getByText(/finished gathering without a TURN relay candidate/).waitFor()
    assert.equal(admitted.length, 0)
    await click("Local Voice")
    await state("session", "call-1")
    await state("phase", "connected")
    await click("Reconnect call")
    await page.waitForFunction(() => globalThis.relayPeer?.index === 3 && globalThis.relayPeer.ready)
    await page.evaluate(() => globalThis.relayPeer.addRelay())
    await state("session", "call-2")
    assert.deepEqual(admitted.map(call => [call.relayCandidates, call.gatheringState]), [[1, "gathering"], [1, "gathering"]])
    assert.deepEqual(admitted.map(call => call.relayTicket), ["test-ticket-3", "test-ticket-4"])
    assert.deepEqual(await page.evaluate(() => globalThis.relayConfigs.map(value => value.iceTransportPolicy)),
      ["relay", "relay", "relay"])
    assert.deepEqual(operations, [
      "voice-relay-credentials", "voice-relay-credentials", "voice-relay-credentials",
      "voice-sessions", "voice-relay-credentials", "voice-sessions",
    ])
    await click("Reconnect call")
    await state("error", "Leaf Voice relay is unavailable for this discussion or Nova server version.")
    await state("phase", "connected")
    await state("session", "call-2")
    assert.equal(admitted.length, 2)
    await click("End call")
    await state("phase", "closed")
    assert.equal(operations.at(-1), "voice-sessions/call-2/close")
    await click("Open call")
    await click("GPT-Live")
    await page.waitForFunction(() => globalThis.relayPeer?.index === 4 && globalThis.relayPeer.ready)
    await page.evaluate(() => globalThis.relayPeer.complete())
    await state("session", "call-3")
    assert.equal(admitted[2].relayTicket, undefined)
    assert.equal(admitted[2].gatheringState, "complete")
    assert.equal(await page.evaluate(() => globalThis.relayConfigs.at(-1)), null)
    await click("End call")
    await state("phase", "closed")
    await page.goto(`${localUrl}?relay`)
    await click("Open call")
    await click("Local Voice")
    await state("session", "call-4")
    assert.equal(admitted[3].relayTicket, undefined)
    assert.equal(admitted[3].gatheringState, "complete")
    assert.equal(requests, 5)
    assert.deepEqual(alternatePortRequests, [true, true, true, true, true])
    assert.ok(admitted.every(call => !call.hasAlternatePortsFlag))
    assert.deepEqual(await page.evaluate(() => globalThis.relayConfigs), [null])
    assert.deepEqual(errors, [])
  } finally {
    await page.close()
  }
}

async function main() {
  const relayOnly = process.argv.includes("--relay")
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
      ...(relayOnly ? { allowedHosts: ["voice.test"], hmr: false } : {}),
      fs: { allow: [path.resolve(nova, ".."), shared, output] },
    },
  })
  let browser
  const results = []
  try {
    await server.listen()
    const { REDLEAF_EXECUTION_TOKEN: unused, ...browserEnv } = process.env
    const localUrl = server.resolvedUrls.local[0]
    const remoteUrl = new URL(localUrl)
    remoteUrl.hostname = "voice.test"
    const args = relayOnly ? ["--no-proxy-server", "--host-resolver-rules=MAP voice.test 127.0.0.1",
      `--unsafely-treat-insecure-origin-as-secure=${remoteUrl.origin}`] : []
    browser = await chromium.launch({ headless: true, args, ...(process.env.VOICE_FIELD_PREVIEWS ? { channel: "msedge" } : {}), env: browserEnv })
    if (relayOnly) {
      await verifyRelay(browser, localUrl, remoteUrl.href)
      console.log("Voice relay runtime passed")
      return
    }
    for (const fixture of [
      { label: "desktop", viewport: { width: 1440, height: 1000 } },
      { label: "mobile", viewport: { width: 390, height: 844 } },
    ]) {
      const page = await browser.newPage({ viewport: fixture.viewport })
      const pageErrors = []
      const consoleErrors = []
      const paidRequests = []
      page.on("requestfailed", request => failedRequests.push(`${request.url()} ${request.failure()?.errorText}`))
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
      const isDesktop = fixture.label === "desktop"
      const initial = page.getByRole(isDesktop ? "complementary" : "dialog", { name })
      await initial.waitFor()
      await initial.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished)))
      assert.equal(await initial.getAttribute("data-presentation"), isDesktop ? "pane" : "focus")
      if (isDesktop) {
        const list = await page.getByRole("complementary", { name: "Discussions" }).boundingBox()
        const chat = await page.getByRole("region", { name: "Discussion", exact: true }).boundingBox()
        const voice = await initial.boundingBox()
        assert.ok(list && chat && voice && list.x < chat.x && chat.x < voice.x, "desktop: three panes")
        assert.equal(await initial.getByRole("region", { name: "Live transcript" }).count(), 1)
        await initial.getByRole("button", { name: "Minimize call" }).focus()
        await page.keyboard.press("Shift+Tab")
        assert.equal(await page.evaluate(() => document.activeElement.textContent), "Voice trigger")
      } else {
        await initial.getByRole("button", { name: "Minimize call" }).waitFor()
        const bounds = await initial.boundingBox()
        assert.ok(bounds && bounds.width >= fixture.viewport.width - 1 && bounds.height >= fixture.viewport.height - 1)
      }
      assert.equal(await initial.getByRole("button", { name: /full screen/i }).count(), 0)
      await initial.getByRole("button", { name: "Mute microphone" }).click()
      assert.equal(await initial.getByRole("button", { name: "Unmute microphone" }).count(), 1)
      await initial.getByRole("button", { name: "Minimize call" }).click()
      assert.equal(await page.getByTestId("start-count").textContent(), "1")
      assert.equal(await page.getByTestId("end-count").textContent(), "0", "minimizing keeps the call active")
      const discussion = initial.getByRole("region", { name: "Live transcript" })
      await discussion.waitFor()
      assert.deepEqual(await page.evaluate(() => globalThis.__voiceWakeLock), { requests: 1, releases: 0 })
      await discussion.getByText("Compris.", { exact: true }).waitFor()
      assert.equal(await discussion.locator("[data-chat-user-bubble]").count(), 3)
      // The call reads like any Nova chat: the bubble tells who spoke, not a name (7bba366).
      assert.equal(await discussion.getByText("You", { exact: true }).count(), 0)
      assert.equal(await discussion.getByText("Nova", { exact: true }).count(), 0)
      assert.equal(await discussion.locator("[data-chat-user-bubble]").getByText("Compris.", { exact: true }).count(), 0)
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
      // The dialog takes the focus a few milliseconds after it appears. From then on Escape is its own.
      await page.waitForFunction(() => !!document.activeElement?.closest('[role="dialog"]:not([data-slot="voice-session-panel"])'))
      await page.keyboard.press("Escape")
      await detail.waitFor({ state: "hidden" })
      assert.equal(await page.getByTestId("close-count").textContent(), "0", "Escape in a dialog leaves the call open")
      assert.equal(await page.getByTestId("end-count").textContent(), "0")
      assert.equal(paidRequests.length, 0)
      assert.deepEqual(pageErrors, [])
      assert.deepEqual(consoleErrors, [])
      await page.screenshot({ path: path.join(output, `${fixture.label}.png`), fullPage: true })
      const end = initial.getByRole("button", { name: "End voice session" })
      await end.focus()
      await page.keyboard.press("Escape")
      // Escape closes the view, and the view's owner decides what that does to the call (0103633, closeAction).
      assert.equal(await page.getByTestId("close-count").textContent(), "1", "Escape closes the voice view")
      assert.equal(await page.getByTestId("end-count").textContent(), "0", "Escape is not End")
      await end.click()
      assert.equal(await page.getByTestId("end-count").textContent(), "1")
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
  // A new file each time: the next run must not wipe what this one saw.
  const kept = process.env.REDLEAF_SCRATCH_DIR && path.join(process.env.REDLEAF_SCRATCH_DIR, `voice-session-runtime-failure-${Date.now()}.json`)
  if (kept) { fs.writeFileSync(kept, JSON.stringify({ error: error.stack, failedRequests }, null, 2)); console.error(`Kept in ${kept}`) }
})
