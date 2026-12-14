// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import {
  coverage,
  emptyRule,
  initialControls,
  type Controls,
  type RuleDraft,
} from '../../lib/deploymentControls'
import './deploymentControls.css'

function Rule({
  rule,
  index,
  hosts,
  update,
  remove,
}: {
  rule: RuleDraft
  index: number
  hosts: string[]
  update: (value: RuleDraft) => void
  remove: () => void
}) {
  return (
    <fieldset className="dc-group">
      <legend>Rule {index + 1}</legend>
      <label>
        Allowed host
        <select
          className="input-field"
          value={rule.host}
          onChange={(e) => update({ ...rule, host: e.target.value })}
        >
          <option value="">Choose a host</option>
          {rule.host && !hosts.includes(rule.host) && (
            <option disabled value={rule.host}>
              {rule.host} (removed)
            </option>
          )}
          {hosts.map((host) => (
            <option key={host}>{host}</option>
          ))}
        </select>
      </label>
      <label>
        HTTP methods
        <input
          className="input-field"
          placeholder="GET, HEAD"
          value={rule.methods}
          onChange={(e) => update({ ...rule, methods: e.target.value })}
        />
      </label>
      <label>
        Path prefixes, one per line
        <textarea
          rows={2}
          className="input-field"
          placeholder="/reports/"
          value={rule.paths}
          onChange={(e) => update({ ...rule, paths: e.target.value })}
        />
      </label>
      <label>
        Maximum body bytes
        <input
          className="input-field"
          inputMode="numeric"
          value={rule.bytes}
          onChange={(e) => update({ ...rule, bytes: e.target.value })}
        />
      </label>
      <button type="button" className="zf-btn" onClick={remove}>
        Remove rule {index + 1}
      </button>
    </fieldset>
  )
}

const limits = {
  timeout: 'Approval timeout (5–240 seconds)',
  writes: 'Writes before operator review',
  calls: 'Maximum brokered requests',
  repeats: 'Repeated answers before pause',
}
export default function DeploymentControls({
  value: c,
  update,
  hosts,
  disabled,
}: {
  value: Controls
  update: (value: Controls) => void
  hosts: string[]
  disabled: boolean
}) {
  const entries = [...new Set(hosts.map((h) => h.trim()).filter(Boolean))]
  const matching = coverage(entries, c.rules)
  function patch(change: Partial<Controls>) {
    update({ ...c, ...change })
  }
  return (
    <details className="dc-controls text-sm">
      <summary>Request policies and session limits</summary>
      <fieldset disabled={disabled} className="dc-group">
        <label>
          Unlisted hosts
          <select
            className="input-field"
            value={c.mode}
            onChange={(e) => patch({ mode: e.target.value as Controls['mode'] })}
          >
            <option value="deny">Deny</option>
            <option value="ask">Ask an operator</option>
            <option value="sentinel">Sentinel review</option>
          </select>
        </label>
        <p>
          Sentinel uses the host’s reviewer configuration. The operator decides whether the reviewer can
          grant access.
        </p>
        <label>
          <input type="checkbox" checked={c.dlp} onChange={(e) => patch({ dlp: e.target.checked })} />{' '}
          Hold suspected sensitive outbound data for review
        </label>
        <h3>Brokered request rules</h3>
        <p>
          Host rules include subdomains. Any one matching rule is sufficient. Blank fields add no
          restriction. A path prefix matches the start of a path. These rules apply to the JSON broker,
          not encrypted CONNECT tunnels.
        </p>
        {!entries.length && <p>Add an egress host above to configure its rules.</p>}
        {c.rules.map((rule, i) => (
          <Rule
            key={i}
            index={i}
            rule={rule}
            hosts={entries}
            update={(next) => patch({ rules: c.rules.map((r, j) => (j === i ? next : r)) })}
            remove={() => patch({ rules: c.rules.filter((_, j) => j !== i) })}
          />
        ))}
        <button
          type="button"
          className="zf-btn"
          disabled={!entries.length}
          onClick={() =>
            patch({
              rules: [...c.rules, { ...emptyRule, host: entries.length === 1 ? entries[0] : '' }],
            })
          }
        >
          Add host rule
        </button>
        {matching.map(({ host, matching: ids }) => (
          <p key={host}>
            {host} · {ids.length ? 'Matching rules ' + ids.join(', ') : 'No request rule'}
          </p>
        ))}
        <h3>Session controls</h3>
        <p>
          Leave limits blank for runtime defaults. Every brokered request counts toward the request
          limit. The repeat threshold applies to consecutive identical answers for the same method, host
          and path.
        </p>
        {(Object.keys(limits) as (keyof typeof limits)[]).map((key) => (
          <label key={key}>
            {limits[key]}
            <input
              className="input-field"
              inputMode="numeric"
              value={c[key]}
              onChange={(e) => patch({ [key]: e.target.value })}
            />
          </label>
        ))}
        <h3>Response checks</h3>
        <label>
          Prompt injection
          <select
            className="input-field"
            value={c.injection}
            onChange={(e) => patch({ injection: e.target.value as Controls['injection'] })}
          >
            <option value="off">Off</option>
            <option value="flag">Flag</option>
            <option value="block">Block</option>
          </select>
        </label>
        <label>
          Personal data
          <select
            className="input-field"
            value={c.pii}
            onChange={(e) => patch({ pii: e.target.value as Controls['pii'] })}
          >
            <option value="off">Off</option>
            <option value="flag">Flag</option>
            <option value="redact">Redact</option>
          </select>
        </label>
        <p>
          Checks apply to supported uncompressed text responses up to 1 MiB. Matches depend on the
          runtime detectors.
        </p>
        <button type="button" className="zf-btn" onClick={() => update(initialControls)}>
          Reset request policies and limits
        </button>
      </fieldset>
    </details>
  )
}
