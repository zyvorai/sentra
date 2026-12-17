// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { RunsBars } from './RunsBars'
import type { DayBucket } from '../lib/agentOverview'

const day = (start: number, label: string, completed: number, failed: number, other: number): DayBucket => ({ start, label, completed, failed, other })

describe('RunsBars', () => {
  it('describes the chart in words and lists every day in a table for screen readers', () => {
    const html = renderToStaticMarkup(<RunsBars days={[day(1, 'Mon', 2, 1, 0), day(2, 'Tue', 0, 0, 3)]} />)
    expect(html).toContain('aria-label="6 runs in the last 2 days"')
    expect(html).toContain('<caption>Runs per day</caption>')
    expect(html).toContain('<th scope="row">Mon</th><td>2</td><td>1</td><td>0</td>')
    expect(html).toContain('<th scope="row">Tue</th><td>0</td><td>0</td><td>3</td>')
  })
  it('scales bars to the busiest day and leaves an empty day without a bar segment or a count', () => {
    const html = renderToStaticMarkup(<RunsBars days={[day(1, 'Mon', 4, 0, 0), day(2, 'Tue', 2, 0, 0), day(3, 'Wed', 0, 0, 0)]} />)
    expect(html).toContain('height:100%')
    expect(html).toContain('height:50%')
    expect(html).toContain('height:0%')
    expect(html).not.toContain('title="Wed: 1"')
  })
  it('does not divide by zero when there are no runs', () => {
    expect(renderToStaticMarkup(<RunsBars days={[day(1, 'Mon', 0, 0, 0)]} />)).toContain('0 runs in the last 1 days')
  })
})
