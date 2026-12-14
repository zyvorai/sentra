// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(),'goals-'))
const server = serveDist(3156)
const browser = await launch()
async function file(name) {
  const path = join(dir,name)
  for (let n=0;n<60 && !existsSync(path);n++) await new Promise(r => setTimeout(r,50))
  return readFileSync(path,'utf8')
}
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const writes = []
    const items = [{id:'private-id',title:'private-title',agent:'invoice-check',status:'open',
      plan:[{title:'private-step',status:'pending',attempts:1,next_attempt_at:new Date(0).toISOString()}],autorun:true}]
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,(path,req) => {
      if (path!=='/agent/goals') return
      if (req.method()==='GET') return {items}
      const body = JSON.parse(req.postData())
      writes.push(body)
      const created = {...body,id:'created',status:'open'}
      items.push(created)
      return created
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
    await openPage(page,'goals',3156,700)
    async function click(label) {
      for (const el of await page.$$('button')) {
        if (await el.evaluate((b,l) => b.innerText.trim()===l && !!b.offsetWidth,label)) return el.click()
      }
      assert.fail('Missing '+label)
    }
    await page.select('[aria-label="Queue state"]','due')
    await click('Export queue counts')
    const report = await file('goal-queue.json')
    assert.doesNotMatch(report,/private|invoice-check/)
    assert.equal(JSON.parse(report).goals[0].queue,'due')
    await click('Build a plan')
    await click('Use starter')
    await page.type('.gb-panel [list="goal-agents"]','invoice-check')
    await click('Duplicate')
    assert.equal((await page.$$('.gb-step')).length,4)
    await click('Restore before last layout change')
    assert.equal((await page.$$('.gb-step')).length,3)
    await page.type('.gb-step textarea[spellcheck=false]','{"private":123}')
    await page.click('.gb-panel summary')
    await click('Download goal template')
    assert.doesNotMatch(await file('goal-template.json'),/private|autorun/)
    await (await page.$('.gb-panel input[type=file]')).uploadFile(join(dir,'goal-template.json'))
    await page.waitForFunction(() => document.body.innerText.includes('Template loaded locally'))
    assert.equal(await page.$eval('.gb-step textarea[spellcheck=false]',e => e.value),'')
    await page.type('.gb-step textarea[spellcheck=false]','{"quarter":2}')
    await click('Review goal')
    await page.waitForSelector('.gb-body > pre')
    assert.equal(writes.length,0)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Save inactive goal')
    await page.waitForFunction(() => document.body.innerText.includes('Goal saved'))
    assert.equal(writes.length,1)
    assert.equal(writes[0].autorun,false)
    assert.equal(writes[0].plan.length,3)
    assert.deepEqual(writes[0].plan[0].input,{quarter:2})
    assert.equal(writes[0].plan[2].requires_approval,true)
    for (const f of ['goal-template.json','goal-queue.json']) rmSync(join(dir,f))
    await page.close()
    console.log(name,'goal builder passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir,{recursive:true,force:true})
}
