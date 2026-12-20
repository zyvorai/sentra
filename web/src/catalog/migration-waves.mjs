// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { sizesGiB, throughputGiBPerHour, windowHours, parallel } = JSON.parse(input)
  const positive = n => Number.isSafeInteger(n) && n > 0 && n <= 1000000
  if (![throughputGiBPerHour, windowHours, parallel].every(positive) || !Array.isArray(sizesGiB) ||
      !sizesGiB.length || sizesGiB.length > 500 || !sizesGiB.every(positive)) throw Error('Expected positive integer sizes, throughput, hours and parallel limit')
  const capacity = throughputGiBPerHour * windowHours
  const waves = [], oversized = []
  for (const { position, size } of sizesGiB.map((size,i) => ({position:i+1,size})).sort((a,b) => b.size-a.size)) {
    if (size > capacity) { oversized.push(position); continue }
    let wave = waves.find(w => w.positions.length < parallel && w.usedGiB + size <= capacity)
    if (!wave) {
      wave = { positions: [], usedGiB: 0 }
      waves.push(wave)
    }
    wave.positions.push(position)
    wave.usedGiB += size
  }
  return { capacityGiB:capacity, waves, oversized }
}
