// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useCallback, useEffect, useId, useState } from 'react'
import { Link } from 'react-router'
import { useAuth } from '../contexts/AuthContext'
import { useToastContext } from '../contexts/ToastContext'
import { getAlertRules, listAlerts, putAlertRules } from '../api/agentGateway'
import { formatUserError } from '../utils/apiError'
import {
  DEFAULT_MAX_RULES,
  KIND_LABEL,
  describeRule,
  emptyForm,
  formToRule,
  formatValue,
  needsPrices,
  removeRule,
  ruleToForm,
  upsertRule,
  type Alert,
  type AlertRule,
  type FormErrors,
  type RuleForm,
  type RuleKind,
} from '../lib/alertRules'
import './agentPanels.css'

function Field(props: {
  label: string
  hint?: string
  error?: string
  value: string
  onChange: (v: string) => void
  inputMode?: 'numeric' | 'decimal'
}) {
  const id = useId()
  return (
    <label htmlFor={id}>
      {props.label}
      {props.hint && <span className="pn-hint">{props.hint}</span>}
      <input
        id={id}
        className="sn-input"
        inputMode={props.inputMode}
        value={props.value}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error ? id + '-err' : undefined}
        onChange={(e) => props.onChange(e.target.value)}
      />
      {props.error && (
        <span id={id + '-err'} className="pn-err" role="alert">
          {props.error}
        </span>
      )}
    </label>
  )
}

