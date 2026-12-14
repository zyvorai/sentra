// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3176)
const dir = mkdtempSync(join(tmpdir(), 'startup-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    let fail = false
    const items = [100, 2500, 1500].map((startup_ms, i) => ({
      id: 'private-' + i,
      agent: 'private-agent',
      agent_version: i === 2 ? 'v2' : 'v1',
      start_mode: i ? 'cold' : 'warm',
      start_policy: i === 2 ? 'cold-only' : 'prefer-warm',
      startup_ms,
      created_at: new Date().toISOString(),
      status: 'completed',
      input: 'private-input',
    }))
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/sessions') return fail ? {} : { items }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'agent-insights/startup', 3176, 700)
    const click = (label) =>
      page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    const includes = (label) =>
      page.waitForFunction((label) => document.body.innerText.includes(label), {}, label)
    await includes('Warm hit rate · 50.0%')
    await page.waitForSelector('a[href="/app/runs/compare?a=private-0&b=private-1"]')
    await page.waitForSelector('a[href="/app/runs/private-2"]')
    await page.click('.insights summary')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('private-agent · v1')
    await page.waitForSelector('a[href="/app/runs/private-2"]', { hidden: true })
    await page.$eval('.insights input', (input) => input.select())
    await page.keyboard.press('Backspace')
    await includes('Enter a positive whole number')
    await page.keyboard.type('3000')
    await includes('All timed starts met the target.')
    await click('Reset filters')
    await page.evaluate(() => {
      const el = document.querySelectorAll('.insights select')[2]
      el.value = 'cold-only'
      el.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await includes('Warm hit rate · —')
    await click('Reset filters')
    fail = true
    await click('Refresh')
    await includes('Showing the previous snapshot.')
    await click('Export aggregate JSON')
    const file = join(dir, 'sentra-startup.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private/)
    const data = JSON.parse(raw)
    assert.equal(data.current.fallback, 1)
    assert.equal(data.current.all.over, 2)
    assert.equal(data.trend.length, 7)
    rmSync(file)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'startup insights passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
