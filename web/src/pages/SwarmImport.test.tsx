// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { verifiedPreset } from '../lib/swarmBuilder'
import SwarmImport, { ImportPreview, PinReview } from './SwarmImport'

it('keeps the apply action unavailable before a file is parsed', () => {
  const html = renderToStaticMarkup(<SwarmImport inventory={[]} apply={() => {}}/>)
  expect(html).toContain('128 KiB')
  expect(html).not.toContain('Replace draft')
})

it('identifies reviewers and shows both digests for explicit review', () => {
  const saved = 'a'.repeat(64)
  const live = 'b'.repeat(64)
  const draft = { ...verifiedPreset(), savedPins: { 'dispatch-lead': saved } }
  const inventory = [{ name: draft.leader, version: live.slice(0, 12), digest_sha256: live,
    created_at: '', manifest: { template: 'example' } }]
  const html = renderToStaticMarkup(<ImportPreview draft={draft} inventory={inventory}/>)
  expect(html).toContain('Full task and assignment shared with dispatch-verifier')
  expect(html).toContain('Changed digests · 1')
  expect(html).toContain('Missing or ambiguous deployments')
  const review = renderToStaticMarkup(<PinReview draft={draft} inventory={inventory} change={() => {}}/>)
  expect(review).toContain(saved)
  expect(review).toContain(live)
  expect(review).toContain('Use deployed digest for dispatch-lead')
})
