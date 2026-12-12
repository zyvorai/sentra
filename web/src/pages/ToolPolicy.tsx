// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useState } from 'react'
import { approveToolPin, getToolDryRun, getToolPins, putToolServer, type DryRunReport, type ToolPin, type ToolRule, type ToolServer } from '../api/agentGateway'
import { ACTION_LABEL, findingText, PIN_LABEL, rulesProblem, serverBody, unreachableRules } from '../lib/toolRules'
import { useToastContext } from '../contexts/ToastContext'
import { formatUserError } from '../utils/apiError'

/** Per-tool rules for one tool server: refuse a tool, or ask for a reason. Dry run records what a rule would have
 *  refused without refusing it, so a policy can be tried on real traffic first. */
export default function ToolPolicy({ server, onSaved, onClose }: { server: ToolServer; onSaved: () => void; onClose: () => void }) {
  const toast = useToastContext()
  const [rules, setRules] = useState<ToolRule[]>(server.rules ?? [])
  const [dryRun, setDryRun] = useState(!!server.dry_run)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [report, setReport] = useState<DryRunReport | null>(null)
  const [pinTools, setPinTools] = useState(!!server.pin_tools)
  const [pins, setPins] = useState<ToolPin[]>([])
  const loadPins = useCallback(() => {
    getToolPins(server.name).then(r => setPins(r.tools)).catch(() => setPins([]))
  }, [server.name])
  useEffect(loadPins, [loadPins])
  async function approve(tool: string) {
    try { await approveToolPin(server.name, tool); toast.success(`Approved ${tool} as the server lists it now.`); loadPins() }
    catch (e) { toast.error(formatUserError(e)) }
  }

  const loadReport = useCallback(() => {
    getToolDryRun(server.name).then(setReport).catch(() => setReport(null))
  }, [server.name])
  useEffect(() => { if (server.dry_run) loadReport(); else setReport(null) }, [server.dry_run, loadReport])

  const problem = rulesProblem(rules)
  const dead = unreachableRules(server, rules)
  const update = (i: number, next: Partial<ToolRule>) => setRules(rules.map((r, j) => (j === i ? { ...r, ...next } : r)))

  async function save() {
    if (problem) { setError(problem); return }
    setBusy(true); setError('')
    try {
      await putToolServer(server.name, serverBody(server, rules, dryRun, pinTools))
      toast.success(dryRun ? 'Saved. The rules only record what they would refuse.' : 'Saved. The rules are enforced.')
      onSaved()
    } catch (e) { setError(formatUserError(e)) } finally { setBusy(false) }
  }

  return <section className="glass-panel p-6 space-y-3" aria-labelledby="tool-policy-title">
    <div className="gov-line">
      <h2 className="sn-section" id="tool-policy-title">Rules for {server.name}</h2>
      <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={onClose}>Close</button>
    </div>
    <p className="sn-card-sub">A tool is a name, or a prefix ending in * (delete_*). “Refuse” blocks the call. “Require a reason” blocks it unless the call includes a reason of 10 to 300 characters, which goes in the audit log. Refuse wins when both match.</p>
    {rules.length === 0 && <p className="sn-empty">No rules. Every tool the server lists can be called.</p>}
    <ul className="space-y-2">{rules.map((r, i) => <li key={i} className="gov-line">
      <input className="sn-input" aria-label={`Tool for rule ${i + 1}`} placeholder="delete_*" value={r.tool} onChange={e => update(i, { tool: e.target.value })} />
      <select className="sn-input" aria-label={`Action for rule ${i + 1}`} value={r.action} onChange={e => update(i, { action: e.target.value as ToolRule['action'] })}>
        {Object.entries(ACTION_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" aria-label={`Remove rule ${i + 1}`} onClick={() => setRules(rules.filter((_, j) => j !== i))}>Remove</button>
    </li>)}</ul>
    <button type="button" className="zf-btn zf-btn-sm" onClick={() => setRules([...rules, { tool: '', action: 'deny' }])}>Add a rule</button>
    {dead.length > 0 && <p role="status">{dead.map(t => `“${t}”`).join(', ')} {dead.length === 1 ? 'is' : 'are'} not in this server’s tool list, so {dead.length === 1 ? 'it' : 'they'} can never be called and the rule changes nothing.</p>}
    <label className="block"><input type="checkbox" checked={dryRun} onChange={e => setDryRun(e.target.checked)} /> Try out only: record what the rules would refuse, but let the calls through</label>
    <label className="block"><input type="checkbox" checked={pinTools} onChange={e => setPinTools(e.target.checked)} /> Hold back tools whose description looks planted or changes after approval, until an admin approves them</label>
    {error && <p role="alert">{error}</p>}
    <div className="gov-line">
      <button type="button" className="zf-btn zf-btn-primary" disabled={busy || !!problem} onClick={() => void save()}>Save rules</button>
      {problem && <span className="sn-card-sub">{problem}</span>}
    </div>
    <div>
      <h3 className="sn-stat-label">Tool definitions</h3>
      <p className="sn-card-sub">Each tool’s name, description and inputs are read by the model. They are checked when the server lists them, and a change after approval is caught.</p>
      {pins.length === 0 ? <p className="sn-empty">Nothing listed by this server yet.</p> :
        <ul className="space-y-2">{pins.map(p => <li key={p.tool} className="gov-line">
          <code>{p.tool}</code>
          <span>{PIN_LABEL[p.status] ?? p.status}{p.findings.length > 0 ? ` · ${p.findings.map(findingText).join(', ')}` : ''}</span>
          {p.blocked && <button type="button" className="zf-btn zf-btn-sm" aria-label={`Approve ${p.tool} as listed now`} onClick={() => void approve(p.tool)}>Approve as listed now</button>}
        </li>)}</ul>}
      {pins.some(p => p.blocked) && !server.pin_tools && <p role="status">Some tools look wrong, but nothing is held back until the box above is checked and saved.</p>}
    </div>
    {server.dry_run && report && <div>
      <h3 className="sn-stat-label">What the rules would have refused</h3>
      {report.would_have_blocked === 0 ? <p>Nothing yet.</p> : <>
        <p>{report.would_have_blocked} call{report.would_have_blocked === 1 ? '' : 's'}</p>
        <ul>{Object.entries(report.by_tool).map(([tool, n]) => <li key={tool}><code>{tool}</code> · {n}</li>)}</ul>
      </>}
      <button type="button" className="zf-btn zf-btn-ghost zf-btn-sm" onClick={loadReport}>Refresh</button>
    </div>}
  </section>
}
