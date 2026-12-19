// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
/** Local what-if calculations for the Python SDK's five-round dispatch. */
export type DispatchPolicy = {
  max_cost: number
  max_seconds: number
  min_offers: number
  prefer: 'cost' | 'seconds'
}
export type Quote = { cost: number; seconds: number; declined: boolean }
export const defaultPolicy: DispatchPolicy = {
  max_cost: 300, max_seconds: 900, min_offers: 2, prefer: 'seconds',
}
export const costLimit = 1_000_000_000
export const timeLimit = 86400

function valid(n: number, min: number, max: number) {
  return Number.isInteger(n) && n >= min && n <= max
}

export function policyErrors(policy: DispatchPolicy, workers: number) {
  const errors: string[] = []
  if (!valid(workers, 2, 15)) errors.push('Dispatch needs 2–15 workers in addition to the leader.')
  if (!valid(policy.max_cost, 0, costLimit)) errors.push('Use a whole cost ceiling from 0 to 1,000,000,000.')
  if (!valid(policy.max_seconds, 1, timeLimit)) errors.push('Use a whole time ceiling from 1 to 86,400 seconds.')
  if (!valid(policy.min_offers, 1, workers)) errors.push('Minimum offers must be between one and the worker count.')
  if (!['cost', 'seconds'].includes(policy.prefer)) errors.push('Choose lowest cost or shortest time.')
  return errors
}

export function dispatchSize(workers: number) {
  return { max_rounds: 5, max_sessions: workers + 4, max_messages: 2 * workers + 2 }
}

export function simulate(policy: DispatchPolicy, workers: string[], quotes: Map<string, Quote>) {
  const eligible: string[] = []
  const status = new Map<string, string>()
  const errors = policyErrors(policy, workers.length)
  if (new Set(workers).size !== workers.length) errors.push('Choose distinct workers.')
  for (const name of workers) {
    const quote = quotes.get(name)
    if (quote?.declined) status.set(name, 'Declined')
    else if (!quote || !valid(quote.cost, 0, costLimit) || !valid(quote.seconds, 1, timeLimit)) {
      status.set(name, 'Enter a valid quote')
      errors.push(name + ' needs a quote or decline.')
    } else if (quote.cost > policy.max_cost) status.set(name, 'Over budget')
    else if (quote.seconds > policy.max_seconds) status.set(name, 'Too slow')
    else {
      eligible.push(name)
      status.set(name, 'Eligible')
    }
  }
  const primary = policy.prefer
  const secondary = primary === 'cost' ? 'seconds' : 'cost'
  eligible.sort((a, b) => {
    const x = quotes.get(a)!
    const y = quotes.get(b)!
    // SDK names are ASCII. Locale sorting would change ties for punctuation.
    return x[primary] - y[primary] || x[secondary] - y[secondary] || (a < b ? -1 : a > b ? 1 : 0)
  })
  const winner = !errors.length && eligible.length >= policy.min_offers ? eligible[0] : null
  if (winner) status.set(winner, 'Selected')
  return { status, eligible, winner, errors }
}
