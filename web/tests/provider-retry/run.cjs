const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { pathToFileURL } = require('node:url')
const shared = path.resolve(__dirname, '../../../../redbamboo-packages')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))

// 2026-12-12: OpenAI throttled gpt-6.2-sol and Codex waited out 429s and "Selected model is at
// capacity" for up to 45 minutes while Nova showed a bare "Responding...". RedCompute now carries the
// wait as providerRetry on session.updated and every session read. The row must say why and count
// down, survive a reload and a reconnect, clear as soon as the stream resumes or the turn ends, and
// agree across two open clients.
// RedCompute serializes every frame and read with WhenWritingNull, so a cleared retry arrives as a
// snapshot WITHOUT providerRetry, never as providerRetry: null. The frames below are shaped that way.
const retryIn = (seconds, extra) => ({
  reason: 'rate_limited', attempt: 2, maxAttempts: 5, httpStatus: 429, delaySeconds: seconds,
  retryAt: new Date(Date.now() + seconds * 1000).toISOString(), observedAt: new Date().toISOString(),
  message: 'exceeded retry limit, last status: 429 Too Many Requests', model: 'gpt-6.2-sol', service: 'OpenAI', ...extra,
})

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error('REDLEAF_SCRATCH_DIR required')
  const shots = path.join(scratch, 'provider-retry')
  fs.mkdirSync(shots, { recursive: true })
  const nova = path.resolve(__dirname, '../..')
  const chat = fs.realpathSync(path.join(nova, 'node_modules/@redbamboo/chat'))
  const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: [nova] })))
  const tailwind = (await import(pathToFileURL(require.resolve('@tailwindcss/vite', { paths: [path.join(shared, 'packages/ui')] })))).default
  const server = await createServer({ configFile: false, root: __dirname, plugins: [tailwind()], logLevel: 'error',
    cacheDir: path.join(scratch, 'provider-retry-vite-cache'),
    resolve: { alias: { react: path.join(nova, 'node_modules/react'), 'react-dom': path.join(nova, 'node_modules/react-dom') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [path.resolve(nova, '..'), shared, path.resolve(chat, '..'), scratch] } } })
  let browser
  const checks = []
  try {
    await server.listen(); browser = await chromium.launch({ headless: true })
    const open = async (viewport = { width: 1100, height: 720 }) => {
      const context = await browser.newContext({ viewport, deviceScaleFactor: 2 })
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', e => errors.push(e.message))
      await page.goto(server.resolvedUrls.local[0])
      await page.getByRole('button', { name: 'Open LIVE' }).click()
      await page.waitForFunction(() => retryTest.runtime?.activeDiscussion && !retryTest.runtime.isLoadingMessages)
      await page.evaluate(() => {
        retryTest.stream({ type: 'status', content: 'active' })
        retryTest.stream({ type: 'text', content: 'Checking the release notes before I answer.', messageId: 'msg-1', isPartial: true })
      })
      return { page, errors, close: () => context.close() }
    }
    const row = page => page.locator('[data-slot="streaming-status-line"]').last()
    const retryRow = page => page.locator('[data-slot="provider-retry-status"]')
    const rowText = async page => (await row(page).innerText()).trim()
    const shot = (page, name) => page.screenshot({ path: path.join(shots, `${name}.png`) })

    // ── Live: session.updated with providerRetry replaces Responding, counts down, then clears on the next delta ──
    {
      const { page, errors, close } = await open()
      await row(page).waitFor()
      assert.equal(await rowText(page), 'Responding...')
      await page.evaluate(retry => retryTest.updated({ status: 'Active', providerRetry: retry }), retryIn(346))
      await retryRow(page).waitFor()
      const first = await rowText(page)
      assert.match(first, /^OpenAI busy \(429\), retry 2\/5 in 5:4[56]$/)
      assert.equal(await retryRow(page).getAttribute('data-reason'), 'rate_limited')
      const title = await row(page).getAttribute('title')
      assert(title.includes('Reason: exceeded retry limit, last status: 429 Too Many Requests'), 'the provider reason is in the title')
      await shot(page, '01-desktop-rate-limited')
      await page.waitForTimeout(2100)
      assert.notEqual(await rowText(page), first, 'the countdown moves')
      // 13 Dec: the live wire omits the null, and the first build kept the row up until the turn ended.
      await page.evaluate(() => retryTest.updated({ status: 'Active' }))
      await retryRow(page).waitFor({ state: 'detached' })
      await page.evaluate(() => retryTest.stream({ type: 'text', content: ' Back.', messageId: 'msg-1', isPartial: true }))
      assert.notEqual(await rowText(page), first)
      assert(!/retry|busy|capacity/i.test(await rowText(page)), 'Nova\'s normal activity label is back')
      await shot(page, '02-desktop-cleared')
      assert.deepEqual(errors, [])
      await close()
      checks.push('live: session.updated providerRetry replaces Responding with "OpenAI busy (429), retry 2/5 in 5:46", ticks, carries the reason in its title, clears on the next Active frame, which omits the field as the live wire does')
    }

    // ── Phone width, capacity ──
    {
      const { page, errors, close } = await open({ width: 390, height: 844 })
      await page.evaluate(retry => retryTest.updated({ status: 'Active', providerRetry: retry }),
        retryIn(301, { reason: 'at_capacity', attempt: 3, httpStatus: null, message: 'Selected model is at capacity. Please try a different model.' }))
      await retryRow(page).waitFor()
      assert.match(await rowText(page), /^gpt-6\.2-sol at capacity, retry 3\/5 in 5:0[01]$/)
      await shot(page, '03-phone-at-capacity')
      assert.deepEqual(errors, [])
      await close()
      checks.push('phone: "gpt-6.2-sol at capacity, retry 3/5 in 5:01"')
    }

    // ── Reload and reconnect read the status back from the session reads ──
    {
      const { page, errors, close } = await open()
      await page.evaluate(retry => {
        retryTest.session.providerRetry = retry
        retryTest.runtime.reloadActiveMessages(true)
      }, retryIn(120, { reason: 'transport', httpStatus: null, service: 'OpenAI', attempt: 1 }))
      await retryRow(page).waitFor()
      assert.match(await rowText(page), /^Connection to OpenAI lost, retry 1\/5 in 1:(59|60|20)$|^Connection to OpenAI lost, retry 1\/5 in 2:00$/)
      checks.push('reload: the history page\'s session carries providerRetry and the row shows it')

      await page.evaluate(() => { delete retryTest.session.providerRetry; retryTest.runtime.handleUpstreamDisconnect() })
      assert.equal(await rowText(page), 'Reconnecting...', 'reconnecting outranks the retry')
      await page.evaluate(() => retryTest.runtime.handleUpstreamReconnect())
      await retryRow(page).waitFor({ state: 'detached' })
      checks.push('reconnect: Reconnecting... outranks the retry, and the reconnect read clears a retry that ended meanwhile')

      await page.evaluate(retry => { retryTest.session.providerRetry = retry; retryTest.runtime.handleUpstreamDisconnect(); retryTest.runtime.handleUpstreamReconnect() }, retryIn(90))
      await retryRow(page).waitFor()
      checks.push('reconnect: a retry that started while disconnected appears from the reconnect read')

      // The reconnect read without the field (the retry ended) clears it too.
      await page.evaluate(() => { delete retryTest.session.providerRetry; retryTest.runtime.handleUpstreamDisconnect(); retryTest.runtime.handleUpstreamReconnect() })
      await retryRow(page).waitFor({ state: 'detached' })
      checks.push('wire shape: a session read without providerRetry (RedCompute omits nulls) clears the row')

      // The turn ends: Idle never shows a retry.
      await page.evaluate(retry => retryTest.updated({ status: 'Active', providerRetry: retry }), retryIn(60))
      await retryRow(page).waitFor()
      await page.evaluate(() => { retryTest.session = { id: 'session-live', status: 'Idle' }; retryTest.updated({ status: 'Idle' }) })
      await retryRow(page).waitFor({ state: 'detached', timeout: 15000 })
      checks.push('turn end: an Idle session.updated removes the retry row')
      assert.deepEqual(errors, [])
      await close()
    }

    // ── Two clients see the same frame the same way ──
    {
      const a = await open(), b = await open({ width: 390, height: 844 })
      const retry = retryIn(200)
      await Promise.all([a, b].map(c => c.page.evaluate(r => retryTest.updated({ status: 'Active', providerRetry: r }), retry)))
      await Promise.all([a, b].map(c => retryRow(c.page).waitFor()))
      const [ta, tb] = await Promise.all([rowText(a.page), rowText(b.page)])
      assert.equal(ta.replace(/in \d+:\d+$/, ''), tb.replace(/in \d+:\d+$/, ''))
      assert.deepEqual([...a.errors, ...b.errors], [])
      await a.close(); await b.close()
      checks.push('multi-client: desktop and phone render the same retry from the same frame')
    }
  } finally {
    await browser?.close(); await server.close()
    fs.writeFileSync(path.join(scratch, 'provider-retry-results.json'), JSON.stringify({ checks }, null, 2))
  }
  for (const check of checks) console.log(`ok - ${check}`)
  console.log(`${checks.length} provider retry cases passed`)
}
main().catch(e => { console.error(e); process.exitCode = 1 })
