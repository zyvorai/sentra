// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { SecondOpinionView } from '../SecondOpinion'
import type { SecondOpinion } from '../../api/agents'

const base: SecondOpinion = { approval_id: 'a', model: 'other-vendor-model', score: 0.2, verdict: 'concern', reason: 'unrelated host', at: '2026-12-16T10:00:00Z' }

describe('SecondOpinionView', () => {
  it('says what was found, who said it, and that it is only advice', () => {
    const html = renderToStaticMarkup(<SecondOpinionView opinion={base} />)
    expect(html).toContain('Concern')
    expect(html).toContain('sn-pill-bad')
    expect(html).toContain('other-vendor-model')
    expect(html).toContain('advice only')
    expect(html).toContain('unrelated host')
  })

  it('uses a different word and tone for each verdict, never colour alone', () => {
    const ok = renderToStaticMarkup(<SecondOpinionView opinion={{ ...base, verdict: 'looks_routine' }} />)
    expect(ok).toContain('Looks routine')
    expect(ok).toContain('sn-pill-ok')
    const unsure = renderToStaticMarkup(<SecondOpinionView opinion={{ ...base, verdict: 'unsure' }} />)
    expect(unsure).toContain('Unsure')
    expect(unsure).toContain('sn-pill-idle')
  })

  it('copes with no reason and an unknown verdict from a newer host', () => {
    const html = renderToStaticMarkup(<SecondOpinionView opinion={{ ...base, reason: '', verdict: 'novel' as never }} />)
    expect(html).toContain('novel')
    expect(html).toContain('advice only.')
  })
})
