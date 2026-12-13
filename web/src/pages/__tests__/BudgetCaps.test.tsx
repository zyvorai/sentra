// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, it, expect } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { BudgetCaps } from '../UsagePlanning'
import type { ModelBudgets } from '../../api/agentGateway'

const scope = { scope: 'day', calls: { used: 36, max: 40 }, cost: { used: 1.9, max: null, currency: 'USD' }, fraction: 0.9, reached: false, warn: true }

describe('BudgetCaps', () => {
  it('shows each agent cap with its use and state, and marks a default budget', () => {
    const view: ModelBudgets = { configured: true, currency: 'USD', users: [], agents: [
      { agent: 'researcher', own_budget: true, scopes: [scope] },
      { agent: 'triage', own_budget: false, scopes: [{ ...scope, fraction: 0.1, warn: false }] },
    ] }
    const html = renderToStaticMarkup(<BudgetCaps view={view} />)
    expect(html).toContain('36 of 40')
    expect(html).toContain('90%')
    expect(html).toContain('Near the cap')
    expect(html).toContain('triage (default)')
    expect(html).toContain('Within')
  })

  it('says so when no agent has a budget, and marks a reached cap', () => {
    const none = renderToStaticMarkup(<BudgetCaps view={{ configured: true, agents: [], users: [] }} />)
    expect(none).toContain('No registered agent has a budget.')
    const hit = renderToStaticMarkup(<BudgetCaps view={{ configured: true, users: [], agents: [{ agent: 'a', own_budget: true, scopes: [{ ...scope, reached: true, fraction: 1 }] }] }} />)
    expect(hit).toContain('Reached')
  })
})
