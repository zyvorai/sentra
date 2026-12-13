// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3147)
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const page = await newConsolePage(browser,name === 'phone' ? 'dark' : 'light',size,(path,req) => {
      if (path.startsWith('/sessions/')) return {
        id:path.split('/').pop(), agent:'review', agent_version:'123', status:'completed',
        created_at:new Date(0).toISOString(), updated_at:new Date(1000).toISOString(),
      }
      if (path === '/audit/agent-actions') {
        const candidate = new URL(req.url()).searchParams.get('session_id') === 'second'
        return {items:[{
          seq:1, action:'model.call', subject:'review', phase:candidate ? 'failed' : 'performed',
          at:new Date(0).toISOString(), detail:{latency_ms:candidate ? 50 : 25,prompt_tokens:candidate ? 12 : 2},
        }]}
      }
    })
    page.setDefaultTimeout(5000)
    await openPage(page,'runs/compare?a=first&b=second',3147,700)
    const list = '[aria-label="Step differences"]'
    await page.select('[aria-label="Step filter"]','adverse')
    assert.match(await page.$eval(list,e => e.innerText),/ok → B failed/)
    assert.match(await page.$eval(list,e => e.innerText),/\+25 .*\+10/)
    await page.click('a[href*="compare?a=second"]')
    await page.waitForFunction(s => document.querySelector(s)?.innerText.includes('failed → B ok'),{},list)
    assert.match(await page.$eval(list,e => e.innerText),/-25 .*-10/)
    await new Promise(resolve => setTimeout(resolve,900))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.close()
    console.log(name,'comparison passed')
  }
} finally {
  await browser.close()
  server.close()
}
