// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from '@zyvor/sentra-agent'
import { vote, type Envelope } from '../incident-lead/plan'

export default defineAgent({
  async run(ctx) {
    return vote(ctx.input as Envelope, (o, p) => {
      const issues = []
      if (!o.accessReviewed) issues.push('access-review')
      if (!o.networkReady) issues.push('network-readiness')
      if (!o.compatible) issues.push('workload-compatibility')
      if (o.evidenceAgeMin > p.maxAgeMin) issues.push('refresh-evidence')
      return issues
    })
  },
})
