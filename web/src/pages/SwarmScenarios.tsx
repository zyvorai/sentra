// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useMemo, useState } from 'react'
import SwarmImpact from './SwarmImpact'
import SwarmCoverage from './SwarmCoverage'
import { routeCoverage } from '../lib/swarmCoverage'
import { appendTests } from '../lib/swarmCapture'
import type { Draft } from '../lib/swarmBuilder'
import { teamFileLimit } from '../lib/swarmImport'
import type { Step } from '../lib/swarmRehearsal'
import { capture, parseScenarios, serializeScenarios, type Scenario } from '../lib/swarmScenarios'

export type Suite = { tests: Scenario[]; update: (tests: Scenario[]) => void }

export default function SwarmScenarios({ draft, suite, steps, load }: {
  draft: Draft
  suite: Suite
  steps: Step[]
  load: (test: Scenario) => void
}) {
  const { tests, update } = suite
  const [name, rename] = useState('')
  const [busy, lock] = useState(false)
  const [error, warn] = useState('')
  const [pending, preview] = useState<Scenario[]>([])
  const report = useMemo(() => routeCoverage(draft, tests), [draft, tests])
  const rows = tests.map((test, index) => ({ test, failure: report.failures[index] }))
  const failures = rows.filter(r => r.failure).length
  async function read(file: File) {
    lock(true)
    warn('')
    preview([])
    try {
      if (file.size > teamFileLimit) throw new Error()
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer())
      preview(parseScenarios(text))
    } catch {
      warn('Cannot import this suite. Check the schema, unique test names, steps and 128 KiB limit.')
    } finally {
      lock(false)
    }
  }
  function save() {
    try {
      const next = [...tests, capture(draft, steps, name)]
      // Enforce the same total size, count and uniqueness rules as imports.
      update(parseScenarios(serializeScenarios(next)))
      rename('')
      warn('')
    } catch {
      warn('Use a unique lowercase test ID. Finish an exchange involving a peer or plan one blocked delivery with no saved state on that step. Maximum 32 tests and 128 KiB.')
    }
  }
  return <fieldset className="min-w-0 space-y-3" disabled={busy}>
    <legend className="font-semibold">Route tests · {rows.length - failures} of {rows.length} passing</legend>
    <SwarmImpact draft={draft} tests={tests} report={report} load={load}/>
    <SwarmCoverage draft={draft} report={report} load={load}/>
    <p>Save a finished conversation or a single blocked delivery after a valid sequence.
      Each edit reruns the suite against the draft. Test files include agent names and routing choices.</p>
    <div className="flex flex-wrap gap-2">
      <label>Test ID <input className="sn-input" maxLength={64} value={name}
        placeholder="cutover-check" onChange={e => rename(e.target.value)}/></label>
      <button className="zf-btn zf-btn-ghost" disabled={!name || tests.length >= 32} onClick={save}>Save route test</button>
    </div>
    <label className="block">Import test suite <input type="file" className="max-w-full"
      accept=".json,application/json" onChange={e => {
        const file = e.target.files?.[0]
        e.target.value = ''
        if (file) void read(file)
      }}/></label>
    {busy && <p role="status">Checking tests…</p>}
    {error && <p role="alert">{error}</p>}
    {!!pending.length && <div className="space-y-2">
      <p className="break-all">Import {pending.map(t => t.name).join(', ')}?</p>
      {!!tests.length && <button className="zf-btn zf-btn-ghost" onClick={() => {
        try {
          update(appendTests(tests, pending))
          preview([])
          warn('')
        } catch {
          warn('Cannot append. Check for duplicate IDs or a combined suite over 32 tests or 128 KiB.')
        }
      }}>Append tests</button>}
      <button className="zf-btn zf-btn-ghost" onClick={() => { update(pending); preview([]); warn('') }}>Replace tests</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => preview([])}>Discard import</button>
    </div>}
    {rows.map(({ test, failure }, index) => <div key={test.name} className="space-y-1 break-all">
      <p><strong>{index + 1}. {test.name} · {failure ? 'Failed' : 'Passed'}</strong> · {test.steps.length} rounds ·
        {' '}{test.deniedBy.length ? 'Expect denial from ' + test.deniedBy.join(', ') : 'Expect completion'}</p>
      {failure && <p>{failure}</p>}
      <button className="zf-btn zf-btn-ghost" onClick={() => load(test)}
        disabled={test.leader !== draft.leader}>Load into rehearsal</button>
      <button className="zf-btn zf-btn-ghost" onClick={() => update(tests.filter(t => t !== test))}>Remove test</button>
    </div>)}
    {!!tests.length && <>
      <a className="zf-btn zf-btn-ghost" download="route-tests.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(serializeScenarios(tests))}>
        Download route tests
      </a>
      <code className="block break-all">node scripts/check-swarm-routes.mjs team.json route-tests.json</code>
    </>}
  </fieldset>
}
