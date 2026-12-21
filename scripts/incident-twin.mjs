// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// A local, minute-resolution model of recovery readiness. Never contacts a cluster.
import { open } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { loadCouncil } from './incident-council.mjs'

function check(ok, message) {
  if (!ok) throw Error(message)
}

function fields(value, keys) {
  check(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k)),
  'Unexpected or missing fields')
}

function integer(value, min, max) {
  check(Number.isSafeInteger(value) && value >= min && value <= max, 'Invalid integer or range')
}

function site(plan, name) {
  const found = plan.options.find(o => o.target === name)
  check(found, 'Unknown site')
  return found
}

// Outage windows are half-open. Rebuild from the original hosts for each
// interval so ending one outage cannot undo a second overlapping outage.
function validate(twin) {
  fields(twin, ['plan','minutes','events','additions'])
  const { plan, minutes, events, additions } = twin
  integer(minutes,1,1440)
  check(Array.isArray(events) && events.length <= 128, 'Expected up to 128 events')
  check(Array.isArray(additions) && additions.length <= 16, 'Expected up to 16 additions')
  const changes = new Set()
  for (const event of events) {
    const { at, kind, target } = event
    integer(at,0,minutes-1)
    if (kind === 'demand') {
      fields(event,['at','kind','replicas'])
      integer(event.replicas,1,100000000)
      check(!changes.has(at),'Ambiguous demand')
      changes.add(at)
      continue
    }
    const option = site(plan,target)
    if (kind === 'snapshot' || kind === 'review') {
      fields(event,['at','kind','target'])
      continue
    }
    check(['network','host','site'].includes(kind),'Unknown event')
    const keys = ['at','until','kind','target']
    if (kind === 'host') {
      keys.push('index')
      integer(event.index,0,option.hosts.length-1)
    }
    fields(event,keys)
    integer(event.until,at+1,minutes)
  }
  for (const addition of additions) {
    fields(addition,['target','host'])
    site(plan,addition.target)
    fields(addition.host,['cpu','memoryMiB','gpu'])
    for (const n of Object.values(addition.host)) integer(n,0,100000000)
  }
}

function project(plan, events, minute) {
  const current = structuredClone(plan)
  for (const option of current.options) {
    option.snapshotAgeMin += minute
    option.evidenceAgeMin += minute
  }
  for (const event of events) {
    if (event.at > minute) break
    if (event.until !== undefined && minute >= event.until) continue
    if (event.kind === 'demand') {
      current.replicas = event.replicas
      continue
    }
    const option = site(current,event.target)
    switch (event.kind) {
      case 'snapshot': option.snapshotAgeMin = minute - event.at; break
      case 'review': option.evidenceAgeMin = minute - event.at; break
      case 'network': option.networkReady = false; break
      case 'site':
        option.networkReady = false
        for (const host of option.hosts) host.cpu = 0
        break
      case 'host': option.hosts[event.index].cpu = 0; break
    }
  }
  return current
}

function boundaries({ plan, events, minutes }) {
  const points = new Set([0, minutes])
  // A limit remains acceptable at equality. Split when the first stale minute begins.
  for (const option of plan.options) {
    points.add(plan.rpoMin - option.snapshotAgeMin + 1)
    points.add(plan.maxAgeMin - option.evidenceAgeMin + 1)
  }
  for (const event of events) {
    points.add(event.at)
    if (event.until !== undefined) points.add(event.until)
    if (event.kind === 'snapshot') points.add(event.at + plan.rpoMin + 1)
    if (event.kind === 'review') points.add(event.at + plan.maxAgeMin + 1)
  }
  return [...points].filter(t => t >= 0 && t <= minutes).sort((a,b) => a-b)
}

function decision(result) {
  const last = result.history.at(-1)
  return result.status === 'supported' ? last.target : null
}

function summarize(intervals, key) {
  let blockedMinutes = 0, longestBlock = 0, streak = 0, switches = 0
  let previous = null
  const siteMinutes = new Map()
  for (const {from,to,[key]: outcome} of intervals) {
    const duration = to-from
    if (outcome.target === null) {
      streak += duration
      blockedMinutes += duration
      longestBlock = Math.max(streak,longestBlock)
    } else {
      streak = 0
      if (previous && previous !== outcome.target) switches++
      previous = outcome.target
      siteMinutes.set(previous,(siteMinutes.get(previous) ?? 0)+duration)
    }
  }
  return {blockedMinutes,longestBlock,switches,siteMinutes:Object.fromEntries(siteMinutes)}
}

