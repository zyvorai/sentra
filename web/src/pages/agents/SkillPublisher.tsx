// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { Link } from 'react-router'
import { listSkills, publishSkill, type SkillRecord } from '../../api/agents'
import { changes, inventory, mount, pin } from '../../lib/skillPins'
import {
  bodyLimit,
  issues,
  maxFiles,
  prepare,
  requestBytes,
  verified,
  readSignature,
  type Draft,
  type Attachment,
} from '../../lib/skillPublication'
import { formatUserError } from '../../utils/apiError'
import { formatBytes } from '../../utils/format'
import './skillPicker.css'

type Preview = Awaited<ReturnType<typeof prepare>> & { current?: SkillRecord }
const empty: Draft = { name: '', scope: '', description: '', files: [] }

function Review({ record, current }: { record: SkillRecord; current?: SkillRecord }) {
  const totals = inventory([record])
  const diff = current ? changes(current, record) : []
  return (
    <>
      <h3 className="sn-section">Review {pin(record)}</h3>
      <p>
        {record.scope ? 'Scope · ' + record.scope : 'Base skill available to every agent'} ·{' '}
        {totals.files} files · {formatBytes(totals.bytes)} · {totals.executables} executable
      </p>
      <code>{mount(record)}</code>
      <p>SHA-256</p>
      <code>{record.digest_sha256}</code>
      {record.files.map((f) => (
        <p key={f.path}>
          {f.path} · {f.size} bytes · {f.executable ? 'Executable' : 'Read only'}
        </p>
      ))}
      {current && (
        <>
          <strong>Current version · {current.version}</strong>
          {current.scope !== record.scope && (
            <p>
              Scope changes from {current.scope || 'base'} to {record.scope || 'base'}.
            </p>
          )}
          {diff.map((d) => (
            <p key={d.path}>
              {d.path} · {!d.before ? 'Added' : !d.after ? 'Removed' : 'Size or permissions changed'}
            </p>
          ))}
          <p>
            This comparison covers paths, sizes and permissions. The digest also covers file contents.
          </p>
          {verified(record, current) && (
            <p role="status">
              This version is already current. A description edit alone does not create a version.
            </p>
          )}
        </>
      )}
      <p>
        Publishing makes this version current, unless agents that use the skill have golden sets: then it
        becomes current only if they pass with it. Existing agent pins stay unchanged. Republishing an
        earlier version restores its original description.
      </p>
    </>
  )
}