function RuleEditor(props: {
  initial: RuleForm
  creating: boolean
  agents: string[]
  onSubmit: (f: RuleForm) => FormErrors
  onCancel: () => void
}) {
  const [f, setF] = useState(props.initial)
  const [errors, setErrors] = useState<FormErrors>({})
  const set = <K extends keyof RuleForm>(k: K, v: RuleForm[K]) => setF((p) => ({ ...p, [k]: v }))
  const kindId = useId()
  const measureId = useId()
  const listId = useId()
  return (
    <form
      className="glass-panel pn-panel"
      aria-label={props.creating ? 'Add rule' : 'Edit rule ' + props.initial.name}
      onSubmit={(e) => {
        e.preventDefault()
        setErrors(props.onSubmit(f))
      }}
    >
      <h2>{props.creating ? 'Add a rule' : 'Edit rule ' + props.initial.name}</h2>
      <div className="pn-fields">
        <Field
          label="Name"
          hint="a-z, 0-9, - and _, up to 40"
          value={f.name}
          error={errors.name}
          onChange={(v) => set('name', v)}
        />
        <label htmlFor={kindId}>
          Kind
          <select
            id={kindId}
            className="sn-input"
            value={f.kind}
            onChange={(e) => set('kind', e.target.value as RuleKind)}
          >
            {(Object.keys(KIND_LABEL) as RuleKind[]).map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </select>
        </label>
        <label>
          Agent
          <span className="pn-hint">Empty applies to every agent</span>
          <input
            className="sn-input"
            list={listId}
            value={f.agent}
            aria-invalid={errors.agent ? true : undefined}
            onChange={(e) => set('agent', e.target.value)}
          />
          <datalist id={listId}>
            {props.agents.map((a) => (
              <option key={a} value={a} />
            ))}
          </datalist>
          {errors.agent && (
            <span className="pn-err" role="alert">
              {errors.agent}
            </span>
          )}
        </label>
      </div>
      {f.kind === 'latency' && (
        <div className="pn-fields">
          <Field label="Threshold (ms)" hint="p95 startup time above this" inputMode="numeric" value={f.thresholdMs} error={errors.thresholdMs} onChange={(v) => set('thresholdMs', v)} />
          <Field label="Window (minutes)" hint="5 to 10080, default 60" inputMode="numeric" value={f.windowMinutes} error={errors.windowMinutes} onChange={(v) => set('windowMinutes', v)} />
          <Field label="Last sessions" hint="10 to 500, default 50" inputMode="numeric" value={f.lastSessions} error={errors.lastSessions} onChange={(v) => set('lastSessions', v)} />
          <Field label="Minimum samples" hint="5 to 500, default 10" inputMode="numeric" value={f.minSamples} error={errors.minSamples} onChange={(v) => set('minSamples', v)} />
        </div>
      )}
      {f.kind !== 'latency' && (
        <div className="pn-fields">
          {f.kind === 'spend_daily' ? (
            <Field label="Amount" hint="Spend since 00:00 UTC that fires the rule" inputMode="decimal" value={f.amount} error={errors.amount} onChange={(v) => set('amount', v)} />
          ) : (
            <>
              <Field label="Factor" hint="Times the 7-day average, 1.5 to 1000" inputMode="decimal" value={f.factor} error={errors.factor} onChange={(v) => set('factor', v)} />
              <Field label="Floor" hint="Ignore spikes below this" inputMode="decimal" value={f.floor} error={errors.floor} onChange={(v) => set('floor', v)} />
            </>
          )}
          <label htmlFor={measureId}>
            Measure
            <select
              id={measureId}
              className="sn-input"
              value={f.measure}
              onChange={(e) => set('measure', e.target.value as 'cost' | 'calls')}
            >
              <option value="cost">Cost (needs a prices file)</option>
              <option value="calls">Model calls</option>
            </select>
          </label>
        </div>
      )}
      <div className="pn-row">
        <button type="submit" className="zf-btn zf-btn-primary">
          {props.creating ? 'Add to the list' : 'Update in the list'}
        </button>
        <button type="button" className="zf-btn" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
      <p>This changes the list below only. Nothing is sent until you press Save rules.</p>
    </form>
  )
}

function Page() {
  const toast = useToastContext()
  const [saved, setSaved] = useState<AlertRule[] | null>(null)
  const [rules, setRules] = useState<AlertRule[]>([])
  const [max, setMax] = useState(DEFAULT_MAX_RULES)
  const [alerts, setAlerts] = useState<Alert[] | null>(null)
  const [spend, setSpend] = useState<'priced' | 'calls_only' | null>(null)
  const [loadError, setLoadError] = useState('')
  const [saveError, setSaveError] = useState('')
  const [listError, setListError] = useState('')
  const [busy, setBusy] = useState(false)
  const [editing, setEditing] = useState<{ index: number | null } | null>(null)
  const [agents, setAgents] = useState<string[]>([])

  const load = useCallback(async () => {
    setLoadError('')
    setListError('')
    const [r, a] = await Promise.allSettled([getAlertRules(), listAlerts()])
    if (r.status === 'fulfilled') {
      setSaved(r.value.rules)
      setRules(r.value.rules)
      setMax(r.value.max_rules)
    } else setLoadError(formatUserError(r.reason))
    if (a.status === 'fulfilled') {
      setAlerts(a.value.items)
      setSpend(a.value.spend_data)
    } else setListError(formatUserError(a.reason))
  }, [])
  useEffect(() => {
    void load()
    void import('../api/agents').then((m) => m.listAgents()).then((r) => setAgents(r.items.map((x) => x.name))).catch(() => undefined)
  }, [load])

  const dirty = saved !== null && JSON.stringify(saved) !== JSON.stringify(rules)

  function submit(f: RuleForm): FormErrors {
    const { rule, errors } = formToRule(f)
    if (!rule) return errors
    const result = upsertRule(rules, rule, editing?.index ?? null, max)
    if (!result.rules) return { name: result.error }
    setRules(result.rules)
    setEditing(null)
    return {}
  }

  async function save() {
    setBusy(true)
    setSaveError('')
    try {
      const r = await putAlertRules(rules)
      setSaved(r.rules)
      setRules(r.rules)
      setMax(r.max_rules)
      toast.success('Alert rules saved')
    } catch (e) {
      setSaveError(formatUserError(e))
    } finally {
      setBusy(false)
    }
  }

  const skipped = spend === 'calls_only' ? rules.filter(needsPrices).length : 0

  return (
    <div className="pn-page">
      <h1 className="sn-page-title">Agent alerts</h1>
      <div className="pn-links">
        <Link className="auth-link" to="/app/agents">
          Registry
        </Link>
        <button className="zf-btn" onClick={() => void load()} disabled={busy}>
          Reload
        </button>
      </div>
      <p>
        The runtime checks these rules every minute. A rule fires once per agent for each window (a latency slot or a
        UTC day) and re-arms when the condition clears. An alert holds the rule name, agent, numbers and window, never
        a prompt or output. Nothing on this page shows that an alert reached a webhook or a chat.
      </p>
      {spend === 'calls_only' && (
        <div className="sn-note" role="status">
          Spend data is calls only. The runtime has no prices file, so rules that measure cost are skipped
          {skipped ? ` (${skipped} of your ${rules.length} rules)` : ''}. Use the model calls measure instead, or set
          ZYVOR_AGENT_MODEL_PRICES_FILE on the runtime.
        </div>
      )}
      {loadError && <p role="alert" className="pn-err">Could not load rules: {loadError}</p>}

      <section className="glass-panel pn-panel" aria-label="Alert rules">
        <h2>
          Rules ({rules.length} of {max})
        </h2>
        {saved && rules.length === 0 && <p>No rules yet. Add one to start checking.</p>}
        {rules.length > 0 && (
          <div className="pn-table-wrap">
            <table className="sn-table">
              <caption>Alert rules</caption>
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Kind</th>
                  <th scope="col">Agent</th>
                  <th scope="col">Fires when</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rules.map((r, i) => (
                  <tr key={r.name}>
                    <th scope="row">{r.name}</th>
                    <td>{KIND_LABEL[r.kind]}</td>
                    <td>{r.agent || 'Every agent'}</td>
                    <td>
                      {describeRule(r)}
                      {spend === 'calls_only' && needsPrices(r) && <strong> (skipped: no prices file)</strong>}
                    </td>
                    <td>
                      <div className="pn-row">
                        <button className="zf-btn zf-btn-sm" onClick={() => setEditing({ index: i })} aria-label={'Edit ' + r.name}>
                          Edit
                        </button>
                        <button className="zf-btn zf-btn-sm" onClick={() => setRules(removeRule(rules, i))} aria-label={'Remove ' + r.name}>
                          Remove
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="pn-row">
          <button className="zf-btn" disabled={!saved || rules.length >= max || busy} onClick={() => setEditing({ index: null })}>
            Add rule
          </button>
          <button className="zf-btn zf-btn-primary" disabled={!dirty || busy} onClick={() => void save()}>
            Save rules
          </button>
          {dirty && (
            <button className="zf-btn" disabled={busy} onClick={() => setRules(saved ?? [])}>
              Discard changes
            </button>
          )}
        </div>
        {dirty && <p role="status">Unsaved changes. Saving replaces the whole rule set.</p>}
        {saveError && (
          <p role="alert" className="pn-err">
            The runtime refused the rules: {saveError}
          </p>
        )}
      </section>

      {editing && (
        <RuleEditor
          key={editing.index ?? 'new'}
          creating={editing.index === null}
          initial={editing.index === null ? emptyForm() : ruleToForm(rules[editing.index])}
          agents={agents}
          onSubmit={submit}
          onCancel={() => setEditing(null)}
        />
      )}

      <section className="glass-panel pn-panel" aria-label="Recent alerts">
        <h2>Recent alerts</h2>
        {listError && <p role="alert" className="pn-err">Could not load alerts: {listError}</p>}
        {alerts && alerts.length === 0 && <p>No alert has fired. The runtime keeps the last 100.</p>}
        {alerts && alerts.length > 0 && (
          <div className="pn-table-wrap">
            <table className="sn-table">
              <caption>Last {alerts.length} alerts, newest first</caption>
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Rule</th>
                  <th scope="col">Agent</th>
                  <th scope="col">Observed</th>
                  <th scope="col">Threshold</th>
                  <th scope="col">Window</th>
                  <th scope="col">Summary</th>
                </tr>
              </thead>
              <tbody>
                {alerts.map((a) => (
                  <tr key={a.id}>
                    <td>{new Date(a.at).toLocaleString()}</td>
                    <td>{a.rule}</td>
                    <td>{a.agent}</td>
                    <td>{formatValue(a.observed, a.unit)}</td>
                    <td>{formatValue(a.threshold, a.unit)}</td>
                    <td>{a.window}</td>
                    <td>{a.summary}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  )
}

export default function AgentAlerts() {
  const { user } = useAuth()
  return user?.role === 'admin' ? <Page /> : <p role="alert">Administrator access required.</p>
}
