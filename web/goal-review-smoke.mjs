// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3140)
try {
  for (const [name, size] of Object.entries(SIZES)) {
    const writes = []
    const goal = {
      id: 'g1', title: 'Check invoices', description: 'March', agent: 'invoice-check',
      status: 'open', plan: [], autorun: false, max_attempts: 3,
      proposed_plan: { session_id: 'session', proposed_at: new Date().toISOString(), tainted: true,
        steps: [{ title: 'Review records', input: { period: 3 }, requires_approval: true }] },
    }
    const page = await newConsolePage(browser, name === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (path === '/agent/goals') return { items: [goal] }
      if (path === '/agent/goals/g1' && req.method() === 'GET') return goal
      if (path.startsWith('/agent/goals/')) {
        const body = JSON.parse(req.postData())
        writes.push([path, req.method(), body])
        if (path.endsWith('/accept')) {
          goal.plan = goal.proposed_plan.steps
          goal.proposed_plan = null
        } else Object.assign(goal, body)
        return goal
      }
    })
    page.setDefaultTimeout(5000)
    await openPage(page, 'goals', 3140, 650)
    const approve = '.gc-decision button.zf-btn-primary'
    const ack = '.gc-decision input'
    await page.waitForSelector(approve + ':disabled')
    await page.click('.gc-panel summary')
    await page.click(ack)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    goal.proposed_plan.steps[0].title = 'Updated records'
    await page.click(approve)
    await page.waitForFunction(() => document.body.innerText.includes('Updated records'))
    assert.equal(writes.length, 0)
    assert.equal(await page.$eval(ack, e => e.checked), false)
    await page.click(ack)
    await page.click(approve)
    await page.waitForSelector('.gc-decision', { hidden: true })
    assert.deepEqual(writes, [['/agent/goals/g1/plan/accept', 'POST', { confirm_tainted: true }]])
    page.once('dialog', dialog => dialog.accept())
    await page.click('.gc-panel .sn-goal-actions:last-child button:first-child')
    await page.waitForFunction(() => document.body.innerText.includes('Pause automatic runs'))
    assert.deepEqual(writes[1], ['/agent/goals/g1', 'PATCH', { autorun: true }])
    await page.select('[aria-label="Goal phase"]', 'blocked')
    await page.waitForFunction(() => document.body.innerText.includes('No matching goals'))
    await page.close()
    console.log(name, 'review passed')
  }
} finally {
  await browser.close()
  server.close()
}
