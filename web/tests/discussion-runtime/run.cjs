const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { EventEmitter, once } = require('node:events')
const { pathToFileURL } = require('node:url')
const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(__dirname, '../../../../redbamboo-packages')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))

const failedRequests = []
const fieldPath = /^\/api\/apps\/nova\/discussions\/live\/messages\/(\d+)\/(arguments|result)$/

function fieldFixture() {
  const state = { reads: [], holdResult: false, events: new EventEmitter() }
  const middleware = (request, response, next) => {
    const url = new URL(request.url, 'http://fixture.invalid')
    const field = fieldPath.exec(url.pathname)
    if (!field) return next()
    const range = request.headers.range
    const epoch = url.searchParams.get('epoch')
    const download = url.searchParams.get('download') === 'true'
    state.reads.push({ record: Number(field[1]), field: field[2], range, epoch, download })
    state.events.emit(field[2])
    if (field[2] === 'result' && state.holdResult) return
    const body = Buffer.from(field[2] === 'arguments' ? 'x'.repeat(40 * 1024) : 'done!\n')
    response.setHeader('Content-Type', 'text/plain; charset=utf-8')
    if (download) {
      response.setHeader('Content-Disposition', 'attachment; filename="args.txt"')
      return response.end(body)
    }
    const [start, last] = range.match(/^bytes=(\d+)-(\d+)$/).slice(1).map(Number)
    const end = Math.min(last + 1, body.length)
    response.writeHead(206, { 'Content-Range': `bytes ${start}-${end - 1}/${body.length}` })
    response.end(body.subarray(start, end))
  }
  return { state, plugin: { name: 'nova-field-fixture', configureServer(server) { server.middlewares.use(middleware) } } }
}

async function verifyCompact(browser, base, fields, results) {
  const context = await browser.newContext()
  const page = await context.newPage()
  const origin = new URL(base).origin
  const { reads } = fields
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('requestfailed', request => failedRequests.push(`${request.url()} ${request.failure()?.errorText}`))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (!url.pathname.startsWith('/api/') || fieldPath.test(url.pathname)) return route.continue()
    errors.push(`Unexpected API request ${url.pathname}`)
    return route.abort()
  })

  try {
    for (const width of [1440, 390]) {
      reads.length = 0
      await page.setViewportSize({ width, height: 844 })
      await page.goto(base + '?compact')
      await page.getByRole('button', { name: 'Open LIVE' }).click()
      const retry = page.getByRole('button', { name: 'Retry history' })
      await page.getByText('Fixture page too large').waitFor()
      await page.evaluate(() => { runtimeTest.initialFailure = false; runtimeTest.projection = 'future-profile' })
      await retry.click()
      await page.getByText(/Compact discussion history is unavailable/).waitFor()
      await page.evaluate(() => { runtimeTest.projection = 'compact-v1' })
      await retry.click()

      const final = page.getByText('Final reply exactly once.', { exact: true })
      const marker = page.getByRole('button', { name: 'Write', exact: true })
      await final.waitFor({ timeout: 8_000 })
      assert.equal(await final.count(), 1)
      assert.equal(await marker.count(), 205)
      await marker.last().scrollIntoViewIfNeeded()
      await marker.first().hover()
      await marker.first().focus()
      assert.deepEqual(reads, [])
      await page.keyboard.press('Enter')
      const dialog = page.getByRole('dialog')
      const preview = dialog.locator('[data-slot="tool-field-preview"]')
      await preview.waitFor()
      assert.equal(Buffer.byteLength(await preview.textContent()), 32 * 1024)
      assert.deepEqual(reads, [{ record: 1, field: 'arguments', range: 'bytes=0-32767', epoch: 'fixture/epoch+1', download: false }])

      const download = page.waitForEvent('download')
      await dialog.getByRole('link', { name: 'Download arguments' }).click()
      assert.equal((await download).suggestedFilename(), 'args.txt')
      assert.equal(reads.at(-1).range, undefined)
      assert.equal(reads.at(-1).download, true)

      fields.holdResult = true
      const resultRequest = once(fields.events, 'result', { signal: AbortSignal.timeout(10_000) })
      await dialog.getByRole('button', { name: 'Result', exact: true }).click()
      await resultRequest
      assert.equal(reads.at(-1).record, 2)
      assert.equal(reads.at(-1).range, 'bytes=0-5')
      const cancelled = page.waitForEvent('requestfailed', { predicate: request => request.url().includes('/messages/2/result?') })
      await page.evaluate(() => {
        runtimeTest.epoch = 'fixture/epoch+2'
        runtimeTest.runtime.handleWsEvent({ type: 'discussion.rolled_back', data: { discussionId: 'live' } })
      })
      await cancelled
      await dialog.waitFor({ state: 'hidden' })
      await page.waitForFunction(() => runtimeTest.runtime.activeToolDetailView?.epoch === 'fixture/epoch+2')
      fields.holdResult = false
      await marker.first().click()
      await preview.waitFor()
      assert.equal(reads.at(-1).epoch, 'fixture/epoch+2')
      await page.keyboard.press('Escape')
      const paths = await page.evaluate(() => runtimeTest.historyPaths)
      assert.ok(paths.length >= 4 && paths.every(path => path.includes('/history-page/compact?')))
      results.push({ scenario: 'compact-205-write-pairs', width, pageRequests: paths.length, fieldRequests: reads.length, passed: true })
    }
    assert.deepEqual(errors, [])
  } catch (error) {
    console.error({ errors, history: await page.evaluate(() => ({ paths: runtimeTest.historyPaths,
      failure: runtimeTest.runtime.historyLoadFailure, blocks: runtimeTest.runtime.activeMessages.length })).catch(() => 'the page did not start'),
    visible: (await page.locator('body').innerText()).slice(-800), reads })
    throw error
  } finally { await context.close() }
}

