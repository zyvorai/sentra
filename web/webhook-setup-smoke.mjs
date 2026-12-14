// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3182)
const dir = mkdtempSync(join(tmpdir(), 'webhook-'))
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const items = []
    const demo = {
      id: 'pdf',
      title: 'Read PDF',
      description: 'Read files',
      max_bytes: 100,
      accepts: ['pdf'],
    }
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const secret = 'ac'.repeat(32)
    let viewer = false
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (viewer && path === '/auth/me') return { id: 'viewer', role: 'viewer', username: 'observer' }
        if (path === '/demos') return { demos: [demo] }
        if (req.method() !== 'GET') {
          const body = JSON.parse(req.postData())
          writes.push([path, body])
          const row = { ...body, id, hook: '/v1/triggers/' + id + '/hook', enabled: true, runs: 0 }
          items.push(row)
          return { ...row, secret }
        }
        if (path === '/triggers') return { items, watch_root_configured: true }
      },
    )
    page.setDefaultTimeout(5000)
    const cdp = await page.createCDPSession()
    await cdp.send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dir })
    const includes = (label) =>
      page.waitForFunction((label) => document.body.innerText.includes(label), {}, label)
    const click = (label) =>
      page.evaluate((label) => {
        const b = Array.from(document.querySelectorAll('.insights button')).find(
          (b) => b.textContent === label && !b.disabled,
        )
        if (!b) throw new Error('Missing button ' + label)
        b.click()
      }, label)
    await openPage(page, 'triggers/webhooks', 3182, 700)
    await click('Review webhook')
    demo.max_bytes = 200
    await click('Activate webhook')
    await includes('settings changed')
    assert.deepEqual(writes, [])
    await click('Review webhook')
    await click('Activate webhook')
    await includes('Webhook activated')
    const hidden = async () =>
      assert.ok(
        await page.evaluate(
          (s) =>
            !document.body.textContent.includes(s) &&
            !JSON.stringify(localStorage).includes(s) &&
            !JSON.stringify(sessionStorage).includes(s),
          secret,
        ),
      )
    await hidden()
    await click('Reveal for 30 seconds')
    await includes(secret)
    await click('Hide secret')
    await hidden()
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Download configuration')
    await click('Download Python sender')
    for (const filename of ['webhook-' + id + '.json', 'sentra_webhook.py']) {
      const path = join(dir, filename)
      for (let i = 0; i < 50 && !existsSync(path); i++)
        await new Promise((resolve) => setTimeout(resolve, 100))
      const raw = readFileSync(path, 'utf8')
      assert.ok(!raw.includes(secret))
      if (filename.endsWith('.json'))
        assert.deepEqual(JSON.parse(raw), {
          format: 'sentra-webhook/1',
          hook: items[0].hook,
          accepts: ['pdf'],
          max_bytes: 200,
        })
      else assert.equal(raw, readFileSync('scripts/sentra_webhook.py', 'utf8'))
      rmSync(path)
    }
    await page.click('.insights input[type=checkbox]')
    await click('Discard secret and return')
    await includes('1 active webhooks')
    await includes('No successful runs')
    await hidden()
    viewer = true
    await openPage(page, 'triggers/webhooks', 3182, 700)
    await includes('Administrator access required.')
    assert.deepEqual(writes, [['/triggers', { kind: 'webhook', use_case: 'pdf' }]])
    await page.close()
    console.log(name, 'webhook setup passed')
  }
} finally {
  await browser.close()
  server.close()
  rmSync(dir, { recursive: true, force: true })
}
