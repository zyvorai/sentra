// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { launch, newConsolePage, openPage, serveDist, SIZES } from './page-harness.mjs'

const browser = await launch()
const server = serveDist(3187)
try {
  for (const [viewport, size] of Object.entries(SIZES)) {
    const writes = [], runs = new Map()
    const agents = ['sre', 'verify'].map(name => ({
      name, digest_sha256: 'a'.repeat(64), version: 'a'.repeat(12),
      manifest: { egress_mode: 'deny', resources: { vcpus: 2, memory_mib: 2048 } },
    }))
    const page = await newConsolePage(browser, viewport === 'phone' ? 'dark' : 'light', size, (path, req) => {
      if (req.method() !== 'GET') writes.push(path)
      if (path === '/agents') return { items: agents }
      if (path === '/skills' || path === '/sessions') return { items: [] }
      if (path === '/vms') return [{ name: 'private-vm', cpus: 2, memory: 2048, state: 'failed' }]
      if (path === '/vms/private-vm/logs') return { entries: [{ message: 'Out of memory private-log' }] }
      if (path === '/sessions/verified') {
        const { request, expected_digest_sha256 } = JSON.parse(req.postData())
        assert.equal(expected_digest_sha256, 'a'.repeat(64))
        assert.equal(request.input.scenario.signals.memory, 1)
        assert.doesNotMatch(req.postData(), /private-log|private-vm/)
        const run = { ...request, id: request.agent, agent_version: 'a'.repeat(12), status: 'completed', last_event_seq: 2 }
        runs.set(request.agent, run)
        return run
      }
      const [, , id, part] = path.split('/')
      if (path.startsWith('/sessions/') && runs.has(id)) return part === 'report' ?
        { agent: id, session_id: id, status: 'completed', checked: [{ check: 'unit', result: 'passed' }],
          not_checked: [], remaining: [], rollback: [] } : runs.get(id)
    })
    page.setDefaultTimeout(6000)
    await openPage(page, 'operations-lab', 3187, 700)
    const click = label => page.evaluate(text =>
      Array.from(document.querySelectorAll('.ops-lab button')).find(b => b.textContent === text).click(), label)
    await page.waitForSelector('.ops-lab textarea')
    await page.select('.ops-lab section:first-child label:nth-of-type(2) select', 'private-vm')
    await click('Analyze 200 log lines locally')
    await page.waitForFunction(() => document.body.innerText.includes('Memory 1'))
    await page.type('.ops-lab textarea', 'Assess service impact')
    await click('Suggest up to three')
    await click('Review launch')
    assert.deepEqual(writes, [])
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await click('Start verified sessions')
    await page.waitForFunction(() => document.querySelectorAll('.ops-lab article strong').length === 2)
    assert.deepEqual(writes, ['/sessions/verified', '/sessions/verified'])
    assert.equal(new Set([...runs.values()].map(run => run.request_id)).size, 2)
    await click('New branch')
    assert.equal(await page.$eval('.ops-lab textarea', el => el.value), '')
    console.log(viewport, 'passed')
    await page.close()
  }
} finally {
  server.close()
  await browser.close()
}
