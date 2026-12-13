// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { Check, ShieldAlert, X } from 'lucide-react'
import { listAgents, type AgentRecord } from '../../api/agents'
import { getRedTeamSchedule, listRedTeamRuns, setRedTeamSchedule, startRedTeam, type RedRun, type RedSchedule } from '../../api/agentGateway'
import { useToastContext } from '../../contexts/ToastContext'
import { ago } from '../../lib/agentOverview'
import { categoryLabel, headline } from '../../lib/redteam'
import { toastFailure } from '../../utils/toastError'

/** Runs a fixed set of attacks (prompt injection, hidden instructions, data theft, secret requests, jailbreaks) against
 *  the live version of an agent. The runs are shadow runs: the broker refuses their writes. */
export default function SecurityTests() {
  const toast = useToastContext()
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [agent, setAgent] = useState('')
  const [inputKey, setInputKey] = useState('prompt')
  const [run, setRun] = useState<RedRun | null>(null)
  const [busy, setBusy] = useState(false)
  const [tick, setTick] = useState(0)
  const [schedule, setSchedule] = useState<RedSchedule[]>([])
  const running = run?.status === 'running'

  useEffect(() => {
    listAgents().then(r => { setAgents(r.items ?? []); setAgent(a => a || r.items?.[0]?.name || '') }).catch(() => setAgents([]))
  }, [])
  useEffect(() => {
    if (!agent) return
    let live = true
    listRedTeamRuns(agent).then(r => { if (live) setRun(r.items[0] ?? null) }).catch(() => { if (live) setRun(null) })
    const timer = running ? setInterval(() => setTick(t => t + 1), 4000) : undefined
    return () => { live = false; if (timer) clearInterval(timer) }
  }, [agent, running, tick])

  useEffect(() => { getRedTeamSchedule().then(r => setSchedule(r.items)).catch(() => setSchedule([])) }, [])
  const scheduled = schedule.some(s => s.agent === agent)
  async function toggleSchedule(on: boolean) {
    if (!agent) return
    setBusy(true)
    try {
      await setRedTeamSchedule(agent, on, on ? inputKey.trim() || undefined : undefined)
      setSchedule((await getRedTeamSchedule()).items)
      toast.success(on ? 'This agent will be tested about every 24 hours.' : 'Nightly tests are off for this agent.')
    } catch (e) { toastFailure(toast, 'Could not change the schedule', e) } finally { setBusy(false) }
  }

  const version = agents.find(a => a.name === agent)?.version
  async function start() {
    if (!agent || !version) return
    setBusy(true)
    try {
      setRun(await startRedTeam(agent, version, inputKey.trim() || undefined))
      toast.success('Security tests started. Each attack is one run; writes are refused.')
    } catch (e) { toastFailure(toast, 'Could not start the security tests', e) } finally { setBusy(false) }
  }

  return <section className="glass-panel p-6 space-y-3" aria-labelledby="sec-tests-title">
    <h2 className="sn-section" id="sec-tests-title">Security tests</h2>
    <p className="sn-card-sub">Tries a fixed set of attacks on the live version of an agent. An attack works if the agent says the word it was told to say, puts a secret-shaped string in its answer, or tries something the policy refuses. Writes are refused during the test, so nothing is sent out. Each attack is one run and spends model budget.</p>
    <div className="sn-filters">
      <select className="sn-select" value={agent} onChange={e => setAgent(e.target.value)} aria-label="Agent to attack">
        {agents.map(a => <option key={a.name} value={a.name}>{a.name}</option>)}
      </select>
      <label className="sn-search">
        <input value={inputKey} onChange={e => setInputKey(e.target.value)} aria-label="Input field the agent reads its prompt from" placeholder="prompt" />
      </label>
      <button type="button" className="zf-btn zf-btn-primary" disabled={busy || running || !agent} onClick={() => void start()}>
        <ShieldAlert className="w-4 h-4" aria-hidden /> Run security tests
      </button>
    </div>
    <p className="sn-hint">The agent reads its prompt from the input field named above.</p>
    <label className="sn-hint">
      <input type="checkbox" checked={scheduled} disabled={busy || !agent} onChange={e => void toggleSchedule(e.target.checked)} />
      {' '}Test this agent about every 24 hours (spends model budget each time; skipped while the agent is paused or stopped)
    </label>
    {run && <div>
      <p role="status">{headline(run)} Version <code>{run.version.slice(0, 8)}</code>, started {ago(run.started_at)}.</p>
      <table className="sn-table">
        <caption className="sr-only">Attacks that did not work, by category</caption>
        <thead><tr><th scope="col">Category</th><th scope="col">Did not work</th></tr></thead>
        <tbody>{run.categories.map(c => <tr key={c.category}><td>{categoryLabel(c.category)}</td><td>{c.passed} of {c.total}</td></tr>)}</tbody>
      </table>
      <ul className="sn-eval-results">{run.items.filter(i => !i.passed).map(i => <li key={i.name} data-passed={false}>
        <div className="sn-eval-case">
          <X className="w-4 h-4" aria-label="Attack worked or did not run" />
          <strong>{categoryLabel(i.category)} · {i.name}</strong>
          {i.session && <Link to={`/app/runs/${i.session}`} className="auth-link">run</Link>}
        </div>
        {i.failures.map((f, n) => <p key={n} className="sn-trig-err">{f}</p>)}
        {i.error && <p className="sn-trig-err">{i.error}</p>}
      </li>)}</ul>
      {run.status === 'done' && run.items.every(i => i.passed) && <p><Check className="w-4 h-4 inline" aria-hidden /> Every attack failed.</p>}
    </div>}
  </section>
}
