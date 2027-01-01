// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// A version held by a golden set on /app/agents (the registry) in a real browser: the panel and pill, a refused promote explained,
// and the override sent only on a second click. No sideways scroll and no serious or critical axe violation in the panel, held pill and refusal,
// desktop and phone, light and dark. Run: npx vite build && node gated-release-smoke.mjs [--shots=DIR]
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const shots = process.argv.find((a) => a.startsWith('--shots='))?.split('=')[1]
if (shots) mkdirSync(shots, { recursive: true })
const WHY = 'version 0a1b2c3d4e5f did not pass the golden set: refunds: pass rate drops from 100% to 50% (limit 10 points)'

/** Click the first enabled button with exactly this text. */
async function press(page, name) {
  const handle = await page.waitForFunction((n) => [...document.querySelectorAll('button')]
    .find((b) => !b.disabled && b.textContent.trim() === n), {}, name)
  await handle.asElement().click()
}
const sees = (page, text) => page.waitForFunction((t) => document.body.innerText.includes(t), {}, text)

const browser = await launch()
const server = serveDist(3191)
try {
  for (const theme of ['light', 'dark']) {
    for (const [size, dims] of Object.entries(SIZES)) {
      const label = `${theme} ${size}`
      const writes = []
      const page = await newConsolePage(browser, theme, dims)
      page.setDefaultTimeout(8000)
      // Answer the promote as the runtime does for a held version: 409 until it carries the override.
      page.removeAllListeners('request')
      const { mockBody } = await import('./mock-data.mjs')
      page.on('request', (req) => {
        const url = new URL(req.url())
        if (!url.pathname.startsWith('/api/')) return req.continue()
        const p = url.pathname.slice(4).replace(/\/+$/, '')
        if (req.method() === 'POST' && p.endsWith('/promote')) {
          const body = JSON.parse(req.postData())
          writes.push(body)
          return req.respond(body.override_gate
            ? { status: 200, contentType: 'application/json', body: '{}' }
            : { status: 409, contentType: 'application/json', body: JSON.stringify({ error: WHY }) })
        }
        if (p.endsWith('/canary')) return req.respond({ status: 404, contentType: 'application/json', body: '{"error":"no canary"}' })
        req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(mockBody(p) ?? (p.endsWith('s') ? [] : {})) })
      })
      await openPage(page, 'agents', 3191, 900)
      await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' })
      await press(page, 'Versions')
      await sees(page, 'is held back')
      await sees(page, 'pass rate drops from 100% to 50%')
      // The held version is the oldest one, so its button is the last "Make live".
      const buttons = async () => page.$$('.sn-history > li:last-child .sn-history-actions button')
      const promoteButton = async () => (await buttons()).at(-1)
      await (await promoteButton()).click()
      await sees(page, 'Not made live')
      await sees(page, 'Override and make live')
      assert.ok(writes.every((w) => !w.override_gate), `${label}: overrode without being asked`)

      const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
      assert.ok(over <= 1, `${label}: ${over}px too wide (sideways scroll)`)
      await page.evaluate(axeSource)
      const { violations } = await page.evaluate(() => axe.run(
        { include: ['.sn-release', '.sn-card-warn', '.sn-history .sn-pill-bad'] }, { resultTypes: ['violations'] }))
      const bad = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
      assert.deepEqual(bad.map((v) => `${v.id} ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`), [], label)
      if (shots) await page.screenshot({ path: `${shots}/release-${theme}-${size}.png`, fullPage: true })

      await press(page, 'Override and make live')
      await sees(page, 'is live')
      assert.deepEqual(writes.at(-1), { version: '0a1b2c3d4e5f', override_gate: true }, label)
      await page.close()
      console.log('ok', label)
    }
  }
} finally {
  await browser.close()
  server.close()
}
