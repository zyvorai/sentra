// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3148)
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const start = Date.now()-120000
    const items = ['completed','completed','failed'].map((status,i) => ({
      id:'fixture-'+i, status, agent:i===2 ? 'beta' : 'alpha', agent_version:'1',
      created_at:new Date(start).toISOString(),updated_at:new Date(start+1000+i*80000).toISOString(),
    }))
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,
      path => path==='/sessions' ? {items} : undefined)
    await openPage(page,'agent-insights',3148,750)
    const panel = '[aria-label="Reliability planner"]'
    const status = () => page.$eval(panel+' [role="status"]',e => e.innerText)
    assert.match(await status(),/next 197 eligible/)
    await page.select('[aria-label="Miss reason"]','late')
    assert.equal((await page.$$(panel+' a')).length,1)
    await page.select('[aria-label="Agent"]','alpha')
    assert.match(await status(),/1 of 2/)
    const target = await page.$(panel+' input')
    await target.evaluate(el => { el.focus(); el.select() })
    await page.keyboard.press('Backspace')
    await page.waitForSelector(panel+' [role="alert"]',{timeout:3000})
    await target.type('50')
    assert.match(await status(),/On target/)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.close()
    console.log(name,'objective checks passed')
  }
} finally {
  await browser.close()
  server.close()
}