async function assess(rehearse, plan) {
  const result = await rehearse(plan)
  const ballots = result.history[0].ballots
  const sites = plan.options.map(({target},index) => ({
    target, issues:ballots.flatMap(b => b.issues[index]),
  }))
  return {target:decision(result),sites}
}

async function sweep(rehearse, plan) {
  const failures = []
  for (const {target, hosts} of plan.options) {
    for (let i = -1; i < hosts.length; i++) {
      const event = {target, at:0, until:1, kind:i < 0 ? 'site' : 'host', index:i}
      const result = await rehearse(project(plan,[event],0))
      failures.push({site:target, host:i < 0 ? null : i, remaining:decision(result)})
    }
  }
  return {blocked:failures.filter(f => !f.remaining).length, failures}
}

export async function simulate(twin, rehearse) {
  // Validate the complete original scenario with the deployed agents before
  // applying any overrides. Never let an event hide invalid input evidence.
  await rehearse(twin.plan)
  validate(twin)
  const expanded = structuredClone(twin.plan)
  for (const {target,host} of twin.additions) site(expanded,target).hosts.push(host)
  await rehearse(expanded)
  const events = twin.events.slice().sort((a,b) => a.at-b.at)
  const points = boundaries(twin)
  const intervals = []
  let recoveredMinutes = 0, lostMinutes = 0
  for (let i = 0; i < points.length-1; i++) {
    const from = points[i], to = points[i+1]
    const before = project(twin.plan,events,from)
    const baseline = await assess(rehearse,before)
    const proposed = await assess(rehearse,project(expanded,events,from))
    if (!baseline.target && proposed.target) recoveredMinutes += to-from
    if (baseline.target && !proposed.target) lostMinutes += to-from
    intervals.push({from,to,replicas:before.replicas,baseline,proposed})
  }
  return {
    minutes:twin.minutes, recoveredMinutes, lostMinutes,
    baseline:summarize(intervals,'baseline'), proposed:summarize(intervals,'proposed'),
    isolatedOutages:{
      baseline:await sweep(rehearse,twin.plan),
      proposed:await sweep(rehearse,expanded),
    },
    intervals,
  }
}

// Exhaustively search small proposals in increasing host count. Each
// subset is checked by the same council against every timeline interval.
export async function minimize(twin, rehearse) {
  const full = await simulate(twin,rehearse)
  if (full.baseline.blockedMinutes === 0) return {status:'covered', indices:[], checked:1}
  // Adding a host cannot reduce N-1 slots. All other votes are independent
  // of host count, so a failed full proposal rules out every subset.
  if (full.proposed.blockedMinutes > 0) {
    return {status:'infeasible', firstBlocked:full.intervals.find(i => !i.proposed.target).from}
  }
  const count = twin.additions.length
  check(count <= 8,'Search supports up to eight additions')
  const sets = []
  for (let mask = 1; mask < (1 << count); mask++) {
    sets.push(twin.additions.map((_,i) => i).filter(i => mask & (1 << i)))
  }
  sets.sort((a,b) => a.length-b.length)
  const events = twin.events.slice().sort((a,b) => a.at-b.at)
  const blocked = full.intervals.filter(i => !i.baseline.target)
  check(sets.length * blocked.length <= 8192,'Reduce additions or timeline for search')
  let checked = 1
  for (const indices of sets) {
    const candidate = structuredClone(twin.plan)
    for (const index of indices) {
      const {target,host} = twin.additions[index]
      site(candidate,target).hosts.push(host)
    }
    checked++
    let covered = true
    for (const {from} of blocked) {
      if (!decision(await rehearse(project(candidate,events,from)))) {
        covered = false
        break
      }
    }
    if (covered) return {status:'covered',indices,checked}
  }
  throw Error('Inconsistent placement evidence')
}

async function readSpec(path) {
  const file = await open(path,'r')
  try {
    const stat = await file.stat()
    check(stat.isFile() && stat.size <= 65536,'Expected a file up to 64 KiB')
    const raw = Buffer.alloc(stat.size)
    const {bytesRead} = await file.read(raw,0,raw.length,0)
    check(bytesRead === stat.size,'Incomplete input')
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))
  } finally {
    await file.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const search = process.argv[3] === '--minimize' && process.argv.length === 4
    check(process.argv.length === 3 || search,'Usage: node scripts/incident-twin.mjs scenario.json [--minimize]')
    const report = await (search ? minimize : simulate)(await readSpec(process.argv[2]),await loadCouncil())
    console.log(JSON.stringify(report,null,2))
    const blocked = search ? report.status === 'infeasible' : report.proposed.blockedMinutes > 0
    process.exitCode = blocked ? 1 : 0
  } catch (error) {
    console.error('Invalid rehearsal:',error.message)
    process.exitCode = 2
  }
}
