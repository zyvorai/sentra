// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ConnectionList } from '../Notes'

describe('ConnectionList', () => {
  it('shows each link, and says in words when the target note is not written yet', () => {
    const html = renderToStaticMarkup(<ConnectionList open={() => {}} rows={[
      { from: 'Alpha', to: 'Beta', exists: true }, { from: 'Alpha', to: 'Ghost', exists: false }]} />)
    expect(html).toContain('Alpha')
    expect(html).toContain('Ghost (no note yet)')
    expect(html.match(/<button/g)).toHaveLength(3)
  })
  it('explains how to make the first link when there are none', () => {
    expect(renderToStaticMarkup(<ConnectionList open={() => {}} rows={[]} />)).toContain('[[Another note]]')
  })
})
