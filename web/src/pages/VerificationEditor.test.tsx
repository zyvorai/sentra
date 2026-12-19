// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { panel } from '../lib/dispatchVerification'
import VerificationEditor from './VerificationEditor'

it('warns about evidence visibility and only offers corrections when enabled', () => {
  const render = (revisions: number) => renderToStaticMarkup(
    <VerificationEditor peers={['audit', 'worker']} policy={{ ...panel(['audit']), revisions }} change={() => {}}/>)
  const html = render(1)
  expect(html).toContain('full task')
  expect(html).toContain('Require approval from audit')
  expect(html).not.toContain('Require approval from worker')
  expect(html).toContain('Try sample votes')
  expect(html).toContain('Request correction')
  expect(render(0)).not.toContain('Request correction')
})
