// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Golden set panels on /app/evals in a real browser: the gate with both cost limits saved, cost and quality by version, and
// earlier cases restored at the current revision. No sideways scroll and no serious or critical axe violation in the open
// panel, desktop and phone, light and dark. Run: npx vite build && node eval-golden-smoke.mjs [--shots=DIR]
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'
import { mockBody } from './mock-data.mjs'

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const shots = process.argv.find((a) => a.startsWith('--shots='))?.split('=')[1]
if (shots) mkdirSync(shots, { recursive: true })

/** Click the first enabled button with exactly this text. */
async function press(page, name) {
  const handle = await page.waitForFunction((n) => [...document.querySelectorAll('button')]
    .find((b) => !b.disabled && b.textContent.trim() === n), {}, name)
  await handle.asElement().click()
}
const sees = (page, text) => page.waitForFunction((t) => document.body.innerText.includes(t), {}, text)

async function check(page, panel, label) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  assert.ok(over <= 1, `${label}: ${over}px too wide (sideways scroll)`)
  await page.evaluate(axeSource)
  const { violations } = await page.evaluate((s) => axe.run({ include: [s] }, { resultTypes: ['violations'] }), panel)
  const bad = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
  assert.deepEqual(bad.map((v) => `${v.id} ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`), [], label)
}

const browser = await launch()
const server = serveDist(3192)
try {
  for (const theme of ['light', 'dark']) {
    for (const [size, dims] of Object.entries(SIZES)) {
      const label = `${theme} ${size}`
      const writes = []
      const page = await newConsolePage(browser, theme, dims)
      page.setDefaultTimeout(8000)
      page.removeAllListeners('request')
      page.on('request', (req) => {
        const url = new URL(req.url())
        if (!url.pathname.startsWith('/api/')) return req.continue()
        const p = url.pathname.slice(4).replace(/\/+$/, '')
        if (req.method() === 'PATCH') writes.push(JSON.parse(req.postData()))
        req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(mockBody(p) ?? (p.endsWith('s') ? [] : {})) })
      })
      page.on('dialog', (d) => void d.accept())
      await openPage(page, 'evals', 3192, 900)
      await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' })
      const shot = async (name) => { if (shots) await page.screenshot({ path: `${shots}/${name}-${theme}-${size}.png`, fullPage: true }) }

      await press(page, 'Release gate')
      const field = await page.waitForFunction(() => [...document.querySelectorAll('label')]
        .find((l) => l.textContent.startsWith('Cost per passed case'))?.querySelector('input'))
      await field.asElement().type('15')
      await check(page, '[aria-label="Release gate"]', `${label} gate`)
      await shot('gate')
      await press(page, 'Save gate')
      await sees(page, 'Golden set saved')
      assert.deepEqual(writes.at(-1), { gate: { max_drop: 10, max_cost_per_pass_increase: 15 } }, label)

      await press(page, 'Trends')
      // Table headings are upper-cased by the theme, so read the markup rather than the rendered text.
      await page.waitForFunction(() => document.querySelector('[aria-label="Cost and quality by version"]')?.textContent.includes('Cost per passed case'))
      await check(page, '[aria-label="Cost and quality by version"]', `${label} trends`)
      await shot('trends')

      await press(page, 'Earlier cases')
      await sees(page, 'Revision 1: 1 case')
      await check(page, '[aria-label="Earlier cases"]', `${label} history`)
      await shot('history')
      await press(page, 'Restore revision 1')
      await sees(page, 'Cases of revision 1 restored')
      assert.equal(writes.at(-1).revision, 2, label)
      assert.equal(writes.at(-1).cases.length, 1, label)
      await page.close()
      console.log('ok', label)
    }
  }
} finally {
  await browser.close()
  server.close()
}
