// "Hey Nova" on Home, from the first byte to listening: the real controls, worker, detector and model,
// served the way RedLeaf serves plugin files, by a server that can trickle, freeze or lose a download.
const assert = require("node:assert/strict")
const fs = require("node:fs")
const http = require("node:http")
const os = require("node:os")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

const web = path.resolve(__dirname, "../..")
const shared = path.resolve(fs.realpathSync(path.join(web, "node_modules/@redbamboo/ui")), "../..")
const { chromium } = require(require.resolve("playwright", { paths: [path.join(shared, "packages/testing")] }))
const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm" }

async function build(outDir) {
  const vite = await import(pathToFileURL(path.join(web, "node_modules/vite/dist/node/index.js")))
  const react = (await import(pathToFileURL(path.join(web, "node_modules/@vitejs/plugin-react/dist/index.js")))).default
  const { config } = await vite.loadConfigFromFile({ command: "build", mode: "production" }, path.join(web, "vite.config.ts"))
  await vite.build({
    configFile: false, root: __dirname, base: "./", publicDir: false, logLevel: "error",
    plugins: [react()], resolve: config.resolve, worker: config.worker, build: { outDir, emptyOutDir: true, target: "es2023" },
  })
}

// What the microphone hears: a second of quiet, then the phrase, over and over.
function spoken(file) {
  const phrase = fs.readFileSync(path.join(web, "tests/voice-session-runtime/wake/hey-nova.pcm"))
  const sound = Buffer.concat([Buffer.alloc(32_000), phrase, Buffer.alloc(48_000)])
  const header = Buffer.alloc(44)
  header.write("RIFF", 0)
  header.writeUInt32LE(36 + sound.length, 4)
  header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(16_000, 24)
  header.writeUInt32LE(32_000, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write("data", 36)
  header.writeUInt32LE(sound.length, 40)
  fs.writeFileSync(file, Buffer.concat([header, sound]))
  return file
}

async function serve(root) {
  const state = { mode: "normal", requests: [], more: null }
  const server = http.createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://localhost")
    state.requests.push(`${request.method} ${pathname}`)
    const file = pathname.startsWith("/plugin-assets/nova/wake/")
      ? path.join(web, "public/wake", path.basename(pathname)) : path.join(root, pathname === "/" ? "index.html" : pathname)
    const isDetector = pathname.endsWith(".wasm")
    if (!fs.existsSync(file) || (isDetector && state.mode === "missing")) return response.writeHead(404).end("Not found")
    const bytes = fs.readFileSync(file)
    response.writeHead(200, {
      "Content-Type": types[path.extname(file)] ?? "application/octet-stream", "Content-Length": bytes.length,
      "Cache-Control": pathname.startsWith("/assets/") ? "private, max-age=31536000, immutable" : "no-cache",
    })
    if (!isDetector || state.mode !== "held") return response.end(bytes)
    // One sixth now, then one more each time the test asks.
    const size = Math.ceil(bytes.length / 6)
    let sent = 0
    state.more = () => {
      response.write(bytes.subarray(sent, sent += size))
      if (sent >= bytes.length) response.end()
    }
    state.more()
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  return { state, url: `http://127.0.0.1:${server.address().port}/`, close: () => { server.closeAllConnections(); server.close() } }
}

async function main() {
  const out = fs.mkdtempSync(path.join(process.env.REDLEAF_SCRATCH_DIR ?? os.tmpdir(), "home-wake-"))
  let browser, server, profiles = 0
  try {
    await build(out)
    server = await serve(out)
    const { state } = server

    // `args` describe the device: how much memory one module may have, what the microphone hears.
    async function open(mode, prepare, ...args) {
      Object.assign(state, { mode, requests: [], more: null })
      // A profile on disk, as on a tablet: a private window's cache refuses a file this large.
      browser = await chromium.launchPersistentContext(path.join(out, `profile-${++profiles}`), {
        permissions: ["microphone"], args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", ...args],
      })
      const page = await browser.newPage()
      await page.addInitScript(() => {
        globalThis.tracks = []
        const ask = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
        navigator.mediaDevices.getUserMedia = async options => {
          const stream = await ask(options)
          tracks.push(...stream.getTracks())
          return stream
        }
      })
      if (prepare) await page.addInitScript(prepare)
      await page.clock.install()
      await page.goto(server.url)
      const toggle = page.getByRole("switch")
      await toggle.click()
      return {
        page, toggle,
        detectors: () => state.requests.filter(request => request.endsWith(".wasm")).length,
        armed: () => page.locator('[role="switch"][aria-checked="true"]').waitFor({ timeout: 60_000 }),
        // A hint is only honest with the microphone closed.
        async says(text) {
          await page.getByText(text).waitFor({ timeout: 60_000 })
          assert.equal(await toggle.getAttribute("aria-checked"), "false")
          assert.ok(await page.evaluate(() => tracks.every(track => track.readyState === "ended")), "microphone left open")
        },
        microphones: () => page.evaluate(() => tracks.length),
        async done(name) {
          assert.deepEqual(state.requests.filter(request => !request.startsWith("GET ")), [], `${name}: nothing is sent`)
          await browser.close()
          console.log(`ok  ${name}`)
        },
      }
    }
    const until = async (check, what) => {
      for (const end = Date.now() + 30_000; !(await check());) {
        if (Date.now() > end) throw new Error(`Timed out: ${what}`)
        await new Promise(resolve => setTimeout(resolve, 50))
      }
    }

    {
      const home = await open("normal")
      await home.armed()
      assert.equal(home.detectors(), 1)
      await home.toggle.click()
      await home.toggle.click()
      await home.armed()
      assert.equal(home.detectors(), 1, "listening again reuses the detector")
      await home.done("the detector is downloaded once and then kept")
    }
    {
      // A device that refuses any single memory over 64 MB, as a small tablet can. The detector needs 31.
      const microphone = `--use-file-for-fake-audio-capture=${spoken(path.join(out, "hey-nova.wav"))}`
      const home = await open("normal", undefined, "--js-flags=--wasm-max-mem-pages=1024", microphone)
      await home.armed()
      await until(async () => await home.page.title() === "call", "the phrase starts a call")
      await home.done("a device with little memory listens, and hears the phrase")
    }
    {
      const home = await open("normal", undefined, "--js-flags=--wasm-max-mem-pages=256")
      await home.says("Wake phrase detection is not working.")
      await home.says(/RangeError.*memory/i)
      await home.done("a detector that cannot start says what the browser said")
    }
    {
      const home = await open("held")
      await until(() => state.more, "the detector download starts")
      for (let piece = 0; piece < 5; piece++) {
        // Five waits of 20 s: far past the 30 s limit in total, never that long without a byte.
        await home.page.waitForTimeout(300)
        await home.page.clock.fastForward(20_000)
        assert.equal(await home.toggle.getAttribute("aria-busy"), "true", `still loading after piece ${piece + 1}`)
        assert.equal(await home.microphones(), 0, "no microphone while loading")
        state.more()
      }
      await home.armed()
      await home.done("a slow download that keeps moving is waited for")
    }
    {
      const home = await open("held")
      await until(() => state.more, "the detector download starts")
      await home.page.waitForTimeout(300)
      await home.page.clock.fastForward(31_000)
      await home.says("The wake phrase could not be downloaded.")
      await home.done("a download that stops ends with its own hint")
    }
    {
      const home = await open("missing")
      await home.says("The wake phrase could not be downloaded.")
      assert.equal(await home.microphones(), 0)
      await home.done("a missing file is a download problem")
    }
    {
      const home = await open("normal", () => { delete AudioContext.prototype.audioWorklet; delete BaseAudioContext.prototype.audioWorklet })
      await home.says("This browser cannot listen for the wake phrase.")
      await home.done("a browser without audio worklets")
    }
    {
      const home = await open("normal")
      await home.armed()
      await home.page.evaluate(() => { Worker.prototype.postMessage = () => {} })
      await home.says("This device is too busy to listen for the wake phrase.")
      await home.done("a detector that falls behind")
    }
    {
      const home = await open("normal", () => {
        const connect = AudioNode.prototype.connect
        AudioNode.prototype.connect = function (target, ...rest) {
          if (target instanceof AudioWorkletNode) target.port.close()
          return connect.call(this, target, ...rest)
        }
      })
      await home.armed()
      await home.page.clock.fastForward(5_500)
      await home.says("No sound is coming from the microphone.")
      await home.done("a microphone that delivers nothing")
    }
  } finally {
    await browser?.close()
    server?.close()
    fs.rmSync(out, { recursive: true, force: true })
  }
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
