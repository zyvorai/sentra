// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { baseMinor, included, extraMinor, usage } = JSON.parse(input)
  const valid = n => Number.isSafeInteger(n) && n >= 0
  if (![baseMinor,included,extraMinor].every(valid) || !Array.isArray(usage) || !usage.length || usage.length > 500 || !usage.every(valid)) throw Error('Expected whole minor units and usage counts')
  let totalMinor = 0
  const tenants = usage.map((units,i) => {
    const extra = Math.max(0, units-included)
    const chargeMinor = baseMinor + extra*extraMinor
    totalMinor += chargeMinor
    if (!valid(totalMinor)) throw Error('Total exceeds integer precision')
    return {position:i+1,extra,chargeMinor}
  })
  return { tenants, totalMinor }
}
