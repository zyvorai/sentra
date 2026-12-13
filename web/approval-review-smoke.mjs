// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const server = serveDist(3143)
const browser = await launch()
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const now = Date.now()
    const request = {
      id: 'pending-one', session_id: 'session', kind: 'egress', subject: 'mail.example',
      prompt: 'Send report?', status: 'pending', created_at: new Date(now - 7200000).toISOString(),
      preview: { kind: 'mail', fields: [{ label: 'Subject', value: 'March invoice' }] },
    }
    const history = Array.from({ length: 67 }, (_, i) => ({
      ...request, id: 'past-' + i, status: 'approved', preview: null, comment: 'note-' + i,
      decided_at: new Date(now - i * 1000).toISOString(), apply_error: i === 66 ? 'disk unavailable' : null,
    }))
    const writes = []
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path === '/approvals') return { items: [request, ...history] }
      if (path.startsWith('/approvals/')) {
        const body = JSON.parse(req.postData())
        writes.push({ path, body })
        Object.assign(request, { status: body.decision, comment: body.comment, decided_at: new Date().toISOString() })
        return request
      }
    })
    page.setDefaultTimeout(5000)
    await openPage(page, 'approvals', 3143, 700)
    const review = '.aq .sn-appr-head button'
    const approve = '.aq-review .zf-btn-primary'
    await page.click(review)
    await page.waitForSelector(approve + ':enabled')
    assert.match(await page.$eval('.aq-review', el => el.innerText), /March invoice/)
    await page.click(approve)
    assert.equal(writes.length, 0)
    request.preview.fields[0].value = 'April invoice'
    await page.click(approve)
    await page.waitForFunction(() => document.body.innerText.includes('Request changed'))
    assert.equal(writes.length, 0)
    await page.click(review)
    await page.click(review)
    await page.waitForSelector(approve + ':enabled')
    assert.match(await page.$eval('.aq-review', el => el.innerText), /April invoice/)
    await page.type('.aq-review textarea', 'Reviewed April')
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.click(approve)
    await page.click(approve)
    await page.waitForSelector('.aq-review', { hidden: true })
    assert.deepEqual(writes, [{ path: '/approvals/pending-one', body: { decision: 'approved', comment: 'Reviewed April' } }])
    await page.click('.aq .sn-seg-btn:last-child')
    assert.equal((await page.$$('.aq .sn-appr')).length, 25)
    await page.type('.aq-fields input', 'note-66')
    assert.equal((await page.$$('.aq .sn-appr')).length, 1)
    assert.match(await page.$eval('.aq-failure', el => el.innerText), /disk unavailable/)
    await page.close()
    console.log(name, 'approval review passed')
  }
} finally {
  await browser.close()
  server.close()
}
