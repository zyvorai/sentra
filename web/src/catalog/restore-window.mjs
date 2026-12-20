// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { rpo, rto, window, points } = JSON.parse(input)
  const valid = n => Number.isSafeInteger(n) && n >= 0 && n <= 10000000
  if (![rpo,rto,window].every(valid) || !Array.isArray(points) || !points.length || points.length > 500) throw Error('Expected recovery limits and snapshots')
  const rows = points.map(({age, restore, verify, rollback, tested},i) => {
    if (![age,restore,verify,rollback].every(valid) || typeof tested !== 'boolean' || !restore || !verify || !rollback) throw Error('Invalid recovery evidence')
    const issues = []
    if (!tested) issues.push('untested')
    if (age > rpo) issues.push('stale')
    if (restore + verify > rto) issues.push('deadline')
    if (restore + verify + rollback > window) issues.push('rollback')
    return { position:i+1, age, issues }
  })
  const best = rows.filter(r => !r.issues.length).sort((a,b) => a.age-b.age)[0]
  return { preferred:best?.position ?? null, rows }
}
