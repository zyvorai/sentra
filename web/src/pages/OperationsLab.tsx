// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import AgentRoundtable from './AgentRoundtable'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { admit, type Seat, type Ticket } from '../api/operationsLab'
import { getMemory } from '../api/agentGateway'
import { listAgents, listSkills, listSessions, getSession, getSessionReport, getSessionBrowserScreenshot,
  type AgentRecord, type SessionView, type SkillRecord, type RunReport } from '../api/agents'
import { listVMs, getVMLogs, type VM } from '../api/vm'
import { previewContext } from '../lib/memoryReview'
import { splitMemory } from '../lib/triggers'
import { agentShape, compareEvidence, finished, missions, proposal, rehearse, roles, shortlist,
  signals, waves, type Shape } from '../lib/operationsLab'
import CutoverRehearsal from './CutoverRehearsal'
import { advisory, lifetime, type Assessment } from '../lib/cutover'
import ArenaTrials from './ArenaTrials'
import { prepareTrial, type Trial } from '../lib/arenaTrials'
import './operationsLab.css'

function LiveRun({ initial, branch }: { initial: SessionView; branch: (run: SessionView) => void }) {
  const [run, update] = useState(initial)
  const [report, show] = useState<RunReport>()
  const [error, fail] = useState('')
  const [image, frame] = useState('')
  const [screenError, warn] = useState(false)
  useEffect(() => {
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    async function poll() {
      try {
        const next = await getSession(initial.id)
        if (stopped) return
        if (next.id !== initial.id || next.agent !== initial.agent || next.request_id !== initial.request_id) throw new Error()
        update(next)
        fail('')
        if (finished(next.status)) {
          const result = await getSessionReport(next.id)
          compareEvidence(next, result)
          if (!stopped) show(result)
          return
        }
      } catch {
        if (!stopped) fail('Cannot verify run or report. Retrying in 15 seconds.')
        if (!stopped) timer = setTimeout(poll, 15000)
        return
      }
      if (!stopped) timer = setTimeout(poll, 4000)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [initial])
  async function capture() {
    warn(false)
    frame('')
    try {
      const shot = await getSessionBrowserScreenshot(run.id)
      if (shot.session_id !== run.id || !['image/png', 'image/jpeg', 'image/webp'].includes(shot.mime)) throw new Error()
      frame('data:' + shot.mime + ';base64,' + shot.image_base64)
    } catch { warn(true) }
  }
  const score = report && compareEvidence(run, report)
  return <article>
    <h3>{run.agent}</h3>
    <p>{run.status} · {run.last_event_seq} events {run.waiting && '· Waiting for review'}</p>
    {error && <p role="alert">{error}</p>}
    {score && <><strong>{score.reviewable ? 'Ready for human review' : 'Needs investigation'}</strong>
      <p>{score.passed} passed · {score.failed} failed · {score.gaps} open items</p>
      <details><summary>Host evidence</summary>
        {report?.checked.map((item, i) => <p key={i}>{item.result} · {item.check}</p>)}
        {report?.not_checked.map((item, i) => <p key={i}>Unchecked · {item}</p>)}
        {report?.remaining.map((item, i) => <p key={i}>Remaining · {item.what}</p>)}
        {report?.rollback.map((item, i) => <p key={i}>Rollback · {item.item} · {item.state}</p>)}
      </details></>}
    <div className="lab-actions"><Link to={'/app/merion/' + encodeURIComponent(run.id)}>Live studio</Link>
      <Link to={'/app/runs/' + encodeURIComponent(run.id)}>Review run</Link>
      {finished(run.status) ? <button onClick={() => branch(run)}>New branch</button> :
        <button onClick={capture}>Browser snapshot</button>}</div>
    {screenError && <p>Browser capture unavailable for this session.</p>}
    {image && <button onClick={() => frame('')}><img alt="Agent browser, click to dismiss" src={image}/></button>}
  </article>
}

function Capacity({ agents, vms }: { agents: AgentRecord[]; vms: VM[] }) {
  const [limit, set] = useState({ cpus: 16, memory: 32768, gpus: 1 })
  const [mode, choose] = useState<'migration' | 'compute'>('migration')
  const items = mode === 'migration' ? vms.map(vm => ({ name: vm.name, cpus: vm.cpus, memory: vm.memory, gpus: 0 })) :
    agents.map(agentShape)
  let result
  try { result = waves(items, limit) } catch { result = null }
  return <section><h2>Capacity planner</h2>
    <div className="lab-actions"><button aria-pressed={mode === 'migration'} onClick={() => choose('migration')}>Migration waves</button>
      <button aria-pressed={mode === 'compute'} onClick={() => choose('compute')}>Private AI placement</button></div>
    <p>{mode === 'migration' ? 'Group visible VMs by CPU and memory. Check storage, GPU and network compatibility separately.' :
      'Fit one session per selected deployment. Missing resource requests block placement.'} Capacity is entered manually.</p>
    <div className="lab-actions">{(['cpus', 'memory', 'gpus'] as const).map(key =>
      <label key={key}>{key === 'memory' ? 'Memory (MiB)' : key.toUpperCase()}
        <input type="number" min={key === 'gpus' ? 0 : 1} value={limit[key]}
          onChange={e => set({ ...limit, [key]: Number(e.target.value) })}/></label>)}</div>
    {!result ? <p>Enter valid whole numbers.</p> : !items.length ? <p>No workloads selected or available.</p> :
      <>{result.batches.map((batch, i) => <p key={i}><strong>Wave {i + 1}</strong> · {batch.names.join(', ')} · {batch.cpus} CPU · {batch.memory} MiB · {batch.gpus} GPU</p>)}
        {!!result.blocked.length && <p role="alert">Needs review · {result.blocked.join(', ')}</p>}</>}
    <Link to={mode === 'migration' ? '/app/migration-readiness' : '/app/ai'}>Open {mode === 'migration' ? 'migration readiness' : 'AI workloads'} →</Link>
  </section>
}

export default function OperationsLab() {
  const [agents, setAgents] = useState<AgentRecord[]>([])
  const [vms, setVMs] = useState<VM[]>([])
  const [skills, setSkills] = useState<SkillRecord[]>([])
  const [history, setHistory] = useState<SessionView[]>([])
  const [errors, setErrors] = useState<string[]>([])
  const [mission, mode] = useState<keyof typeof missions>('incident')
  const [selected, pick] = useState<string[]>([])
  const [specialize, swarm] = useState(false)
  const [objective, edit] = useState('')
  const [skill, filter] = useState('')
  const [snapshot, capture] = useState<VM>()
  const [target, model] = useState<Shape>({ state: 'running', cpus: 2, memory: 2048 })
  const [logs, analyze] = useState(signals([]))
  const [source, link] = useState<SessionView>()
  const [pending, preview] = useState<Ticket[]>([])
  const [seats, display] = useState<Seat[]>([])
  const [busy, lock] = useState(false)
  const [notice, notify] = useState('')
  const [notes, remember] = useState<{ id: string; text: string; session?: string }[]>([])
  const [query, search] = useState('')
  const launchLock = useRef(false)
  const confirmation = useRef<HTMLElement>(null)
  useEffect(() => {
    if (pending.length) confirmation.current?.scrollIntoView?.({ block: 'start' })
  }, [pending])
  const team = selected.flatMap(name => agents.filter(agent => agent.name === name))
  const simulation = snapshot && rehearse(snapshot, logs, target)

  useEffect(() => {
    let live = true
    const failed = (name: string) => { if (live) setErrors(old => [...old, name]) }
    listAgents().then(r => { if (live) setAgents(r.items ?? []) }).catch(() => failed('Agents'))
    listVMs().then(r => { if (live) setVMs(r) }).catch(() => failed('VMs'))
    listSkills().then(r => { if (live) setSkills(r.items ?? []) }).catch(() => failed('Skills'))
    listSessions().then(r => { if (live) setHistory((r.items ?? []).filter(s => s.request_id?.startsWith('lab:'))) }).catch(() => failed('Sessions'))
    return () => { live = false }
  }, [])

  async function inspectLogs() {
    if (!snapshot) return
    lock(true)
    notify('')
    try {
      const result = await getVMLogs(encodeURIComponent(snapshot.name), { lines: 200 })
      analyze(signals(result.entries.map(entry => entry.message)))
    } catch { analyze(signals([])); notify('Log sample unavailable.') }
    finally { lock(false) }
  }

  async function knowledge() {
    try {
      const result = await getMemory()
      const { kept } = splitMemory(result.items ?? result.entries ?? [], result.proposals)
      const { included } = previewContext(kept.filter(item => !item.tainted), result.enabled, Date.now())
      remember(included.map(item => ({ id: item.id, text: item.text, session: item.source?.session_id ?? undefined })))
      notify(included.length ? '' : 'No eligible memory entries.')
    } catch { remember([]); notify('Memory unavailable.') }
  }

  function branch(run: SessionView) {
    if (!agents.some(agent => agent.name === run.agent)) return notify('Deployment unavailable.')
    if (launchLock.current || pending.length) return
    link(run)
    pick([run.agent])
    swarm(false)
    edit('')
    preview([])
    notify('New cold branch selected. Enter the revised objective and review the new input.')
  }

  function prepare(trial?: Trial, cutover?: Assessment) {
    const group = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')
    try {
      const tickets = trial ? prepareTrial(trial, team, group) : team.map((agent, i) => proposal(agent, group, i, cutover ? advisory(cutover) : {
        objective: objective.trim(), assignment: missions[mission],
        role: specialize ? roles[i] : 'Independent proposal',
        constraint: 'Propose changes only. Do not mutate infrastructure or contact external systems.',
        ...(snapshot && simulation ? { scenario: { baseline: simulation.rollback, target, signals: logs,
          checks: simulation.checks, review: simulation.review } } : {}),
      }, source))
      preview(tickets)
      notify('')
    } catch { notify('Cannot prepare this selection. Check agent versions and branch status.') }
  }

  async function launch(tickets: Ticket[]) {
    if (launchLock.current) return
    if (tickets.some(({ request }) => {
      const input = request.input as { plan?: Assessment }
      if (input.plan?.schema !== 'sentra.cutover.v1') return false
      const stamp = input.plan.capturedAtMs
      return stamp === null || Date.now() < stamp || Date.now() - stamp >= lifetime
    })) {
      preview([])
      notify('Migration evidence expired. Refresh the rehearsal and review a new request. Check earlier sessions first.')
      return
    }
    launchLock.current = true
    lock(true)
    preview([])
    try {
      const batch = await Promise.all(tickets.map(admit))
      display(old => [...batch, ...old.filter(row => !tickets.includes(row.ticket))])
      link(undefined)
      notify('Admission finished. Check each seat before starting another group.')
    } finally { lock(false); launchLock.current = false }
  }

  return <div className="ops-lab">
    <header><span className="lab-kicker">Sentra / Operations</span><h1>Operations Lab</h1>
      <p>Rehearse a scenario, compare independent agents and review host evidence.</p>
      <div className="lab-actions"><Link to="/app/approvals">Approval queue →</Link><Link to="/app/runs/replays">Replay history →</Link></div>
    </header>
    {!!errors.length && <p role="alert">Unavailable · {errors.join(', ')}</p>}
    {notice && <p role="status">{notice}</p>}
    <fieldset disabled={busy || !!pending.length}>
      <div className="lab-grid">
        <section><h2>01 · Rehearsal</h2>
          <label>Objective type<select value={mission} onChange={e => mode(e.target.value as keyof typeof missions)}>
            <option value="incident">Incident response</option><option value="migration">Migration</option><option value="capacity">AI capacity</option>
          </select></label>
          <label>VM reference<select value={snapshot?.name ?? ''} onChange={e => {
            const vm = vms.find(item => item.name === e.target.value)
            capture(vm); analyze(signals([]))
            if (vm) model({ state: 'running', cpus: vm.cpus, memory: vm.memory })
          }}><option value="">No reference</option>{vms.map(vm => <option key={vm.name}>{vm.name}</option>)}</select></label>
          {snapshot && simulation && <>
            <p>Local model · {snapshot.state} · {snapshot.cpus} CPUs · {snapshot.memory} MiB. No VM is cloned or changed.</p>
            <button onClick={inspectLogs}>Analyze 200 log lines locally</button>
            <p>{logs.sampled} lines · Memory {logs.memory} · Disk {logs.storage} · Network {logs.network} · Panics {logs.panic}</p>
            <div className="lab-actions">{(['cpus', 'memory'] as const).map(key => <label key={key}>{key === 'cpus' ? 'Target CPUs' : 'Target MiB'}
              <input type="number" min={1} value={target[key]} onChange={e => model({ ...target, [key]: Number(e.target.value) })}/></label>)}</div>
            <ul>{simulation.checks.map(check => <li key={check.label}>{check.pass ? 'Pass' : 'Review'} · {check.label}</li>)}</ul>
            {simulation.review.map(item => <p key={item}>{item}</p>)}
            <button onClick={() => model(simulation.rollback)}>Restore model baseline</button>
          </>}
          <label>Task for the agents<textarea rows={4} maxLength={3000} value={objective} onChange={e => edit(e.target.value)}
            placeholder="Describe the symptoms and the decision you need. Omit secrets."/></label>
        </section>
        <section><h2>02 · Agent Arena</h2>
          <div className="lab-actions"><button disabled={!!source} onClick={() => pick(shortlist(agents.filter(a => !skill || a.manifest.skills?.includes(skill)), mission).map(a => a.name))}>Suggest up to three</button>
            <Link to="/app/marketplace">Marketplace →</Link></div>
          <label>Filter by installed skill<select value={skill} onChange={e => filter(e.target.value)}>
            <option value="">All skills</option>{skills.map(item => <option key={item.name} value={item.name}>{item.name} · {item.version}</option>)}</select></label>
          <div className="lab-list">{agents.filter(a => !skill || a.manifest.skills?.includes(skill)).map(agent =>
            <label key={agent.name}><input type="checkbox" checked={selected.includes(agent.name)}
              disabled={!!source || (!selected.includes(agent.name) && selected.length >= 3)}
              onChange={e => pick(e.target.checked ? [...selected, agent.name] : selected.filter(id => id !== agent.name))}/>
              {agent.name} · {agent.manifest.role ?? agent.manifest.runtime ?? 'Agent'} · {agent.manifest.egress_mode ?? 'Check policy'}
            </label>)}</div>
          <p>{team.map(a => a.name).join(' · ') || 'Select one to three deployed agents.'}</p>
          {source ? <button onClick={() => link(undefined)}>Detach from {source.id}</button> :
            <label><input type="checkbox" checked={specialize} onChange={e => swarm(e.target.checked)}/> Assign specialist roles in selection order</label>}
          <details><summary>Search eligible memory</summary>
            <p>Local reference only. Entries are never appended to the task automatically.</p>
            <button onClick={knowledge}>Load memory</button>
            <label>Find notes<input value={query} onChange={e => search(e.target.value)}/></label>
            {notes.filter(n => n.text.toLowerCase().includes(query.toLowerCase())).map(n => <p key={n.id}>{n.text} {n.session &&
              <Link to={'/app/runs/' + encodeURIComponent(n.session)}>Source</Link>}</p>)}
          </details>
          <button className="lab-primary" disabled={!team.length || !objective.trim() || (!!snapshot &&
            [target.cpus, target.memory].some(v => !Number.isSafeInteger(v) || v < 1))} onClick={() => prepare()}>Review launch</button>
        </section>
      </div>
    </fieldset>
    <AgentRoundtable team={team} seats={seats} disabled={busy || !!pending.length || !!source} review={preview}/>
    <ArenaTrials team={team} history={history} update={setHistory} review={prepare}
      disabled={busy || !!pending.length || !!source}/>
    <CutoverRehearsal disabled={!team.length || busy || !!pending.length || !!source}
      review={plan => prepare(undefined, plan)}/>
    {!!pending.length && <section ref={confirmation}><h2>Confirm {pending.length} cold start(s)</h2>
      <p>Each session may incur costs. Agents retain their deployed permissions. The proposal instruction is advisory. Use restricted deployments.</p>
      <pre>{JSON.stringify(pending, null, 2)}</pre>
      <div className="lab-actions"><button onClick={() => preview([])}>Edit</button>
        <button className="lab-primary" onClick={() => launch(pending)}>Start verified sessions</button></div>
    </section>}
    {!!seats.length && <section><h2>03 · Live comparison</h2>
      <p>Checks can differ across agents. Inspect each report before approving any change.</p>
      <div className="lab-grid">{seats.map(({ ticket, run, error }) => run ?
        <LiveRun key={run.id} initial={run} branch={branch}/> :
        <article key={ticket.request.request_id}><h3>{ticket.request.agent}</h3><p role="alert">{error}</p>
          <button disabled={busy || !!pending.length} onClick={() => launch([ticket])}>Retry same request ID</button></article>)}</div>
    </section>}
    <Capacity agents={team} vms={vms}/>
    <section><h2>Previous lab runs</h2><p>Start a cold branch with a revised task. The previous VM and memory are not restored.</p>
      {history.length === 0 && <p>No earlier runs visible.</p>}
      <div className="lab-list">{history.map(run => <div className="lab-actions" key={run.id}>
        <Link to={'/app/runs/' + encodeURIComponent(run.id)}>{run.agent} · {run.status} · {new Date(run.created_at).toLocaleString()}</Link>
        {finished(run.status) && <button disabled={busy || !!pending.length} onClick={() => branch(run)}>New branch</button>}
      </div>)}</div>
    </section>
  </div>
}
