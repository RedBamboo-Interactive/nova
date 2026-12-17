const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { pathToFileURL } = require('node:url')
const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(__dirname, '../../../../redbamboo-packages')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))

// The composer's session health pill, fed the way ChatView feeds it: RedCompute's session read
// (compactionCount, promptCache.lastRequestAt/ttlSeconds/invalidatedBy) through useSessionStats and
// useSessionHealth into ChatPanel. Mocked API; no live service.
const iso = ms => new Date(Date.now() + ms).toISOString()

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error('REDLEAF_SCRATCH_DIR required')
  const shots = path.join(scratch, 'session-health')
  fs.mkdirSync(shots, { recursive: true })
  const nova = path.resolve(__dirname, '../..')
  const chat = fs.realpathSync(path.join(nova, 'node_modules/@redbamboo/chat'))
  const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: [nova] })))
  const tailwind = (await import(pathToFileURL(require.resolve('@tailwindcss/vite', { paths: [path.join(shared, 'packages/ui')] })))).default
  const server = await createServer({ configFile: false, root: __dirname, plugins: [tailwind()], logLevel: 'error',
    cacheDir: path.join(scratch, 'session-health-vite-cache'),
    resolve: { alias: { react: path.join(nova, 'node_modules/react'), 'react-dom': path.join(nova, 'node_modules/react-dom') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [path.resolve(nova, '..'), shared, path.resolve(chat, '..'), scratch] } } })
  let browser
  try {
    await server.listen(); browser = await chromium.launch({ headless: true })
    const context = await browser.newContext({ viewport: { width: 1100, height: 720 }, deviceScaleFactor: 2 })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(server.resolvedUrls.local[0])
    // A long idle session: cache past its 1 h TTL, compacted 4 times, context 85% full, quota 80% used.
    await page.evaluate(([lastRequestAt]) => {
      healthTest.session = {
        status: 'Idle', model: 'claude-fable-5-2', provider: 'claude-code', contextTokens: 85_000, contextWindow: 100_000,
        compactionCount: 4,
        promptCache: { lastRequestAt, ttlSeconds: 3600, invalidatedBy: null },
      }
      healthTest.usage(80)
    }, [iso(-2 * 3600_000)])
    await page.getByRole('button', { name: 'Open LIVE' }).click()
    const pill = page.locator('[data-slot="session-health-pill"]')
    await pill.waitFor()

    // Pill shows; the popover lists the signals the session read produced.
    await pill.click()
    const popover = page.locator('[data-slot="session-health-popover"]')
    await popover.waitFor()
    const kinds = await popover.locator('[data-slot="session-health-row"]').evaluateAll(rows => rows.map(r => r.getAttribute('data-signal')))
    assert.deepEqual([...kinds].sort(), ['cache-cold', 'compacted', 'context-full', 'usage-limit'])
    // No backend route for either action yet: no callback, no button.
    assert.equal(await page.locator('[data-slot="session-health-action"]').count(), 0)
    assert.deepEqual(await page.evaluate(() => Object.keys(healthTest.runtime ? window.healthProps : {}).sort()), ['onOpenDetails', 'providerUsage', 'stats'])
    await page.screenshot({ path: path.join(shots, 'pill-popover.png') })

    // Session details opens the host's details (ChatView: Info on its overview).
    await popover.locator('[data-slot="session-health-details"]').click()
    await page.getByTestId('details-opened').filter({ hasText: '1' }).waitFor()
    await page.keyboard.press('Escape')

    // Turn end refreshes the stats once: the cache was warmed by the turn, so "cache cold" goes away.
    
    await page.evaluate(([lastRequestAt]) => {
      healthTest.session = { ...healthTest.session, compactionCount: 5, promptCache: { lastRequestAt, ttlSeconds: 3600, invalidatedBy: null } }
      healthTest.updated({ status: 'Active' })
    }, [iso(-5_000)])
    await page.waitForFunction(() => healthTest.runtime.isStreaming)
    // Other Nova code reads the same session route, so assert on what the stats show, not on a read count.
    assert.equal(await page.evaluate(() => window.healthProps.stats.compactionCount), 4, 'stats do not refresh while streaming')
    await page.evaluate(() => healthTest.updated({ status: 'Idle' }))
    await page.waitForFunction(() => window.healthProps.stats?.compactionCount === 5)
    await pill.click()
    const after = await popover.locator('[data-slot="session-health-row"]').evaluateAll(rows => rows.map(r => r.getAttribute('data-signal')))
    assert.deepEqual([...after].sort(), ['compacted', 'context-full', 'usage-limit'], 'cold cache cleared by the refreshed lastRequestAt')
    await page.keyboard.press('Escape')

    // Same inputs, same object: an unrelated render must not hand the pill a new one.
    const kept = await page.evaluate(async () => {
      const before = window.healthProps
      healthTest.updated({ status: 'Idle' })
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      return before === window.healthProps
    })
    assert.equal(kept, true, 'sessionHealth identity stable when nothing changed')
    assert.deepEqual(errors, [])
    console.log('session health: pill, popover, no start-fresh/compact, details, turn-end refresh, stable identity - passed')
    console.log(path.join(shots, 'pill-popover.png'))
  } finally { await browser?.close(); await server.close() }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
