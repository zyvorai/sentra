// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(),'artifact-review-'))
const server = serveDist(3157)
const browser = await launch()
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const writes = []
    const items = ['first','second'].map((id,i) => ({
      id,title:'private-title',kind:'text',agent:'private-agent',session_id:'run-'+id,
      created_at:new Date(i*1000).toISOString(),body:'<img src=x> private-'+id,
    }))
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,(path,req) => {
      if (!path.startsWith('/artifacts')) return
      if (req.method()!=='GET') writes.push(path)
      if (path==='/artifacts') return {items}
      const [, ,left,,right] = path.split('/')
      return {
        a:items.find(i => i.id===left), b:items.find(i => i.id===right),
        summary:{added:1,removed:1,unchanged:1},
        lines:[{op:'same',line:'context'},{op:'del',line:'private-'+left},{op:'add',line:'private-'+right}],
      }
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
    await openPage(page,'artifact-review?run=run-first',3157,650)
    const count = () => page.$$eval('.ar-page article',els => els.length)
    const click = async text => {
      for (const el of await page.$$('.ar-page button')) {
        if (await el.evaluate((e,t) => e.innerText.trim()===t,text)) return el.click()
      }
      assert.fail('Missing '+text)
    }
    await page.waitForSelector('.ar-page article')
    assert.equal(await count(),1)
    await click('Remove source run filter')
    await page.waitForFunction(() => document.querySelectorAll('.ar-page article').length===2)
    await page.click('.ar-page summary')
    assert.equal(await page.$('.ar-page article img'),null)
    await click('Compare previous match')
    const added = '.ar-line[data-op=add] code'
    await page.waitForSelector(added)
    assert.equal(await page.$eval(added,e => e.textContent),'private-second')
    await page.select('[aria-label="Line filter"]','add')
    assert.equal(await page.$('.ar-line[data-op=del]'),null)
    await page.select('[aria-label="Context lines"]','3')
    assert.equal((await page.$$('.ar-line[data-op=context]')).length,2)
    await click('Swap sides')
    await page.waitForFunction(s => document.querySelector(s)?.textContent==='private-first',{},added)
    assert.ok(await page.$('a[href*="compare?a=run-second&b=run-first"]'))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth<=innerWidth))
    await click('Export inventory and comparison counts')
    const path = join(dir,'artifact-review.json')
    for (let i=0;i<50 && !existsSync(path);i++) await new Promise(resolve => setTimeout(resolve,50))
    const raw = readFileSync(path,'utf8')
    assert.doesNotMatch(raw,/private|first|second|img/)
    assert.equal(JSON.parse(raw).comparison.blocks,1)
    rmSync(path)
    await page.type('[aria-label="Search artifacts"]','private-first')
    assert.equal(await count(),0)
    assert.equal(await page.$('.ar-comparison'),null)
    await page.click('.ar-controls input[type=checkbox]')
    assert.equal(await count(),1)
    assert.deepEqual(writes,[])
    await page.close()
    console.log(name,'artifact review passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir,{recursive:true,force:true})
}
