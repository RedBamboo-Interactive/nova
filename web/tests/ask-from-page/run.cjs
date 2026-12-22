// `leaf:ask` against the built plugin (run `pnpm build:pkg` first), in a small shell on a port of its own with
// stubbed routes and invented data. Needs REDLEAF_SCRATCH_DIR; ASK_ICONS=<a node_modules with @phosphor-icons/web>
// draws the icons in the screenshots.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const http = require("node:http")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const nova = path.resolve(__dirname, "../..")
const shared = path.resolve(fs.realpathSync(path.join(nova, "node_modules/@redbamboo/ui")), "../..")
const { chromium } = require(require.resolve("playwright", { paths: [path.join(shared, "packages/testing")] }))
const scratch = process.env.REDLEAF_SCRATCH_DIR
if (!scratch) throw new Error("REDLEAF_SCRATCH_DIR required")
const out = path.join(scratch, "ask-from-page")

const portrait = (from, to) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><path fill="url(#g)" d="M0 0h8v8H0z"/></svg>`)}`
const AGENTS = [["ada", "Ada", "Keeps the books and checks every figure", "#3b82f6", "#1e3a8a"], ["bram", "Bram", "Plans trips and finds the quiet route", "#f59e0b", "#7c2d12"], ["cleo", "Cleo", "Writes, edits and cuts what isn't needed", "#ec4899", "#581c87"], ["dov", "Dov", "Looks things up and says where they came from", "#10b981", "#064e3b"]]
  .map(([slug, name, description, from, to]) => ({ id: `agent-${slug}`, slug, name, description, avatarUrl: portrait(from, to), workspaceId: `ws-${slug}` }))
const TIERS = [{ slug: "standard", label: "Standard", color: "#3b82f6", icon: "ph-bold ph-circle", isDefault: true }, { slug: "deep", label: "Deep", color: "#f59e0b", icon: "ph-bold ph-brain", isDefault: false }]
const PROVIDERS = [{ slug: "example", name: "Example", backend: "example", icon: "ph-bold ph-cube", color: "#10b981", isDefault: true, hasApiKey: true }]

function discussion(id, agentId, title = null) {
  const at = "2026-12-22T09:00:00Z"
  return { id, entityId: `entity-${id}`, title, titleSource: title ? "manual" : null, sessionId: `session-${id}`, status: "idle", type: "chat", createdAt: at, lastActivity: at, messageCount: 0, lastReadAt: at, conversationRevision: 0, readConversationRevision: 0, agentId }
}

/** One page's server: what it was asked, and the failures a scenario wants. */
function fixtureServer() {
  const state = { reset() { Object.assign(state, { discussions: [], creations: [], keys: new Map(), uploads: [], sends: [], unknown: new Set(), failCreations: 0, failUploads: 0, holdCreation: null }) } }
  state.reset()
  const types = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".wasm": "application/wasm", ".woff2": "font/woff2", ".json": "application/json", ".svg": "image/svg+xml" }
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://fixture.invalid")
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const json = (value, status = 200) => { response.writeHead(status, { "Content-Type": "application/json" }); response.end(JSON.stringify(value)) }
    const file = name => { response.writeHead(200, { "Content-Type": types[path.extname(name)] ?? "application/octet-stream" }); fs.createReadStream(name).pipe(response) }
    const base = "/api/apps/nova/discussions"
    const post = request.method === "POST"

    if (pathname === "/auth/me") return json({ id: "person", name: "Person", email: "person@example.com", roles: ["admin"] })
    if (pathname === "/api/auth/execution-token") return json({ accessToken: "fixture-only", expiresAt: new Date(Date.now() + 3e6).toISOString() })
    if (pathname === "/api/apps/nova/agents") return json(AGENTS)
    if (pathname === "/ai-session/quality-modes") return json({ tiers: TIERS })
    if (pathname === "/ai-session/providers/configured") return json(PROVIDERS)
    if (pathname === base && post) {
      const input = JSON.parse(body)
      state.creations.push(input)
      if (state.failCreations > 0) { state.failCreations--; return json({ error: "unavailable", message: "The example service is restarting." }, 503) }
      if (state.holdCreation) await state.holdCreation
      const known = state.keys.get(input.idempotencyKey)
      if (known) return json(known)
      // Nova answers before the session exists.
      const created = { ...discussion(`new-${state.discussions.length + 1}`, input.agentId), sessionId: null }
      state.discussions.unshift(created)
      state.keys.set(input.idempotencyKey, created)
      return json(created)
    }
    if (pathname === base) return json(state.discussions)
    if (pathname === `${base}/sync`) return json({})
    if (pathname === "/ai-session/input-attachments" && post) {
      const name = /filename="([^"]+)"/.exec(body.toString("latin1"))[1]
      const mediaType = /Content-Type: (\S+)/.exec(body.toString("latin1"))[1]
      state.uploads.push(name)
      if (state.failUploads > 0) { state.failUploads--; return json({ error: "too_large", message: "The file is over the limit." }, 413) }
      return json({ id: `upload-${state.uploads.length}`, kind: "file", name, mediaType, size: 184320, downloadUrl: "/unused" })
    }
    const one = new RegExp(`^${base}/([^/]+)(/.*)?$`).exec(pathname)
    if (one) {
      const found = state.discussions.find(item => item.id === one[1])
      if (post && /^\/(message|messages|input)$/.test(one[2] ?? "")) { state.sends.push(pathname); return json({ accepted: true }) }
      if (!found) return json({ error: "not_found" }, 404)
      if (!one[2]) return json({ discussion: found, messages: [] })
      if (one[2] === "/history-page") return json({ discussion: found, session: found.sessionId ? { id: found.sessionId, status: "Idle" } : null, overlays: [], messages: [], page: { direction: "newest", projection: "standard", epoch: "e", oldestCursor: null, newestCursor: null, hasEarlier: false, hasLater: false, fromSequence: null, throughSequence: null, boundaryComplete: true } })
      if (one[2] === "/input-queue") return json({ items: [], sessionId: found.sessionId })
      if (one[2] === "/read") return json(found)
      if (one[2] === "/cards") return json([])
      if (one[2] === "/reactions") return json([])
    }
    if (pathname.startsWith("/plugin-assets/nova/")) {
      const asset = path.join(nova, "dist", pathname.slice("/plugin-assets/nova/".length))
      if (fs.existsSync(asset)) return file(asset)
    }
    if (/^\/(api|ai-session|auth|compute|openapi|plugin-assets|tts|stt|maintenance)/.test(pathname)) { state.unknown.add(`${request.method} ${pathname}`); return json({ error: "not_found" }, 404) }
    const asset = path.join(out, "shell", pathname)
    return file(fs.existsSync(asset) && fs.statSync(asset).isFile() ? asset : path.join(out, "shell/index.html"))
  })
  return { state, server }
}

