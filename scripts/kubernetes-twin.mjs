// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Read-only inventory adapter. Never persist or print raw Kubernetes objects.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { open } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { loadCouncil } from './incident-council.mjs'
import { simulate, minimize } from './incident-twin.mjs'

function check(ok, message) {
  if (!ok) throw Error(message)
}

const gpu = 'nvidia.com/gpu'
const units = { '':1n, k:1000n, M:10n**6n, G:10n**9n, T:10n**12n,
  Ki:1024n, Mi:1024n**2n, Gi:1024n**3n, Ti:1024n**4n }
const fractions = { m:1000n, u:1000000n, n:1000000000n }

// Work in millicores, bytes, GPU devices and pod slots. Never round a
// request down or allocatable up, including fractional decimal memory.
export function quantity(raw, key, request = true) {
  const text = typeof raw === 'number' && Number.isSafeInteger(raw) ? String(raw) : raw
  check(typeof text === 'string' && text.length <= 40,'Invalid resource quantity')
  const match = /^(\d+)(?:\.(\d{1,9}))?(Ki|Mi|Gi|Ti|k|M|G|T|m|u|n)?$/.exec(text)
  check(match,'Unsupported resource quantity')
  const [,whole,part='',suffix=''] = match
  const numerator = BigInt(whole+part) * (units[suffix] ?? 1n) * (key === 'cpu' ? 1000n : 1n)
  const denominator = 10n ** BigInt(part.length) * (fractions[suffix] ?? 1n)
  if (key === gpu || key === 'pods') check(numerator % denominator === 0n,'Fractional device or pod count')
  return (numerator + (request ? denominator-1n : 0n)) / denominator
}

const max = (a,b) => a > b ? a : b
const min = (a,b) => a < b ? a : b
function resourceMap(value) {
  check(value === undefined || (value && typeof value === 'object' && !Array.isArray(value)),
    'Invalid resource map')
}

function requested(resources, key) {
  resourceMap(resources)
  resourceMap(resources?.requests)
  resourceMap(resources?.limits)
  return quantity(resources?.requests?.[key] ?? resources?.limits?.[key] ?? '0',key)
}

function reservation(pod, key) {
  const {spec,status} = pod
  resourceMap(spec.overhead)
  const statuses = [...(status?.containerStatuses ?? []), ...(status?.initContainerStatuses ?? [])]
  function demand(container) {
    const active = statuses.find(s => s.name === container.name)
    resourceMap(active?.allocatedResources)
    return max(requested(container.resources,key),max(
      quantity(active?.allocatedResources?.[key] ?? '0',key),
      requested(active?.resources,key)))
  }
  const steady = spec.containers.reduce((sum,c) => sum+demand(c),0n)
  let sidecars = 0n, peak = 0n
  for (const init of spec.initContainers ?? []) {
    const need = demand(init)
    peak = max(peak,sidecars+need)
    if (init.restartPolicy === 'Always') sidecars += need
  }
  return max(max(steady+sidecars,peak),requested(spec.resources,key)) +
    quantity(spec.overhead?.[key] ?? '0',key)
}