export default function SkillPublisher({
  catalog,
  refresh,
}: {
  catalog: SkillRecord[]
  refresh: () => Promise<void>
}) {
  const [open, toggle] = useState(false)
  const [draft, set] = useState<Draft>(empty)
  const [markdown, write] = useState('')
  const [preview, review] = useState<Preview | null>(null)
  const [busy, working] = useState(false)
  const [error, fail] = useState('')
  const [published, done] = useState<(SkillRecord & { gate?: unknown }) | null>(null)
  const [signature, sign] = useState('')
  const files: Attachment[] = markdown
    ? [{ path: 'SKILL.md', executable: false, source: new Blob([markdown]) }, ...draft.files]
    : draft.files
  const bundle = { ...draft, files }
  const errors = issues(bundle)
  const current = catalog.find((s) => s.name === draft.name.trim())
  function reset() {
    set(empty)
    write('')
    sign('')
    review(null)
    fail('')
    done(null)
  }
  function update(index: number, patch: Partial<Attachment>) {
    set({ ...draft, files: draft.files.map((f, i) => (i === index ? { ...f, ...patch } : f)) })
  }
  async function build() {
    working(true)
    fail('')
    try {
      review({ ...(await prepare(bundle)), current })
    } catch (e) {
      fail(formatUserError(e))
    } finally {
      working(false)
    }
  }
  async function publish() {
    if (!preview || busy) return
    working(true)
    fail('')
    try {
      // Detect catalog changes since review before moving the current version.
      const latest = (await listSkills()).items.find((s) => s.name === preview.record.name)
      if (latest?.digest_sha256 !== preview.current?.digest_sha256) {
        review(null)
        await refresh()
        fail('The current skill changed. Review the bundle again before publishing.')
        return
      }
      const signed = readSignature(signature)
      if (signed === null) {
        fail('The signature is not the content of a SKILL.sig file.')
        return
      }
      const result = await publishSkill({ ...preview.body, ...(signed && { signature: signed }) })
      if (!verified(preview.record, result)) {
        review(null)
        fail('The server returned a different version. Inspect the catalog before retrying.')
      } else {
        reset()
        done(result)
      }
      await refresh()
    } catch (e) {
      fail(formatUserError(e))
    } finally {
      working(false)
    }
  }
  if (!open)
    return (
      <button type="button" className="zf-btn" onClick={() => toggle(true)}>
        Publish a skill
      </button>
    )
  return (
    <section className="glass-panel p-6 sk-panel" aria-label="Skill publisher">
      <h2 className="sn-section">Publish a skill</h2>
      {published ? (
        <>
          <p role="status">{published.gate ? 'Stored' : 'Published'} {pin(published)} · Digest verified</p>
          {!!published.gate && (
            <p>It is not current yet: golden sets are scoring it. Follow it under Versions in the skill list.</p>
          )}
          <Link className="auth-link" to="/app/agents">
            Deploy from Registry
          </Link>
          <button className="zf-btn" disabled={busy} onClick={reset}>
            Create another skill
          </button>
        </>
      ) : preview ? (
        <>
          <Review record={preview.record} current={preview.current} />
          <label>
            Signature (content of SKILL.sig; needed only if this runtime requires signed skills)
            <textarea className="input-field" rows={2} value={signature} onChange={(e) => sign(e.target.value)} />
          </label>
          <button
            className="zf-btn"
            disabled={busy}
            onClick={() => {
              review(null)
              fail('')
            }}
          >
            Edit bundle
          </button>
          <button
            className="zf-btn zf-btn-primary"
            disabled={busy || (!!preview.current && verified(preview.record, preview.current))}
            onClick={() => void publish()}
          >
            Publish version
          </button>
        </>
      ) : (
        <fieldset disabled={busy} className="sk-panel">
          <label>
            Skill name
            <input
              className="input-field"
              value={draft.name}
              onChange={(e) => set({ ...draft, name: e.target.value })}
            />
          </label>
          <label>
            Scope (blank for base)
            <input
              className="input-field"
              value={draft.scope}
              onChange={(e) => set({ ...draft, scope: e.target.value })}
            />
          </label>
          <label>
            Description
            <input
              className="input-field"
              value={draft.description}
              onChange={(e) => set({ ...draft, description: e.target.value })}
            />
          </label>
          <label>
            Write SKILL.md or leave blank to upload it
            <textarea
              className="input-field"
              rows={5}
              value={markdown}
              onChange={(e) => write(e.target.value)}
            />
          </label>
          <label>
            Add files
            <input
              type="file"
              multiple
              className="input-field"
              onChange={(e) => {
                const added = Array.from(e.target.files ?? [])
                e.target.value = ''
                if (added.length + files.length > maxFiles) {
                  fail('Selection exceeds 32 files. No files were added.')
                  return
                }
                fail('')
                set({
                  ...draft,
                  files: [
                    ...draft.files,
                    ...added.map((source) => ({ source, path: source.name, executable: false })),
                  ],
                })
              }}
            />
          </label>
          <p>
            Use relative paths for nested files. Only include files meant for agent sandboxes. The
            browser reads files locally during review.
          </p>
          {draft.files.map((file, i) => (
            <div className="sk-panel" key={i}>
              <label>
                Path for {file.source instanceof File ? file.source.name : 'file'} (
                {formatBytes(file.source.size)})
                <input
                  className="input-field"
                  value={file.path}
                  onChange={(e) => update(i, { path: e.target.value })}
                />
              </label>
              <label>
                <input
                  type="checkbox"
                  checked={file.executable}
                  onChange={(e) => update(i, { executable: e.target.checked })}
                />{' '}
                Executable
              </label>
              <button
                className="zf-btn"
                onClick={() => set({ ...draft, files: draft.files.filter((_, n) => n !== i) })}
              >
                Remove file
              </button>
            </div>
          ))}
          <p>
            {files.length}/32 files · Encoded request {requestBytes(bundle)} of {bodyLimit} bytes
          </p>
          {errors.length > 0 && (
            <ul>
              {errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
          <button className="zf-btn" disabled={!!errors.length} onClick={() => void build()}>
            Review bundle
          </button>
        </fieldset>
      )}
      {error && <p role="alert">{error}</p>}
      <button
        className="zf-btn"
        disabled={busy}
        onClick={() => {
          reset()
          toggle(false)
        }}
      >
        {published ? 'Close' : 'Discard draft'}
      </button>
    </section>
  )
}
