// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3136)
const dir = mkdtempSync(join(tmpdir(), 'discovery-test-'))
try {
  const files = ['allocation scheduling private-marker', 'scheduling queues', 'queues limits', 'limits storage'].map((text, i) => {
    const file = join(dir, i + '.md')
    writeFileSync(file, text)
    return file
  })
  for (const [name, size] of Object.entries(SIZES)) {
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size)
    page.setDefaultTimeout(5000)
    const session = await page.createCDPSession()
    await session.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    const leaks = []
    page.on('request', req => {
      if ((req.url() + req.postData()).includes('private-marker')) leaks.push(req.method())
    })
    await openPage(page, 'knowledge', 3136, 600)
    await (await page.waitForSelector('.kb input[multiple]')).uploadFile(...files)
    const click = async (selector, label) => {
      const buttons = await page.$$(selector + ' button')
      for (const button of buttons) {
        if ((await button.evaluate(el => el.textContent.trim())) === label) return button.click()
      }
      assert.fail('Missing ' + label)
    }
    await page.waitForSelector('.kb-hit')
    await page.type('.kb input[type=search]', 'allocation')
    await click('.kb-hit', 'Add to brief')
    await click('.kb-hit', 'Find connections')
    await page.waitForSelector('.kb-trail')
    const trails = () => page.$$eval('.kb-trail', els => els.map(el => el.innerText))
    assert.equal((await trails()).length, 2)
    assert.match((await trails())[1], /queues/)
    await page.select('[aria-label="Connection depth"]', '1')
    assert.equal((await trails()).length, 1)
    await click('.kb-hit', 'Add to brief')
    await page.click('.kb-brief > summary')
    await page.type('.kb-brief > label textarea', 'What changed?')
    await page.focus('[aria-label="Excerpt 1"]')
    await page.keyboard.down('Control')
    await page.keyboard.press('a')
    await page.keyboard.up('Control')
    await page.keyboard.type('Public excerpt')
    await click('.kb-brief', 'Move down')
    await page.click('.kb-brief details summary')
    const preview = await page.$eval('.kb-brief pre', el => el.textContent)
    assert.match(preview, /\[1\] 1.md/)
    assert.match(preview, /\[2\] 0.md · passage 1 · edited/)
    assert.ok(!preview.includes('private-marker'))
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('.kb-brief', 'Download .txt')
    const output = join(dir, 'sentra-brief.txt')
    for (let i = 0; i < 50 && !existsSync(output); i++) await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(readFileSync(output, 'utf8'), preview)
    rmSync(output)
    await page.click('.kb-files input')
    page.once('dialog', dialog => dialog.accept())
    await click('.kb fieldset', 'Remove selected')
    await page.waitForFunction(() => !document.querySelector('.kb-brief pre')?.textContent.includes('Public excerpt'))
    assert.match(await page.$eval('.kb-brief pre', el => el.textContent), /\[1\] 1.md/)
    assert.deepEqual(leaks, [])
    await page.close()
    console.log(name, 'discovery passed')
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
  await browser.close()
  server.close()
}
