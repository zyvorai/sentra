// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3180)
const dir = mkdtempSync(join(tmpdir(), 'recordings-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const reads = []
    const items = [0, 1, 2].map((i) => ({
      id: 'private-' + i,
      agent: 'private-agent',
      agent_version: 'v1',
      created_at: new Date(10000 - i).toISOString(),
      status: 'completed',
    }))
    const key = 'a'.repeat(64)
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (path === '/sessions') return { items }
        if (path.endsWith('/recording')) {
          const id = path.split('/')[2]
          reads.push(id)
          return {
            bundle: {
              format: 'merion-recording/1',
              session: items.find((r) => r.id === id),
              steps: [
                {
                  n: 0,
                  source: 'journal',
                  at: new Date().toISOString(),
                  detail: { host: 'hidden-host' },
                },
              ],
              masking: 'masked',
            },
            signature: 'c'.repeat(128),
            digest: 'd'.repeat(64),
            signer: id === 'private-0' ? key : 'b'.repeat(64),
          }
        }
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/recordings/verify') {
          const record = JSON.parse(req.postData())
          if (record.bundle.session.id === 'private-2' && reads.length === 3) return {}
          if (record.bundle.session.id === 'private-1') return { valid: false }
          return { valid: true, signer: record.signer }
        }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'runs/recordings', 3180, 700)
    const click = (label) =>
      page.evaluate((label) => {
        const b = Array.from(document.querySelectorAll('.insights button')).find(
          (b) => b.textContent === label && !b.disabled,
        )
        if (!b) throw new Error('Missing enabled button ' + label)
        b.click()
      }, label)
    const includes = (label) =>
      page.waitForFunction(
        (label) => document.querySelector('.insights')?.innerText.includes(label),
        {},
        label,
      )
    await includes('3 matches')
    await click('Select visible (3)')
    await page.type('.insights input[type=text]', 'a')
    await includes('Enter a 64-character')
    assert.ok(await page.$('.insights button.zf-btn-primary:disabled'))
    await page.type('.insights input[type=text]', key.slice(1))
    assert.deepEqual(reads, [])
    await click('Verify selected (3)')
    await includes('Re-export and retry (1)')
    await includes('Invalid signature or digest')
    assert.deepEqual(
      reads,
      items.map((r) => r.id),
    )
    await click('Re-export and retry (1)')
    await includes('Unexpected signer')
    assert.deepEqual(reads, ['private-0', 'private-1', 'private-2', 'private-2'])
    assert.deepEqual(writes, Array(4).fill('/recordings/verify'))
    await page.select('.insights select', 'attention')
    assert.equal((await page.$$('.insights article')).length, 2)
    await page.click('.insights summary')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    assert.doesNotMatch(await page.$eval('.insights', (el) => el.innerText), /hidden-host/)
    await click('Export aggregate JSON')
    const file = join(dir, 'sentra-recording-counts.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private|hidden-host|a{64}|b{64}|d{64}/)
    const data = JSON.parse(raw)
    assert.equal(data.counts.valid, 2)
    assert.equal(data.unexpected, 1)
    assert.equal(data.counts.invalid, 1)
    assert.equal(data.attention, 2)
    rmSync(file)
    await click('New selection')
    await includes('0 selected')
    assert.equal(reads.length, 4)
    await page.close()
    console.log(name, 'recording verification passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
