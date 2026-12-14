// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3161)
const dir = mkdtempSync(join(tmpdir(), 'replay-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const items = ['selected', 'reference'].map((id, i) => ({
      id,
      agent: 'private-agent',
      candidate_version: 'private-' + id,
      started_at: '2026-01-01T00:00:00Z',
      status: 'done',
      total: 2,
      items: ['one', 'two'].map((key, j) => ({
        baseline_session: 'private-' + key,
        baseline_version: 'private-version',
        baseline_status: 'completed',
        candidate_session: id + '-' + key,
        baseline_cost: 1,
        candidate_cost: i + 2,
        verdict: i || j ? 'same' : 'regressed',
        note: 'private note',
      })),
    }))
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/agent/shadow-runs') return { items }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'runs/replays', 3161, 700)
    const selects = await page.$$('.rh-page select')
    await selects[2].select('reference')
    await page.waitForSelector('a[href="/app/runs/compare?a=reference-one&b=selected-one"]')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const click = (label) =>
      page.evaluate(
        (label) =>
          Array.from(document.querySelectorAll('.rh-page button'))
            .find((b) => b.textContent === label)
            .click(),
        label,
      )
    await click('Stopped finishing · 1')
    await page.waitForFunction(() => document.querySelectorAll('.rh-page article').length === 3)
    await page.select('[aria-label="Result filter"]', 'increase')
    assert.equal(await page.$$eval('.rh-page article', (els) => els.length), 2)
    await click('Export full summary')
    const file = join(dir, 'replay-summary.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private/)
    const data = JSON.parse(raw)
    assert.equal(data.comparison.matched, 2)
    assert.equal(data.comparison.costs.delta, -1)
    rmSync(file)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'replays passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
