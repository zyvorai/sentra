// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { defineAgent } from '@zyvor/sentra-agent'
import { vote, type Envelope } from '../incident-lead/plan'

export default defineAgent({
  async run(ctx) {
    return vote(ctx.input as Envelope, ({hosts}, {unit, replicas}) => {
      // A replica must fit on one host. Combining spare resources across
      // nodes before rounding would overstate capacity on fragmented hosts.
      const slots = hosts.map(h => Math.min(Math.floor(h.cpu / unit.cpu),
        Math.floor(h.memoryMiB / unit.memoryMiB), unit.gpu ? Math.floor(h.gpu / unit.gpu) : Infinity))
      const total = slots.reduce((sum,n) => sum+n, 0)
      if (total < replicas) return ['insufficient-placement-slots']
      return total - Math.max(...slots) < replicas ? ['single-host-loss'] : []
    })
  },
})
