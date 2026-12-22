// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Plan one drain at a time using the council's per-site readiness votes.
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadCouncil } from './incident-council.mjs'
import { simulate } from './incident-twin.mjs'
import { collect } from './fleet-twin.mjs'
import { read } from './kubernetes-twin.mjs'

function exact(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k))
}

function validate(policy, targets, minutes) {
  if (!exact(policy,['cooldown','jobs']) || !Number.isInteger(policy.cooldown) ||
      policy.cooldown < 0 || policy.cooldown > minutes || !Array.isArray(policy.jobs) ||
      !policy.jobs.length || policy.jobs.length > 5) throw Error('Invalid maintenance policy')
  const remaining = new Set(targets)
  for (const job of policy.jobs) {
    if (!exact(job,['target','earliest','deadline','duration']) || !remaining.delete(job.target))
      throw Error('Expected unique maintenance jobs for known sites')
    const {earliest,deadline,duration} = job
    if (![earliest,deadline,duration].every(Number.isInteger) || earliest < 0 ||
        deadline > minutes || duration < 1 || earliest + duration > deadline)
      throw Error('Invalid maintenance window')
  }
}

// Merge adjacent intervals independently for each fallback. A change of
// preferred site need not interrupt an otherwise continuous fallback.
function windowsFor(job, intervals, mode) {
  const runs = new Map()
  for (const interval of intervals) {
    const from = Math.max(job.earliest,interval.from)
    const to = Math.min(job.deadline,interval.to)
    if (from >= to) continue
    for (const {target,issues} of interval[mode].sites) {
      if (target === job.target || issues.length) continue
      if (!runs.has(target)) runs.set(target,[])
      const windows = runs.get(target)
      if (windows.at(-1)?.to === from) windows.at(-1).to = to
      else windows.push({from,to,fallback:target})
    }
  }
  const all = [...runs.values()].flat()
  return {target:job.target, longest:Math.max(0,...all.map(w => w.to-w.from)),
    windows:all.filter(w => w.to-w.from >= job.duration).sort((a,b) => a.from-b.from)}
}

function solve({jobs,cooldown}, result, mode) {
  const options = jobs.map(job => windowsFor(job,result.intervals,mode))
  const gaps = result.intervals.filter(i => !i[mode].target).map(({from,to}) => ({from,to}))
  if (gaps.length) return {status:'coverage-gap',gaps,options}
  if (options.some(o => !o.windows.length)) return {status:'no-fallback',options}

  // For the same completed subset an earlier finish dominates a later
  // one: waiting is allowed and cooldown is independent of job order.
  const best = Array(1 << jobs.length)
  best[0] = {finish:0,steps:[]}
  for (let mask=0; mask<best.length; mask++) {
    if (!best[mask]) continue
    const ready = best[mask].finish + (mask ? cooldown : 0)
    for (const [i,{target,duration}] of jobs.entries()) {
      const next = mask | (1 << i)
      if (next === mask) continue
      for (const window of options[i].windows) {
        const from = Math.max(ready,window.from)
        const to = from + duration
        if (to > window.to) continue
        if (!best[next] || to < best[next].finish) {
          const step = {target,from,to,fallback:window.fallback}
          best[next] = {finish:to,steps:[...best[mask].steps,step]}
        }
        break
      }
    }
  }
  const plan = best.at(-1)
  return plan ? {status:'scheduled',...plan,options} : {status:'window-conflict',options}
}

export function schedule(policy,result) {
  validate(policy,result.intervals[0].baseline.sites.map(s => s.target),result.intervals.at(-1).to)
  return {baseline:solve(policy,result,'baseline'),proposed:solve(policy,result,'proposed')}
}

async function main(args) {
  const [template,manifest,file,flag] = args
  if (!(args.length === 3 || (args.length === 4 && flag === '--live')))
    throw Error('Expected TEMPLATE FLEET POLICY [--live]')
  const twin = await read(template,65536)
  const policy = await read(file,65536)
  validate(policy,twin.plan.options.map(o => o.target),twin.minutes)
  const fleet = await collect(twin,await read(manifest,65536),
    {root:dirname(resolve(manifest)),live:flag === '--live'})
  const report = schedule(policy,await simulate(fleet.scenario,await loadCouncil()))
  console.log(JSON.stringify({freshness:fleet.freshness,...report},null,2))
  process.exitCode = report.proposed.status === 'scheduled' ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error('Maintenance planning failed.',error?.constructor === Error && !error.code ?
      error.message : 'Check the template, inventories and maintenance configuration.')
    process.exitCode = 2
  })
}
