// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import ReleaseSkills from './ReleaseSkills'
import ReleaseImpact from './ReleaseImpact'
import { useEffect, useMemo, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { useAuth } from '../../contexts/AuthContext'
import { reviewFindings, releaseReport, reviewLink, type Snapshot } from '../../lib/releaseReview'
import { loadRelease, snapshot, type ReleaseData } from '../../lib/releaseSources'
import { ManifestPanel, Operations, Performance, Replays, Suites } from './ReleaseEvidence'
import '../../styles/releaseReview.css'

const tasks = [
  'Verify the current live version and record its full ID for rollback.',
  'Check access, storage compatibility and runtime limits in both directions.',
  'Review failures, missing evidence and upcoming scheduled work with the owner.',
  'Agree on rollback thresholds and who will monitor the first runs.',
  'Confirm the previous version can still be selected in Versions.',
]

function Checklist({data,review}:{data:ReleaseData; review:Snapshot}) {
  const [checked,setChecked] = useState(tasks.map(() => false))
  function download() {
    const text = JSON.stringify(releaseReport(review,checked),null,2)
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text],{type:'application/json'}))
    link.download = 'release-review.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href),2000)
  }
  return <section className="glass-panel rr-panel">
    <h2>Rollback preparation · {checked.filter(Boolean).length}/{tasks.length}</h2>
    <p>Current live version · <code>{data.live.version}</code></p>
    <p>If rollback is needed after a switch, verify the live pointer again. Open Versions, locate the recorded
      version, review the reverse changes and use the existing promotion controls. Check the first new runs.
      Switching versions cannot undo external writes or restore stored data.</p>
    {tasks.map((task,i) => <label key={task}><input type="checkbox" checked={checked[i]}
      onChange={() => setChecked(checked.map((v,j) => i===j ? !v : v))} /> {task}</label>)}
    <p>Checks are local and reset when the snapshot or criteria change. Export includes counts, findings,
      field labels and checklist flags in display order. It omits identifiers and configuration values.</p>
    <button type="button" className="zf-btn" onClick={download}>Download release review</button>
  </section>
}

function Dashboard({data,version}:{data:ReleaseData;version:string}) {
  const [days,windowSize] = useState(7)
  const [required,streak] = useState(3)
  const review = useMemo(() => snapshot(data,version,days,required),[data,version,days,required])
  const target = data.records.find(r => r.version === version)
  const findings = review ? reviewFindings(review) : []
  return <>
    <p>Live · <code>{data.live.version}</code> · Snapshot {new Date(data.now).toLocaleString()}</p>
    <div className="rr-options">
      <label>Session starts<select className="sn-input" value={days} onChange={e => windowSize(Number(e.target.value))}>
        {[1,7,30].map(n => <option value={n} key={n}>Last {n} {n===1?'day':'days'}</option>)}
      </select></label>
      <label>Required eval attempts<select className="sn-input" value={required} onChange={e => streak(Number(e.target.value))}>
        {[2,3,5,10,20].map(n => <option key={n}>{n}</option>)}
      </select></label>
    </div>
    <details>
      <summary>Choose another candidate</summary>
      {data.records.filter(r => r.version !== data.live.version).map(r =>
        <p key={r.version}><Link className="auth-link" to={reviewLink(r.name,r.version)}>{r.version}</Link></p>)}
    </details>
    {!review || !target ? <p role="alert">This candidate is unavailable or already live. Select a different version.</p> : <>
      <section className="glass-panel rr-panel" aria-label="Review findings">
        <h2>Items to investigate · {findings.length}</h2>
        {findings.length ? findings.map(f => <p key={f}>{f}</p>) : <p>No issues flagged by these checks.</p>}
        <p>This advisory snapshot uses visible records. It does not authorize a release or replace runtime checks.</p>
      </section>
      <ManifestPanel changes={review.changes} />
      <ReleaseImpact data={data} target={target} />
      <ReleaseSkills live={data.live.manifest} candidate={target.manifest} />
      <Performance baseline={review.baseline} candidate={review.candidate} />
      <Suites evals={review.evals} required={required} />
      <Replays replay={review.replay} />
      <Operations schedules={review.schedules} paused={review.paused} />
      <Checklist key={days+'-'+required} data={data} review={review} />
    </>}
  </>
}

function Review({agent,version}:{agent:string;version:string}) {
  const [data,setData] = useState<ReleaseData>()
  const [failed,fail] = useState(false)
  const [revision,refresh] = useState(0)
  useEffect(() => {
    let active = true
    loadRelease(agent).then(result => { if (active) setData(result) })
      .catch(() => { if (active) fail(true) })
    return () => { active = false }
  },[agent,revision])
  return <div className="rr-page">
    <Link className="auth-link" to="/app/agents">Back to agents</Link>
    <h1 className="sn-page-title">Release review · {agent}</h1>
    <p>Candidate · <code>{version}</code></p>
    <button className="zf-btn" disabled={!data && !failed} onClick={() => {
      setData(undefined)
      fail(false)
      refresh(revision+1)
    }}>Refresh snapshot</button>
    {failed ? <p role="alert">Could not verify the live version. Refresh to retry.</p> :
      data ? <Dashboard data={data} version={version} /> : <p role="status">Loading release evidence…</p>}
  </div>
}

export default function ReleaseReview() {
  const {user} = useAuth()
  const [params] = useSearchParams()
  const agent = params.get('agent')
  const version = params.get('version')
  if (user?.role !== 'admin') return <p role="alert">Administrator access required.</p>
  if (!agent || !version) return <Link to="/app/agents">Select a candidate in agent version history.</Link>
  return <Review key={params.toString()} agent={agent} version={version} />
}
