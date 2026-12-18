// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useEffect, useState } from 'react'
import type { InferenceDeployment, InferenceProfile, ModelArtifact, SentraGpuView } from '../api/ai'
import { defaults, inputError, sizeInference, type Demand } from '../lib/inferenceSizing'
import { Card } from '../components/ui'

type Props = {
  profiles: InferenceProfile[]
  models: ModelArtifact[]
  deployments: InferenceDeployment[]
  gpus: SentraGpuView[]
  dryRun: boolean
  captured: number
}

const fields: Record<Exclude<keyof Demand, 'sameNuma'>, string> = {
  replicas: 'Additional baseline replicas',
  peak: 'Additional peak replicas',
  surge: 'Extra rollout replicas',
  reserve: 'GPUs to keep idle',
  weightsGiB: 'Resident weights per replica (GiB)',
  cacheGiB: 'Cache and overhead per GPU (GiB)',
  rate: 'USD per GPU-hour (0 to omit)',
  hours: 'Hours per scenario',
}

const ttl = 300000

export default function InferenceSizing({ profiles, models, deployments, gpus, dryRun, captured }: Props) {
  const [selection, select] = useState('')
  const [demand, edit] = useState(defaults)
  const [artifact, choose] = useState('')
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const check = () => tick(Date.now())
    const initial = setTimeout(check, 0)
    const timer = setTimeout(check, Math.max(0, captured + ttl - Date.now()) + 1)
    window.addEventListener('focus', check)
    return () => { clearTimeout(initial); clearTimeout(timer); window.removeEventListener('focus', check) }
  }, [captured])
  const index = profiles.findIndex(p => JSON.stringify([p.name, p.tenant, p.updated]) === selection)
  const profile = profiles[index]
  const model = models.find(m => JSON.stringify([m.name, m.tenant, m.updated]) === artifact)
  const stale = !captured || now < captured || now - captured >= ttl
  const error = profile && inputError(profile, demand)
  const result = profile && !error && !stale ? sizeInference(profile, demand, { gpus, deployments, dryRun }) : null
  const report = result?.summary
  return <Card className="p-5 space-y-4 text-sm">
    <h2 className="text-lg font-semibold">Inference capacity planner</h2>
    <p>Estimate extra replicas on this host using free, VFIO-bound NVIDIA devices. This view makes no reservations.
      Refresh AI Workloads to update the five-minute inventory snapshot.</p>
    {stale && <p role="alert">Snapshot expired. Refresh to recalculate.</p>}
    {!profiles.length && <p role="status">Register an inference profile to start sizing.</p>}
    <div className="grid gap-4 md:grid-cols-2">
      <label>Inference profile
        <select className="block w-full mt-1 rounded-lg border border-[var(--zf-hairline)] bg-transparent p-2" value={profile ? selection : ''} onChange={e => {
          select(e.target.value)
          choose('')
          edit({ ...demand, weightsGiB: 0, cacheGiB: 0 })
        }}>
          <option value="">Select a profile</option>
          {profiles.map(p => {
            const id = JSON.stringify([p.name, p.tenant, p.updated])
            return <option key={id} value={id}>{p.name} · {p.tenant ?? 'default'} · {p.gpu.count} GPU · {p.gpu.minimum_vram_gib} GiB minimum</option>
          })}
        </select>
      </label>
      <label>Model artifact for reference
        <select className="block w-full mt-1 rounded-lg border border-[var(--zf-hairline)] bg-transparent p-2" disabled={!profile} value={model ? artifact : ''}
          onChange={e => { choose(e.target.value); edit({ ...demand, weightsGiB: 0 }) }}>
          <option value="">Manual sizing</option>
          {models.filter(m => (m.tenant ?? '') === (profile?.tenant ?? '')).map(m => {
            const id = JSON.stringify([m.name, m.tenant, m.updated])
            return <option key={id} value={id}>{m.name} · {m.format}</option>
          })}
        </select>
      </label>
    </div>
    {model && <p>Stored size · {model.size_bytes && model.size_bytes > 0 ?
      (model.size_bytes / 2 ** 30).toFixed(2) + ' GiB' : 'unknown'}. Enter measured resident weights separately.</p>}
    {profile && <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {(Object.keys(fields) as (keyof typeof fields)[]).map(key => <label key={key}>{fields[key]}
          <input className="block w-full mt-1 rounded-lg border border-[var(--zf-hairline)] bg-transparent p-2" type="number" min={0} step={key === 'rate' ? 'any' : 1}
            value={Number.isNaN(demand[key]) ? '' : demand[key]}
            onChange={e => edit({ ...demand, [key]: e.target.valueAsNumber })}/>
        </label>)}
      </div>
      <label className="block"><input type="checkbox" checked={demand.sameNuma}
        onChange={e => edit({ ...demand, sameNuma: e.target.checked })}/> Keep each multi-GPU replica on one NUMA node</label>
      {error && <p role="alert">{error}</p>}
    </>}
    {report && result && <>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Object.entries({ 'Candidate GPUs': report.candidates, 'Minimum GiB per GPU': report.minimumVramGiB,
          'Replica slots': report.capacity, 'Slots after worst single GPU loss': report.afterLoss }).map(([label, count]) =>
          <div key={label} className="rounded-lg border border-[var(--zf-hairline)] p-3">
            <span className="block text-xs">{label}</span><strong className="text-2xl">{count}</strong>
          </div>)}
      </div>
      {!!report.holds.length && <div role="alert"><strong>Hold for verification</strong>
        {report.holds.map(reason => <p key={reason}>{reason}</p>)}</div>}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <caption className="text-left">Independent demand scenarios · shortfall in replicas</caption>
          <thead><tr>{['Scenario', 'Replicas', 'Shortfall', 'GPUs', 'vCPUs', 'RAM GiB', 'GPU-hours', 'USD'].map(h =>
            <th scope="col" className="p-2" key={h}>{h}</th>)}</tr></thead>
          <tbody>{report.scenarios.map(s => <tr key={s.name} className="border-t border-[var(--zf-hairline)]">
            <th scope="row" className="p-2">{s.name}</th>
            {[s.replicas, s.shortfall, s.gpus, s.vcpus, s.ramGiB, s.gpuHours, s.costUsd?.toFixed(2) ?? '—'].map((v, i) =>
              <td key={i} className="p-2">{v}</td>)}
          </tr>)}</tbody>
        </table>
      </div>
      <p>Each cost assumes all requested GPUs run for the full period, even when capacity falls short.
        CPU and RAM are requirements only. Verify host resources, reservations, quotas and interconnect before deployment.</p>
      <details><summary className="cursor-pointer">Device groups and exclusions · {report.unmatched} unmatched GPUs</summary>
        <p>Groups use identical PCI device IDs and distinct IOMMU groups. Idle reserve can include unmatched devices.</p>
        {result.placements.map((slot, i) => <p key={slot[0]}>Replica {i + 1} · {slot.join(', ')}</p>)}
        {result.rejected.map((gpu, i) => <p key={i}>{gpu.bdf || 'Unknown device'} · {gpu.reason}</p>)}
      </details>
      <a className="zf-btn zf-btn-ghost" download="inference-sizing.json"
        href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify({ ...report, captured }, null, 2))}>
        Export sizing summary
      </a>
      <p>Export includes assumptions, rates and totals. It omits device addresses and workload names.</p>
    </>}
  </Card>
}