/** Opening a message far back: its own window beside the live one, and one window again where they meet. */
async function verifyFar(browser, base, results) {
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const range = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => from + i).flatMap(n => [`q${n}`, `a${n}`])
  const turns = blocks => blocks.filter(id => /^[qa]\d+$/.test(id))
  const state = () => page.evaluate(() => {
    const { activeView } = runtimeTest
    const ids = blocks => blocks.map(block => block.id)
    const reading = activeView.readingWindow
    return { live: ids(activeView.messages), reading: reading && ids(reading.messages), key: reading?.key,
      loading: reading && [reading.isLoadingEarlier, reading.isLoadingLater], hasEarlier: reading?.hasEarlier }
  })
  const run = (name, ...args) => page.evaluate(([name, args]) => runtimeTest.runtime[name]('live', ...args), [name, args])
  const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  try {
    await page.goto(base + '?far')
    await page.getByRole('button', { name: 'Open LIVE' }).click()
    await page.waitForFunction(() => runtimeTest.activeView.messages.length > 0 && !runtimeTest.activeView.isLoadingMessages)
    assert.deepEqual(turns((await state()).live), range(38, 40))

    const before = await page.evaluate(() => runtimeTest.historyPaths.length)
    assert.equal(await run('openMessage', 'q10'), true)
    await settled()
    let now = await state()
    assert.equal(await page.evaluate(() => runtimeTest.historyPaths.length) - before, 1, 'one read, however far')
    assert.deepEqual(turns(now.reading), range(10, 12))
    assert.deepEqual(turns(now.live), range(38, 40), 'the live window is untouched')
    await run('readOnFromMessage', 'before'); await run('readOnFromMessage', 'after'); await settled()
    now = await state()
    assert.deepEqual(turns(now.reading), range(7, 15))
    results.push({ scenario: 'far-open-and-read-both-ways', passed: true })

    // A turn arrives at the live end meanwhile: reconnect reads it into the live window only.
    await page.evaluate(() => { runtimeTest.turns = 41; runtimeTest.runtime.handleUpstreamDisconnect(); runtimeTest.runtime.handleUpstreamReconnect() })
    await page.waitForFunction(() => runtimeTest.activeView.messages.some(block => block.id === 'a41'))
    now = await state()
    assert.deepEqual(turns(now.live), range(38, 41))
    assert.deepEqual(turns(now.reading), range(7, 15))
    results.push({ scenario: 'far-reconnect-feeds-the-live-window', passed: true })

    // A page asked for before the reader left is dropped.
    await page.evaluate(() => { runtimeTest.holdReads = 'after'; void runtimeTest.runtime.readOnFromMessage('live', 'after') })
    await page.waitForFunction(() => runtimeTest.heldReads.length === 1)
    await settled()
    assert.deepEqual((await state()).loading, [false, true])
    await run('closeReadingWindow')
    await page.evaluate(() => { runtimeTest.holdReads = null; runtimeTest.heldReads.shift()() }); await settled()
    assert.equal((await state()).reading, null)

    // Of two openings the later one wins, whichever answers last.
    await page.evaluate(() => { runtimeTest.holdReads = 'around'; runtimeTest.first = runtimeTest.runtime.openMessage('live', 'q5') })
    await page.waitForFunction(() => runtimeTest.heldReads.length === 1)
    await page.evaluate(() => { runtimeTest.holdReads = null })
    assert.equal(await run('openMessage', 'q20'), true)
    assert.equal(await page.evaluate(() => { runtimeTest.heldReads.shift()(); return runtimeTest.first }), false)
    await settled()
    assert.deepEqual(turns((await state()).reading), range(20, 22))
    results.push({ scenario: 'far-late-answers-are-dropped', passed: true })

    // Read on until the live window: one list, nothing missing or twice, and older pages go on from its start.
    for (let guard = 0; guard < 10 && (await state()).reading; guard++) { await run('readOnFromMessage', 'after'); await settled() }
    now = await state()
    assert.equal(now.reading, null)
    assert.deepEqual(turns(now.live), range(20, 41))
    assert.ok(now.live.includes('note-39') || (await page.evaluate(() => JSON.stringify(runtimeTest.activeView.messages))).includes('Note 39'))
    await run('loadEarlierMessages'); await settled()
    assert.deepEqual(turns((await state()).live), range(17, 41))
    results.push({ scenario: 'far-joins-the-live-window', passed: true })

    // Already loaded: no read. Close enough that its page meets the live window: no second window at all.
    const reads = await page.evaluate(() => runtimeTest.historyPaths.length)
    assert.equal(await run('openMessage', 'q30'), true)
    assert.equal(await page.evaluate(() => runtimeTest.historyPaths.length), reads)
    assert.equal(await run('openMessage', 'q15'), true); await settled()
    now = await state()
    assert.equal(now.reading, null)
    assert.deepEqual(turns(now.live), range(15, 41))

    // Can't be opened: false, with the live window in front. A rewound transcript drops the window too.
    await run('openMessage', 'q3'); await settled()
    assert.ok((await state()).reading)
    await page.evaluate(() => { runtimeTest.refuseAround = true })
    assert.equal(await run('openMessage', 'q8'), false); await settled()
    assert.equal((await state()).reading, null)
    await page.evaluate(() => { runtimeTest.refuseAround = false })
    await run('openMessage', 'q3'); await settled()
    await page.evaluate(() => { runtimeTest.epoch = 'fixture/epoch+2'; runtimeTest.turns = 39; runtimeTest.runtime.handleWsEvent({ type: 'discussion.rolled_back', data: { discussionId: 'live' } }) })
    await page.waitForFunction(() => !runtimeTest.activeView.readingWindow && runtimeTest.activeView.messages.at(-1)?.id === 'a39')
    results.push({ scenario: 'far-refused-or-rewound', passed: true })
    assert.deepEqual(errors, [])
  } finally { await page.close() }
}

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error('REDLEAF_SCRATCH_DIR required')
  const nova = path.resolve(__dirname, '../..')
  const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: [nova] })))
  const tailwind = (await import(pathToFileURL(require.resolve('@tailwindcss/vite', { paths: [nova] })))).default
  const fields = fieldFixture()
  const server = await createServer({ configFile: false, root: __dirname, plugins: [tailwind(), fields.plugin], cacheDir: path.join(scratch, 'runtime-vite-cache'),
    resolve: { alias: { react: path.join(nova, 'node_modules/react'), 'react-dom': path.join(nova, 'node_modules/react-dom') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [path.resolve(nova, '..'), shared, scratch] } } })
  let browser; const results = []
  try {
    await server.listen(); browser = await chromium.launch({ headless: true })
    await verifyCompact(browser, server.resolvedUrls.local[0], fields.state, results)
    await verifyFar(browser, server.resolvedUrls.local[0], results)
    for (const legacy of process.argv.includes('--compact') ? [] : [false, true]) {
      const page = await browser.newPage(); const errors = [], consoleErrors = []
      page.on('pageerror', e => errors.push(e.message))
      page.on('requestfailed', request => failedRequests.push(`${request.url()} ${request.failure()?.errorText}`))
      page.on('console', e => { if (e.type() === 'error') consoleErrors.push(e.text()) })
      const observations = { scenario: 'console-observations', legacy, pageErrors: errors, consoleErrors, knownUpdaterWarning: [] }
      results.push(observations)
      await page.goto(server.resolvedUrls.local[0] + (legacy ? '?legacy' : ''))
      await page.getByRole('button', { name: 'Open LIVE' }).click()
      await page.waitForFunction(() => runtimeTest.runtime?.isStreaming === true, null, { timeout: 5000 })
      results.push({ scenario: 'fresh-active-mount', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.runtime.handleUpstreamDisconnect(); runtimeTest.runtime.handleUpstreamReconnect() })
      await page.waitForFunction(() => runtimeTest.runtime.isStreaming === true)
      results.push({ scenario: 'reconnect-already-active', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.hold = true; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => runtimeTest.pending.length > 0)
      await page.evaluate(() => { runtimeTest.event('Idle'); runtimeTest.pending.shift()(); runtimeTest.hold = false })
      await page.waitForFunction(() => runtimeTest.runtime.isStreaming === false)
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false, 'stale Active snapshot must not reverse Idle')
      results.push({ scenario: 'terminal-beats-stale-snapshot', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.event('Active'); runtimeTest.hold = true; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => runtimeTest.pending.length > 0)
      await page.evaluate(() => { runtimeTest.stream({ type: 'status', content: 'completed' }); runtimeTest.pending.shift()(); runtimeTest.hold = false })
      await page.waitForFunction(() => !runtimeTest.runtime.isLoadingMessages && !runtimeTest.runtime.isStreaming)
      results.push({ scenario: 'terminal-stream-beats-stale-snapshot', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.status = 'Idle'; runtimeTest.hold = true; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => runtimeTest.pending.length > 0)
      await page.evaluate(() => { runtimeTest.event('Active'); runtimeTest.pending.shift()(); runtimeTest.hold = false })
      await page.waitForFunction(() => !runtimeTest.runtime.isLoadingMessages)
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'new Active beats stale Idle')
      await page.evaluate(() => runtimeTest.runtime.refreshDiscussions())
      assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.status), 'thinking', 'stale other-client list cannot advertise idle')
      results.push({ scenario: 'new-start-and-list-races', legacy, passed: true })
      await page.evaluate(() => runtimeTest.runtime.renameDiscussion('live', 'metadata fixture'))
      assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.status), 'thinking', 'metadata ack cannot reset running lifecycle')
      results.push({ scenario: 'metadata-ack-preserves-runtime', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.event('Idle'); runtimeTest.status = 'Idle' })
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      await page.evaluate(() => {
        runtimeTest.admission = { accepted: true, disposition: 'queued', queue: { state: 'waiting_for_session', blockedReason: 'maintenance_drain' } }
        return runtimeTest.runtime.sendMessage('live', 'maintenance fixture', undefined, { idempotencyKey: 'maintenance', messageUid: 'maintenance-uid' })
      })
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming, null, { timeout: 5000 })
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false, 'authoritative waiting on Idle must settle only the fictitious optimistic turn')
      assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.status), 'idle')
      results.push({ scenario: 'maintenance-waiting-idle-admission', legacy, passed: true })
      await page.evaluate(() => {
        runtimeTest.admission = { accepted: true, disposition: 'queued', queue: { state: 'ready', blockedReason: null } }
        return runtimeTest.runtime.sendMessage('live', 'ready fixture', undefined, { idempotencyKey: 'ready', messageUid: 'ready-uid' })
      })
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'ready Idle admission retains optimistic turn without flicker')
      results.push({ scenario: 'ready-idle-admission-grace', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.event('Active'); runtimeTest.event('Idle') })
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      // 582f3a8e: the discussion already had the message, so nothing runs and the page must not say so.
      for (const recovered of [false, true]) {
        await page.evaluate(recovered => {
          runtimeTest.status = 'Idle'
          runtimeTest.admission = { accepted: true, disposition: 'delivered', existing: true, sessionId: 'session-live' }
          return runtimeTest.runtime.sendMessage('live', 'already there', undefined, { idempotencyKey: 'known', messageUid: 'known-uid', recovered,
            createdAt: new Date(Date.now() - 86_400_000).toISOString() })
        }, recovered)
        // The server is told how old the message is, so it need not read the whole discussion.
        const ageMs = await page.evaluate(() => runtimeTest.sent.ageMs)
        assert.ok(ageMs >= 86_400_000 && ageMs < 86_460_000, `a day old, was ${ageMs}`)
        await page.waitForFunction(() => !runtimeTest.runtime.isStreaming, null, { timeout: 5000 })
        assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.status), 'idle')
        results.push({ scenario: `existing-message-${recovered ? 'recovered' : 'retried'}`, legacy, passed: true })
      }
      // A re-send from the page's own store never lifts a stop. The person's own send does.
      for (const recovered of [true, false]) {
        await page.evaluate(() => { runtimeTest.status = 'Stopped'; runtimeTest.posts.length = 0; runtimeTest.replace('session-live', 'stopped') })
        await page.waitForFunction(() => runtimeTest.runtime.activeDiscussion.status === 'stopped')
        await page.evaluate(recovered => runtimeTest.runtime.sendMessage('live', 'stopped', undefined,
          { idempotencyKey: 'stopped', messageUid: 'stopped-uid', recovered }), recovered)
        const posts = await page.evaluate(() => runtimeTest.posts)
        assert.equal(posts.some(path => path.endsWith('/resume')), !recovered)
        assert.equal(posts.filter(path => path.endsWith('/message')).length, 1)
        results.push({ scenario: `stopped-${recovered ? 'recovered-does-not-resume' : 'own-send-resumes'}`, legacy, passed: true })
      }
      await page.evaluate(() => { runtimeTest.status = 'Idle'; runtimeTest.replace('session-live'); runtimeTest.event('Active'); runtimeTest.event('Idle') })
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming && runtimeTest.runtime.activeDiscussion.status === 'idle')
      for (const reason of ['maintenance_drain', 'active_turn']) {
        await page.evaluate(reason => {
          runtimeTest.status = 'Active'
          runtimeTest.admission = { accepted: true, disposition: 'queued', queue: { state: 'waiting_for_session', blockedReason: reason } }
          return runtimeTest.runtime.sendMessage('live', 'working fixture', undefined, { idempotencyKey: reason, messageUid: reason })
        }, reason)
        assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'waiting reason does not establish Idle')
        results.push({ scenario: `waiting-${reason}-actual-active`, legacy, passed: true })
        await page.evaluate(() => runtimeTest.event('Idle'))
        await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      }
      for (const newer of ['Active', 'stream', 'replacement']) {
        await page.evaluate(() => {
          runtimeTest.status = 'Idle'; runtimeTest.holdAdmission = true
          runtimeTest.admission = { accepted: true, disposition: 'queued', sessionId: 'session-live', queue: { state: 'waiting_for_session', blockedReason: 'maintenance_drain' } }
          runtimeTest.runtime.sendMessage('live', 'delayed fixture', undefined, { idempotencyKey: 'delayed', messageUid: 'delayed-uid' })
        })
        await page.waitForFunction(() => runtimeTest.pendingAdmission.length === 1)
        await page.evaluate(newer => {
          if (newer === 'Active') runtimeTest.event('Active')
          else if (newer === 'replacement') runtimeTest.replace('replacement')
          else runtimeTest.stream({ type: 'text', content: 'Actual provider output' })
          runtimeTest.pendingAdmission.shift()(); runtimeTest.holdAdmission = false
        }, newer)
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        if (newer === 'replacement') assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.sessionId), 'replacement', 'delayed ack cannot replace the canonical session')
        else assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'delayed waiting ack cannot reverse newer work')
        results.push({ scenario: `queued-ack-after-new-${newer}`, legacy, passed: true })
        await page.evaluate(() => runtimeTest.replace('session-live'))
        await page.waitForFunction(() => runtimeTest.runtime.activeDiscussion.sessionId === 'session-live')
        await page.evaluate(() => { runtimeTest.event('Active'); runtimeTest.event('Idle') })
        await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      }
      for (const newer of ['Active', 'delivery', 'Starting', 'question', 'replacement']) {
        const reads = await page.evaluate(() => runtimeTest.authorityReads)
        const controlReads = await page.evaluate(() => runtimeTest.controlReads)
        await page.evaluate(() => {
          runtimeTest.status = 'Idle'; runtimeTest.holdAuthority = true
          return runtimeTest.runtime.sendMessage('live', 'held authority fixture', undefined, { idempotencyKey: 'held', messageUid: 'held-uid' })
        })
        await page.waitForFunction(() => runtimeTest.pendingAuthority.length === 1)
        await page.evaluate(async newer => {
          if (newer === 'delivery') {
            runtimeTest.admission = { accepted: true, disposition: 'delivered' }
            await runtimeTest.runtime.sendMessage('live', 'delivered fixture', undefined, { idempotencyKey: 'delivered', messageUid: 'delivered-uid' })
          } else if (newer === 'question') runtimeTest.stream({ type: 'question', requestId: 'admission-question', toolInput: { questions: [{ question: 'Choose', options: [] }] } })
          else if (newer === 'replacement') runtimeTest.replace('replacement')
          else runtimeTest.event(newer)
          runtimeTest.pendingAuthority.shift()(); runtimeTest.holdAuthority = false
        }, newer)
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
        if (newer === 'question') assert.equal(await page.evaluate(() => !!runtimeTest.runtime.pendingQuestion), true)
        else if (newer === 'Starting') assert.equal(await page.evaluate(() => runtimeTest.runtime.isResumePending), true)
        else if (newer === 'replacement') assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.sessionId), 'replacement')
        else assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'stale Idle admission read cannot reverse newer work/delivery')
        assert.equal(await page.evaluate(() => runtimeTest.authorityReads), reads + 1, 'one bounded lifecycle read, no polling')
        // An Active frame outdates any session read in flight, so the page asks once more for a waiting question or approval (f199269).
        assert.equal(await page.evaluate(() => runtimeTest.controlReads), controlReads + (newer === 'Active' ? 1 : 0), 'one controls read per Active frame, no polling')
        results.push({ scenario: `waiting-authority-read-after-new-${newer}`, legacy, passed: true })
        await page.evaluate(() => runtimeTest.replace('session-live'))
        await page.waitForFunction(() => runtimeTest.runtime.activeDiscussion.sessionId === 'session-live')
        await page.evaluate(() => {
          runtimeTest.stream({ type: 'status', content: 'killed' }); runtimeTest.stream({ type: 'status', content: 'idle' })
          runtimeTest.event('Active'); runtimeTest.event('Idle')
          runtimeTest.admission = { accepted: true, disposition: 'queued', queue: { state: 'waiting_for_session', blockedReason: 'maintenance_drain' } }
        })
        await page.waitForFunction(() => !runtimeTest.runtime.isStreaming && !runtimeTest.runtime.isResumePending && !runtimeTest.runtime.pendingQuestion)
      }
      await page.evaluate(() => {
        runtimeTest.unavailableAuthority = true
        return runtimeTest.runtime.sendMessage('live', 'unavailable fixture', undefined, { idempotencyKey: 'unavailable', messageUid: 'unavailable-uid' })
      })
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'unavailable evidence cannot establish Idle')
      results.push({ scenario: 'unavailable-authority-retains-grace', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.unavailableAuthority = false; runtimeTest.event('Active'); runtimeTest.event('Idle') })
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      await page.evaluate(() => { runtimeTest.admission = { accepted: true, disposition: 'queued' } })
      await page.evaluate(() => runtimeTest.event('Idle'))
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      await page.evaluate(() => runtimeTest.runtime.sendMessage('live', 'optimistic fixture', undefined, { idempotencyKey: 'client', messageUid: 'uid' }))
      await page.evaluate(() => { runtimeTest.status = 'Idle'; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => !runtimeTest.runtime.isLoadingMessages)
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), true, 'pre-Active send grace retained')
      await page.evaluate(() => runtimeTest.event('Active'))
      await page.evaluate(() => runtimeTest.event('Idle'))
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming)
      results.push({ scenario: 'pre-active-grace-and-observed-settlement', legacy, passed: true })
      await page.evaluate(() => runtimeTest.event('Starting'))
      await page.waitForFunction(() => runtimeTest.runtime.isResumePending)
      await page.evaluate(() => runtimeTest.event('Active'))
      await page.waitForFunction(() => !runtimeTest.runtime.isResumePending && runtimeTest.runtime.isStreaming)
      results.push({ scenario: 'starting-to-active', legacy, passed: true })
      await page.evaluate(() => runtimeTest.stream({ type: 'question', requestId: 'question', toolInput: { questions: [{ question: 'Choose', options: [] }] } }))
      await page.waitForFunction(() => runtimeTest.runtime.pendingQuestion && !runtimeTest.runtime.isStreaming)
      await page.evaluate(() => runtimeTest.event('Active'))
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false, 'Active cannot hide a pending question')
      await page.evaluate(() => { runtimeTest.status = 'Active'; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => !runtimeTest.runtime.isLoadingMessages)
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false, 'Active snapshot preserves question veto')
      results.push({ scenario: 'pending-question-veto', legacy, passed: true })
      await page.evaluate(() => runtimeTest.stream({ type: 'status', content: 'killed' }))
      await page.waitForFunction(() => runtimeTest.runtime.isResumePending)
      await page.evaluate(() => runtimeTest.stream({ type: 'status', content: 'idle' }))
      await page.waitForFunction(() => !runtimeTest.runtime.isResumePending)
      results.push({ scenario: 'killed-resume-pending', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.status = 'Active'; runtimeTest.hold = true; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => runtimeTest.pending.length > 0)
      await page.evaluate(() => {
        runtimeTest.status = 'Idle'
        runtimeTest.runtime.handleWsEvent({ type: 'discussion.cleared', data: { discussionId: 'live' } })
        runtimeTest.hold = false; runtimeTest.pending.shift()()
      })
      await page.waitForFunction(() => !runtimeTest.runtime.isLoadingMessages)
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false)
      results.push({ scenario: 'clear-invalidates-old-active-read', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.status = 'Active'; runtimeTest.hold = true; runtimeTest.runtime.reloadActiveMessages(true) })
      await page.waitForFunction(() => runtimeTest.pending.length > 0)
      await page.evaluate(() => { runtimeTest.replace('replacement'); runtimeTest.pending.shift()(); runtimeTest.hold = false })
      await page.waitForFunction(() => !runtimeTest.runtime.isLoadingMessages)
      assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.sessionId), 'replacement')
      await page.evaluate(() => runtimeTest.runtime.renameDiscussion('live', 'replacement metadata fixture'))
      assert.equal(await page.evaluate(() => runtimeTest.runtime.activeDiscussion.sessionId), 'replacement', 'metadata ack cannot replace a newer session')
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false)
      results.push({ scenario: 'session-replacement-rejects-old-read', legacy, passed: true })
      await page.evaluate(() => runtimeTest.replace('session-live'))
      await page.waitForFunction(() => runtimeTest.runtime.activeDiscussion.sessionId === 'session-live')
      await page.evaluate(() => runtimeTest.event('Active'))
      await page.waitForFunction(() => runtimeTest.runtime.isStreaming)
      await page.evaluate(() => { runtimeTest.listStatus = 'archived'; return runtimeTest.runtime.refreshDiscussions() })
      await page.waitForFunction(() => !runtimeTest.runtime.isStreaming && runtimeTest.runtime.activeDiscussion.status === 'archived')
      results.push({ scenario: 'authoritative-closed-snapshot', legacy, passed: true })
      await page.evaluate(() => { runtimeTest.event('Active'); runtimeTest.stream({ type: 'text', content: 'stale' }) })
      assert.equal(await page.evaluate(() => runtimeTest.runtime.isStreaming), false)
      results.push({ scenario: 'closed-lifecycle', legacy, passed: true })
      await page.evaluate(() => runtimeTest.runtime.handleWsEvent({ type: 'discussion.rotated', data: { oldDiscussionId: 'live', newDiscussionId: 'rotated', agentId: 'agent' } }))
      await page.evaluate(() => runtimeTest.runtime.refreshDiscussions())
      assert.equal(await page.evaluate(() => runtimeTest.runtime.discussions.some(d => d.id === 'live')), false, 'stale list cannot resurrect rotated discussion')
      results.push({ scenario: 'rotation-tombstone', legacy, passed: true })
      assert.deepEqual(errors, [])
      const knownUpdaterWarning = consoleErrors.filter(e => e.includes('Cannot update a component') && e.includes('while rendering a different component'))
      assert.deepEqual(consoleErrors.filter(e => !knownUpdaterWarning.includes(e)), [])
      observations.knownUpdaterWarning = knownUpdaterWarning
      await page.close()
    }
  } finally { await browser?.close(); await server.close(); fs.writeFileSync(path.join(scratch, 'runtime-results.json'), JSON.stringify(results, null, 2)) }
  console.log(`${results.filter(result => result.passed).length} mounted runtime cases passed`)
}
main().catch(e => {
  console.error(e); process.exitCode = 1
  // A new file each time: the next run must not wipe what this one saw.
  const kept = process.env.REDLEAF_SCRATCH_DIR && path.join(process.env.REDLEAF_SCRATCH_DIR, `discussion-runtime-failure-${Date.now()}.json`)
  if (kept) { fs.writeFileSync(kept, JSON.stringify({ error: e.stack, failedRequests }, null, 2)); console.error(`Kept in ${kept}`) }
})
