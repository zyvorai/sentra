// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { verifiedPreset } from '../lib/swarmBuilder'
import SwarmDraftReview from './SwarmDraftReview'

it('labels saved baselines and provides restore and aggregate export for changed drafts', () => {
  const baseline = { ...verifiedPreset(), savedPins: {} }
  const render = (draft: typeof baseline) => renderToStaticMarkup(
    <SwarmDraftReview baseline={baseline} draft={draft} canUndo canRedo={false} act={() => {}}/>)
  expect(render(baseline)).not.toContain('Export all change counts')
  const markup = render({ ...baseline, edges: [] })
  expect(markup).toContain('Restore saved team')
  expect(markup).toContain('12 changes')
  expect(markup).toContain('Highlights only')
  expect(markup).toContain('team-change-counts.json')
})
