// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it, vi } from 'vitest'

vi.mock('./client', async (original) => ({ ...(await original<typeof import('./client')>()), apiGet: vi.fn() }))

import { apiGet } from './client'
import { listFeedback } from './agentGateway'

describe('listFeedback', () => {
  it('returns the list the server sends', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce({ items: [] })
    await expect(listFeedback()).resolves.toEqual({ items: [] })
  })

  it('rejects a response without a list', async () => {
    vi.mocked(apiGet).mockResolvedValueOnce({})
    await expect(listFeedback()).rejects.toThrow('Unexpected response')
  })
})
