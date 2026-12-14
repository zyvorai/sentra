// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link } from 'react-router'
import { createTrigger, listDemos, listTriggers, type DemoInfo, type TriggerItem } from '../api/agents'
import { usePermissions } from '../hooks/usePermissions'
import {
  defaults,
  matchesPlan,
  planFolder,
  sampleLimit,
  simulate,
  type Catalog,
  type Draft,
  type Plan,
  type Sample,
} from '../lib/folderPlanner'
import '../styles/agent-insights.css'

async function loadCatalog(): Promise<Catalog> {
  const [demos, triggers] = await Promise.all([listDemos(), listTriggers()])
  if (
    !Array.isArray(demos) ||
    demos.some((d) => !d?.id || !Array.isArray(d.accepts) || !Number.isSafeInteger(d.max_bytes)) ||
    !Array.isArray(triggers?.items) ||
    typeof triggers.watch_root_configured !== 'boolean'
  )
    throw new Error('Incomplete catalog')
  return { demos, ...triggers }
}

function Samples({ demo }: { demo: DemoInfo }) {
  const [samples, setSamples] = useState<Sample[]>([])
  const [error, setError] = useState(false)
  const [now, tick] = useState(Date.now)
  const report = useMemo(() => simulate(samples, demo, now), [samples, demo, now])
  return (
    <section className="glass-panel insight-panel">
      <h2>Test a sample scan</h2>
      <p>
        Choose up to {sampleLimit} local files. Only names, sizes and modification times are used in your
        browser. No files or sample metadata are sent to the runtime.
      </p>
      <input
        type="file"
        aria-label="Sample files"
        multiple
        style={{ maxWidth: '100%' }}
        onChange={(e) => {
          const files = e.target.files
          const tooMany = !!files && files.length > sampleLimit
          setError(tooMany)
          setSamples(
            !files || tooMany
              ? []
              : Array.from(files, ({ name, size, lastModified }) => ({ name, size, lastModified })),
          )
          tick(Date.now())
          e.target.value = ''
        }}
      />
      {error && <p role="alert">Choose at most {sampleLimit} files.</p>}
      {samples.length > 0 && (
        <>
          <p role="status">
            {report.eligible} eligible · {report.skipped} skipped · {report.ignored} ignored ·{' '}
            {report.scans} scans
          </p>
          <div className="insight-scroll" role="region" aria-label="Scan preview" tabIndex={0}>
            <table>
              <thead>
                <tr>
                  <th>File</th>
                  <th>Bytes</th>
                  <th>Scan</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {report.rows.map((r, i) => (
                  <tr key={i}>
                    <td>{r.name}</td>
                    <td>{r.size}</td>
                    <td>{r.scan ?? '—'}</td>
                    <td>{r.reason || 'Eligible'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="insight-line">
            <button className="zf-btn" onClick={() => tick(Date.now())}>
              Recheck file ages
            </button>
            <button className="zf-btn" onClick={() => setSamples([])}>
              Clear samples
            </button>
          </div>
        </>
      )}
      <p>
        This assumes new regular files in an empty watch. Files need two seconds to settle. Each scan
        considers up to five pending files in filename order, including empty and oversized files. The
        preview cannot inspect the runtime folder or its history.
      </p>
    </section>
  )
}

function Summary({ plan }: { plan: Plan }) {
  const { demo, body } = plan
  return (
    <section className="glass-panel insight-panel">
      <h2>
        Watch {body.dir} for {demo.title}
      </h2>
      <p>Use case · {body.use_case}</p>
      <p>
        {'cron' in body ? 'UTC cron · ' + body.cron : 'Interval · ' + body.interval_seconds + ' seconds'}
      </p>
      <p>
        The first scan is due immediately, including for cron watches. Existing eligible files can start
        runs. The runtime creates the folder under its watch root if needed.
      </p>
      {demo.model && (
        <p role="alert">
          This use case sends extracted text to {demo.model.model} at {demo.model.host}.
        </p>
      )}
      {plan.shared.length > 0 && (
        <p role="alert">
          Already watched by {plan.shared.map((t) => t.use_case).join(', ')}. Each watch processes files
          independently.
        </p>
      )}
      {plan.duplicate && (
        <p role="alert">
          This use case already watches the same folder. Choose a different folder or use case.
        </p>
      )}
      <details>
        <summary>Estimated later scans in UTC</summary>
        <p>
          The runtime checks watches every five seconds plus processing time. Actual scan times can
          drift.
        </p>
        <ol>
          {plan.next.map((time) => (
            <li key={time}>{new Date(time).toUTCString()}</li>
          ))}
        </ol>
      </details>
    </section>
  )
}

function Planner() {
  const [catalog, setCatalog] = useState<Catalog>()
  const [draft, setDraft] = useState<Draft>(defaults)
  const [error, setError] = useState('')
  const [review, setReview] = useState<Plan>()
  const [busy, setBusy] = useState(false)
  const [uncertain, setUncertain] = useState(false)
  const [saved, setSaved] = useState<TriggerItem>()
  const [revision, reload] = useState(0)
  const lock = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    let active = true
    loadCatalog()
      .then((data) => {
        if (!active) return
        setCatalog(data)
        setDraft((old) => ({
          ...old,
          useCase: data.demos.some((d) => d.id === old.useCase)
            ? old.useCase
            : (data.demos[0]?.id ?? ''),
        }))
      })
      .catch(() => {
        if (active) setError('Could not load use cases and folder watches.')
      })
    return () => {
      active = false
      mounted.current = false
    }
  }, [revision])
  function refresh() {
    setCatalog(undefined)
    setReview(undefined)
    setError('')
    setUncertain(false)
    reload((v) => v + 1)
  }
  function change(values: Partial<Draft>) {
    setDraft({ ...draft, ...values })
    if (!uncertain) setError('')
  }
  const preview = useMemo(() => {
    if (!catalog) return {}
    try {
      return { plan: planFolder(draft, catalog, Date.now()) }
    } catch (e) {
      return { message: e instanceof Error ? e.message : 'Check folder settings.' }
    }
  }, [draft, catalog])
  async function activate() {
    if (!review || review.duplicate || lock.current || uncertain) return
    lock.current = true
    setBusy(true)
    setError('')
    let sent = false
    try {
      const latest = await loadCatalog()
      if (!mounted.current) return
      setCatalog(latest)
      const checked = planFolder(draft, latest, Date.now())
      if (checked.duplicate || checked.fingerprint !== review.fingerprint) {
        setReview(undefined)
        setError('The use case or folder watches changed. Review the current settings again.')
        return
      }
      sent = true
      const created = await createTrigger(checked.body)
      if (!matchesPlan(created, checked)) throw new Error('Unexpected trigger response')
      setSaved(created)
    } catch {
      setReview(undefined)
      setUncertain(sent)
      setError(
        sent
          ? 'Activation could not be confirmed. Refresh and check existing watches before trying again.'
          : 'Could not recheck settings. Nothing was sent for activation. Refresh before reviewing again.',
      )
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  const demo = catalog?.demos.find((d) => d.id === draft.useCase)
  return (
    <div className="insights space-y-5">
      <header className="insight-line">
        <h1 className="sn-page-title">Watch a folder</h1>
        <Link className="auth-link" to="/app/triggers">
          All triggers
        </Link>
        {!saved && (
          <button className="zf-btn" disabled={busy || (!catalog && !error)} onClick={refresh}>
            Refresh settings
          </button>
        )}
      </header>
      {error && <p role="alert">{error}</p>}
      {saved ? (
        <section className="glass-panel insight-panel">
          <h2>Folder watch activated</h2>
          <p>
            {saved.use_case} · {saved.dir} · {saved.id}
          </p>
          <Link className="auth-link" to="/app/triggers">
            View scan status
          </Link>
        </section>
      ) : !catalog ? (
        !error && <p role="status">Loading folder settings…</p>
      ) : review ? (
        <>
          <Summary plan={review} />
          <div className="insight-line">
            <button className="zf-btn" disabled={busy} onClick={() => setReview(undefined)}>
              Edit settings
            </button>
            <button className="zf-btn zf-btn-primary" disabled={busy} onClick={activate}>
              {busy ? 'Checking and activating…' : 'Activate folder watch'}
            </button>
          </div>
        </>
      ) : (
        <>
          <section className="glass-panel insight-panel">
            <h2>Folder and timing</h2>
            <div className="insight-fields">
              <label>
                Use case
                <select
                  className="sn-input"
                  value={draft.useCase}
                  onChange={(e) => change({ useCase: e.target.value })}
                >
                  {!demo && <option value="">Select a use case</option>}
                  {catalog.demos.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.title} · {d.id}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Folder name
                <input
                  className="sn-input"
                  value={draft.dir}
                  placeholder="invoices"
                  maxLength={64}
                  onChange={(e) => change({ dir: e.target.value })}
                />
              </label>
              <label>
                Scan timing
                <select
                  className="sn-input"
                  value={draft.mode}
                  onChange={(e) => change({ mode: e.target.value as Draft['mode'] })}
                >
                  <option value="interval">Fixed interval</option>
                  <option value="cron">UTC cron</option>
                </select>
              </label>
              {draft.mode === 'interval' ? (
                <label>
                  Seconds between scans
                  <input
                    className="sn-input"
                    inputMode="numeric"
                    value={draft.interval}
                    onChange={(e) => change({ interval: e.target.value })}
                  />
                </label>
              ) : (
                <label>
                  Cron expression
                  <input
                    className="sn-input"
                    value={draft.cron}
                    onChange={(e) => change({ cron: e.target.value })}
                  />
                </label>
              )}
            </div>
            {demo && (
              <>
                <p>{demo.description}</p>
                <p>
                  Accepted extensions · {demo.accepts.join(', ')} · Up to{' '}
                  {demo.max_bytes.toLocaleString()} bytes per file
                </p>
              </>
            )}
            {preview.message && <p role="status">{preview.message}</p>}
          </section>
          {preview.plan && <Summary plan={preview.plan} />}
          {demo && <Samples key={demo.id} demo={demo} />}
          <button
            className="zf-btn zf-btn-primary"
            disabled={uncertain || !preview.plan || preview.plan.duplicate}
            onClick={() => {
              setReview(preview.plan)
              setError('')
            }}
          >
            Review folder watch
          </button>
        </>
      )}
    </div>
  )
}
export default function FolderPlanner() {
  const { canAdmin } = usePermissions()
  return canAdmin ? <Planner /> : <p role="alert">Administrator access required.</p>
}
