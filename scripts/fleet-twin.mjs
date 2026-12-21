// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Rehearse correlated failures using inventory from independent clusters.
import { dirname, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { loadCouncil } from './incident-council.mjs'
import { simulate } from './incident-twin.mjs'
import { capture, inventory, read } from './kubernetes-twin.mjs'

function check(ok,message) {
  if (!ok) throw Error(message)
}

function fields(obj,keys) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj,k)),
    'Unexpected fleet configuration fields')
}

function label(text) {
  check(typeof text === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/.test(text),
    'Expected a failure zone for each node and addition')
  return text
}

function validate(template,config,live) {
  fields(config,['sites','additionZones','maxAgeSec','maxSkewSec'])
  const {sites,additionZones,maxAgeSec,maxSkewSec} = config
  check(Number.isInteger(maxAgeSec) && maxAgeSec >= 1 && maxAgeSec <= 86400 &&
    Number.isInteger(maxSkewSec) && maxSkewSec >= 0 && maxSkewSec <= maxAgeSec,
    'Invalid freshness thresholds')
  const options = template.plan.options
  check(Array.isArray(sites) && sites.length >= 2 && sites.length <= 5 &&
    sites.length === options.length,'Expected two to five sites')
  const sources = new Set()
  const targets = new Set()
  for (const site of sites) {
    fields(site,live ? ['target','hosts','context'] : ['target','hosts','nodes','pods','capturedAt'])
    const option = options.find(o => o.target === site.target)
    check(option && !targets.has(site.target),'Unknown or repeated site')
    targets.add(site.target)
    check(Array.isArray(site.hosts) && site.hosts.length === option.hosts.length &&
      new Set(site.hosts).size === site.hosts.length && site.hosts.every(h =>
        typeof h === 'string' && h.length && h.trim() === h),'Invalid node mapping')
    if (live) {
      check(typeof site.context === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,255}$/.test(site.context)
        && !sources.has(site.context),'Expected distinct explicit contexts')
      sources.add(site.context)
    } else {
      for (const file of [site.nodes,site.pods]) {
        check(typeof file === 'string' && file.trim() && !sources.has(file),'Missing or repeated input path')
        sources.add(file)
      }
      check(typeof site.capturedAt === 'string' && Number.isFinite(Date.parse(site.capturedAt))
        && new Date(site.capturedAt).toISOString() === site.capturedAt,'Expected UTC capture time with milliseconds')
    }
  }
  check(Array.isArray(additionZones) && additionZones.length === template.additions.length,
    'Specify zones in addition order')
  additionZones.forEach(label)
}

function verifyTimes(times,now,config) {
  const first = Math.min(...times), last = Math.max(...times)
  check(last <= now && now-first <= config.maxAgeSec*1000,'Inventory is stale or future dated')
  check(last-first <= config.maxSkewSec*1000,'Inventory collection skew exceeds limit')
  return {oldestAgeSec:Math.ceil((now-first)/1000),skewSec:Math.ceil((last-first)/1000)}
}

export async function collect(template,config,{live=false,root='.',clock=Date.now,fetchCluster=capture}={}) {
  validate(template,config,live)
  const times = live ? [] : config.sites.map(s => Date.parse(s.capturedAt))
  if (!live) verifyTimes(times,clock(),config)
  const scenario = structuredClone(template)
  const clusters = []
  const identities = new Set()
  const zones = new Set(config.additionZones)
  // Read one cluster at a time to bound retained pod data. Keep only host
  // totals and topology. Never concatenate unqualified pod or node names.
  for (const source of config.sites) {
    let snapshot
    if (live) {
      times.push(clock())
      snapshot = await fetchCluster(source.context)
      times.push(clock())
    } else {
      snapshot = {nodes:await read(resolve(root,source.nodes)),pods:await read(resolve(root,source.pods))}
    }
    const {target,hosts} = source
    const option = scenario.plan.options.find(o => o.target === target)
    const local = {plan:{unit:scenario.plan.unit,options:[option]}}
    const {audit,pending} = inventory(local,{[target]:hosts},snapshot.nodes,snapshot.pods)
    const lookup = new Map()
    for (const node of snapshot.nodes.items) {
      const {uid,name,labels} = node.metadata
      check(typeof uid === 'string' && uid.trim() && !identities.has(uid),
        'Missing or repeated node UID across inventories')
      identities.add(uid)
      lookup.set(name,labels?.['topology.kubernetes.io/zone'])
    }
    for (const row of audit) {
      row.zone = row.reason === 'missing' ? null : label(lookup.get(hosts[row.index]))
      if (row.zone) zones.add(row.zone)
    }
    option.hosts = audit.map(row => row.capacity)
    clusters.push({target,pending,audit})
  }
  check(zones.size <= 16,'At most sixteen failure zones')
  return {scenario,clusters,zones:[...zones].sort(),additionZones:config.additionZones,
    freshness:verifyTimes(times,clock(),config)}
}

