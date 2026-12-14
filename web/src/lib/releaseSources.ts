// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { listSessions } from '../api/agents'
import {
  getHalt, listAgentVersions, listEvalRuns, listEvals, listSchedules, listShadowRuns,
} from '../api/agentGateway'
import { cohort, evalMatrix, manifestChanges, replayEvidence, scheduleImpact, type Snapshot } from './releaseReview'

async function items<T>(request:Promise<{items:T[]}>) {
  try {
    const result = await request
    return Array.isArray(result.items) ? result.items : null
  } catch {
    return null
  }
}

export async function loadRelease(agent:string) {
  const [versions,sessions,sets,runs,replays,schedules,halt] = await Promise.all([
    listAgentVersions(agent),items(listSessions()),items(listEvals()),items(listEvalRuns()),
    items(listShadowRuns(agent)),items(listSchedules()),getHalt().catch(() => null),
  ])
  const records = versions.items.filter(v => v.name === agent && v.version && v.manifest)
  const live = records.find(v => v.version === versions.live)
  if (!live || new Set(records.map(r => r.version)).size !== records.length)
    throw new Error('Ambiguous live version')
  return {live,records,sessions,sets,runs,replays,schedules,halt,now:Date.now()}
}

export type ReleaseData = Awaited<ReturnType<typeof loadRelease>>

export function snapshot(data:ReleaseData, version:string, days:number, required:number):Snapshot | null {
  const {live,records,sessions,sets,runs,replays,schedules,halt,now} = data
  const target = records.find(r => r.version === version)
  if (!target || target.version === live.version) return null
  const missing = []
  if (!sessions) missing.push('sessions')
  if (!sets) missing.push('eval suites')
  if (!runs) missing.push('eval history')
  if (!replays) missing.push('replays')
  if (!schedules) missing.push('schedules')
  if (!halt?.agents) missing.push('pause status')
  return {
    days,required,missing,changes:manifestChanges(live,target),
    paused:halt?.agents ? !!(halt.all || Object.hasOwn(halt.agents,live.name)) : null,
    baseline:sessions && cohort(sessions,live,now,days),
    candidate:sessions && cohort(sessions,target,now,days),
    evals:sets && runs && evalMatrix(sets,runs,live,target,required),
    replay:replays && replayEvidence(replays,live,target),
    schedules:schedules && scheduleImpact(schedules,live.name,now),
  }
}
