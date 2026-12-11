const assert = require("node:assert/strict")
const fs = require("node:fs")
const os = require("node:os")
const path = require("node:path")
const { pathToFileURL } = require("node:url")

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error("REDLEAF_SCRATCH_DIR is required")
  os.tmpdir = () => scratch
  const web = path.resolve(__dirname, "../..")
  const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(web, "../../redbamboo-packages")
  const { chromium } = require(require.resolve("playwright", { paths: [path.join(shared, "packages/testing")] }))
  const { createServer } = await import(pathToFileURL(require.resolve("vite", { paths: [web] })))
  const tailwind = (await import(pathToFileURL(require.resolve("@tailwindcss/vite", { paths: [web] })))).default
  const server = await createServer({
    configFile: false, root: __dirname, plugins: [tailwind()], logLevel: "error",
    cacheDir: path.join(scratch, "grouping-ui-vite"),
    resolve: { dedupe: ["react", "react-dom"] },
    server: { host: "127.0.0.1", port: 0, fs: { allow: [web, shared, fs.realpathSync(web), fs.realpathSync(shared)] } },
  })
  let browser
  try {
    await server.listen()
    browser = await chromium.launch({ headless: true, channel: process.env.NOVA_TEST_BROWSER_CHANNEL || undefined })
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    const errors = []
    page.on("pageerror", error => errors.push(error.message))
    const origin = new URL(server.resolvedUrls.local[0]).origin
    await page.route("**/*", route => {
      const url = new URL(route.request().url())
      return url.origin === origin && !url.pathname.startsWith("/api/") ? route.continue() : route.abort()
    })
    await page.clock.install()
    await page.goto(origin)
    const counts = () => page.evaluate(() => {
      const { reads, posts, aborts } = window.groupingFixture
      return { reads, posts, aborts }
    })
    const waitPosts = posts => page.waitForFunction(posts => window.groupingFixture.posts === posts, posts)
    const setMode = mode => page.evaluate(mode => { window.groupingFixture.mode = mode }, mode)
    const retry = page.getByRole("button", { name: "Retry", exact: true })
    const nextPass = async posts => {
      await page.clock.fastForward(121000)
      await waitPosts(posts)
    }
    await waitPosts(1)
    assert.equal(await retry.count(), 0)
    for (let posts = 2; posts <= 4; posts++) await nextPass(posts)
    await retry.click()
    await page.getByText("Retry scheduled", { exact: true }).waitFor()
    assert.equal(await retry.isDisabled(), true)
    assert.equal((await counts()).posts, 4)
    await setMode("defer")
    await nextPass(5)
    await page.getByText("Retry scheduled", { exact: true }).waitFor()
    await setMode("hold")
    await nextPass(6)
    assert.equal(await retry.isDisabled(), true)

    await page.getByRole("button", { name: "Change grouping input" }).click({ clickCount: 2 })
    assert.equal((await counts()).aborts, 0)
    assert.equal((await counts()).posts, 6)
    await page.clock.fastForward(13 * 60 * 1000)
    assert.equal((await counts()).aborts, 0)
    assert.equal((await counts()).posts, 6)
    await page.evaluate(() => window.groupingFixture.finish())
    await page.getByText("Fixture project", { exact: true }).waitFor()
    await waitPosts(7)
    assert.equal((await counts()).aborts, 0)
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByText("Fixture project", { exact: true }).waitFor()
    assert.equal(await page.locator("[data-discussion-id]").count(), 63)
    await page.getByRole("button", { name: "Disable grouping" }).click()
    await page.waitForFunction(() => window.groupingFixture.aborts === 1)
    await page.clock.fastForward(125000)
    assert.equal((await counts()).posts, 7)
    assert.deepEqual(errors, [])

    const evidence = { viewports: [1440, 390], discussions: 63, final: await counts(), pageErrors: errors.length }
    fs.writeFileSync(path.join(scratch, "grouping-fix", "sidebar-browser.json"), JSON.stringify(evidence, null, 2))
    console.log(JSON.stringify(evidence))
  } finally {
    await browser?.close()
    await server.close()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
