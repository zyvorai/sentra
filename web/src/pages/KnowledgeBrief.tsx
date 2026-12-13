// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import { formatBrief, MAX_BRIEF, MAX_SOURCES, moveSource, type Excerpt } from '../lib/brief'
import { keyOf } from '../lib/discovery'

interface Props {
  sources: Excerpt[]
  update: (next: Excerpt[]) => void
}

export default function KnowledgeBrief({ sources, update }: Props) {
  const [question, ask] = useState('')
  const [message, notify] = useState('')
  const brief = formatBrief(question, sources)

  function change(next: Excerpt[]) {
    notify('')
    update(next)
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(brief.text)
      notify('Copied to clipboard.')
    } catch {
      notify('Clipboard unavailable. Select the preview text or download it.')
    }
  }

  function download() {
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([brief.text], { type: 'text/plain;charset=utf-8' }))
    link.download = 'sentra-brief.txt'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 2000)
    notify('Requested a plain text download.')
  }

  return <details className="kb-brief">
    <summary>Review brief ({sources.length} / {MAX_SOURCES})</summary>
    <p>Includes selections across search scopes. Remove secrets and check instructions before sharing.
      Copy and download produce plain text. The encrypted collection excludes this brief.</p>
    <label>Question for the agent
      <textarea className="sn-input" rows={2} maxLength={1000} value={question}
        onChange={e => { ask(e.target.value); notify('') }} />
    </label>
    {sources.map((source, i) => <article key={keyOf(source)}>
      <strong>[{i + 1}] {source.title} · passage {source.part}</strong>
      <textarea className="sn-input" rows={4} aria-label={'Excerpt ' + (i + 1)}
        maxLength={4000} value={source.excerpt}
        onChange={e => change(sources.map(x => x === source ? { ...x, excerpt: e.target.value } : x))} />
      <div className="kb-line">
        <button className="zf-btn" disabled={!i} onClick={() => change(moveSource(sources, i, -1))}>Move up</button>
        <button className="zf-btn" disabled={i === sources.length - 1}
          onClick={() => change(moveSource(sources, i, 1))}>Move down</button>
        <button className="zf-btn" disabled={source.excerpt === source.text}
          onClick={() => change(sources.map(x => x === source ? { ...x, excerpt: x.text } : x))}>Restore original</button>
        <button className="zf-btn" onClick={() => change(sources.filter(x => x !== source))}>Remove</button>
      </div>
    </article>)}
    <details>
      <summary>Preview plain text · {brief.bytes} / {MAX_BRIEF} bytes</summary>
      <pre>{brief.text}</pre>
    </details>
    {brief.error && <p role="alert">{brief.error}</p>}
    <div className="kb-line">
      <button className="zf-btn" disabled={!!brief.error} onClick={copy}>Copy brief</button>
      <button className="zf-btn" disabled={!!brief.error} onClick={download}>Download .txt</button>
      <button className="auth-link" onClick={() => {
        if (window.confirm('Discard the question and all excerpts?')) change([])
      }}>Clear brief</button>
    </div>
    <p role="status">{message}</p>
  </details>
}
