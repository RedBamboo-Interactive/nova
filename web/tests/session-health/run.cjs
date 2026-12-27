const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { pathToFileURL } = require('node:url')
const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(__dirname, '../../../../redbamboo-packages')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))

// The composer's top-right status badge, fed the way ChatView feeds it: RedCompute's session read
// (compactionCount, promptCache.lastRequestAt/ttlSeconds/invalidatedBy) through useSessionStats and
// useSessionHealth into ChatPanel. Mocked API; no live service.
const iso = ms => new Date(Date.now() + ms).toISOString()

// RedCompute refreshes an idle session's cache by itself and says so with session.updated: the open
// discussion's stats follow, and nothing takes it for the end of a turn.
async function verifyKeepWarm(browser, url) {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.goto(url)
  const planned = { lastRefreshedAt: null, warmUntil: null, nextRefreshAt: iso(60_000), refreshes: 0 }
  await page.evaluate(([lastRequestAt, keepWarm]) => {
    healthTest.session = {
      model: 'claude-fable-5-2', provider: 'claude-code', contextTokens: 85_000, contextWindow: 200_000,
      lastTurn: { turnId: 'turn-1', endedAt: lastRequestAt, outcome: 'completed' },
      promptCache: { lastRequestAt, ttlSeconds: 3600, invalidatedBy: null, guaranteedSeconds: null, keepWarm },
    }
  }, [iso(-55 * 60_000), planned])
  await page.getByRole('button', { name: 'Open LIVE' }).click()
  await page.waitForFunction(() => window.healthProps?.stats?.promptCache)
  // The runtime knows the session from its list read, as after any page load.
  await page.evaluate(() => healthTest.runtime.handleUpstreamReconnect())
  await page.waitForTimeout(1500)

  const state = () => page.evaluate(() => {
    const { isStreaming, activeMessages, activeDiscussion } = healthTest.runtime
    return { isStreaming, messages: activeMessages.length, discussion: activeDiscussion, calls: [...healthTest.calls] }
  })
  const settled = calls => calls.filter(call => /\/activity|\/read|\/stopped|history-page/.test(call))
  const before = await state()

  const refreshed = { ...planned, lastRefreshedAt: iso(0), warmUntil: iso(3600_000), nextRefreshAt: iso(55 * 60_000), refreshes: 1, futureMember: { kept: true } }
  await page.evaluate(([keepWarm]) => {
    healthTest.session = { ...healthTest.session, promptCache: { ...healthTest.session.promptCache, keepWarm } }
    healthTest.updated({ ...healthTest.session, status: 'Idle' })
  }, [refreshed])
  await page.waitForFunction(() => window.healthProps.stats.promptCache.keepWarm.refreshes === 1)
  assert.deepEqual(await page.evaluate(() => window.healthProps.stats.promptCache), await page.evaluate(() => healthTest.session.promptCache))
  // Longer than the delayed transcript reload that follows the end of a turn.
  await page.waitForTimeout(1500)
  const after = await state()
  assert.deepEqual({ ...after, calls: null }, { ...before, calls: null }, 'transcript, streaming, status and last activity untouched')
  assert.deepEqual(after.calls.slice(before.calls.length), [], 'no request at all')

  // Another session's refresh changes nothing.
  await page.evaluate(() => healthTest.emit({ type: 'session.updated', data: { ...healthTest.session, id: 'session-other', status: 'Idle',
    promptCache: { ...healthTest.session.promptCache, keepWarm: { refreshes: 99 } } } }))
  await page.waitForTimeout(100)
  assert.equal(await page.evaluate(() => window.healthProps.stats.promptCache.keepWarm.refreshes), 1)

  // Opening Session Info reads the session once.
  const reads = await page.evaluate(async () => {
    const from = healthTest.calls.length
    healthTest.refresh()
    await new Promise(r => setTimeout(r, 200))
    return healthTest.calls.slice(from)
  })
  assert.deepEqual(reads, ['GET /ai-session/sessions/session-live?tail=0'])

  // The end of a real turn still settles, with its activity and its transcript reload.
  const turn = (await state()).calls.length
  await page.evaluate(() => healthTest.updated({ ...healthTest.session, status: 'Active' }))
  await page.waitForFunction(() => healthTest.runtime.isStreaming)
  await page.evaluate(([at]) => {
    healthTest.session = { ...healthTest.session, lastTurn: { turnId: 'turn-2', endedAt: at, outcome: 'completed' },
      promptCache: { ...healthTest.session.promptCache, lastRequestAt: at } }
    healthTest.updated({ ...healthTest.session, status: 'Idle' })
  }, [iso(0)])
  await page.waitForFunction(() => !healthTest.runtime.isStreaming)
  await page.waitForTimeout(1500)
  const calls = settled((await state()).calls.slice(turn))
  assert.ok(calls.some(call => call.includes('/activity')), 'a real turn records activity')
  assert.ok(calls.some(call => call.includes('history-page')), 'a real turn reloads the transcript')
  assert.deepEqual(errors, [])
  await page.close()
  console.log('keep-warm: stats follow the event, no activity, read, reload or streaming change, other session ignored, one read on open, a real turn still settles - passed')
}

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
    await verifyKeepWarm(browser, server.resolvedUrls.local[0])
    if (process.argv.includes('--keep-warm')) return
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
    const badge = page.locator('[data-slot="session-status-badge"]')
    await badge.waitFor()

    // Badge shows; the popover lists the signals the session read produced.
    await badge.click()
    const popover = page.locator('[data-slot="session-health-popover"]')
    await popover.waitFor()
    const kinds = await popover.locator('[data-slot="session-health-row"]').evaluateAll(rows => rows.map(r => r.getAttribute('data-signal')))
    assert.deepEqual([...kinds].sort(), ['cache-cold', 'compacted', 'context-full', 'usage-limit'])
    // No backend route for either action yet: no callback, no button.
    assert.equal(await page.locator('[data-slot="session-health-action"]').count(), 0)
    assert.deepEqual(await page.evaluate(() => Object.keys(healthTest.runtime ? window.healthProps : {}).sort()), ['onOpenDetails', 'providerUsage', 'stats'])
    await page.screenshot({ path: path.join(shots, 'badge-popover.png') })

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
    await badge.click()
    const after = await popover.locator('[data-slot="session-health-row"]').evaluateAll(rows => rows.map(r => r.getAttribute('data-signal')))
    assert.deepEqual([...after].sort(), ['compacted', 'context-full', 'usage-limit'], 'cold cache cleared by the refreshed lastRequestAt')
    await page.keyboard.press('Escape')

    // Same inputs, same object: an unrelated render must not hand the badge a new one.
    const kept = await page.evaluate(async () => {
      const before = window.healthProps
      healthTest.updated({ status: 'Idle' })
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
      return before === window.healthProps
    })
    assert.equal(kept, true, 'sessionHealth identity stable when nothing changed')

    // A settled, attributed authentication failure on local Codex: the badge leads with a red
    // provider row whose link opens Setup, once /compute/nodes and the session reread confirm it.
    await page.evaluate(([endedAt]) => {
      const binding = { nodeId: 'node-1', provider: 'codex', providerEntity: 'codex-default', providerSessionId: 'native-1' }
      healthTest.session = { ...healthTest.session, ...binding, workState: 'idle', lastTurn: {
        turnId: 'turn-auth', endedAt, outcome: 'failed', authenticationAction: 'reconnect',
        authenticationTarget: { provider: 'codex', providerEntity: 'codex-default', nodeId: 'node-1', providerSessionId: 'native-1' },
      } }
      healthTest.updated(healthTest.session)
    }, [iso(-60_000)])
    await page.locator('[data-slot="session-status-badge"][data-signal="provider-authentication"][data-tone="red"]').waitFor()
    await badge.click()
    const providerRow = popover.locator('[data-slot="session-health-row"][data-signal="provider-authentication"]')
    await providerRow.waitFor()
    const link = providerRow.locator('[data-slot="session-health-link"]')
    await link.waitFor()
    assert.equal(await link.getAttribute('href'), '/setup?provider=codex-default&intent=reconnect')
    assert.match(await link.textContent(), /Reconnect/)
    const order = await popover.locator('[data-slot="session-health-row"]').evaluateAll(rows => rows.map(r => r.getAttribute('data-signal')))
    assert.equal(order[0], 'provider-authentication', 'red provider row first')
    assert.equal(await page.locator('[data-slot="provider-authentication-recovery"]').count(), 0, 'no separate recovery strip')
    await page.screenshot({ path: path.join(shots, 'badge-provider-recovery.png') })
    await page.keyboard.press('Escape')

    // A newer turn hides the row: streaming passes null, and the turn's end without a failure keeps it gone.
    await page.evaluate(() => healthTest.updated({ status: 'Active', workState: 'running', lastTurn: null }))
    await page.waitForFunction(() => healthTest.runtime.isStreaming)
    await page.locator('[data-slot="session-status-badge"][data-signal="provider-authentication"]').waitFor({ state: 'detached' })
    assert.deepEqual(errors, [])
    console.log('session health: badge, popover, no start-fresh/compact, details, turn-end refresh, stable identity, provider recovery row - passed')
    console.log(path.join(shots, 'badge-popover.png'))
    console.log(path.join(shots, 'badge-provider-recovery.png'))
  } finally { await browser?.close(); await server.close() }
}
main().catch(e => { console.error(e); process.exitCode = 1 })