function unavailable(node) {
  if (!node) return 'missing'
  if (node.metadata.deletionTimestamp || node.spec?.unschedulable) return 'draining'
  if (!node.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True')) return 'not-ready'
  if (node.spec?.taints?.some(t => ['NoSchedule','NoExecute'].includes(t.effect))) return 'tainted'
  return null
}

function host(node, pods, unit) {
  const reason = unavailable(node)
  if (reason) return {capacity:{cpu:0,memoryMiB:0,gpu:0},reason}
  const available = node.status.allocatable
  check(available?.cpu != null && available.memory != null && available.pods != null,
    'Incomplete node allocatable')
  const free = key => max(0n,quantity(available[key] ?? '0',key,false) -
    pods.reduce((sum,pod) => sum+reservation(pod,key),0n))
  const slots = max(0n,quantity(available.pods,'pods',false)-BigInt(pods.length))
  const cpu = min(free('cpu')/1000n,slots*BigInt(unit.cpu))
  return {capacity:{cpu:Number(cpu),memoryMiB:Number(free('memory')/1048576n),gpu:Number(free(gpu))},
    reason:slots === 0n ? 'pod-limit' : null}
}

function items(list, kind) {
  check(list?.apiVersion === 'v1' && [kind+'List','List'].includes(list.kind) &&
    Array.isArray(list.items) && !list.metadata?.continue,'Expected complete v1 '+kind+' list')
  return list.items
}

export function inventory(template, mapping, nodes, pods) {
  const scenario = structuredClone(template)
  const {options,unit} = scenario.plan
  check(Number.isSafeInteger(unit.cpu) && unit.cpu > 0,'Invalid replica CPU')
  check(mapping && typeof mapping === 'object' && !Array.isArray(mapping) &&
    Object.keys(mapping).length === options.length,'Map every site exactly once')
  const byName = new Map()
  for (const node of items(nodes,'Node')) {
    const name = node.metadata?.name
    check(typeof name === 'string' && name && !byName.has(name),'Missing or duplicate node name')
    check(!node.kind || node.kind === 'Node','Expected node object')
    byName.set(name,node)
  }
  const assigned = new Map()
  let pending = 0
  for (const pod of items(pods,'Pod')) {
    check(!pod.kind || pod.kind === 'Pod','Expected pod object')
    check(Array.isArray(pod.spec?.containers) && pod.spec.containers.length,'Invalid pod specification')
    if (['Succeeded','Failed'].includes(pod.status?.phase)) continue
    const name = pod.spec.nodeName
    if (!name) { pending++; continue }
    if (!assigned.has(name)) assigned.set(name,[])
    assigned.get(name).push(pod)
  }
  const seen = new Set(), audit = []
  for (const option of options) {
    const names = mapping[option.target]
    check(Object.hasOwn(mapping,option.target) && Array.isArray(names) &&
      names.length === option.hosts.length,'Map every host index explicitly')
    option.hosts = names.map((name,index) => {
      check(typeof name === 'string' && name.trim() === name && name && !seen.has(name),
        'Invalid or reused node mapping')
      seen.add(name)
      const bound = assigned.get(name) ?? []
      const {capacity,reason} = host(byName.get(name),bound,unit)
      audit.push({target:option.target,index,activePods:bound.length,reason,capacity})
      return capacity
    })
  }
  check(audit.some(row => row.reason !== 'missing'),'No mapped nodes in inventory')
  return {scenario,audit,pending}
}

const limit = 64*1024*1024
function decode(raw) {
  try {
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw))
  } catch {
    throw Error('Invalid inventory or configuration JSON')
  }
}

export async function read(path, bound = limit) {
  const file = await open(path,'r')
  try {
    const stat = await file.stat()
    check(stat.isFile() && stat.size <= bound,'File missing or oversized')
    const buffer = Buffer.alloc(stat.size)
    const {bytesRead} = await file.read(buffer,0,stat.size,0)
    check(bytesRead === stat.size,'Incomplete inventory')
    return decode(buffer)
  } finally {
    await file.close()
  }
}

export async function capture(context, execute = promisify(execFile)) {
  check(typeof context === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,255}$/.test(context),
    'Specify an explicit Kubernetes context')
  async function get(resource) {
    const args = ['--context='+context,'--request-timeout=20s','get',resource,'-o','json']
    if (resource === 'pods') args.push('--all-namespaces')
    try {
      const {stdout} = await execute('kubectl',args,{timeout:30000,maxBuffer:limit,encoding:'buffer'})
      return decode(stdout)
    } catch {
      throw Error('Cannot read Kubernetes '+resource+' list')
    }
  }
  const [nodes,pods] = await Promise.all([get('nodes'),get('pods')])
  return {nodes,pods}
}

async function main(args) {
  const search = args.at(-1) === '--minimize'
  if (search) args.pop()
  const [template,mapping,mode,first,second] = args
  check((mode === '--context' && args.length === 4) || (mode === '--files' && args.length === 5),
    'Expected TEMPLATE MAP (--context NAME | --files NODES PODS) [--minimize]')
  const spec = await read(template,65536)
  const names = await read(mapping,65536)
  const {nodes,pods} = mode === '--context' ? await capture(first) :
    {nodes:await read(first),pods:await read(second)}
  const {scenario,audit,pending} = inventory(spec,names,nodes,pods)
  const report = await (search ? minimize : simulate)(scenario,await loadCouncil())
  console.log(JSON.stringify({source:mode.slice(2),pending,audit,report},null,2))
  const blocked = search ? report.status === 'infeasible' : report.proposed.blockedMinutes > 0
  process.exitCode = blocked ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    // Raw objects and kubectl errors can contain credentials or application data.
    console.error('Kubernetes rehearsal failed.',error instanceof Error &&
      error.constructor === Error && !error.code ? error.message : 'Check files and inventory shape.')
    process.exitCode = 2
  })
}
