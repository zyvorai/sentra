// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { OutcomeDots } from './OutcomeDots'

describe('OutcomeDots', () => {
  it('draws one mark per run, in order, and says the totals in words', () => {
    const html = renderToStaticMarkup(<OutcomeDots history={{ dots: ['ok', 'failed', 'live', 'stopped'], completed: 1, failed: 1 }} />)
    const marks = [...html.matchAll(/sn-dot-mark-(\w+)/g)].map((m) => m[1])
    expect(marks).toEqual(['ok', 'failed', 'live', 'stopped'])
    expect(html).toContain('Last 4 runs: 1 completed, 1 failed')
  })
  it('says "run" for a single run', () => {
    expect(renderToStaticMarkup(<OutcomeDots history={{ dots: ['ok'], completed: 1, failed: 0 }} />)).toContain('Last 1 run: 1 completed, 0 failed')
  })
})
