const assert = require('node:assert/strict'), path = require('node:path')
const { pathToFileURL } = require('node:url')
const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(__dirname, '../../../../redbamboo-packages')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))

// Delegation status must reach an open client without a reload: the discussion's
// own turn streams while `discussion.event` frames with `source: "delegation"`
// arrive, and the next authorized delegations read reports them ongoing. The
// read itself goes through Nova's real fetch path; this script answers, holds or
// fails it. A read that never settles must not wedge every later refresh.

const LIVE_MS = 3_000 // ordinary arrival: 500 ms coalescing plus one read
const WEDGE_MS = 25_000 // a hung read is abandoned within Nova's read bound (15 s)

const session = id => ({ sessionId: id, title: `Worker ${id}`, repositoryId: null, repository: 'Nova', status: 'running', available: true })
const snapshotOf = ids => ids.length === 0 ? {} : { live: { ongoingCount: ids.length, available: true, unknownCount: 0, linkedSessionIds: ids, sessions: ids.map(session) } }

// RedLeaf records the page a token was minted on (its Referer); off Nova's route a
// shell service gets a shell-service token. Nova's delegations read uses the direct
// owner policy, which needs Nova's route, so it answers a shell token with nothing.
function delegationServer() {
  const state = { mode: 'answer', ongoing: [], reads: [], mints: [] }
  const answer = async (read, ids = state.ongoing) => {
    if (read.settled) return
    read.settled = true
    await read.route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(snapshotOf(ids)) }).catch(() => {})
  }
  const handle = async route => {
    const url = new URL(route.request().url())
    const token = (await route.request().headerValue('authorization'))?.replace('Bearer ', '')
    const read = { route, query: url.search, settled: false, at: Date.now(), token }
    if (token !== 'nova-route') { read.settled = true; state.reads.push(read); return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }) }
    state.reads.push(read)
    if (state.mode === 'hold') return
    if (state.mode === 'fail') { read.settled = true; return route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"bad_gateway"}' }) }
    if (state.mode === 'network') { read.settled = true; return route.abort('failed') }
    return answer(read)
  }
  return { state, handle, answer }
}

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error('REDLEAF_SCRATCH_DIR required')
  const nova = path.resolve(__dirname, '../..')
  const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: [nova] })))
  const tailwind = (await import(pathToFileURL(require.resolve('@tailwindcss/vite', { paths: [nova] })))).default
  const server = await createServer({ configFile: false, root: __dirname, plugins: [tailwind()], logLevel: 'error',
    cacheDir: path.join(scratch, 'delegation-live-vite-cache'),
    resolve: { alias: { react: path.join(nova, 'node_modules/react'), 'react-dom': path.join(nova, 'node_modules/react-dom') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [path.resolve(nova, '..'), shared, scratch] } } })
  const only = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
  let browser
  const results = []
  try {
    await server.listen(); browser = await chromium.launch({ headless: true })
    const base = server.resolvedUrls.local[0]
    const origin = new URL(base).origin
    const context = await browser.newContext({ viewport: { width: 900, height: 400 } })
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    const delegations = delegationServer()
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/api/auth/execution-token') {
        const page = new URL(await route.request().headerValue('referer') ?? base).pathname
        const token = page === '/apps/nova' || page.startsWith('/apps/nova/') ? 'nova-route' : 'shell-service'
        delegations.state.mints.push({ page, token })
        return route.fulfill({ status: 200, contentType: 'application/json',
          body: JSON.stringify({ accessToken: token, tokenType: 'Bearer', expiresAt: '2099-01-01T00:00:00Z', identity: null }) })
      }
      if (url.pathname === '/api/apps/nova/home') return route.fulfill({ status: 200, contentType: 'application/json', body: '[]' })
      if (url.pathname === '/api/apps/nova/discussions/delegations') return delegations.handle(route)
      if (url.pathname.startsWith('/api/')) { errors.push(`Unexpected API request ${url.pathname}`); return route.abort() }
      return route.continue()
    })

    const state = () => page.evaluate(() => JSON.parse(document.querySelector('[data-testid="state"]').textContent))
    const ongoing = async (count, timeout = LIVE_MS) => {
      try {
        await page.waitForFunction(count => JSON.parse(document.querySelector('[data-testid="state"]').textContent).ongoing === count, count, { timeout })
      } catch (error) {
        throw new Error(`expected ${count} ongoing within ${timeout} ms; state ${JSON.stringify(await state())}, reads ${delegations.state.reads.map(r => `${r.query}${r.settled ? '' : ' (pending)'}`).join(', ')}`)
      }
    }
    const pause = ms => page.evaluate(ms => new Promise(r => setTimeout(r, ms)), ms)
    // A fresh tab with the discussion open in the centre and its own turn streaming.
    const open = async (mode = 'answer', { home = false, ongoing = [] } = {}) => {
      Object.assign(delegations.state, { mode, ongoing, reads: [], mints: [] })
      if (home) {
        await page.goto(base)
        await page.getByRole('button', { name: 'Go to Nova' }).click({ timeout: 5000 })
      } else await page.goto(base + 'apps/nova')
      await page.getByRole('button', { name: 'Open discussion' }).click()
      await page.waitForFunction(() => runtimeTest.runtime?.isStreaming === true, null, { timeout: 5000 })
      await page.evaluate(() => runtimeTest.stream({ type: 'text', content: 'Delegating two sessions now.' }))
      // Mount, list and selection each ask for a read; let them settle first.
      while (delegations.state.reads.length === 0) await pause(50)
      await pause(800)
    }
    const nextRead = async () => {
      const count = delegations.state.reads.length
      return async () => { while (delegations.state.reads.length <= count) await pause(50); return delegations.state.reads[count] }
    }
    const delegate = async (...ids) => {
      delegations.state.ongoing = [...new Set([...delegations.state.ongoing, ...ids])]
      for (const id of ids) await page.evaluate(id => runtimeTest.delegation(id), id)
    }

    const scenarios = {
      async 'home-then-nova'() {
        // Already delegating when the tab opens: the page's first read shows it.
        await open('answer', { home: true, ongoing: ['2d5de70650d0'] })
        try { await ongoing(1) } catch (error) { throw new Error(`${error.message}; mints ${JSON.stringify(delegations.state.mints)}`) }
        await delegate('6d794c6f49c4')
        await ongoing(2)
        const marker = page.locator('[data-discussion-id="live"] [data-slot="discussion-state"]')
        await page.evaluate(() => { runtimeTest.status = 'Idle'; runtimeTest.event('Idle') })
        await page.locator('[data-discussion-id="live"] [data-slot="discussion-state"][data-state-colour="magenta"]').waitFor({ timeout: LIVE_MS })
        assert.match(await marker.getAttribute('aria-label'), /2 delegations running/)
      },
      async 'nova-reload'() {
        await open('answer', { ongoing: ['2d5de70650d0'] })
        await ongoing(1)
      },
      async 'mid-turn-single'() {
        await open()
        await delegate('2d5de70650d0')
        await ongoing(1)
        assert.equal((await state()).streaming, true, 'the turn is still streaming')
        // Once the turn settles the sidebar row shows the delegations, not the session.
        await page.evaluate(() => { runtimeTest.status = 'Idle'; runtimeTest.event('Idle') })
        const marker = page.locator('[data-discussion-id="live"] [data-slot="discussion-state"][data-state-colour="magenta"]')
        await marker.waitFor({ timeout: LIVE_MS })
        assert.match(await marker.getAttribute('aria-label'), /1 delegation running/)
      },
      async 'two-events-one-second-apart'() {
        await open()
        await delegate('2d5de70650d0')
        await pause(1000)
        await delegate('6d794c6f49c4')
        await ongoing(2)
      },
      async 'event-while-previous-read-pending'() {
        await open()
        delegations.state.mode = 'hold'
        const held = await nextRead()
        await delegate('2d5de70650d0')
        const first = await held()
        delegations.state.mode = 'answer'
        await delegate('6d794c6f49c4')
        await pause(700)
        await delegations.answer(first, ['2d5de70650d0'])
        await ongoing(2)
      },
      async 'first-read-hangs-then-delegation'() {
        await open('hold') // the mount's fresh read never settles
        delegations.state.mode = 'answer'
        await delegate('2d5de70650d0')
        await ongoing(1, WEDGE_MS)
      },
      async 'mid-session-read-hangs-then-delegations'() {
        await open()
        delegations.state.mode = 'hold'
        const held = await nextRead()
        await delegate('2d5de70650d0')
        await held()
        delegations.state.mode = 'answer'
        await pause(1000)
        await delegate('6d794c6f49c4')
        await ongoing(2, WEDGE_MS)
        // A later delegation after the recovery arrives at ordinary speed.
        await delegate('third-session')
        await ongoing(3)
      },
      async 'read-rejects-then-delegation'() {
        for (const failure of ['fail', 'network']) {
          await open()
          delegations.state.mode = failure
          const failed = await nextRead()
          await delegate('2d5de70650d0')
          await failed()
          await pause(200)
          assert.notEqual((await state()).ongoing, 1, `${failure}: a failed read is not a lifecycle observation`)
          delegations.state.mode = 'answer'
          await delegate('6d794c6f49c4')
          await ongoing(2)
        }
      },
      async 'socket-reconnect-then-delegation'() {
        await open()
        await page.evaluate(() => runtimeTest.runtime.handleUpstreamDisconnect())
        await pause(300)
        await page.evaluate(() => runtimeTest.runtime.handleUpstreamReconnect())
        await page.waitForFunction(() => runtimeTest.runtime.upstreamConnected === true)
        await delegate('2d5de70650d0')
        await ongoing(1)
      },
      async 'reconnect-while-read-hangs'() {
        await open()
        delegations.state.mode = 'hold'
        const held = await nextRead()
        await delegate('2d5de70650d0')
        await held()
        delegations.state.mode = 'answer'
        await page.evaluate(() => { runtimeTest.runtime.handleUpstreamDisconnect(); runtimeTest.runtime.handleUpstreamReconnect() })
        await delegate('6d794c6f49c4')
        await ongoing(2, WEDGE_MS)
      },
      async 'hidden-then-visible'() {
        await open()
        await page.evaluate(() => runtimeTest.setHidden(true))
        const before = delegations.state.reads.length
        await delegate('2d5de70650d0')
        await pause(1000)
        assert.equal(delegations.state.reads.length, before, 'a hidden document reads no delegation activity')
        await page.evaluate(() => runtimeTest.setHidden(false))
        await ongoing(1)
        // Hidden between the frame and its coalesced read.
        await delegate('6d794c6f49c4')
        await page.evaluate(() => runtimeTest.setHidden(true))
        await pause(800)
        await page.evaluate(() => runtimeTest.setHidden(false))
        await ongoing(2)
      },
    }

    for (const [name, run] of Object.entries(scenarios)) {
      if (only.length && !only.includes(name)) continue
      const started = Date.now()
      try {
        await run()
        results.push({ scenario: name, passed: true, ms: Date.now() - started })
      } catch (error) {
        results.push({ scenario: name, passed: false, ms: Date.now() - started, error: error.message.split('\n')[0] })
      }
    }
    results.push({ scenario: 'page-errors', passed: errors.length === 0, errors })
  } finally {
    await browser?.close(); await server.close()
  }
  for (const result of results) console.log(JSON.stringify(result))
  if (results.some(result => !result.passed)) process.exitCode = 1
}
main().catch(error => { console.error(error); process.exitCode = 1 })
