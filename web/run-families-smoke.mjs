// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const items = ['root','child','sibling','alone'].map((agent,i) => ({
  id: 'private-' + agent, agent, input: 'private-input', agent_version: 'v1', sandbox_id: 'private-box',
  parent_session_id: i === 1 || i === 2 ? 'private-root' : null,
  status: ['completed','running','failed','completed'][i],
  created_at: new Date(1000+i*100).toISOString(), updated_at: new Date(2000).toISOString(),
  last_event_seq: 0,
}))
const browser = await launch()
const server = serveDist(3146)
const dir = mkdtempSync(join(tmpdir(),'family-'))
try {
  for (const [name,size] of Object.entries(SIZES)) {
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size,
      path => path === '/sessions' ? { items } : undefined)
    page.setDefaultTimeout(5000)
    await openPage(page,'runs',3146,700)
    await page.click('[aria-label="View"] button:last-child')
    await page.waitForSelector('.rf-card')
    assert.equal((await page.$$('.rf-card')).length,2)
    await page.select('.rf-panel select','lingering')
    assert.equal((await page.$$('.rf-card')).length,1)
    await page.click('.rf-card button')
    await page.waitForSelector('.rf-timeline')
    await page.type('[aria-label="Search runs"]','child')
    assert.equal((await page.$$('.rf-timeline li')).length,3)
    assert.equal((await page.$$('.rf-timeline .rf-alert')).length,1)
    assert.ok(await page.$('a[href="/app/runs/private-child"]'))
    const picks = await page.$$('.rf-branch input')
    await picks[0].click()
    await picks[1].click()
    await page.waitForSelector('.sn-pickbar')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior',{behavior:'allow',downloadPath:dir})
    await page.click('.rf-timeline button')
    const file = join(dir,'run-family.json')
    for (let i=0; i<50 && !existsSync(file); i++) await new Promise(resolve => setTimeout(resolve,50))
    const raw = readFileSync(file,'utf8')
    assert.doesNotMatch(raw,/private/)
    assert.deepEqual(JSON.parse(raw).sessions.map(s => s.parent),[null,1,1])
    rmSync(file)
    await page.close()
    console.log(name,'family workflow passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir,{recursive:true,force:true})
}
