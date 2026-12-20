// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

// Cloud page (/app/cloud) in a real browser against the mock API: every state the page words, at 1440, 390 and 320 px wide in
// light and dark. Checks: no sideways scroll, no serious or critical axe violation (contrast included), the check strip works
// from the keyboard (one tab stop, arrows move, the readout follows), nothing is ever written, and each honest state shows its
// remediation. Run: npx vite build && node cloud-smoke.mjs [--shots=DIR]
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { launch, newConsolePage, openPage, serveDist } from './page-harness.mjs'
import { CLOUD_AWS, CLOUD_GCP_NO_KVM } from './mock-data.mjs'

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const shots = process.argv.find((a) => a.startsWith('--shots='))?.split('=')[1]
if (shots) mkdirSync(shots, { recursive: true })
const SIZES = { desktop: [1440, 900], phone: [390, 844], narrow: [320, 700] }

const notCloud = {
  ...CLOUD_AWS, cloud: false, provider: 'other', region: '', zone: '', instance_type: '', instance_id: '', spot: false,
  imds_guard: { state: 'not_applicable', detail: 'not a cloud host: there is no metadata endpoint to guard', remediation: '' },
  checks: [{ name: 'provider', status: 'pass', detail: 'not a recognised public cloud' }, { name: 'dev_kvm', status: 'pass', detail: '/dev/kvm present' }, { name: 'time_sync', status: 'pass', detail: 'ntpd is running' }],
  conditions: [{ kind: 'not_cloud', title: 'Not a cloud host', detail: 'No public cloud was recognised from the machine\'s DMI strings, so no metadata request was made.', remediation: '' }],
}
const unreachable = {
  ...CLOUD_AWS, region: '', zone: '', instance_type: 'm8i.xlarge', instance_id: '', spot: false,
  checks: [{ name: 'provider', status: 'pass', detail: 'aws (virtual machine)' }, { name: 'metadata', status: 'warn', detail: 'provider detected from DMI but the metadata service did not answer: imds token: timed out', fix: 'Region, zone and instance id will be empty. If the metadata service is disabled or blocked by a firewall this is expected.' }, { name: 'dev_kvm', status: 'pass', detail: '/dev/kvm present' }],
  conditions: [{ kind: 'metadata_unreachable', title: 'Metadata unreachable', detail: 'provider detected from DMI but the metadata service did not answer: imds token: timed out', remediation: 'Region, zone and instance id will be empty. If the metadata service is disabled or blocked by a firewall this is expected.' }],
  imds_guard: { state: 'unknown', detail: 'sentrad cannot read nftables (it needs CAP_NET_ADMIN), so the guard state is not known', remediation: '' },
}
const STATES = {
  fleet: { local: { hostname: 'sentra-aws-1', view: CLOUD_AWS }, peers: [
    { id: 'p1', name: 'gcp-eu', url: 'https://gcp-eu.example.net', status: 'ok', view: CLOUD_GCP_NO_KVM },
    { id: 'p2', name: 'lab-3', url: 'https://lab-3.example.net', status: 'unreachable', message: 'connection failed' },
  ] },
  'not-a-cloud-host': { local: { hostname: 'lab', view: notCloud }, peers: [] },
  'metadata-unreachable': { local: { hostname: 'ip-10-0-0-4', view: unreachable }, peers: [] },
  'kvm-missing': { local: { hostname: 'gcp-eu', view: CLOUD_GCP_NO_KVM }, peers: [] },
}
const EXPECT = {
  fleet: ['Ready, with warnings', 'Spot or preemptible capacity', 'Metadata guard not active', 'imds-guard.sh install', 'Federated hosts', 'gcp-eu', 'KVM missing', 'Unreachable', 'connection failed'],
  'not-a-cloud-host': ['Not a cloud host', 'no metadata request was made', 'Not applicable'],
  'metadata-unreachable': ['Metadata unreachable', 'blocked by a firewall', 'Not reported (metadata unreachable)', 'Unknown'],
  'kvm-missing': ['KVM missing', 'Blocked', '--enable-nested-virtualization'],
}

const browser = await launch()
const server = serveDist(3188)
let failures = 0
try {
  for (const [state, body] of Object.entries(STATES)) {
    for (const theme of ['light', 'dark']) {
      for (const [size, dims] of Object.entries(SIZES)) {
        const label = `${state} ${theme} ${size}`
        const writes = []
        const page = await newConsolePage(browser, theme, dims, (path, req) => {
          if (req.method() !== 'GET') writes.push(`${req.method()} ${path}`)
          if (path === '/cloud/hosts') return body
        })
        page.setDefaultTimeout(6000)
        await openPage(page, 'cloud', 3188, 900)
        await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' })
        const text = await page.evaluate(() => document.body.innerText)
        for (const needle of EXPECT[state]) assert.ok(text.includes(needle), `${label}: page lacks "${needle}"`)
        const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)
        assert.ok(over <= 1, `${label}: ${over}px too wide (sideways scroll)`)
        await page.evaluate(axeSource)
        const { violations } = await page.evaluate(() => axe.run(document, { resultTypes: ['violations'] }))
        const bad = violations.filter((v) => ['serious', 'critical'].includes(v.impact))
        for (const v of bad) { failures++; console.error(`${label}: ${v.id} ${v.nodes.slice(0, 3).map((n) => n.target.join(' ')).join(' | ')}`) }
        // keyboard readout: one tab stop in the strip, arrows move it, the live readout follows
        const strip = await page.$('.cloud-strip')
        assert.ok(strip, `${label}: no check strip`)
        const cells = await page.$$eval('.cloud-cell', (els) => els.map((e) => e.tabIndex))
        assert.equal(cells.filter((t) => t === 0).length, 1, `${label}: the strip must be one tab stop`)
        await page.focus('.cloud-cell[tabindex="0"]')
        const before = await page.$eval('.cloud-readout', (e) => e.textContent)
        await page.keyboard.press('ArrowRight')
        const after = await page.$eval('.cloud-readout', (e) => e.textContent)
        const n = cells.length
        if (n > 1) assert.notEqual(after, before, `${label}: ArrowRight did not change the readout`)
        await page.keyboard.press('End')
        const last = await page.$eval('.cloud-readout', (e) => e.textContent)
        const lastName = await page.$eval('.cloud-cell:last-child', (e) => e.getAttribute('aria-label'))
        assert.ok(last.startsWith(lastName.split(':')[0]), `${label}: End should read the last check, got "${last.slice(0, 40)}"`)
        await page.keyboard.press('Home')
        const first = await page.$eval('.cloud-readout', (e) => e.textContent)
        const firstName = await page.$eval('.cloud-cell:first-child', (e) => e.getAttribute('aria-label'))
        assert.ok(first.startsWith(firstName.split(':')[0]), `${label}: Home should read the first check`)
        assert.deepEqual(writes, [], `${label}: the page wrote something`)
        if (shots) await page.screenshot({ path: `${shots}/${state}-${theme}-${size}.png`, fullPage: true })
        console.log(label, 'ok')
        await page.close()
      }
    }
  }
} finally {
  server.close()
  await browser.close()
}
if (failures) { console.error(`${failures} serious or critical accessibility violation(s)`); process.exit(1) }
