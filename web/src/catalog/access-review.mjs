// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { asOf, grants } = JSON.parse(input)
  const valid = n => Number.isSafeInteger(n) && n >= 0
  if (!valid(asOf) || !Array.isArray(grants) || !grants.length || grants.length > 500) throw Error('Expected snapshot time and grants')
  const rows = grants.map(({expires, owner, reviewed, active},i) => {
    if (!(expires === null || valid(expires)) || ![owner,reviewed,active].every(v => typeof v === 'boolean')) throw Error('Invalid grant evidence')
    const issues = []
    if (active) {
      if (!owner) issues.push('unowned')
      if (!reviewed) issues.push('unreviewed')
      if (expires === null) issues.push('no-expiry')
      else if (expires <= asOf) issues.push('expired')
    }
    return {position:i+1,issues}
  })
  return { review:rows.filter(r => r.issues.length) }
}
