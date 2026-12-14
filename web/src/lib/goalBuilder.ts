// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Goal } from '../api/agentGateway'
import { attemptLimit } from './goals'

export interface DraftStep {
  title:string
  detail:string
  reason:string
  approval:boolean
  input:string
}

export interface Draft {
  title:string
  description:string
  agent:string
  attempts:string
  steps:DraftStep[]
}

export interface PlanRequest {
  title:string
  description:string
  agent:string
  max_attempts:number
  autorun:false
  plan:Array<{
    title:string
    detail?:string
    requires_approval:boolean
    approval_reason?:string
    input?:unknown
  }>
}

export const maxSteps = 20
export const maxInput = 16384
export const maxFile = 1024*1024
export const bytes = (text:string) => new TextEncoder().encode(text).length

export function step(title='',detail='',reason=''):DraftStep {
  return {title,detail,reason,approval:!!reason,input:''}
}

export function blank():Draft {
  return {title:'',description:'',agent:'',attempts:'3',steps:[step()]}
}

export const templates = [
  {
    title:'Reconcile records',
    steps:[
      step('Collect records','Identify source periods and count records.'),
      step('Check totals','Compare amounts and flag duplicates or missing references.'),
      step('Review discrepancies','Summarize exceptions without changing records.','Confirm the reconciliation findings.'),
    ],
  },
  {
    title:'Investigate a service incident',
    steps:[
      step('Establish impact','List affected services and observation times.'),
      step('Build a timeline','Separate observations from possible explanations.'),
      step('Propose recovery options','Include risks and rollback conditions.','Review recovery options before preparing the handoff.'),
      step('Prepare a handoff','Draft an owner checklist. Do not execute changes.'),
    ],
  },
  {
    title:'Review a document',
    steps:[
      step('Identify key claims','Record section and page references.'),
      step('Check evidence','List unsupported claims and contradictory passages.'),
      step('Draft a review','Include unresolved questions and references.','Review the draft for accuracy.'),
    ],
  },
]

export function copyGoal(goal:Goal):Draft {
  // Only copy authored fields from the established plan. Do not copy
  // operator bindings, proposals, runtime state or historical JSON inputs.
  return {
    title:goal.title+' (copy)',description:goal.description ?? '',agent:goal.agent,
    attempts:String(goal.max_attempts ?? 3),
    steps:goal.plan.map(s => step(s.title,'',s.requires_approval ? s.approval_reason ?? '' : ''))
      .map((s,i) => ({...s,approval:!!goal.plan[i].requires_approval})),
  }
}

export function rearrange(steps:DraftStep[],index:number,action:'up'|'down'|'duplicate'|'remove') {
  const list = [...steps]
  const item = list[index]
  if (!item) return steps
  if (action==='duplicate') {
    if (steps.length>=maxSteps) return steps
    list.splice(index+1,0,{...item})
  } else if (action==='remove') list.splice(index,1)
  else {
    const to = index+(action==='up' ? -1 : 1)
    if (!list[to]) return steps
    list.splice(index,1)
    list.splice(to,0,item)
  }
  return list
}

function parseValue(raw:string):unknown {
  return JSON.parse(raw,(_,value) => {
    if (typeof value==='number' && (!Number.isFinite(value) ||
      (Number.isInteger(value) && !Number.isSafeInteger(value)))) throw new Error('Use strings for large identifiers')
    return value
  })
}

export function inspect(draft:Draft) {
  const errors:string[] = []
  const warnings:string[] = []
  const attempts = attemptLimit(draft.attempts)
  if (!draft.title.trim()) errors.push('Enter a goal title.')
  if (!draft.agent.trim()) errors.push('Choose an agent.')
  if (!attempts) errors.push('Choose 1 to 10 attempts per step.')
  if (!draft.steps.length || draft.steps.length>maxSteps) errors.push('Include 1 to 20 steps.')
  const names = new Set<string>()
  let inputBytes = 0
  const plan = draft.steps.map((s,i) => {
    const label = 'Step '+(i+1)
    const title = s.title.trim()
    if (!title) errors.push(label+' needs a title.')
    const key = title.toLowerCase()
    if (title && names.has(key)) warnings.push(label+' repeats an earlier title.')
    names.add(key)
    const result:PlanRequest['plan'][number] = {title,requires_approval:s.approval}
    if (s.detail.trim()) result.detail = s.detail.trim()
    if (s.approval && s.reason.trim()) {
      if ([...s.reason.trim()].length>240) errors.push(label+' approval reason exceeds 240 characters.')
      result.approval_reason = s.reason.trim()
    }
    if (s.input.trim()) {
      try {
        result.input = parseValue(s.input)
        if (result.input===null) errors.push(label+' needs a non-null value or a blank input.')
        const size = bytes(JSON.stringify(result.input))
        inputBytes += size
        if (size>maxInput) errors.push(label+' input exceeds 16 KiB.')
      } catch {
        errors.push(label+' needs valid JSON with finite numbers. Quote large integer identifiers.')
      }
    }
    return result
  })
  const request:PlanRequest|null = errors.length || !attempts ? null : {
    title:draft.title.trim(),description:draft.description.trim(),agent:draft.agent.trim(),
    max_attempts:attempts,autorun:false,plan,
  }
  return {request,errors,warnings,inputBytes,approvals:plan.filter(s => s.requires_approval).length,
    sessions:attempts ? plan.length*attempts : null}
}

const schema = 'sentra.goal-template.v1'
export function encodeTemplate(draft:Draft) {
  return JSON.stringify({schema,title:draft.title,description:draft.description,agent:draft.agent,
    attempts:draft.attempts,steps:draft.steps.map(s => ({
      title:s.title,detail:s.detail,approval:s.approval,reason:s.approval?s.reason:'',
    }))},null,2)
}

function fields(value:unknown,keys:string[]):Record<string,unknown> {
  if (!value || typeof value!=='object' || Array.isArray(value) ||
    Object.keys(value).some(k => !keys.includes(k))) throw new Error('Unexpected template fields.')
  return value as Record<string,unknown>
}

function text(value:unknown) {
  if (typeof value!=='string') throw new Error('Expected a text field.')
  return value
}

export function decodeTemplate(raw:string):Draft {
  if (bytes(raw)>maxFile) throw new Error('File exceeds 1 MiB.')
  const v = fields(JSON.parse(raw),['schema','title','agent','description','attempts','steps'])
  if (v.schema!==schema || !Array.isArray(v.steps) || !v.steps.length || v.steps.length>maxSteps ||
    !attemptLimit(text(v.attempts))) throw new Error('Invalid goal template.')
  return {
    title:text(v.title),agent:text(v.agent),description:text(v.description),attempts:text(v.attempts),
    steps:v.steps.map(value => {
      const s = fields(value,['title','detail','approval','reason'])
      if (typeof s.approval!=='boolean') throw new Error('Invalid approval flag.')
      return {title:text(s.title),detail:text(s.detail),reason:text(s.reason),approval:s.approval,input:''}
    }),
  }
}
