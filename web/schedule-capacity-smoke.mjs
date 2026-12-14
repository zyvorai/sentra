// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3158)
const dir = mkdtempSync(join(tmpdir(),'schedule-'))
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const writes = []
    const agent = 'private-agent'
    const items = ['private-a','private-b'].map(id => ({
      id, agent, cron:'0 * * * *', enabled:true, runs:0, input:{note:'private-input'},
    }))
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,(path,req) => {
      if (req.method()!=='GET') writes.push(path)
      if (path==='/agent/schedules') return {items}
      if (path==='/agents') return {items:[{name:agent,manifest:{max_concurrent_sessions:1}}]}
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
    await openPage(page,'triggers',3158,750)
    await page.click('a[href="/app/schedule-capacity"]')
    await page.waitForSelector('.sc-grid[role=status]')
    const summary = () => page.$eval('.sc-grid[role=status]',e => e.innerText)
    assert.match(await summary(),/2 → 2/)
    const selects = await page.$$('.sc-grid select')
    await selects[0].select('6')
    await selects[1].select('private-b')
    await page.click('.sc-page section:nth-of-type(2) button')
    await page.waitForSelector('.sc-page section:nth-of-type(2) article button')
    await page.click('.sc-page section:nth-of-type(2) article button')
    assert.match(await summary(),/2 → 1/)
    await selects[2].select('15')
    assert.match(await summary(),/2 → 1/)
    const inputs = await page.$$('.sc-grid input')
    await inputs[2].type('0.10')
    assert.match(await summary(),/\$1.2 → \$1.2/)
    await inputs[0].evaluate(el => {el.focus();el.select()})
    await page.keyboard.press('Backspace')
    await page.waitForSelector('.sc-page [role=alert]')
    assert.equal(await page.$('.sc-grid[role=status]'),null)
    await inputs[0].type('15')
    await page.waitForSelector('.sc-grid[role=status]')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    for (const button of await page.$$('.sc-page button')) {
      if (await button.evaluate(el => el.innerText==='Download capacity JSON')) await button.click()
    }
    const file = join(dir,'schedule-capacity.json')
    for (let i=0;i<50 && !existsSync(file);i++) await new Promise(resolve => setTimeout(resolve,50))
    const raw = readFileSync(file,'utf8')
    assert.doesNotMatch(raw,/private|cron|\* \*/)
    const data = JSON.parse(raw)
    assert.equal(data.trial.overMinutes,0)
    assert.equal(data.trial.starts,12)
    assert.ok(data.baseline.overMinutes>0)
    assert.deepEqual(writes,[])
    rmSync(file)
    await page.close()
    console.log(name,'schedule capacity passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir,{recursive:true,force:true})
}
