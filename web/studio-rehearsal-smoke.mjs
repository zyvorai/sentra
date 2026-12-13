// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'studio-rehearsal-'))
const browser = await launch()
const server = serveDist(3145)
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (req.method() !== 'GET') writes.push(path)
      if (path === '/agents') return { items: [{ name: 'reviewer', manifest: { max_concurrent_sessions: 1 } }] }
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'studio', 3145, 700)
    for (const node of await page.$$('.studio-node')) {
      await node.click()
      await page.select('.studio-editor select', 'reviewer')
    }
    await page.click('.sr-panel > summary')
    await page.waitForSelector('.sr-panel output')
    const output = () => page.$eval('.sr-panel output', el => el.textContent)
    assert.match(await output(), /3 m 00 s.*3 sessions.*peak 1.*Cost unavailable/)
    assert.equal((await page.$$('.sr-options > div')).length, 8)
    await page.click('.sr-panel details summary')
    await page.type('[aria-label="review USD"]', '0.25')
    await page.type('[aria-label="tests USD"]', '0.10')
    await page.select('.sr-panel select', 'tests')
    assert.match(await output(), /2 m 00 s.*2 sessions.*1 skipped.*USD 0.35/)
    assert.match(await page.$eval('.sr-timeline', e => e.innerText), /Skipped after tests/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const buttons = await page.$$('.sr-panel > .sr-head:last-of-type button')
    await buttons[0].click()
    assert.equal(await page.$eval('.studio-bar label select', el => el.value), '1')
    await buttons[1].click()
    const path = join(dir, 'studio-rehearsal.json')
    for (let i = 0; i < 50 && !existsSync(path); i++) await new Promise(resolve => setTimeout(resolve, 50))
    const raw = readFileSync(path, 'utf8')
    assert.equal(JSON.parse(raw).steps[2].outcome, 'skipped')
    assert.equal(JSON.parse(raw).parallel, 1)
    assert.ok(!raw.includes('Review the proposed change'))
    rmSync(path)
    await page.click('.sr-panel .sr-head button')
    assert.match(await output(), /0 skipped.*Cost unavailable/)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'rehearsal passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
