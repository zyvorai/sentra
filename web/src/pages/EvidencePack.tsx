// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { FileDown } from 'lucide-react'
import { getEvidencePack } from '../api/agentGateway'
import { evidenceFileName, evidencePeriod, evidenceReportName, isoDay } from '../lib/evidencePack'
import { evidenceReportHtml } from '../lib/evidenceReport'
import { formatUserError } from '../utils/apiError'

/** Admin: download a signed export of what the agents did over a period, for an auditor. */
export default function EvidencePack() {
  const today = new Date()
  const [from, setFrom] = useState(isoDay(new Date(today.getFullYear(), today.getMonth(), 1)))
  const [to, setTo] = useState(isoDay(today))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')

  async function download(as: 'json' | 'report' = 'json') {
    const period = evidencePeriod(from, to)
    if ('error' in period) { setError(period.error); setDone(''); return }
    setBusy(true); setError(''); setDone('')
    try {
      const pack = await getEvidencePack(period.from, period.to)
      const report = as === 'report'
      const blob = report
        ? new Blob([evidenceReportHtml(pack)], { type: 'text/html' })
        : new Blob([JSON.stringify(pack, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = report ? evidenceReportName(from, to) : evidenceFileName(from, to)
      link.click()
      URL.revokeObjectURL(url)
      setDone(report
        ? 'Downloaded. Open it and print to PDF. This copy is not signed: keep the signed JSON file for the auditor.'
        : 'Downloaded. The file is signed: send it with the audit log so the signature can be checked.')
    } catch (e) { setError(formatUserError(e)) } finally { setBusy(false) }
  }

  return <section className="glass-panel gov-box" aria-labelledby="evidence-title">
    <h2 id="evidence-title">Evidence pack</h2>
    <p>A signed export for an auditor: sessions by status and agent, every approval and how it was decided, every refusal, emergency stops, agent owners and the audit-chain check. Counts and identifiers only, no prompts or results.</p>
    <div className="gov-line">
      <label>From <input type="date" className="sn-input" value={from} max={to} onChange={e => setFrom(e.target.value)} /></label>
      <label>To <input type="date" className="sn-input" value={to} min={from} onChange={e => setTo(e.target.value)} /></label>
      <button type="button" className="zf-btn zf-btn-primary" disabled={busy} onClick={() => void download()}>
        <FileDown size={16} aria-hidden /> {busy ? 'Preparing…' : 'Download'}
      </button>
      <button type="button" className="zf-btn" disabled={busy} onClick={() => void download('report')}>
        <FileDown size={16} aria-hidden /> Readable copy (print to PDF)
      </button>
    </div>
    {error && <p role="alert">{error}</p>}
    {done && <p role="status">{done}</p>}
  </section>
}
