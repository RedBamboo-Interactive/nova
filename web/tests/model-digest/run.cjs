const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path')
const { pathToFileURL } = require('node:url')

// The model digest in Nova: the new-discussion picker's provider and quality menus (ModelDigestMenu
// inside the existing DropdownMenuContent) and the Info modal's Settings tab. A disposable Vite host on
// its own port; every request is answered here, GET /ai-session/model-digest from the Packages fixture,
// or a 404 for RedCompute without the route, where both menus must stay today's plain lists.
// MODEL_DIGEST_ONLY=failed runs only that last pass (to compare against main's picker).
// PHOSPHOR_WEB_DIR, a folder holding @phosphor-icons/web's src, inlines the icon fonts for the screenshots.
const nova = path.resolve(__dirname, '../..')
const chat = fs.realpathSync(path.join(nova, 'node_modules/@redbamboo/chat'))
const shared = process.env.NOVA_REDBAMBOO_PACKAGES || path.resolve(chat, '../..')
const { chromium } = require(require.resolve('playwright', { paths: [path.join(shared, 'packages/testing')] }))
const onlyFailed = process.env.MODEL_DIGEST_ONLY === 'failed'

async function main() {
  const scratch = process.env.REDLEAF_SCRATCH_DIR
  if (!scratch) throw new Error('REDLEAF_SCRATCH_DIR required')
  const shots = path.join(scratch, 'model-digest')
  fs.mkdirSync(shots, { recursive: true })
  const { createServer } = await import(pathToFileURL(require.resolve('vite', { paths: [nova] })))
  const tailwind = (await import(pathToFileURL(require.resolve('@tailwindcss/vite', { paths: [path.join(shared, 'packages/ui')] })))).default
  const server = await createServer({ configFile: false, root: __dirname, plugins: [tailwind()], logLevel: 'error',
    cacheDir: path.join(scratch, 'model-digest-vite-cache'),
    resolve: { alias: { react: path.join(nova, 'node_modules/react'), 'react-dom': path.join(nova, 'node_modules/react-dom') } },
    server: { host: '127.0.0.1', port: 0, fs: { allow: [path.resolve(nova, '..'), shared, scratch] } } })
  const iconCss = phosphorCss(process.env.PHOSPHOR_WEB_DIR)
  let browser
  const checks = [], saved = []
  try {
    await server.listen()
    const origin = server.resolvedUrls.local[0].replace(/\/$/, '')
    const fixture = await server.ssrLoadModule(path.join(chat, 'src/lib/__fixtures__/model-digest.ts'))
    // RedCompute's answers. Provider slugs are RedCompute's (Claude Code is anthropic-direct); the
    // fixture's option values are the backends.
    const providers = fixture.DIGEST_PROVIDER_OPTIONS.map(option => ({
      slug: option.aliases?.[0] ?? option.value, name: option.label, backend: option.value, icon: option.icon,
      color: option.color, isDefault: option.value === 'claude-code', hasApiKey: true,
    }))
    const tiers = fixture.DIGEST_TIER_OPTIONS.map(option => ({
      slug: option.value, label: option.label, icon: option.icon, color: option.color, isDefault: option.value === 'deep',
    }))
    const agents = [{ id: 'nova', name: 'Nova', description: 'Your assistant', avatarUrl: 'data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 1 1%22%3E%3Crect width=%221%22 height=%221%22 fill=%22%23e8b04a%22/%3E%3C/svg%3E', workspaceId: 'ws',
      qualityTier: 'deep', provider: 'anthropic-direct' }]
    const inference = {
      provider: 'anthropic-direct', providers: providers.map(p => ({ id: p.slug, name: p.name })),
      model: 'claude-opus-5-5', effort: null, models: [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', supportedEfforts: [] }],
    }
    browser = await chromium.launch({ headless: true })

    const open = async (query, digest, height = 900) => {
      const context = await browser.newContext({ viewport: { width: 1280, height }, deviceScaleFactor: 2,
        timezoneId: 'Europe/Zurich', locale: 'en-GB' })
      const page = await context.newPage()
      await page.clock.setFixedTime(new Date('2026-12-18T14:55:00Z'))
      const errors = [], digestRequests = [], unhandled = []
      let digestServed
      const served = new Promise(resolve => { digestServed = resolve })
      page.on('pageerror', e => errors.push(e.message))
      page.on('console', m => { if (m.type() === 'error' && !/404/.test(m.text())) errors.push(m.text()) })
      const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
      await page.route(url => url.origin === origin && /^\/(api|ai-session|compute)\//.test(url.pathname), async route => {
        const request = route.request(), url = new URL(request.url())
        if (url.pathname === '/api/auth/execution-token')
          return json(route, { accessToken: 'fixture-token', expiresAt: '2099-01-01T00:00:00Z', appId: 'nova' })
        if (url.pathname === '/ai-session/model-digest') {
          digestRequests.push({ method: request.method(), authorization: request.headers().authorization })
          await (digest === 'ok' ? json(route, fixture.DIGEST) : json(route, { error: 'not_found' }, 404))
          return digestServed()
        }
        if (url.pathname === '/ai-session/quality-modes') return json(route, { tiers })
        if (url.pathname === '/ai-session/providers/configured') return json(route, providers)
        if (url.pathname === '/api/apps/nova/agents') return json(route, agents)
        if (url.pathname === '/ai-session/sessions/session-1/inference-settings') return json(route, inference)
        unhandled.push(`${request.method()} ${url.pathname}`)
        return json(route, { error: 'not_found' }, 404)
      })
      await page.goto(`${origin}/?${query}`)
      if (iconCss) await page.addStyleTag({ content: iconCss })
      return { page, errors, digestRequests, served, unhandled, close: () => context.close() }
    }
    const shot = async (page, name) => {
      const file = path.join(shots, `${name}.png`)
      await page.screenshot({ path: file, animations: 'disabled' })
      saved.push(file)
    }
    const text = locator => locator.evaluate(el => el.innerText.replace(/\s+/g, ' ').trim())
    // Provider, then Quality: the dialog's only dropdown triggers (Run on has its own).
    const trigger = (page, index) => page.locator('[data-slot="dialog-content"] [data-slot="dropdown-menu-trigger"]').nth(index)
    const openPicker = async page => {
      await page.locator('[data-slot="new-discussion-agent-item"]').first().waitFor()
      await trigger(page, 1).waitFor()
    }
    const openMenu = async (page, index) => {
      await trigger(page, index).click()
      const menu = page.getByRole('menu')
      await menu.waitFor()
      return menu
    }
    const closeMenu = async page => {
      await page.keyboard.press('Escape')
      await page.getByRole('menu').waitFor({ state: 'detached' })
    }

    if (!onlyFailed) {
      // ── v2-a and v2-b: the picker with the digest ──
      const { page, errors, digestRequests, unhandled, close } = await open('view=picker', 'ok')
      await openPicker(page)
      assert.equal(await text(trigger(page, 0)), 'Claude Code')
      assert.equal(await text(trigger(page, 1)), 'Deep')

      let menu = await openMenu(page, 0)
      await menu.locator('[data-slot="model-digest-menu"][data-mode="provider"]').waitFor()
      assert.equal(await text(menu.locator('[data-slot="model-digest-header"]')), 'Deep on Model Rank Score API key On your plan')
      const rows = menu.locator('[data-slot="model-digest-row"]')
      assert.deepEqual(await rows.evaluateAll(all => all.map(el => el.dataset.value)),
        ['anthropic-direct', 'antigravity', 'codex', 'venice', 'muse-spark', 'ollama', 'opencode'])
      const row = value => menu.locator(`[data-slot="model-digest-row"][data-value="${value}"]`)
      assert.equal(await row('anthropic-direct').getAttribute('aria-checked'), 'true')
      assert.equal(await text(row('anthropic-direct').locator('[data-slot="model-digest-rank"]')), '#8')
      assert.equal(await text(row('antigravity').locator('[data-slot="model-digest-plan"]')), '$0.06 / $0.31')
      assert.equal(await row('opencode').getAttribute('aria-disabled'), 'true')
      assert.equal((await menu.boundingBox()).width, 600)
      await shot(page, 'v2-a-provider-menu')
      checks.push('provider menu: Deep across providers, matched by RedCompute slug, 600 px')
      await closeMenu(page)

      menu = await openMenu(page, 1)
      await menu.locator('[data-slot="model-digest-menu"][data-mode="tier"]').waitFor()
      assert.equal(await text(menu.locator('[data-slot="model-digest-header"]')), 'On Claude Code Rank Score API key On Claude Ultra')
      assert.deepEqual(await menu.locator('[data-slot="model-digest-row"]').evaluateAll(all => all.map(el => el.dataset.value)),
        ['fast', 'standard', 'deep', 'research'])
      assert.equal(await text(menu.locator('[data-slot="model-digest-row"][data-value="research"] [data-slot="model-digest-rank"]')), '#2')
      await shot(page, 'v2-b-quality-menu')
      checks.push('quality menu: every tier on Claude Code')

      // Selection drives the picker's own state, as the plain items did.
      await menu.locator('[data-slot="model-digest-row"][data-value="research"]').click()
      await page.getByRole('menu').waitFor({ state: 'detached' })
      assert.equal(await text(trigger(page, 1)), 'Research')
      menu = await openMenu(page, 1)
      await menu.locator('[data-slot="model-digest-row"][data-value="deep"]').click()
      await page.getByRole('menu').waitFor({ state: 'detached' })
      menu = await openMenu(page, 0)
      await menu.locator('[data-slot="model-digest-row"][data-value="antigravity"]').click()
      await page.getByRole('menu').waitFor({ state: 'detached' })
      assert.equal(await text(trigger(page, 0)), 'Antigravity')
      await page.getByRole('button', { name: 'Go', exact: true }).click()
      assert.deepEqual(await page.evaluate(() => window.__selected), [['nova', 'deep', 'antigravity']])
      checks.push('choosing rows sets the tier and provider the picker starts the discussion with')

      assert.equal(digestRequests.length, 1, 'one digest request for the opening')
      assert.equal(digestRequests[0].method, 'GET')
      assert.equal(digestRequests[0].authorization, 'Bearer fixture-token', 'through the app execution token client')
      checks.push('one authenticated GET /ai-session/model-digest per opening, shared by both menus')
      assert.deepEqual(errors, [])
      if (unhandled.length) console.log('unanswered (404):', [...new Set(unhandled)].join(', '))
      await close()

      // ── v2-c: Session info, Settings ──
      {
        const { page, errors, digestRequests, close } = await open('view=info', 'ok')
        await page.locator('[data-slot="session-info-trigger"]').click()
        await page.locator('[data-slot="session-info-settings"]').waitFor()
        const details = page.locator('[data-slot="model-digest-details"]')
        await details.waitFor()
        assert.equal(await text(page.locator('[data-slot="model-digest-rank-badge"]')), '#8')
        assert.ok((await text(details.locator('[data-slot="model-digest-rank-tile"]'))).includes('#8 of 224'))
        await page.locator('[data-slot="model-digest-other-providers"]').waitFor()
        await shot(page, 'v2-c-session-info-settings')
        // The tab scrolls inside the modal: the same tab at its end, with the other providers.
        await page.locator('[data-slot="session-stats-scroll"]').evaluate(el => { el.scrollTop = el.scrollHeight })
        await shot(page, 'v2-c-session-info-settings-other-providers')
        assert.equal(digestRequests.length, 1)
        assert.deepEqual(errors, [])
        checks.push('session info Settings: rank badge, rank and price tiles, other providers')
        await close()
      }
    }

    // ── RedCompute without the route: today's plain menus ──
    {
      const { page, errors, digestRequests, served, close } = await open('view=picker', 'fail')
      await openPicker(page)
      // The 404 has been answered before the menus open (main's picker makes no such request).
      if (!onlyFailed) await served
      for (const [index, count] of [[1, tiers.length], [0, providers.length]]) {
        const menu = await openMenu(page, index)
        assert.equal(await menu.locator('[data-slot="model-digest-menu"]').count(), 0)
        assert.equal(await menu.locator('[data-slot="dropdown-menu-item"]').count(), count)
        if (index === 0) await shot(page, onlyFailed ? 'baseline-provider-menu' : 'digest-failed-provider-menu')
        else await closeMenu(page)
      }
      assert.ok(onlyFailed || digestRequests.length === 1)
      assert.deepEqual(errors, [])
      checks.push('digest 404: both menus are the plain item lists')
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
