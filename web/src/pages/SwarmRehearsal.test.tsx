// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { preset } from '../lib/swarmBuilder'
import SwarmRehearsal from './SwarmRehearsal'

it('labels offline plans and identifies disabled routes without asking for payloads', () => {
  const draft = { ...preset(false), edges: [] }
  const html = renderToStaticMarkup(<SwarmRehearsal draft={draft} ready={false}/>)
  expect(html).toContain('Draft only')
  expect(html).toContain('Missing permission from swarm-lead')
  expect(html).toContain('Try cutover exchange')
  expect(html).toContain('Plan round 1 of 4')
  expect(html).not.toContain('textarea')
})
