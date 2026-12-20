// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { network, preset, recheck } from '../web/src/lib/swarmBuilder.ts'
import { cutoverSteps } from '../web/src/lib/swarmRehearsal.ts'
import { capture, serializeScenarios } from '../web/src/lib/swarmScenarios.ts'

test('CI runner accepts browser exports and distinguishes regressions from input errors', t => {
  const folder = mkdtempSync(join(tmpdir(), 'sentra-route-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const team = join(folder, 'team.json')
  const suite = join(folder, 'route-tests.json')
  const script = fileURLToPath(new URL('./check-swarm-routes.mjs', import.meta.url))
  const run = () => spawnSync(process.execPath, [script, team, suite], { encoding: 'utf8', timeout: 15000 })
  const draft = preset(false)
  const agents = draft.members.map((name, i) => ({
    name, version: String(i).repeat(12), digest_sha256: String(i).repeat(64), manifest: {},
  }))
  const restricted = { ...draft, edges: network(draft.members, draft.leader, false) }
  const steps = cutoverSteps()
  const success = capture(draft, steps, 'private-success')
  const denial = capture(restricted, [steps[0], { ...steps[1], messages: steps[1].messages.slice(0, 1) }], 'private-denial')
  writeFileSync(team, recheck(draft, agents, agents))
  writeFileSync(suite, serializeScenarios([success]))
  assert.equal(run().status, 0)
  writeFileSync(suite, serializeScenarios([success, denial]))
  const failed = run()
  assert.equal(failed.status, 1)
  assert.deepEqual(JSON.parse(failed.stdout), { total: 2, passed: 1, failures: [2] })
  writeFileSync(team, recheck(restricted, agents, agents))
  assert.deepEqual(JSON.parse(run().stdout), { total: 2, passed: 1, failures: [1] })
  for (const raw of ['private-malformed', 'x'.repeat(131073), Buffer.from([255])]) {
    writeFileSync(suite, raw)
    const error = run()
    assert.equal(error.status, 2)
    assert.equal(error.stdout, '')
    assert.doesNotMatch(error.stderr, /private|swarm-lead/)
  }
})
