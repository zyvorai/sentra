// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'usage-plan-'))
const server = serveDist(3142)
const browser = await launch()
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path.includes('usage') && req.method() !== 'GET') writes.push(path)
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'usage', 3142, 750)
    await page.waitForSelector('.up-models')
    await page.type('.up-panel input', '0')
    await page.waitForSelector('.up-panel:not(.up-models) button')
    assert.match(await page.$eval('.up-panel output', e => e.innerText), /8 requested runs/)
    await page.click('.up-panel:not(.up-models) button')
    assert.equal(await page.$eval('.up-panel input', e => e.value), '2')
    assert.match(await page.$eval('.up-models', e => e.innerText), /Partial or unavailable cost/)
    await page.select('.up-models select', 'missing')
    assert.equal((await page.$$('.up-models tbody tr')).length, 1)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.click('.up-models button')
    const file = join(dir, 'model-usage.json')
    for (let i = 0; i < 50 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve, 50))
    const data = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(data.items.length, 1)
    assert.equal(data.items[0].endpoint, 'api.openai.com')
    assert.equal(data.totals.knownCost, null)
    rmSync(file)
    assert.deepEqual(writes, [])
    await page.close()
    console.log(name, 'usage planning passed')
  }
  const requests = []
  const member = await newConsolePage(browser, 'light', SIZES.desktop, path => {
    if (path === '/auth/me') return { id: 'member', username: 'member', role: 'user', tenant: null }
    if (path === '/agent/model-usage') requests.push(path)
  })
  member.setDefaultTimeout(5000)
  await openPage(member, 'usage', 3142, 700)
  await member.waitForSelector('.up-panel output')
  assert.equal((await member.$$('.up-models')).length, 0)
  assert.deepEqual(requests, [])
  console.log('member scope passed')
} finally {
  rmSync(dir, { recursive: true, force: true })
  await browser.close()
  server.close()
}
