// Copyright 2027 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useState } from 'react'
import { publishChangeset, retryApply, type GitPublication, type PublishableChangesets } from '../../api/agents'
import { useToastContext } from '../../contexts/ToastContext'
import { toastFailure } from '../../utils/toastError'
import { Card } from '../ui'

/** The diff of a pending publication, or the text of a pending review: what a person reads before approving it. */
export function GitPublishPreview({ preview, wrap = false }: { preview: unknown; wrap?: boolean }) {
  const fields = (preview as { fields?: Array<{ label: string; value: string }> } | null | undefined)?.fields
  if (!Array.isArray(fields)) {
    return <p className="mt-2 text-xs text-[var(--zf-danger-text)]">{wrap ? 'The review text' : 'The diff'} is not available, so there is nothing to review.</p>
  }
  return (
    <div className="mt-3 space-y-2 text-xs" data-testid="git-publish-preview">
      {fields.map((f) => (
        <div key={f.label}>
          <div className="text-[var(--zf-muted)]">{f.label}</div>
          <pre
            tabIndex={0}
            aria-label={f.label}
            className={`max-h-80 overflow-auto ${wrap ? 'whitespace-pre-wrap break-words' : 'whitespace-pre'} rounded-lg border border-[var(--zf-hairline)] bg-[var(--zf-canvas)] px-3 py-2 font-mono`}
          >
            {f.value}
          </pre>
        </div>
      ))}
    </div>
  )
}

function state(p: GitPublication): string {
  if (p.published) return 'published'
  if (p.apply_error) return 'failed'
  if (p.status === 'pending') return 'waiting for approval'
  return p.status === 'approved' ? 'publishing' : p.status
}

/** Applied changesets of a session, with their publications and a form to publish one that has none waiting. */
export function GitPublishCard({
  sessionId,
  data,
  onChanged,
}: {
  sessionId: string
  data: PublishableChangesets
  onChanged: () => void
}) {
  const toast = useToastContext()
  const [remote, setRemote] = useState('')
  const [titles, setTitles] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const target = data.remotes.some((r) => r.name === remote) ? remote : (data.remotes[0]?.name ?? '')
  const anyPublication = data.changesets.some((c) => c.publications.length > 0)
  if (data.changesets.length === 0 || (data.remotes.length === 0 && !anyPublication)) return null

  const act = async (work: () => Promise<unknown>, done: string, failed: string) => {
    setBusy(true)
    try {
      await work()
      toast.success(done)
    } catch (e) {
      toastFailure(toast, failed, e)
    } finally {
      setBusy(false)
      onChanged()
    }
  }

  // Card passes no attributes through, so the test id sits on a wrapper.
  return (
    <div data-testid="git-publish">
      <Card className="p-4 space-y-3 text-sm">
        <h2 className="text-base font-semibold text-[var(--zf-ink)]">Publish to Git</h2>
        <p className="text-xs text-[var(--zf-muted)]">
          Commits an applied changeset on the host and asks for approval of the diff. Nothing is pushed until that is approved.
        </p>
        {data.blocked && <p className="text-xs text-[var(--zf-muted)]">Nothing new can be published: {data.blocked}.</p>}
        {!data.blocked && data.remotes.length > 0 && (
          <label className="block text-xs">
            Remote
            <select className="zf-input mt-1 w-full" value={target} onChange={(e) => setRemote(e.target.value)}>
              {data.remotes.map((r) => (
                <option key={r.name} value={r.name}>
                  {r.name} ({r.repo ? `${r.repo}, draft pull request into ${r.base}` : `push only, from ${r.base}`})
                </option>
              ))}
            </select>
          </label>
        )}
        {data.changesets.map((c) => {
          const open = c.publications.some(
            (p) => p.remote === target && (p.status === 'pending' || p.status === 'approved'),
          )
          return (
            <div key={c.changeset_id} className="border-t border-[var(--zf-hairline)] pt-3 space-y-2">
              <code className="block break-all font-mono text-xs">{c.command || c.changeset_id}</code>
              {c.publications.map((p) => (
                <div key={p.approval_id} className="text-xs">
                  {p.remote} · <code className="font-mono">{p.branch}</code> · {state(p)}
                  {p.pull_request_url && /^https?:\/\//.test(p.pull_request_url) && (
                    <>
                      {' '}· <a className="underline!" href={p.pull_request_url} target="_blank" rel="noreferrer">Draft pull request</a>
                    </>
                  )}
                  {p.apply_error && !p.published && (
                    <div className="text-[var(--zf-danger-text)]">
                      {p.apply_error}{' '}
                      <button
                        type="button"
                        className="zf-btn zf-btn-ghost zf-btn-sm"
                        disabled={busy}
                        onClick={() => void act(() => retryApply(p.approval_id), 'Published', 'Retry failed')}
                      >
                        Retry publish
                      </button>
                    </div>
                  )}
                </div>
              ))}
              {!data.blocked && data.remotes.length > 0 && !open && (
                <div className="flex gap-2">
                  <input
                    className="zf-input min-w-0 flex-1 text-xs"
                    placeholder="title (optional)"
                    aria-label={`Title for changeset ${c.changeset_id}`}
                    maxLength={200}
                    value={titles[c.changeset_id] ?? ''}
                    onChange={(e) => setTitles({ ...titles, [c.changeset_id]: e.target.value })}
                  />
                  <button
                    type="button"
                    className="zf-btn zf-btn-primary zf-btn-sm"
                    disabled={busy}
                    onClick={() =>
                      void act(
                        () =>
                          publishChangeset(sessionId, c.changeset_id, {
                            remote: target,
                            title: titles[c.changeset_id]?.trim() || undefined,
                          }),
                        'Review the diff under Approval',
                        'Publish failed',
                      )
                    }
                  >
                    Publish…
                  </button>
                </div>
              )}
            </div>
          )
        })}
      </Card>
    </div>
  )
}
