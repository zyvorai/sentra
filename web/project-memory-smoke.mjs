// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Rules and memory on /app/projects in a real browser, against a mock that keeps state: approve, reject, save rules (also
// after they changed underneath), add and delete a note. Checks what is sent, no sideways scroll and no serious or critical
// axe violation at desktop and phone width, light and dark. Run: npx vite build && node project-memory-smoke.mjs [--shots=DIR]
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { launch, newConsolePage, openPage, serveDist } from './page-harness.mjs'
import { PROJECT_CONTEXT } from './mock-data.mjs'

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const shots = process.argv.find((a) => a.startsWith('--shots='))?.split('=')[1]
if (shots) mkdirSync(shots, { recursive: true })
const BASE = '/agent/projects/b0000000-0000-4000-8000-000000000001'
const PROPOSAL = PROJECT_CONTEXT.proposals[0]

/** A stand-in for the gateway's context routes that remembers what it was told. */
function store() {
  const state = structuredClone(PROJECT_CONTEXT)
  const writes = []
  const handle = (path, req) => {
    if (!path.startsWith(BASE + '/')) return undefined
    const rest = path.slice(BASE.length + 1)
    const body = req.postData() ? JSON.parse(req.postData()) : undefined
    if (req.method() === 'GET') return rest === 'context' ? state : undefined
    writes.push([req.method(), rest, body])
    if (rest === 'context') { state.rules = body.rules; state.revision += 1; return { revision: state.revision } }
    if (rest === 'notes') { const note = { id: 'c0000000-0000-4000-8000-000000000009', key: body.key ?? 'generated', ...body, created_at: new Date().toISOString() }; state.notes.push(note); state.revision += 1; return note }
    if (rest.startsWith('notes/')) { state.notes = state.notes.filter((n) => n.id !== rest.slice(6)); state.revision += 1; return {} }
    const [, id, verb] = rest.split('/')
    const proposal = state.proposals.find((p) => p.id === id)
    state.proposals = state.proposals.filter((p) => p.id !== id)
    if (verb === 'approve') { state.notes = [...state.notes.filter((n) => n.key !== proposal.key), proposal]; state.revision += 1 }
    return proposal
  }
  return { state, writes, handle }
}

/** Click the button with exactly this accessible name (its aria-label, or else its text) once it is enabled. */
async function press(page, name) {
  const handle = await page.waitForFunction((n) => [...document.querySelectorAll('button')]
    .find((b) => !b.disabled && (b.getAttribute('aria-label') ?? b.textContent.trim()) === n), {}, name)
  await handle.asElement().click()
}
const sees = (page, text) => page.waitForFunction((t) => document.body.innerText.includes(t), {}, text)

async function check(page, label) {
  const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
  assert.ok(over <= 1, `${label}: ${over}px too wide (sideways scroll)`)
  await page.evaluate(axeSource)
  const { violations } = await page.evaluate(() => axe.run(document, { resultTypes: ['violations'] }))
  const bad = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
  assert.deepEqual(bad.map((v) => `${v.id} ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`), [], label)
}

const browser = await launch()
const server = serveDist(3189)
try {
  for (const theme of ['light', 'dark']) {
    for (const [size, dims] of Object.entries({ desktop: [1440, 900], phone: [390, 844] })) {
      const label = `${theme} ${size}`
      const mock = store()
      const page = await newConsolePage(browser, theme, dims, mock.handle)
      page.setDefaultTimeout(6000)
      await openPage(page, 'projects', 3189, 900)
      await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' })
      await press(page, 'Rules and memory of Support')
      await sees(page, 'Waiting for approval (1)')
      await sees(page, 'From a session that read untrusted content')
      await sees(page, 'Approving replaces: Refunds above 50 EUR')
      await check(page, label)
      if (shots) await (await page.$('.prj-memory')).screenshot({ path: `${shots}/memory-${theme}-${size}.png` })

      // Start editing the rules, then approve: the approval moves the revision, so the edit must be reconfirmed.
      await page.click('form[aria-label="Project rules"] textarea', { count: 1 })
      await page.keyboard.type(' Be brief.')
      await press(page, 'Approve refunds')
      await sees(page, 'Waiting for approval (0)')
      await sees(page, 'The project changed while you were editing')
      assert.ok(await page.$eval('form[aria-label="Project rules"] button[type=submit]', (b) => b.disabled), `${label}: a stale edit can be saved`)
      await press(page, 'Keep my text and replace theirs')
      await press(page, 'Save rules')
      await page.waitForFunction(() => !document.body.innerText.includes('Discard changes'))
      assert.ok(mock.state.rules.includes('Be brief.'), `${label}: rules not saved`)

      await page.type('form[aria-label="Add a note"] input[required]', 'Ship on Tuesdays.')
      await press(page, 'Add note')
      await sees(page, 'Approved notes (2)')
      await press(page, 'Delete note generated')
      await press(page, 'Delete generated for good')
      await sees(page, 'Approved notes (1)')

      assert.deepEqual(mock.writes.map(([m, r]) => `${m} ${r}`), [
        `POST proposals/${PROPOSAL.id}/approve`, 'PUT context', 'POST notes', 'DELETE notes/c0000000-0000-4000-8000-000000000009',
      ], label)
      assert.equal(mock.writes[1][2].revision, 4, `${label}: saved against the wrong revision`)
      assert.deepEqual(mock.writes[2][2], { text: 'Ship on Tuesdays.', kind: 'decision' }, label)
      await check(page, label + ' after')
      await page.close()

      // Reject on a fresh page.
      const again = store()
      const other = await newConsolePage(browser, theme, dims, again.handle)
      other.setDefaultTimeout(6000)
      await openPage(other, 'projects', 3189, 900)
      await press(other, 'Rules and memory of Support')
      await press(other, 'Reject refunds')
      await sees(other, 'Nothing is waiting.')
      assert.deepEqual(again.writes.map(([m, r]) => `${m} ${r}`), [`POST proposals/${PROPOSAL.id}/reject`], label)
      await other.close()
      console.log('ok', label)
    }
  }
} finally {
  await browser.close()
  server.close()
}
