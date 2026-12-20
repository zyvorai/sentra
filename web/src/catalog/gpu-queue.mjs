// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
export default function run({ input }) {
  const { free, requests } = JSON.parse(input)
  if (![free,requests].every(a => Array.isArray(a) && a.length > 0 && a.length <= 500 &&
    a.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 65536)) || requests.includes(0)) throw Error('Expected free GPU counts and positive job sizes')
  const jobs = requests.map((size,i) => {
    let best = -1
    for (let h=0; h<free.length; h++) {
      if (free[h] >= size && (best < 0 || free[h] < free[best])) best = h
    }
    if (best === -1) return { position:i+1, wait:free.reduce((a,b) => a+b,0) >= size ? 'fragmented' : 'capacity' }
    free[best] -= size
    return { position:i+1, host:best+1 }
  })
  return { jobs, remaining:free }
}
