// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(),'conversation-'))
const server = serveDist(3155)
const browser = await launch()
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const writes = []
    const requests = []
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,(path,req) => {
      if (req.method()!=='GET') writes.push(path)
      if (!path.endsWith('/messages')) return
      const params = new URL(req.url()).searchParams
      const after = Number(params.get('after'))
      requests.push(after)
      return {items:Array.from({length:Math.min(101,203-after/2)},(_,i) => {
        const seq = after+2*(i+1)
        return {seq,thread_id:'th-1',id:'private-'+seq,session_id:seq>200?'private-b':'private-a',
          role:seq%4===0?'assistant':'user',text:seq===404?'unique-marker':'private-text',
          created_at:new Date(seq*1000).toISOString()}
      })}
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
    await openPage(page,'threads?thread=th-1',3155,650)
    await page.waitForSelector('.sn-transcript input')
    const click = async label => {
      for (const el of await page.$$('.tx-panel button')) {
        if (await el.evaluate((e,v) => e.innerText.trim()===v,label)) return el.click()
      }
      assert.fail('Missing button '+label)
    }
    await click('Review across pages')
    assert.deepEqual(requests,[0])
    await click('Scan conversation')
    await page.waitForFunction(() => document.body.innerText.includes('Reached end at scan time'))
    assert.deepEqual(requests,[0,0,200,400])
    await page.type('[aria-label="Search scanned messages"]','unique-marker')
    assert.equal((await page.$$('.cr-entry')).length,1)
    await page.click('.cr-entry input')
    await click('Show in transcript')
    await page.waitForFunction(() => document.activeElement.id==='transcript-message-404')
    assert.ok(await page.$eval('#transcript-message-404 input',e => e.checked))
    assert.equal(requests.at(-1),400)
    await click('Review across pages')
    await click('Reply times')
    assert.match(await page.$eval('.cr-panel',el => el.innerText),/101 measured/)
    await click('Linked runs')
    const boxes = await page.$$('.cr-entry input')
    for (const box of boxes) await box.click()
    assert.ok(await page.$('.cr-panel a[href*="compare?a=private-a&b=private-b"]'))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Download aggregate JSON')
    const file = join(dir,'conversation-review.json')
    for (let i=0;i<50 && !existsSync(file);i++) await new Promise(resolve => setTimeout(resolve,50))
    const raw = readFileSync(file,'utf8')
    assert.doesNotMatch(raw,/private|marker|th-1/)
    assert.equal(JSON.parse(raw).messages,203)
    rmSync(file)
    await click('Clear scan')
    assert.equal((await page.$$('.cr-entry')).length,0)
    assert.ok(await page.$('.tx-review'))
    assert.deepEqual(writes,[])
    await page.close()
    console.log(name,'conversation review passed')
  }
} finally {
  rmSync(dir,{recursive:true,force:true})
  await browser.close()
  server.close()
}
