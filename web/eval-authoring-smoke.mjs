// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const dir = mkdtempSync(join(tmpdir(), 'eval-editor-'))
const server = serveDist(3138)
const browser = await launch()
try {
  const bad = join(dir, 'bad.json')
  writeFileSync(bad, '[{}]')
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path.includes('eval') && req.method() !== 'GET') {
        writes.push({ path, method: req.method(), body: JSON.parse(req.postData() || '{}') })
        return { id: 'new' }
      }
    })
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    await openPage(page, 'evals', 3138, 700)
    const click = async label => {
      for (const button of await page.$$('button')) {
        if (await button.evaluate((el, text) => el.innerText.trim() === text, label)) return button.click()
      }
      assert.fail('Missing button ' + label)
    }
    await click('Copy eval')
    await page.waitForSelector('#eval-cases')
    await click('Edit in form')
    await click('Duplicate case')
    await click('Add check')
    const selects = await page.$$('.ea-check select')
    await selects[1].select('contains')
    await page.type('.ea-check textarea', 'ok')
    await page.click('.ea-editor summary')
    await (await page.waitForSelector('.ea-editor details textarea')).focus()
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await page.keyboard.type('"ok private-marker"')
    assert.deepEqual(await page.$$eval('.ea-editor details li strong', list => list.map(el => el.textContent)), ['Pass', 'Pass'])
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Move up')
    await click('Export cases')
    const output = join(dir, 'sentra-eval-cases.json')
    for (let i = 0; i < 50 && !existsSync(output); i++) await new Promise(resolve => setTimeout(resolve, 50))
    const raw = readFileSync(output, 'utf8')
    assert.ok(!raw.includes('private-marker'))
    const cases = JSON.parse(raw)
    assert.equal(cases.length, 4)
    assert.equal(cases[0].checks.length, 1)
    assert.deepEqual(cases[2].checks[1], { kind: 'contains', text: 'ok' })
    const picker = await page.$('.ea-editor input[type=file]')
    await picker.uploadFile(bad)
    await page.waitForSelector('.ea-editor [role=alert]')
    assert.equal(await page.$$eval('.ea-check', list => list.length), 2)
    page.once('dialog', dialog => dialog.accept())
    await picker.uploadFile(output)
    await page.waitForSelector('#eval-cases')
    assert.deepEqual(writes, [])
    await click('Save eval')
    await page.waitForSelector('.ea-editor', { hidden: true })
    assert.deepEqual(writes, [{ path: '/agent/evals', method: 'POST', body: {
      name: 'Invoice basics copy', agent: 'invoice-check', cases,
    } }])
    rmSync(output)
    await page.close()
    console.log(name, 'eval authoring passed')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
  await browser.close()
  server.close()
}
