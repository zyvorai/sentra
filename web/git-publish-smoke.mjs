// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Publishing a changeset from /app/merion/{session} in a real browser: ask to publish, read the diff on the approval,
// approve, and see the pull request link. No sideways scroll and no serious or critical axe violation in the new parts,
// desktop and phone, light and dark. Run: npx vite build && node git-publish-smoke.mjs [--shots=DIR]
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const shots = process.argv.find((a) => a.startsWith('--shots='))?.split('=')[1]
if (shots) mkdirSync(shots, { recursive: true })
const SID = '11111111-1111-4111-8111-111111111111'
const CS = '6a1f0000-0000-4000-8000-000000000001'
const PR = 'https://github.com/acme/app/pull/7'

/** Click the first enabled button with exactly this text. */
async function press(page, name) {
  const handle = await page.waitForFunction((n) => [...document.querySelectorAll('button')]
    .find((b) => !b.disabled && b.textContent.trim() === n), {}, name)
  await handle.asElement().click()
}
const sees = (page, text) => page.waitForFunction((t) => document.body.innerText.includes(t), {}, text)

const browser = await launch()
const server = serveDist(3193)
try {
  for (const theme of ['light', 'dark']) {
    for (const [size, dims] of Object.entries(SIZES)) {
      const label = `${theme} ${size}`
      const writes = []
      let step = 'applied'
      const page = await newConsolePage(browser, theme, dims)
      page.setDefaultTimeout(8000)
      page.removeAllListeners('request')
      const { mockBody } = await import('./mock-data.mjs')
      page.on('request', (req) => {
        const url = new URL(req.url())
        if (!url.pathname.startsWith('/api/')) return req.continue()
        const p = url.pathname.slice(4).replace(/\/+$/, '')
        const json = (body, status = 200) => req.respond({ status, contentType: 'application/json', body: JSON.stringify(body) })
        if (req.method() === 'POST' && p === `/sessions/${SID}/changesets/${CS}/publish`) {
          writes.push(JSON.parse(req.postData()))
          step = 'pending'
          return json({ id: 'a1' }, 201)
        }
        if (req.method() === 'POST' && p === '/approvals/a1') {
          writes.push(JSON.parse(req.postData()))
          step = 'published'
          return json({})
        }
        if (p === `/sessions/${SID}`) return json({ id: SID, agent: 'coder', status: 'running' })
        if (p === `/sessions/${SID}/cockpit`) {
          return json({
            pending_approvals: step === 'pending'
              ? [{ id: 'a1', kind: 'git-publish', prompt: 'Publish to app?', status: 'pending',
                  preview: { kind: 'git publish', fields: [{ label: 'Diff', value: `--- a/date.py\n+++ b/date.py\n-one\n+two ${'x'.repeat(200)}` }] } }]
              : [],
          })
        }
        if (p === `/sessions/${SID}/changesets`) {
          return json({
            blocked: null,
            remotes: [{ name: 'app', base: 'main', repo: 'acme/app' }],
            changesets: [{ changeset_id: CS, command: 'python fix_dates.py', publications: step === 'applied' ? [] : [{
              approval_id: 'a1', remote: 'app', branch: 'sentra/11111111-aaaaaaaa', apply_error: null,
              status: step === 'pending' ? 'pending' : 'approved', published: step === 'published',
              pull_request_url: step === 'published' ? PR : null,
            }] }],
          })
        }
        const mock = mockBody(p)
        json(mock ?? {}, mock ? 200 : 404)
      })
      await openPage(page, `merion/${SID}`, 3193, 900)
      await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' })
      await press(page, 'Publish…')
      await sees(page, '+two')
      assert.deepEqual(writes, [{ remote: 'app' }], label)

      const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
      assert.ok(over <= 1, `${label}: ${over}px too wide (sideways scroll)`)
      await page.evaluate(axeSource)
      const { violations } = await page.evaluate(() => axe.run(
        { include: ['[data-testid="git-publish"]', '[data-testid="git-publish-preview"]'] }, { resultTypes: ['violations'] }))
      const bad = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
      assert.deepEqual(bad.map((v) => `${v.id} ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`), [], label)
      if (shots) await page.screenshot({ path: `${shots}/publish-${theme}-${size}.png`, fullPage: true })

      await press(page, 'Approve')
      await sees(page, 'Draft pull request')
      assert.equal(await page.$eval('[data-testid="git-publish"] a', (a) => a.href), PR)
      await page.close()
      console.log('ok', label)
    }
  }
} finally {
  await browser.close()
  server.close()
}
