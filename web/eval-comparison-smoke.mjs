// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'eval-review-'))
const server = serveDist(3137)
const browser = await launch()
try {
  const fixture = (n, version, passed) => ({
    id: 'run-' + n, eval_id: 'ev-1', agent: 'invoice-check', agent_version: version,
    status: 'done', started_at: new Date(n * 10000).toISOString(), total: 2,
    results: ['Totals', 'Duplicates'].map((name, i) => ({
      name, cost: n / 10, passed: i ? true : passed, session_id: 'private-session',
      checks: [{ check: { kind: 'completed' }, passed: i ? true : passed, detail: 'private-detail' }],
    })),
  })
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path.includes('eval') && req.method() !== 'GET') writes.push(path)
      if (path === '/agent/eval-runs') return { items: [
        fixture(1, 'old', true), fixture(2, 'new', true), fixture(3, 'new', false),
        { ...fixture(4, 'next', true), status: 'running' },
      ] }
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'evals', 3137, 700)
    const click = async label => {
      for (const button of await page.$$('.eval-cards button')) {
        if (await button.evaluate((el, text) => el.innerText.trim() === text, label)) return button.click()
      }
      assert.fail('Missing button ' + label)
    }
    await click('Compare runs')
    await page.waitForSelector('.ec-summary')
    const summary = () => page.$eval('.ec-summary', e => e.innerText)
    assert.match(await summary(), /1 regressed.*2 comparable/)
    const values = () => page.$$eval('.eval-compare select', els => els.map(e => e.value))
    assert.deepEqual(await values(), ['run-1', 'run-3', 'All'])
    await page.select('[aria-label="Filter comparison"]', 'Mixed')
    assert.equal((await page.$$('.eval-compare details')).length, 1)
    await page.click('.eval-compare summary')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.match(await page.$eval('.eval-compare details', el => el.innerText), /private-detail/)
    await click('Download full comparison')
    const file = join(dir, 'eval-comparison.json')
    for (let i = 0; i < 50 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 50))
    const raw = readFileSync(file, 'utf8')
    assert.equal(JSON.parse(raw).cases.length, 2)
    assert.ok(!raw.includes('private-'))
    rmSync(file)
    await click('Swap runs')
    assert.match(await summary(), /1 recovered/)
    assert.deepEqual(await values(), ['run-3', 'run-1', 'All'])
    await page.select('.eval-compare select', 'run-2')
    assert.match(await summary(), /0 recovered/)
    await page.type('[aria-label="Search compared cases"]', 'tot')
    assert.equal((await page.$$('.eval-compare details')).length, 1)
    await click('Close comparison')
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'eval comparison passed')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
  await browser.close()
  server.close()
}
