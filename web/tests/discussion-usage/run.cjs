const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { pathToFileURL } = require('node:url')

// The discussion's Usage tab in Nova: the Info modal fed by useDiscussionUsage from
// GET /api/apps/nova/discussions/{id}/usage, delegations included. A disposable Vite host on its own
// port; every request is answered here. The usage response is held until the loading state has
// been seen. A second pass fails the read. PHOSPHOR_WEB_DIR inlines the icon fonts, as model-digest.
const nova = path.resolve(__dirname, '../..')
const chat = fs.realpathSync(path.join(nova, 'node_modules/@redbamboo/chat'))
const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(chat, '../..')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))

// The server's shape (DiscussionCost), its provider slugs as the digest fixture spells them.
const USAGE = {
  currentSession: { sessionId: 'parent-session', costUsd: 12.4, costEstimated: false,
    provider: 'anthropic-direct', qualityTier: 'deep', model: 'claude-opus-5-5' },
  delegatedSessions: [
    { sessionId: 'code-1', title: 'Fix the release build', costUsd: 3.1, costEstimated: false,
      provider: 'codex', qualityTier: 'deep', model: 'gpt-6.2-sol' },
    { sessionId: 'code-2', title: 'Draft the changelog', costUsd: 0.84, costEstimated: true,
      provider: 'anthropic-direct', qualityTier: 'standard', model: 'claude-sonnet-5-5' },
    { sessionId: 'code-3', title: 'Translate the notes', costUsd: 0.2, costEstimated: false,
      provider: 'venice', qualityTier: 'deep', model: 'deepseek-v4.1-flash-uncensored' },
    { sessionId: null, title: null, costUsd: null, costEstimated: false, provider: null, qualityTier: null, model: null },
  ],
  delegatedCostUsd: 4.14, totalCostUsd: 16.54, costEstimated: true, unavailableCount: 1,
}

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error('REDLEAF_SCRATCH_DIR required')
  const shots = path.join(scratch, 'discussion-usage')
  fs.mkdirSync(shots, { recursive: true })
  const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: [nova] })))
  const tailwind = (await import(pathToFileURL(require.resolve('@tailwindcss/vite', { paths: [path.join(shared, 'packages/ui')] })))).default
  const server = await createServer({ configFile: false, root: __dirname, plugins: [tailwind()], logLevel: 'error',
    cacheDir: path.join(scratch, 'discussion-usage-vite-cache'),
    resolve: { alias: { react: path.join(nova, 'node_modules/react'), 'react-dom': path.join(nova, 'node_modules/react-dom') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [path.resolve(nova, '..'), shared, scratch] } } })
  const iconCss = phosphorCss(process.env.PHOSPHOR_WEB_DIR)
  let browser
  const checks = [], saved = []
  try {
    await server.listen()
    const origin = server.resolvedUrls.local[0].replace(/\/$/, '')
    const fixture = await server.ssrLoadModule(path.join(chat, 'src/lib/__fixtures__/model-digest.ts'))
    const providers = fixture.DIGEST_PROVIDER_OPTIONS.map(option => ({
      slug: option.aliases?.[0] ?? option.value, name: option.label, backend: option.value, icon: option.icon, color: option.color,
    }))
    const tiers = fixture.DIGEST_TIER_OPTIONS.map(option => ({ slug: option.value, label: option.label, icon: option.icon, color: option.color }))
    browser = await chromium.launch({ headless: true })

    const open = async usage => {
      const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 2,
        timezoneId: 'Europe/Zurich', locale: 'en-GB' })
      const page = await context.newPage()
      const errors = [], usageRequests = [], unhandled = []
      let release
      const held = new Promise(resolve => { release = resolve })
      page.on('pageerror', e => errors.push(e.message))
      page.on('console', m => { if (m.type() === 'error' && !/404|500/.test(m.text())) errors.push(m.text()) })
      const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
      await page.route(url => url.origin === origin && /^\/(api|ai-session|compute)\//.test(url.pathname), async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.pathname === '/api/auth/execution-token')
          return json(route, { accessToken: 'fixture-token', expiresAt: '2099-01-01T00:00:00Z', appId: 'nova' })
        if (url.pathname === '/api/apps/nova/discussions/discussion-1/usage') {
          usageRequests.push({ method: request.method(), authorization: request.headers().authorization })
          await held
          return usage === 'ok' ? json(route, USAGE) : json(route, { error: 'upstream' }, 500)
        }
        if (url.pathname === '/ai-session/model-digest') return json(route, fixture.DIGEST)
        if (url.pathname === '/ai-session/quality-modes') return json(route, { tiers })
        if (url.pathname === '/ai-session/providers/configured') return json(route, providers)
        unhandled.push(`${request.method()} ${url.pathname}`)
        return json(route, { error: 'not_found' }, 404)
      })
      await page.goto(`${origin}/`)
      if (iconCss) await page.addStyleTag({ content: iconCss })
      await page.locator('[data-slot="session-info-trigger"]').click()
      return { page, errors, usageRequests, unhandled, release, close: () => context.close() }
    }
    const shot = async (page, name) => {
      const file = path.join(shots, `${name}.png`)
      await page.screenshot({ path: file, animations: 'disabled' })
      saved.push(file)
    }
    const text = locator => locator.evaluate(el => el.innerText.replace(/\s+/g, ' ').trim())

    // ── Loading, then the discussion with its delegations ──
    {
      const { page, errors, usageRequests, unhandled, release, close } = await open('ok')
      await page.locator('[data-slot="discussion-usage-loading"]').waitFor()
      checks.push('loading: discussionUsage undefined shows the loading row')
      release()
      await page.locator('[data-slot="discussion-usage-loading"]').waitFor({ state: 'detached' })
      await page.locator('[data-slot="discussion-usage-plan"]').first().waitFor()
      const delegated = page.locator('[data-slot="discussion-usage-delegated-session"]')
      assert.equal(await delegated.count(), 4, 'every listed delegation, the unreadable one too')
      assert.deepEqual(await delegated.locator('a').evaluateAll(all => all.map(a => a.getAttribute('href'))),
        ['/apps/codered/sessions/code-1', '/apps/codered/sessions/code-2', '/apps/codered/sessions/code-3'])
      assert.equal(await page.locator('[data-slot="discussion-usage-current"]').count(), 1)
      const plans = await page.locator('[data-slot="discussion-usage-card"] [data-slot="discussion-usage-plan"]')
        .evaluateAll(all => [...new Set(all.map(el => el.dataset.plan))])
      assert.ok(plans.length >= 2, `a share per plan: ${plans}`)
      await page.locator('[data-slot="discussion-usage-api-key"]').first().waitFor()
      const notes = await text(page.locator('[data-slot="discussion-usage-notes"]'))
      assert.match(notes, /No cost yet for 1 session\./, 'the unreadable session is counted once')
      checks.push(`delegations: 4 rows, Code links, plans ${plans.join(', ')}, API-key spend, 1 unavailable: "${notes}"`)
      assert.equal(usageRequests.length, 1)
      assert.equal(usageRequests[0].authorization, 'Bearer fixture-token')
      checks.push('one authenticated GET /usage while the info is open')
      await shot(page, 'usage-tab-with-delegations')
      assert.deepEqual(errors, [])
      if (unhandled.length) console.log('unanswered (404):', [...new Set(unhandled)].join(', '))
      await close()
    }

    // ── The read fails: null, the session's own cost and the failure note ──
    {
      const { page, errors, release, close } = await open('fail')
      release()
      const notes = page.locator('[data-slot="discussion-usage-notes"]')
      await notes.waitFor()
      assert.equal(await page.locator('[data-slot="discussion-usage-loading"]').count(), 0)
      assert.equal(await page.locator('[data-slot="discussion-usage-delegated-session"]').count(), 0)
      checks.push(`failure: discussionUsage null, "${await text(notes)}"`)
      await shot(page, 'usage-tab-failed')
      assert.deepEqual(errors.filter(e => !/upstream|status/i.test(e)), [])
      await close()
    }

    for (const check of checks) console.log('ok -', check)
    for (const file of saved) console.log(file)
  } finally { await browser?.close(); await server.close() }
}

function phosphorCss(dir) {
  if (!dir) return null
  return ['regular', 'bold'].map(weight => {
    const name = weight === 'regular' ? 'Phosphor' : 'Phosphor-Bold'
    const css = fs.readFileSync(path.join(dir, weight, 'style.css'), 'utf8')
    const font = fs.readFileSync(path.join(dir, weight, `${name}.woff2`)).toString('base64')
    return css.replace(/src:[^;]+;/, `src: url(data:font/woff2;base64,${font}) format("woff2");`)
  }).join('\n')
}

main().catch(e => { console.error(e); process.exitCode = 1 })
