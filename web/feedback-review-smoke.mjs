// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3159)
const dir = mkdtempSync(join(tmpdir(), 'feedback-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const items = ['private-a', 'private-a', 'private-b'].map((session_id, i) => ({
      session_id,
      id: 'private-' + i,
      agent: 'private-agent',
      agent_version: 'private-version',
      rating: i === 1 ? 'up' : 'down',
      at: '2026-01-01T00:00:00Z',
      correction: i === 0 ? 'private answer' : '',
    }))
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/agent/feedback') return { items }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'runs/feedback', 3159, 700)
    await page.waitForSelector('.fr-page article')
    const count = () => page.$$eval('.fr-page article', (els) => els.length)
    assert.equal(await count(), 2)
    await page.select('[aria-label="Review queue"]', 'mixed')
    assert.equal(await count(), 1)
    await page.click('.fr-page summary')
    assert.match(await page.evaluate(() => document.body.innerText), /private answer/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.evaluate(() =>
      Array.from(document.querySelectorAll('button'))
        .find((b) => b.textContent === 'Export summary')
        .click(),
    )
    const file = join(dir, 'feedback-summary.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private/)
    assert.equal(JSON.parse(raw).runs, 1)
    rmSync(file)
    await page.select('[aria-label="Review queue"]', '')
    for (const el of await page.$$('.fr-page article input')) await el.click()
    await page.waitForSelector('a[href="/app/runs/compare?a=private-a&b=private-b"]')
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'feedback passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