// Keep the chosen site through the longest available contiguous stretch.
// Any other feasible first stretch ends no later. Induction gives a minimum
// number of switches in each block of supported intervals.
export function route(intervals,mode) {
  const segments = []
  let switches = 0, singleChoiceMinutes = 0
  const allowed = intervals.map(i => i[mode].sites.filter(s => !s.issues.length).map(s => s.target))
  for (let i=0; i<allowed.length; i++) {
    if (allowed[i].length === 1) singleChoiceMinutes += intervals[i].to-intervals[i].from
  }
  for (let i=0; i<intervals.length;) {
    let target = null, end = i+1
    for (const candidate of allowed[i]) {
      let j = i+1
      while (j < intervals.length && allowed[j].includes(candidate)) j++
      if (!target || j > end) { target = candidate; end = j }
    }
    if (!target) while (end < intervals.length && !allowed[end].length) end++
    if (target && segments.at(-1)?.target) switches++
    segments.push({from:intervals[i].from,to:intervals[end-1].to,target})
    i = end
  }
  return {switches,singleChoiceMinutes,segments}
}

function failure(fleet,kind,name) {
  const scenario = structuredClone(fleet.scenario)
  for (const option of scenario.plan.options) {
    if (kind === 'cluster' && option.target === name) option.networkReady = false
    if (kind === 'zone') {
      const {audit} = fleet.clusters.find(c => c.target === option.target)
      for (const row of audit) if (row.zone === name) option.hosts[row.index].cpu = 0
    }
  }
  if (kind === 'zone') {
    scenario.additions = scenario.additions.filter((_,i) => fleet.additionZones[i] !== name)
  }
  return scenario
}

function summary(result,mode) {
  return {blockedMinutes:result[mode].blockedMinutes,longestBlock:result[mode].longestBlock,
    ...route(result.intervals,mode)}
}

export async function rehearseFleet(fleet,council) {
  const normal = await simulate(fleet.scenario,council)
  const cases = []
  for (const [kind,names] of [['cluster',fleet.clusters.map(c => c.target)],['zone',fleet.zones]]) {
    for (const name of names) {
      const result = await simulate(failure(fleet,kind,name),council)
      cases.push({kind,name,baseline:summary(result,'baseline'),proposed:summary(result,'proposed')})
    }
  }
  cases.sort((a,b) => b.proposed.blockedMinutes-a.proposed.blockedMinutes ||
    b.proposed.longestBlock-a.proposed.longestBlock)
  return {freshness:fleet.freshness,clusters:fleet.clusters,
    scheduled:{baseline:summary(normal,'baseline'),proposed:summary(normal,'proposed')},
    cases,covered:normal.proposed.blockedMinutes === 0 && cases.every(c => !c.proposed.blockedMinutes)}
}

async function main(args) {
  const [template,config,flag] = args
  check(args.length === 2 || (args.length === 3 && flag === '--live'),
    'Expected TEMPLATE FLEET [--live]')
  const council = await loadCouncil()
  const fleet = await collect(await read(template,65536),await read(config,65536),
    {root:dirname(resolve(config)),live:flag === '--live'})
  const report = await rehearseFleet(fleet,council)
  console.log(JSON.stringify(report,null,2))
  process.exitCode = report.covered ? 0 : 1
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error('Fleet rehearsal failed.',error?.constructor === Error && !error.code ?
      error.message : 'Check the template, inventories and fleet configuration.')
    process.exitCode = 2
  })
}
