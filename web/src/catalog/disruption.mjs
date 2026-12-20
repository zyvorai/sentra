// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { items } = JSON.parse(input)
  if (!Array.isArray(items) || !items.length || items.length > 500) throw Error('Expected Kubernetes disruption budgets')
  const rows = items.map(({metadata, status}, i) => {
    const generation = metadata?.generation
    if (!Number.isSafeInteger(generation) || generation < 1 || status?.observedGeneration !== generation ||
      !Number.isSafeInteger(status.disruptionsAllowed) || status.disruptionsAllowed < 0) return { position:i+1, state:'unknown' }
    return { position:i+1, state:status.disruptionsAllowed ? 'headroom' : 'blocked', allowed:status.disruptionsAllowed }
  })
  return { blocked:rows.filter(r => r.state === 'blocked').length, unknown:rows.filter(r => r.state === 'unknown').length, rows }
}
