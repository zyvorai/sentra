// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { TimeSplit, TokenBars } from './RunBreakdown'

describe('TimeSplit', () => {
  it('names every part with its time and share, so colour is not the only signal', () => {
    const html = renderToStaticMarkup(
      <TimeSplit parts={[{ kind: 'model', ms: 4000, share: 0.8, steps: 2 }, { kind: 'tool', ms: 1000, share: 0.2, steps: 1 }]} />,
    )
    expect(html).toContain('aria-label="Time by step kind, 5 s in all"')
    expect(html).toContain('Model')
    expect(html).toContain('4 s · 80%')
    expect(html).toContain('Tool')
    expect(html).toContain('1 s · 20%')
  })
})

describe('TokenBars', () => {
  it('describes the total in words and lists each call in a table', () => {
    const html = renderToStaticMarkup(
      <TokenBars points={[{ key: 'a', label: '1', prompt: 100, completion: 20 }, { key: 'b', label: '2', prompt: 50, completion: 0 }]} />,
    )
    expect(html).toContain('aria-label="170 tokens over 2 model calls"')
    expect(html).toContain('<th scope="row">1</th><td>100</td><td>20</td>')
    expect(html).toContain('height:100%')
    expect(html).toContain('height:')
  })
  it('says "call" for a single call', () => {
    expect(renderToStaticMarkup(<TokenBars points={[{ key: 'a', label: '1', prompt: 5, completion: 5 }]} />)).toContain('over 1 model call"')
  })
})
