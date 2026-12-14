// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3154)
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const writes = []
    const items = [{id:'one',text:'same text',kind:'note',origin:'user',expires_at:new Date(Date.now()+86400000).toISOString()}]
    const proposals = [{id:'two',text:'SAME TEXT',tainted:true,source:{session_id:'example-session'}}]
    const page = await newConsolePage(browser,name==='phone'?'dark':'light',size,(path,req) => {
      if (!path.startsWith('/agent/memory')) return
      if (req.method()==='GET') return {enabled:true,items,proposals}
      const body = JSON.parse(req.postData() || '{}')
      writes.push([req.method(),path,body])
      if (req.method()==='POST') {
        const created = {...body,id:'three',origin:'user'}
        items.push(created)
        return created
      }
      const item = items.find(e => path.endsWith('/'+e.id))
      Object.assign(item,body)
      if (body.expires_in_days===null) delete item.expires_at
      return item
    })
    page.setDefaultTimeout(5000)
    let confirm = false
    page.on('dialog',d => confirm ? d.accept() : d.dismiss())
    await openPage(page,'memory',3154,700)
    const click = async label => {
      for (const b of await page.$$('.mr-page button')) {
        if (await b.evaluate((el,text) => el.innerText.trim()===text,label)) return b.click()
      }
      assert.fail('Missing button '+label)
    }
    const ready = () => page.waitForSelector('.mr-page header button:enabled')
    assert.ok(await page.$('.mr-page a[href="/app/runs/example-session"]'))
    assert.match(await page.$eval('.mr-page',e => e.innerText),/Matching text/)
    await click('Keep')
    await click('Forget')
    assert.equal(writes.length,0)
    await click('Edit')
    await page.select('form.mr-editor select','none')
    await click('Save memory')
    await ready()
    assert.deepEqual(writes[0],['PATCH','/agent/memory/one',{expires_in_days:null}])
    await click('Add memory')
    await page.type('.mr-editor textarea','Second note')
    const selects = await page.$$('form.mr-editor select')
    await selects[0].select('fact')
    await selects[1].select('set')
    assert.equal(writes.length,1)
    await click('Save memory')
    await ready()
    assert.deepEqual(writes[1],['POST','/agent/memory',{text:'Second note',kind:'fact',pinned:false,expires_in_days:30}])
    await page.click('.mr-actions input')
    await page.type('.mr-page input[type=search]','second')
    assert.ok(await page.$eval('.mr-actions button',el => el.disabled))
    await click('Clear filters')
    await page.click('.mr-actions input')
    await click('Pin selected')
    assert.equal(writes.length,2)
    confirm = true
    await click('Pin selected')
    await ready()
    assert.deepEqual(writes.slice(2).map(w => w[2]),[{pinned:true},{pinned:true}])
    await page.click('.mr-preview summary')
    assert.equal((await page.$$('.mr-preview li')).length,2)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.close()
    console.log(name,'memory review passed')
  }
} finally {
  await browser.close()
  server.close()
}
