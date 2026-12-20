// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useRef, useState } from 'react'
import { guestResult } from '../api/swarmMonitor'
import type { Conversation } from '../lib/swarmMonitor'
import { canCapture, captureRun } from '../lib/swarmCapture'
import { serializeScenarios, type Scenario } from '../lib/swarmScenarios'

export default function SwarmCapture({ swarm }: { swarm: Conversation }) {
  if (!canCapture(swarm)) return null
  return <Capture key={JSON.stringify(swarm.turns.map(t => [t.id, t.updated, t.version, t.hasState]))} swarm={swarm}/>
}

function Capture({ swarm }: { swarm: Conversation }) {
  const controller = useRef<AbortController | null>(null)
  const [busy, lock] = useState(false)
  const [failed, fail] = useState(false)
  const [test, save] = useState<Scenario>()
  const [name, rename] = useState('captured-run')
  useEffect(() => () => controller.current?.abort(), [])
  async function inspect() {
    const request = new AbortController()
    controller.current = request
    lock(true)
    fail(false)
    try {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(45000)])
      const result = await captureRun(swarm, guestResult, signal)
      if (!request.signal.aborted) save(result)
    } catch {
      if (!request.signal.aborted) fail(true)
    } finally {
      if (controller.current === request) lock(false)
    }
  }
  const valid = /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) && !name.includes('..')
  return <section className="space-y-2">
    <p>Check all {swarm.turns.length} guest replies to create a routing test. The file includes agent names,
      delivery counts and state retention decisions. Message text, answers and private state stay out of the file.</p>
    {!test && !busy && <button type="button" className="zf-btn zf-btn-ghost" onClick={inspect}>Capture routing test</button>}
    {busy && <div role="status">Checking replies… <button type="button" className="zf-btn zf-btn-ghost"
      onClick={() => controller.current?.abort()}>Cancel</button></div>}
    {failed && <p role="alert">Could not verify all replies and deliveries. Check event availability and conversation history.</p>}
    {test && <>
      <p role="status">{test.steps.length} rounds · {swarm.count} messages · {test.steps.flatMap(s => s.retain).length} state saves</p>
      <label>Routing test ID <input className="sn-input" maxLength={64} value={name} onChange={e => rename(e.target.value)}/></label>
      {valid ? <a className="zf-btn zf-btn-ghost" download="route-tests.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(serializeScenarios([{ ...test, name }]))}>
        Download routing test</a> : <p>Use a lowercase ID starting with a letter or digit. Avoid consecutive dots.</p>}
      <button type="button" className="zf-btn zf-btn-ghost" onClick={() => save(undefined)}>Clear capture</button>
      <p>Import this file in the team builder to check your current routing policy.</p>
    </>}
  </section>
}
