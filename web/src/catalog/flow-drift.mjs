// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { previous, current, minEvents, increasePoints } = JSON.parse(input)
  if (!Number.isSafeInteger(minEvents) || minEvents < 1 || !Number.isFinite(increasePoints) || increasePoints < 0 || increasePoints > 100) throw Error('Invalid sample limits')
  function rate(record) {
    if (![record.allowed,record.denied].every(n => Number.isSafeInteger(n) && n >= 0 && n <= 1e12)) throw Error('Expected flow totals')
    const total = record.allowed + record.denied
    return total >= minEvents ? record.denied * 100 / total : null
  }
  const before = rate(previous), after = rate(current)
  const delta = before === null || after === null ? null : after-before
  return { before, after, increasePoints:delta, state:delta === null ? 'insufficient' : delta > 0 && delta >= increasePoints ? 'review' : 'stable' }
}
