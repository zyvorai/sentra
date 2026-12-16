// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { controlSummary } from '../../lib/deploymentControls'
import {
  computeLabel,
  footprint,
  type Compute,
  type Deployment,
  type plan,
} from '../../lib/deploymentPlan'

export function ComputeFields({
  value,
  update,
  disabled,
}: {
  value: Compute
  update: (c: Compute) => void
  disabled: boolean
}) {
  const fields = { cpu: 'vCPUs', memory: 'Memory (MiB)', gpu: 'GPUs per sandbox' }
  return (
    <fieldset disabled={disabled} className="space-y-3 text-sm">
      <legend className="font-semibold">Sandbox configuration</legend>
      <label className="block">
        Owner or team
        <input
          className="input-field"
          value={value.owner}
          onChange={(e) => update({ ...value, owner: e.target.value })}
        />
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label>
          Guest runtime
          <select
            className="input-field"
            value={value.runtime}
            onChange={(e) => update({ ...value, runtime: e.target.value as Compute['runtime'] })}
          >
            <option value="node">Node.js</option>
            <option value="claude">Claude</option>
            <option value="codex">Codex</option>
            <option value="gemini">Gemini</option>
            <option value="opencode">OpenCode</option>
          </select>
        </label>
        <label>
          Cell backend
          <select
            className="input-field"
            value={value.backend}
            onChange={(e) => update({ ...value, backend: e.target.value as Compute['backend'] })}
          >
            <option value="template">Template default</option>
            <option value="qemu">QEMU</option>
            <option value="firecracker">Firecracker</option>
          </select>
        </label>
      </div>
      {value.runtime !== 'node' && (
        <p className="sn-card-sub">
          The template must include the selected CLI. The runtime still requires a deployment bundle.
        </p>
      )}
      <label className="block">
        Confidential computing
        <select
          className="input-field"
          value={value.confidential}
          onChange={(e) => update({ ...value, confidential: e.target.value as Compute['confidential'] })}
        >
          <option value="off">Off</option>
          <option value="auto">Auto when available</option>
          <option value="required">Required</option>
        </select>
      </label>
      <div className="grid grid-cols-2 gap-3">
        {(Object.keys(fields) as (keyof typeof fields)[]).map((k) => (
          <label key={k}>
            {fields[k]}
            <input
              inputMode="numeric"
              className="input-field"
              placeholder={k === 'gpu' ? 'None' : 'Template'}
              value={value[k]}
              onChange={(e) => update({ ...value, [k]: e.target.value })}
            />
          </label>
        ))}
      </div>
      <p className="sn-card-sub">
        Leave CPU and memory blank to inherit template sizing. GPU passthrough needs QEMU and 1–8
        available devices per sandbox.
      </p>
    </fieldset>
  )
}

export function Review({ result, draft }: { result: ReturnType<typeof plan>; draft: Deployment }) {
  const m = result.manifest
  if (!m)
    return (
      <ul role="alert" className="list-disc pl-5 text-sm">
        {result.problems.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    )
  const size = footprint(m)
  return (
    <section aria-label="Deployment review" className="space-y-2 text-sm [overflow-wrap:anywhere]">
      <h3 className="font-semibold">Deployment review</h3>
      {m.skills?.length ? <p>Skill pins · {m.skills.join(", ")} {m.skill_scope && " · Agent scope " + m.skill_scope}</p> : null}
      <p>
        {draft.name.trim()} · {m.template} · {m.owner || 'No owner'}
      </p>
      <p>{computeLabel(m)}</p>
      {controlSummary(m) && <p>{controlSummary(m)}</p>}
      {m.egress_rules?.map((rule, index) => (
        <p key={index}>
          Rule {index + 1} · {rule.host} · {rule.methods?.join(', ') || 'Any method'} ·{' '}
          {rule.path_prefixes?.join(', ') || 'Any path'} ·{' '}
          {rule.max_body_bytes ? rule.max_body_bytes + ' bytes' : 'No body limit in this rule'}
        </p>
      ))}
      <p>
        {m.home_volume ? 'Per-user storage' : 'Ephemeral storage'} · {m.warm_pool_size} warm ·{' '}
        {m.max_concurrent_sessions ?? 'Default'} concurrent
      </p>
      <p>
        {m.credentials?.length} credential references · {m.egress_allow_hosts?.length} allowed hosts ·
        Private networks {m.allow_private_networks ? 'enabled' : 'disabled'}
      </p>
      {size ? (
        <p>
          At full concurrency plus a replenished pool · {size.cells} sandboxes ·{' '}
          {size.cpu ? size.cpu + ' vCPU · ' + size.memory + ' MiB' : 'Template sizing'} · {size.gpu} GPU
        </p>
      ) : (
        <p>Set a concurrency limit to estimate the combined resource request.</p>
      )}
      <p className="sn-card-sub">
        The host checks template compatibility, capacity and operator limits. These estimates reserve no
        resources.
      </p>
    </section>
  )
}
