// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { hosts, reservePercent, guest } = JSON.parse(input)
  const valid = n => Number.isSafeInteger(n) && n >= 0 && n <= 1e9
  if (!Array.isArray(hosts) || !hosts.length || hosts.length > 500 || !valid(reservePercent) || reservePercent > 100 ||
      ![guest.cpu,guest.memoryMiB].every(v => valid(v) && v > 0)) throw Error('Invalid fleet sizing inputs')
  const slots = hosts.map(({cpu,memoryMiB,usedCpu,usedMiB}) => {
    if (![cpu,memoryMiB,usedCpu,usedMiB].every(valid) || usedCpu > cpu || usedMiB > memoryMiB) throw Error('Inconsistent host totals')
    const available = (total,used) => Math.max(0, Math.floor(total*(100-reservePercent)/100)-used)
    return Math.min(Math.floor(available(cpu,usedCpu)/guest.cpu), Math.floor(available(memoryMiB,usedMiB)/guest.memoryMiB))
  })
  const total = slots.reduce((a,b) => a+b,0)
  return {slots,total,remainingSpareAfterLargestHostLoss:total-Math.max(...slots)}
}
