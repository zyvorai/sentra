// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3139)
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path === '/agent/schedules' && req.method() === 'POST') {
        writes.push(JSON.parse(req.postData()))
        return { id: 'created' }
      }
    })
    page.setDefaultTimeout(5000)
    await openPage(page, 'triggers', 3139, 700)
    await page.click('header button.zf-btn-primary')
    await page.waitForSelector('.sp-plan option[value=""] + option')
    await page.select('.sp-plan select', 'invoice-check')
    await page.click('.sp-presets button')
    await page.type('.sp-plan textarea', '{"batch":1}')
    assert.equal((await page.$$('.sp-plan time')).length, 5)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const activate = '.sp-plan .zf-btn-primary'
    page.once('dialog', dialog => dialog.dismiss())
    await page.click(activate)
    assert.deepEqual(writes, [])
    page.once('dialog', dialog => dialog.accept())
    await page.click(activate)
    await page.waitForSelector('.sp-plan', { hidden: true })
    assert.deepEqual(writes, [{ agent: 'invoice-check', cron: '*/15 * * * *', input: { batch: 1 }, bounds: { max_runs: 10 } }])
    await page.close()
    console.log(name, 'planner passed')
  }
} finally {
  await browser.close()
  server.close()
}
