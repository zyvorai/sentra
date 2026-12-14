// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'transcript-'))
const server = serveDist(3141)
const browser = await launch()
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (!path.startsWith('/agent/threads')) return
      if (req.method() !== 'GET') writes.push(path)
      if (!path.endsWith('/messages')) return
      const params = new URL(req.url()).searchParams
      const after = Number(params.get('after'))
      const limit = Number(params.get('limit'))
      const thread = path.split('/')[3]
      return { items: Array.from({ length: Math.min(limit, 503 - after) }, (_,i) => {
        const seq = after + i + 1
        return { id: 'internal-' + seq, seq, thread_id: thread, role: seq % 2 ? 'assistant' : 'user',
          text: seq === 1 ? 'private-marker' : 'line ' + seq, session_id: 'private-run' }
      }) }
    })
    page.setDefaultTimeout(6000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'threads', 3141, 600)
    await page.click('.sn-thread-pick')
    const checkbox = '.sn-transcript input'
    await page.waitForSelector(checkbox)
    await page.click(checkbox)
    for (let i = 1; i <= 5; i++) {
      await page.click('.tx-panel > .tx-row:first-child button:nth-of-type(3)')
      await page.waitForFunction(n => document.querySelector('.sn-transcript p')?.textContent === 'line ' + n, {}, i*100+1)
    }
    assert.equal((await page.$$(checkbox)).length, 3)
    await page.select('[aria-label="Message role"]', 'user')
    assert.equal((await page.$$(checkbox)).length, 1)
    await page.click(checkbox)
    await page.click('.tx-review summary')
    await page.focus('.tx-review textarea')
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await page.keyboard.type('edited')
    await page.select('.tx-review select', 'json')
    const preview = await page.$eval('.tx-review pre', el => el.textContent)
    assert.deepEqual(JSON.parse(preview).items.map(x => x.seq), [1, 502])
    assert.ok(!preview.includes('private-'))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.click('.tx-review .zf-btn-primary')
    const file = join(dir, 'conversation-excerpts.json')
    for (let i = 0; i < 50 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(readFileSync(file, 'utf8'), preview)
    rmSync(file)
    await page.click('[aria-label=Transcript] .sn-goal-head button')
    await page.click('.sn-thread-list li:nth-child(2) button')
    await page.waitForSelector('.sn-thread-list li:nth-child(2) button[aria-pressed="true"]')
    await page.waitForSelector(checkbox)
    assert.equal((await page.$$('.tx-review')).length, 0)
    assert.ok(!await page.evaluate(() => document.body.innerText.includes('Delete for good')))
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'transcript passed')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
  await browser.close()
  server.close()
}
