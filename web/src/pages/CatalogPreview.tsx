// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { useState } from 'react'
import type { Starter } from '../lib/marketplace'
import { previewCatalog } from '../lib/catalogPreview'

export default function CatalogPreview({ item }: { item: Starter }) {
  const [input, edit] = useState(item.sample)
  const [output, show] = useState('')
  const [error, warn] = useState('')
  function change(text:string) {
    edit(text)
    show('')
    warn('')
  }
  function run() {
    try {
      show(previewCatalog(item.id, input))
      warn('')
    } catch (e) {
      show('')
      warn(e instanceof Error ? e.message : 'Preview failed.')
    }
  }
  return <details>
    <summary>Try locally</summary>
    <p>Runs in this tab. Use redacted input up to 32 KiB. The preview does not deploy, send or save your edits.</p>
    <textarea className="sn-input w-full" rows={6} aria-label={'Input for ' + item.title}
      spellCheck={false} value={input} onChange={e => change(e.target.value)}/>
    <div className="market-line">
      <button type="button" className="zf-btn" onClick={run}>Run locally</button>
      <button type="button" className="zf-btn" onClick={() => change(item.sample)}>Reset sample</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {output && <pre>{output}</pre>}
  </details>
}