async function buildShell() {
  const load = async name => import(pathToFileURL(require.resolve(name, { paths: [nova] })))
  const { build } = await load("vite")
  const icons = process.env.ASK_ICONS && path.join(process.env.ASK_ICONS, "@phosphor-icons/web/src")
  const singleton = { singleton: true }
  await build({
    configFile: false, root: __dirname, logLevel: "warn", base: "/",
    plugins: [
      (await load("@vitejs/plugin-react")).default(), (await load("@tailwindcss/vite")).default(),
      (await load("@module-federation/vite")).federation({
        name: "fixture", dts: false,
        remotes: { nova: { type: "module", name: "nova", entry: "/plugin-assets/nova/remoteEntry.js" } },
        shared: Object.fromEntries(["react", "react/jsx-runtime", "react-dom", "react-dom/client", "react-router-dom", "@redbamboo/ui", "@redbamboo/utility"].map(name => [name, singleton])),
      }),
      { name: "icons", transformIndexHtml: () => icons ? ["regular", "bold", "fill"].map(weight => ({ tag: "link", attrs: { rel: "stylesheet", href: `/icons/${weight}/style.css` } })) : [] },
    ],
    resolve: { dedupe: ["react", "react-dom", "react-router-dom"] },
    build: { outDir: path.join(out, "shell"), emptyOutDir: true, target: "es2023" },
  })
  if (icons) for (const weight of ["regular", "bold", "fill"]) fs.cpSync(path.join(icons, weight), path.join(out, "shell/icons", weight), { recursive: true })
}

