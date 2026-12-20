// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// All data is supplied by the operator. No live inventory or credentials.
type Host = { cpu: number; memoryMiB: number; gpu: number }
type Option = {
  target: string
  hosts: Host[]
  snapshotAgeMin: number
  restoreMin: number
  verifyMin: number
  rollbackMin: number
  restoreTested: boolean
  networkReady: boolean
  accessReviewed: boolean
  compatible: boolean
  evidenceAgeMin: number
}
type Plan = {
  replicas: number
  unit: Host
  rpoMin: number
  rtoMin: number
  windowMin: number
  maxAgeMin: number
  options: Option[]
}
function fields(value: unknown, names: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(' ') !== names.split(' ').sort().join(' ') ||
      names.split(' ').some(k => !Object.hasOwn(value, k))) throw Error('Unexpected fields')
}
function number(n: number, min = 0) {
  if (!Number.isSafeInteger(n) || n < min || n > 100000000) throw Error('Invalid quantity')
}
function shape(h: Host, min: number) {
  fields(h, 'cpu memoryMiB gpu')
  number(h.cpu, min)
  number(h.memoryMiB, min)
  number(h.gpu)
}
export function validate(plan: Plan) {
  fields(plan, 'replicas unit rpoMin rtoMin windowMin maxAgeMin options')
  number(plan.replicas, 1)
  shape(plan.unit, 1)
  number(plan.rpoMin)
  number(plan.rtoMin, 1)
  number(plan.windowMin, 1)
  number(plan.maxAgeMin)
  if (!Array.isArray(plan.options) || !plan.options.length || plan.options.length > 5) throw Error('Expected 1–5 options')
  const seen = new Set<string>()
  for (const option of plan.options) {
    fields(option, 'target hosts snapshotAgeMin restoreMin verifyMin rollbackMin restoreTested networkReady accessReviewed compatible evidenceAgeMin')
    if (typeof option.target !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(option.target) || seen.has(option.target)) throw Error('Invalid target')
    seen.add(option.target)
    if (!Array.isArray(option.hosts) || option.hosts.length < 2 || option.hosts.length > 32) throw Error('Expected 2–32 hosts')
    for (const host of option.hosts) shape(host, 0)
    number(option.snapshotAgeMin)
    number(option.restoreMin, 1)
    number(option.verifyMin, 1)
    number(option.rollbackMin, 1)
    number(option.evidenceAgeMin)
    for (const flag of [option.restoreTested, option.networkReady, option.accessReviewed, option.compatible]) {
      if (typeof flag !== 'boolean') throw Error('Expected explicit boolean evidence')
    }
  }
  return plan
}

export type Envelope = {
  council: { phase: string; revision: number }
  messages: { from: string | null; text: string }[]
  state?: string
}

export function vote(input: Envelope, inspect: (option: Option, plan: Plan) => string[]) {
  if (input.council.phase !== 'vote' || input.messages.length !== 1 ||
      input.messages[0].from !== 'incident-lead') throw Error('Missing incident proposal')
  const proposal = JSON.parse(input.messages[0].text)
  fields(proposal, 'plan choice')
  const plan = validate(proposal.plan)
  const choice = proposal.choice
  if (!Number.isInteger(choice) || choice < -1 || choice >= plan.options.length) throw Error('Invalid choice')
  const issues = plan.options.map(o => inspect(o, plan))
  const allowed = issues.flatMap((reasons,i) => reasons.length ? [] : [i])
  return { vote: allowed.includes(choice) ? 'support' : 'challenge', reason: JSON.stringify({allowed, issues}) }
}
