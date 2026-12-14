// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3177)
const dir = mkdtempSync(join(tmpdir(), 'lifecycle-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    let mode = 'initial'
    const make = (i, status, offset) => ({
      id: 'private-' + i,
      agent: 'private-agent',
      agent_version: 'private-version',
      status,
      sandbox_released: false,
      expires_at: new Date(Date.now() + offset * 60000).toISOString(),
      updated_at: new Date().toISOString(),
      input: 'private-input',
    })
    const items = [
      make(1, 'running', 10),
      make(2, 'expired', -30),
      make(3, 'hibernated', -10),
      make(4, 'running', 90),
    ]
    const updated = [
      items[0],
      { ...items[1], sandbox_released: true },
      { ...items[2], status: 'expired' },
      make(5, 'running', 1),
    ]
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (req.method() !== 'GET') writes.push(path)
        if (path === '/sessions')
          return mode === 'fail' ? {} : { items: mode === 'initial' ? items : updated }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'runs/lifecycle', 3177, 700)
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

    await includes('3 matching sessions')
    await page.click('.insights summary')
    await page.waitForSelector('.insights a[href="/app/runs/private-3"]')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('private-agent')
    await includes('Refresh to compare two snapshots.')
    await click('Release pending · 1')
    await includes('1 matching sessions')
    await page.waitForSelector('.insights a[href="/app/runs/private-2"]')
    await click('Show all sessions')
    await page.type('.insights input[type=search]', 'HIBERNATED')
    await includes('1 matching sessions')
    await click('Show all sessions')
    await includes('4 matching sessions')
    mode = 'fail'
    await click('Refresh')
    await includes('Showing the last successful snapshot.')
    mode = 'updated'
    await click('Refresh')
    await includes('1 newly visible · 1 finished · 1 releases confirmed · 1 no longer visible')
    await page.click('section:last-child input[type=checkbox]')
    await includes('3 matching sessions')
    await page.waitForSelector('.insights a[href="/app/runs/private-1"]', { hidden: true })
    await click('Export aggregate JSON')
    const file = join(dir, 'sentra-lifecycle.json')
    for (let i = 0; i < 50 && !existsSync(file); i++)
      await new Promise((resolve) => setTimeout(resolve, 100))
    const raw = readFileSync(file, 'utf8')
    assert.doesNotMatch(raw, /private/)
    const data = JSON.parse(raw)
    assert.equal(data.total, 4)
    assert.equal(data.counts.soon, 2)
    assert.equal(data.changes.confirmed, 1)
    rmSync(file)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'session lifecycle passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