async function main() {
  await buildShell()
  const { state, server } = fixtureServer()
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ headless: true })
  const results = []

  const statement = { name: "Example Bank December 2026.pdf", type: "application/pdf" }
  const composer = page => page.locator('[data-slot="composer"] textarea')
  const dialog = page => page.locator('[data-slot="dialog-content"][data-open]').filter({ hasText: "New Discussion" })
  const slots = page => page.evaluate(() => JSON.parse(localStorage.getItem("nova-anchors") ?? '{"slots":[null,null,null]}').slots)
  const drop = (page, file = statement) => page.evaluate(({ name, type }) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File(["invented"], name, { type, lastModified: 1 }))
    document.querySelector('[data-testid="page"]').dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }))
  }, file)
  const go = page => dialog(page).getByRole("button", { name: "Go", exact: true })

  async function scenario(name, options, run) {
    state.reset()
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: "dark", ...options.context })
    const page = await context.newPage()
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    // Nothing leaves this server.
    await page.route("**/*", route => new URL(route.request().url()).origin === origin || route.request().url().startsWith("data:") ? route.continue() : route.abort())
    await page.routeWebSocket("**/ws", () => {})
    if (options.anchored) {
      state.discussions = options.anchored.map((title, index) => discussion(`pinned-${index}`, AGENTS[index].id, title))
      await page.addInitScript(ids => { if (!localStorage.getItem("nova-anchors")) localStorage.setItem("nova-anchors", JSON.stringify({ version: 1, slots: ids })) }, [0, 1, 2].map(index => state.discussions[index]?.id ?? null))
    }
    try {
      await page.goto(origin + (options.path ?? "/apps/workspace"))
      if (!options.path) await page.getByTestId("page").waitFor()
      await page.waitForLoadState("networkidle")
      await run(page)
      // Asking never sends.
      assert.deepEqual(state.sends, [])
      assert.deepEqual(errors, [])
      results.push({ scenario: name, passed: true })
    } catch (error) {
      await page.screenshot({ path: path.join(out, "failure.png") }).catch(() => {})
      console.error({ scenario: name, errors, creations: state.creations, unknown: [...state.unknown] })
      throw error
    } finally { await context.close() }
  }

  /** The discussion is on screen with its draft and file ready, unsent, and the caret after the text. */
  async function waitsInComposer(page, text, files = [statement.name]) {
    for (const file of files) await page.locator('[data-slot="composer-attachments"]').getByText(file).waitFor()
    await page.waitForFunction(expected => {
      const input = document.activeElement
      return input?.matches('[data-slot="composer"] textarea') && input.value === expected && input.selectionStart === expected.length
    }, text, { timeout: 10_000 })
    const send = page.locator('[data-slot="composer"]:focus-within button:has(.ph-paper-plane)')
    const box = await send.boundingBox()
    assert.ok(box.x + box.width <= page.viewportSize().width, "the send button is on screen")
    assert.ok(await send.isEnabled())
  }

  const readStatement = "Read this statement into Movements on the page Spending."
  try {
    await scenario("a double ask opens one dialog over the app, and Cancel leaves nothing", {}, async page => {
      await page.getByRole("button", { name: "Ask" }).focus()
      await page.getByRole("button", { name: "Ask" }).evaluate(button => { button.click(); button.click() })
      await dialog(page).getByText("Cleo", { exact: true }).waitFor()
      await page.waitForTimeout(400)
      assert.equal(await dialog(page).count(), 1)
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("role")), "combobox")
      await page.screenshot({ path: path.join(out, "1-dialog-over-another-app.png") })
      await page.keyboard.press("Escape")
      await dialog(page).waitFor({ state: "detached" })
      await page.waitForTimeout(300)
      assert.equal(await dialog(page).count(), 0)
      assert.deepEqual(state.creations, [])
      assert.deepEqual(await slots(page), [null, null, null])
      assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith("nova-drafts"))), [])
      assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), "Ask")
    })

    await scenario("a dropped file waits in a pane beside the page", {}, async page => {
      await drop(page)
      await drop(page)
      await dialog(page).getByText("Cleo", { exact: true }).waitFor()
      // Keyboard only: the second Agent, then Go.
      await page.keyboard.press("ArrowDown")
      await page.keyboard.press("Enter")
      await waitsInComposer(page, readStatement)
      assert.equal(new URL(page.url()).pathname, "/apps/workspace")
      assert.ok(await page.getByTestId("page").isVisible())
      assert.deepEqual(await slots(page), ["new-1", null, null])
      assert.equal(state.creations.length, 1)
      const { idempotencyKey, ...choice } = state.creations[0]
      assert.deepEqual(choice, { agentId: "agent-bram", qualityTier: "standard", provider: "example" })
      assert.match(idempotencyKey, /^nova-ask:/)
      assert.deepEqual(state.uploads, [statement.name])
      // Still so once the closing dialog has given the focus back.
      await page.waitForTimeout(500)
      await waitsInComposer(page, readStatement)
      await page.screenshot({ path: path.join(out, "2-pinned-pane-with-draft-and-file.png") })
      await page.evaluate(() => document.documentElement.classList.remove("dark"))
      await page.waitForTimeout(300)
      await page.screenshot({ path: path.join(out, "2-pinned-pane-light.png") })
      // The same drop again, now that the first is done, is a new ask: a second pane, the first untouched.
      await drop(page)
      await go(page).click()
      await page.waitForFunction(() => document.querySelectorAll('[data-slot="nova-anchored-pane"]').length === 2)
      assert.deepEqual(await slots(page), ["new-1", "new-2", null])
    })

    await scenario("a double Go and a slow answer create one discussion", {}, async page => {
      let release
      state.holdCreation = new Promise(resolve => { release = resolve })
      await page.getByRole("button", { name: "Ask" }).click()
      await go(page).waitFor()
      await go(page).evaluate(button => { button.click(); button.click() })
      await dialog(page).waitFor({ state: "detached" })
      await page.getByRole("button", { name: "Ask" }).click()
      await page.waitForTimeout(300)
      assert.equal(await dialog(page).count(), 0)
      release()
      await waitsInComposer(page, "About the page Spending:", [])
      assert.equal(state.creations.length, 1)
    })

    await scenario("a failed creation and a failed upload are shown and lose nothing", {}, async page => {
      state.failCreations = 1
      state.failUploads = 1
      await drop(page)
      await go(page).click()
      await page.getByText("The example service is restarting.").waitFor()
      await go(page).waitFor()
      await page.waitForTimeout(300)
      await page.screenshot({ path: path.join(out, "4-failed-creation.png") })
      assert.deepEqual(await slots(page), [null, null, null])
      await go(page).click()
      const attachments = page.locator('[data-slot="composer-attachments"]')
      await attachments.getByText("The file is over the limit.").waitFor()
      assert.equal(await composer(page).inputValue(), readStatement)
      await dialog(page).waitFor({ state: "detached" })
      await page.waitForTimeout(400)
      assert.equal(await page.getByText("The example service is restarting.").count(), 0)
      await page.screenshot({ path: path.join(out, "5-failed-upload.png") })
      await attachments.getByTitle("Retry upload").click()
      await page.waitForFunction(() => !document.querySelector('[data-slot="composer"] button[disabled] .ph-paper-plane'))
      assert.equal(state.creations.length, 2)
      assert.equal(state.creations[0].idempotencyKey, state.creations[1].idempotencyKey)
      assert.deepEqual(state.uploads, [statement.name, statement.name])
    })

    await scenario("with every slot taken it opens in Nova and nothing pinned moves", { anchored: ["Spending: November statement", "Trip to the lakes", "Letter to the landlord"] }, async page => {
      const pinned = await slots(page)
      await drop(page)
      await go(page).click()
      await page.waitForURL("**/apps/nova/chat/new-4")
      await waitsInComposer(page, readStatement)
      await page.waitForTimeout(500)
      await waitsInComposer(page, readStatement)
      assert.deepEqual(await slots(page), pinned)
      assert.equal(state.creations.length, 1)
      assert.deepEqual(state.uploads, [statement.name])
      await page.screenshot({ path: path.join(out, "3-all-slots-taken.png") })
    })

    await scenario("on a phone it opens in Nova", { context: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } }, async page => {
      await drop(page)
      await go(page).click()
      await page.waitForURL("**/apps/nova/chat/new-1")
      await page.locator('[data-slot="composer-attachments"]').getByText(statement.name).waitFor()
      assert.equal(await composer(page).inputValue(), readStatement)
      const box = await page.locator('[data-slot="composer"] button:has(.ph-paper-plane)').boundingBox()
      assert.ok(box.x + box.width <= 390, "the send button is on screen")
      await page.waitForTimeout(400)
      assert.deepEqual(await slots(page), [null, null, null])
      await page.screenshot({ path: path.join(out, "6-phone.png") })
    })

    await scenario("in Nova the page keeps its own dialog, and the two never open together", { path: "/apps/nova/chat" }, async page => {
      await page.locator('[data-slot="chat-panel"], [data-slot="nova-discussion-pane"]').first().waitFor()
      const ask = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("leaf:ask", { cancelable: true, detail: { text: "From Nova" } })))
      await page.keyboard.press("Control+n")
      await dialog(page).waitFor()
      assert.equal(await ask(), false, "Nova takes the ask")
      await page.waitForTimeout(400)
      assert.equal(await dialog(page).count(), 1)
      await page.keyboard.press("Escape")
      await page.waitForTimeout(500)
      // The page's dialog closed; the ask that waited for it is here now, and Ctrl+N adds none over it.
      assert.equal(await dialog(page).count(), 1)
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("nova:open-new-discussion")))
      await page.waitForTimeout(300)
      assert.equal(await dialog(page).count(), 1)
      await go(page).click()
      await waitsInComposer(page, "From Nova", [])
      assert.deepEqual(await slots(page), ["new-1", null, null])
      // Nova's own New Discussion still opens in the centre.
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("nova:open-new-discussion")))
      await go(page).click()
      await page.waitForURL("**/apps/nova/chat/new-2")
      assert.deepEqual(await slots(page), ["new-1", null, null])
    })
    if (process.env.ASK_VERBOSE) console.log([...state.unknown])
  } finally {
    await browser.close()
    server.close()
    fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 2))
    console.table(results)
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
