// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'
const server = serveDist(3181)
const browser = await launch()
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const items = []
    let viewer = false
    const demo = {
      id: 'pdf',
      title: 'Read PDF',
      description: 'Process PDFs',
      accepts: ['pdf'],
      max_bytes: 100,
    }
    const page = await newConsolePage(
      browser,
      name === 'phone' ? 'dark' : 'light',
      size,
      (path, req) => {
        if (viewer && path === '/auth/me') return { id: 'view', username: 'viewer', role: 'viewer' }
        if (path === '/demos') return { demos: [demo] }
        if (req.method() !== 'GET') {
          const body = JSON.parse(req.postData())
          writes.push([path, body])
          const created = {
            ...body,
            id: 'watch',
            runs: 0,
            enabled: true,
            next_scan_at: new Date().toISOString(),
          }
          items.push(created)
          return created
        }
        if (path === '/triggers') return { items, watch_root_configured: true }
      },
    )
    page.setDefaultTimeout(5000)
    const includes = (text) =>
      page.waitForFunction((text) => document.body.innerText.includes(text), {}, text)
    const click = (label) =>
      page.evaluate((label) => {
        const b = Array.from(document.querySelectorAll('button')).find(
          (b) => b.textContent === label && !b.disabled,
        )
        if (!b) throw new Error('Missing enabled button ' + label)
        b.click()
      }, label)
    await openPage(page, 'triggers/folder', 3181, 700)
    await page.type('input[placeholder=invoices]', 'inbox')
    await page.select('.insight-fields label:nth-child(3) select', 'cron')
    await includes('UTC cron · 0 9 * * 1-5')
    await page.evaluate(() => {
      const input = document.querySelector('input[type=file]')
      const transfer = new DataTransfer()
      for (const name of ['local-only.pdf', 'ignored.txt'])
        transfer.items.add(new File(['private-body'], name, { lastModified: Date.now() - 5000 }))
      input.files = transfer.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await includes('1 eligible · 0 skipped · 1 ignored')
    await page.click('.insights summary')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await click('Review folder watch')
    await includes('Activate folder watch')
    assert.deepEqual(writes, [])
    items.push({
      id: 'existing',
      kind: 'folder',
      enabled: true,
      use_case: 'pdf',
      dir: 'inbox',
      interval_seconds: 15,
    })
    await click('Activate folder watch')
    await includes('already watches the same folder')
    assert.deepEqual(writes, [])
    items.pop()
    await click('Refresh settings')
    await includes('Review folder watch')
    await click('Review folder watch')
    await includes('Activate folder watch')
    await click('Activate folder watch')
    await includes('Folder watch activated')
    assert.deepEqual(writes, [
      ['/triggers', { use_case: 'pdf', dir: 'inbox', kind: 'folder', cron: '0 9 * * 1-5' }],
    ])
    await openPage(page, 'triggers', 3181, 700)
    await includes('Next scan')
    await includes('checked using 0 9 * * 1-5 UTC')
    viewer = true
    await openPage(page, 'triggers/folder', 3181, 700)
    await includes('Administrator access required.')
    assert.equal(writes.length, 1)
    await page.close()
    console.log(name, 'folder planner passed')
  }
} finally {
  await browser.close()
  server.close()
}
