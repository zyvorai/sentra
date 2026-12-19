// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { defaultPolicy } from '../lib/dispatchPreview'
import DispatchEditor from './DispatchEditor'

it('renders a local simulator with empty quotes until the example is explicitly loaded', () => {
  const html = renderToStaticMarkup(<DispatchEditor workers={['dispatch-economy', 'dispatch-express']}
    policy={defaultPolicy} change={() => {}}/>)
  expect(html).toContain('Load 100 GiB example')
  expect(html).toContain('Minimum eligible offers')
  expect(html).toContain('Enter a valid quote')
  expect(html).not.toContain('Selected worker')
})

it('keeps example offers out of custom teams', () => {
  const html = renderToStaticMarkup(<DispatchEditor workers={['economy', 'worker']}
    policy={defaultPolicy} change={() => {}}/>)
  expect(html).not.toContain('100 GiB')
  expect(html).toContain('Clear quotes')
})
