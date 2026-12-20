// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from '@zyvor/sentra-agent'
import { validate, type Envelope } from './plan'

export default defineAgent({
  async run(ctx) {
    const { messages, state, council } = ctx.input as Envelope
    if (council.phase !== 'propose') throw Error('Expected proposal turn')
    if (council.revision === 0) {
      if (messages.length !== 1 || messages[0].from !== null) throw Error('Expected operator evidence')
      const plan = validate(JSON.parse(messages[0].text))
      const proposal = JSON.stringify({plan, choice:0})
      if (new TextEncoder().encode(proposal).length > 4095) throw Error('Shorten the scenario')
      return { proposal }
    }
    if (council.revision !== 1 || !state) throw Error('Unexpected revision')
    const plan = validate(JSON.parse(state).plan)
    const missing = new Set(['incident-capacity', 'incident-continuity', 'incident-policy'])
    let remaining = plan.options.map((_,i) => i).slice(1)
    for (const m of messages) {
      if (!m.from || !missing.delete(m.from)) throw Error('Unexpected reviewer')
      const { allowed } = JSON.parse(JSON.parse(m.text).reason)
      if (!Array.isArray(allowed) || allowed.some(i => !Number.isInteger(i) || i < 0 || i >= plan.options.length)) {
        throw Error('Invalid reviewer options')
      }
      remaining = remaining.filter(i => allowed.includes(i))
    }
    if (missing.size) throw Error('Incomplete council')
    // -1 requires human review, even if a reviewer supported another choice.
    return { proposal: JSON.stringify({plan, choice: remaining[0] ?? -1}) }
  },
})
