// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { ToolServer } from '../api/agentGateway'
import { findingText, policySummary, rulesProblem, serverBody, unreachableRules } from './toolRules'

const server: ToolServer = { name: 'files', url: 'https://mcp.example/rpc', credential: 'vault', tools: ['read_file', 'delete_file'], max_calls_per_minute: 30 }

describe('tool rules', () => {
  it('refuses blank and duplicate rules', () => {
    expect(rulesProblem([{ tool: ' ', action: 'deny' }])).toMatch(/needs a tool/)
    expect(rulesProblem([{ tool: 'a', action: 'deny' }, { tool: 'a ', action: 'deny' }])).toMatch(/twice/)
    expect(rulesProblem([{ tool: 'a', action: 'deny' }, { tool: 'a', action: 'require_justification' }])).toBeNull()
  })

  it('keeps everything else about the server when it builds the body', () => {
    const body = serverBody(server, [{ tool: ' delete_* ', action: 'deny' }], true)
    expect(body).toEqual({ url: server.url, credential: 'vault', tools: server.tools, max_calls_per_minute: 30,
      rules: [{ tool: 'delete_*', action: 'deny' }], dry_run: true })
    expect(serverBody({ ...server, rules: [{ tool: 'x', action: 'deny' }], dry_run: true }, [], false)).not.toHaveProperty('rules')
    expect(serverBody(server, [], false)).not.toHaveProperty('dry_run')
  })

  it('keeps a rule’s conditions when it builds the body', () => {
    const rule = { tool: 'a', action: 'require_approval' as const, when: [{ arg: '/amount', op: 'gt', value: 5 }] }
    expect(serverBody(server, [rule], false).rules).toEqual([rule])
    expect(rulesProblem([rule, { tool: 'a', action: 'require_approval' }])).toBeNull()
  })

  it('summarises the policy', () => {
    expect(policySummary(server)).toBe('No per-tool rules')
    expect(policySummary({ ...server, rules: [{ tool: 'x', action: 'deny' }] })).toBe('1 rule, enforced')
    expect(policySummary({ ...server, rules: [{ tool: 'x', action: 'deny' }, { tool: 'y', action: 'deny' }], dry_run: true })).toBe('2 rules, trying out (not enforced)')
  })

  it('spots rules for tools the server never lists', () => {
    expect(unreachableRules(server, [{ tool: 'delete_file', action: 'deny' }, { tool: 'drop_db', action: 'deny' }, { tool: 'x_*', action: 'deny' }])).toEqual(['drop_db'])
  })
})

describe('tool pinning', () => {
  it('sends pin_tools only when it is on, and names what was found', () => {
    const server = { name: 's', url: 'https://x.example', tools: ['a'] }
    expect(serverBody(server, [], false)).not.toHaveProperty('pin_tools')
    expect(serverBody(server, [], false, true)).toMatchObject({ pin_tools: true })
    expect(serverBody({ ...server, pin_tools: true }, [], false)).toMatchObject({ pin_tools: true })
    expect(serverBody({ ...server, pin_tools: true }, [], false, false)).not.toHaveProperty('pin_tools')
    expect(findingText('hidden-characters')).toBe('hidden characters')
    expect(findingText('role-reset')).toBe('role reset')
  })
})
