// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { ToolPreview, ToolHistory } from './ToolPreview'
import { useCallback, useEffect, useState } from 'react'
import { approveToolPin, getToolDryRun, getToolPins, putToolServer, type DryRunReport, type ToolPin, type ToolRule, type ToolServer } from '../api/agentGateway'
import { accessOf, accessProblem, REACHES, ACTION_LABEL, conditionText, findingText, PIN_LABEL, rulesProblem, serverBody, unreachableRules } from '../lib/toolRules'
import { useToastContext } from '../contexts/ToastContext'
import { formatUserError } from '../utils/apiError'

/** Per-tool rules for one tool server: refuse a tool, or ask for a reason. Dry run records what a rule would have
 *  refused without refusing it, so a policy can be tried on real traffic first. */
export default function ToolPolicy({ server, onSaved, onClose }: { server: ToolServer; onSaved: () => void; onClose: () => void }) {
  const toast = useToastContext()
  const [rules, setRules] = useState<ToolRule[]>(server.rules ?? [])
  const [dryRun, setDryRun] = useState(!!server.dry_run)
  const [access, setAccess] = useState(() => accessOf(server))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [report, setReport] = useState<DryRunReport | null>(null)
  const [pinTools, setPinTools] = useState(!!server.pin_tools)
  const [pins, setPins] = useState<ToolPin[] | null>(null)
  const [pinError, setPinError] = useState(false)
  const [reportError, setReportError] = useState(false)
  const loadPins = useCallback(() => {
    setPinError(false)
    setPins(null)
    getToolPins(server.name).then(r => setPins(r.tools)).catch(() => setPinError(true))
  }, [server.name])
  useEffect(loadPins, [loadPins])
  async function approve(tool: string) {
    try { await approveToolPin(server.name, tool); toast.success(`Approved ${tool} as the server lists it now.`); loadPins() }
    catch (e) { toast.error(formatUserError(e)) }
  }

  const loadReport = useCallback(() => {
    setReportError(false)
    setReport(null)
    getToolDryRun(server.name).then(setReport).catch(() => setReportError(true))
  }, [server.name])
  useEffect(() => { if (server.dry_run) loadReport(); else setReport(null) }, [server.dry_run, loadReport])

  const problem = rulesProblem(rules) ?? accessProblem(access)
  const dead = unreachableRules(server, rules)
  const update = (i: number, next: Partial<ToolRule>) => setRules(rules.map((r, j) => (j === i ? { ...r, ...next } : r)))

  async function save() {
    if (problem) { setError(problem); return }
    setBusy(true); setError('')
    try {
      await putToolServer(server.name, serverBody(server, rules, dryRun, pinTools, access))
      toast.success(dryRun ? 'Saved. The rules only record what they would refuse.' : 'Saved. The rules are enforced.')
      onSaved()
    } catch (e) { setError(formatUserError(e)) } finally { setBusy(false) }
  }

  return <section className="glass-panel p-6 space-y-3" aria-labelledby="tool-policy-title">
    <div className="gov-line">
      <h2 className="sn-section" id="tool-policy-title">Rules for {server.name}</h2>
      <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={onClose}>Close</button>
    </div>
    <p className="sn-card-sub">A tool is a name, or a prefix ending in * (delete_*). “Refuse” blocks the call. “Require a reason” blocks it unless the call includes a reason of 10 to 300 characters, which goes in the audit log. “Ask a person” holds the call until someone approves it. Refuse wins over the others. A rule can also carry conditions on the call’s arguments or the session; these are set through the API and kept when you save here.</p>
    {rules.length === 0 && <p className="sn-empty">No per-tool rules. Definition holds and broker limits still apply.</p>}
    <ul className="space-y-2">{rules.map((r, i) => <li key={i} className="gov-line">
      <input className="sn-input" aria-label={`Tool for rule ${i + 1}`} placeholder="delete_*" value={r.tool} onChange={e => update(i, { tool: e.target.value })} />
      <select className="sn-input" aria-label={`Action for rule ${i + 1}`} value={r.action} onChange={e => update(i, { action: e.target.value as ToolRule['action'] })}>
        {Object.entries(ACTION_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {r.when?.length ? <span className="sn-card-sub">Only when {r.when.map(conditionText).join(' and ')}</span> : null}
      <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-label={`Remove rule ${i + 1}`} onClick={() => setRules(rules.filter((_, j) => j !== i))}>Remove</button>
    </li>)}</ul>
    <button type="button" className="zf-btn zf-btn-sm" onClick={() => setRules([...rules, { tool: '', action: 'deny' }])}>Add a rule</button>
    {dead.length > 0 && <p role="status">{dead.map(t => `“${t}”`).join(', ')} {dead.length === 1 ? 'is' : 'are'} not in this server’s tool list, so {dead.length === 1 ? 'it' : 'they'} can never be called and the rule changes nothing.</p>}
    <label className="block"><input type="checkbox" checked={dryRun} onChange={e => setDryRun(e.target.checked)} /> Try out only: record what the rules would refuse, but let the calls through</label>
    <label className="block"><input type="checkbox" checked={pinTools} onChange={e => setPinTools(e.target.checked)} /> Hold back tools whose description looks planted or changes after approval, until an admin approves them</label>
    <fieldset className="gov-line">
      <legend className="sn-stat-label">Agents that may use this server</legend>
      {REACHES.map(r => <label key={r}><input type="checkbox" checked={access.reach.includes(r)} onChange={e => setAccess({ ...access, reach: REACHES.filter(x => (x === r ? e.target.checked : access.reach.includes(x))) })} /> {r} reach</label>)}
      <span className="sn-card-sub">With none checked, any agent may. Trying out does not lift this.</span>
    </fieldset>
    <label className="block">Calls per minute for one agent, over all its sessions (blank for no limit) <input className="sn-input" inputMode="numeric" value={access.perAgent} onChange={e => setAccess({ ...access, perAgent: e.target.value })} /></label>
    <button type="button" className="zf-btn" disabled={busy} onClick={() => {
      setRules(server.rules ?? [])
      setDryRun(!!server.dry_run)
      setPinTools(!!server.pin_tools)
      setAccess(accessOf(server))
      setError('')
    }}>Reset draft</button>
    {!problem && <ToolPreview server={server} draft={{ rules, dryRun, pinTools }} pins={pins} />}
    {error && <p role="alert">{error}</p>}
    <div className="gov-line">
      <button type="button" className="zf-btn zf-btn-primary" disabled={busy || !!problem} onClick={() => void save()}>Save rules</button>
      {problem && <span className="sn-card-sub">{problem}</span>}
    </div>
    <div>
      <h3 className="sn-stat-label">Tool definitions</h3>
      <p className="sn-card-sub">Each tool’s name, description and inputs are read by the model. They are checked when the server lists them, and a change after approval is caught.</p>
      {pinError ? <p role="alert">Tool definitions unavailable. <button type="button" className="zf-btn" onClick={loadPins}>Retry definitions</button></p> :
        !pins ? <p>Loading definitions…</p> : pins.length === 0 ? <p className="sn-empty">Nothing listed by this server yet.</p> :
        <ul className="space-y-2">{pins.map(p => <li key={p.tool} className="gov-line">
          <code>{p.tool}</code>
          <span>{PIN_LABEL[p.status] ?? p.status}{p.findings.length > 0 ? ` · ${p.findings.map(findingText).join(', ')}` : ''}</span>
          {p.blocked && <button type="button" className="zf-btn zf-btn-sm" aria-label={`Approve ${p.tool} as listed now`} onClick={() => void approve(p.tool)}>Approve as listed now</button>}
        </li>)}</ul>}
      {pins?.some(p => p.blocked) && !server.pin_tools && <p role="status">Some tools look wrong, but nothing is held back until the box above is checked and saved.</p>}
    </div>
    {report && <ToolHistory report={report} />}
    {reportError && <p role="alert">Dry run history unavailable.</p>}
    <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={loadReport}>
      {report ? 'Refresh history' : 'Load dry run history'}
    </button>
  </section>
}
