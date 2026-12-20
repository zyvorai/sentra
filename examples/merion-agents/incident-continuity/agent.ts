// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from '@zyvor/sentra-agent'
import { vote, type Envelope } from '../incident-lead/plan'

export default defineAgent({
  async run(ctx) {
    return vote(ctx.input as Envelope, (o, p) => {
      const issues = []
      if (!o.restoreTested) issues.push('restore-untested')
      if (o.snapshotAgeMin > p.rpoMin) issues.push('stale-snapshot')
      const duration = o.restoreMin + o.verifyMin
      if (duration > p.rtoMin) issues.push('recovery-deadline')
      if (duration + o.rollbackMin > p.windowMin) issues.push('rollback-window')
      return issues
    })
  },
})
