// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'eval-review-'))
const server = serveDist(3151)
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
      if (path === '/agent/evals') return {items:[{id:'ev-1',agent:'invoice-check',name:'Invoices',
        cases:['Totals','Duplicates'].map(name => ({name,checks:[{kind:'completed'}]}))}]}
      if (path === '/agent/eval-runs') return { items: [
        fixture(1, 'old', true), fixture(2, 'new', true), fixture(3, 'new', false),
        { ...fixture(4, 'next', true), status: 'running' },
      ] }
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'evals', 3151, 700)
    const click = async label => {
      for (const button of await page.$$('.eval-cards button')) {
        if (await button.evaluate((el, text) => el.innerText.trim() === text, label)) return button.click()
      }
      assert.fail('Missing button ' + label)
    }
    await click('Review readiness')
    await page.waitForSelector('.eval-readiness')
    const selectors = await page.$$('.eval-readiness select')
    await selectors[0].select('new')
    await selectors[1].select('2')
    await selectors[2].select('mixed')
    assert.equal((await page.$$('.eval-readiness details')).length,1)
    await page.click('.eval-readiness summary')
    assert.match(await page.$eval('.eval-readiness details',e => e.innerText),/Failed/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Download readiness JSON')
    const file = join(dir,'eval-readiness.json')
    for (let i=0; i<50 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve,50))
    const raw = readFileSync(file,'utf8')
    assert.doesNotMatch(raw,/private|Totals|Duplicates/)
    assert.equal(JSON.parse(raw).cases.length,2)
    assert.equal(JSON.parse(raw).ready,false)
    rmSync(file)
    await click('Plan costs')
    await page.waitForSelector('.eval-cost')
    assert.equal(await page.$('.eval-readiness'),null)
    const costs = () => page.$eval('.eval-cost',el => el.innerText)
    assert.match(await costs(),/Projected \$18.00/)
    assert.match(await costs(),/No comparable priced runs/)
    const budget = (await page.$$('.eval-cost input'))[1]
    await budget.evaluate(el => { el.focus(); el.select() })
    await page.keyboard.press('Backspace')
    await page.waitForSelector('.eval-cost [role="alert"]')
    await budget.type('10')
    assert.match(await costs(),/\$8.00 over budget/)
    await page.click('.eval-cost summary')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Download cost scenario')
    const costsFile = join(dir,'eval-costs.json')
    for (let i=0; i<50 && !existsSync(costsFile); i++) await new Promise(resolve => setTimeout(resolve,50))
    const costsRaw = readFileSync(costsFile,'utf8')
    assert.doesNotMatch(costsRaw,/private|Totals|Duplicates|invoice-check/)
    assert.equal(JSON.parse(costsRaw).versions.length,3)
    rmSync(costsFile)
    assert.deepEqual(writes,[])
    await page.close()
    console.log(name,'readiness and costs passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir,{recursive:true,force:true})
}
