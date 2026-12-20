// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { blank } from './swarmBuilder'
import type { Conversation } from './swarmMonitor'
import { rehearse, type Step } from './swarmRehearsal'
import { capture, parseScenarios, serializeScenarios, type Scenario } from './swarmScenarios'

type Turn = Conversation['turns'][number]
type Reader = (id: string, signal: AbortSignal) => Promise<unknown>

export function canCapture(run: Conversation) {
  return !!run.candidate && !run.hasDispatch && run.agents.length >= 2 &&
    run.turns.every(t => t.state === 'completed' && !t.council)
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Cannot reconcile conversation')
}

function record(v: unknown): asserts v is Record<string, unknown> {
  check(v && typeof v === 'object' && !Array.isArray(v))
}

function bounded(v: unknown, limit: number) {
  check(typeof v === 'string' && v.trim() && new TextEncoder().encode(v).length <= limit)
}

// Match each sender's output in delivery order within each recipient.
// The relative order of different senders need not match the monitor sort.
function reconcile(turn: Turn, next: Turn[], result: unknown, finish: boolean) {
  record(result)
  if (finish && turn.agent === turn.leader) {
    check(Object.keys(result).length === 1)
    bounded(result.final, 16384)
    return false
  }
  check(Object.keys(result).every(k => k === 'messages' || k === 'state'))
  const retain = Object.hasOwn(result, 'state')
  if (retain) bounded(result.state, 4096)
  const expected = new Map(next.map(t => [t.agent, t.messages.filter(m => m.from === turn.agent)]))
  check(Array.isArray(result.messages) && result.messages.length <= 240)
  for (const m of result.messages) {
    record(m)
    check(Object.keys(m).length === 2 && typeof m.to === 'string')
    bounded(m.text, 4096)
    check(expected.get(m.to)?.shift()?.text === m.text)
  }
  check([...expected.values()].every(queue => !queue.length))
  return retain
}

export function appendTests(existing: Scenario[], incoming: Scenario[]) {
  return parseScenarios(serializeScenarios([...existing, ...incoming]))
}

export async function captureRun(run: Conversation, read: Reader, signal: AbortSignal) {
  check(canCapture(run))
  const steps: Step[] = run.rounds.map(([round]) => ({
    messages: [], retain: [], finish: round === run.latest,
  }))
  for (const turn of run.turns) {
    if (turn.round === 1) continue
    const messages = steps[turn.round - 2].messages
    for (const { from } of turn.messages) {
      check(from)
      const pair = messages.find(m => m.from === from && m.to === turn.agent)
      if (pair) pair.count++
      else messages.push({ from, to: turn.agent, count: 1 })
    }
  }

  // Keep only retention decisions between reads. Cancel sibling requests
  // immediately on a malformed result or an unavailable event stream.
  const stop = new AbortController()
  const combined = AbortSignal.any([signal, stop.signal])
  const pending = run.turns.values()
  async function worker() {
    for (const turn of pending) {
      combined.throwIfAborted()
      const step = steps[turn.round - 1]
      const result = await read(turn.id, combined)
      combined.throwIfAborted()
      if (reconcile(turn, run.rounds[turn.round]?.[1] ?? [], result, step.finish)) {
        step.retain.push(turn.agent)
      }
    }
  }
  try {
    await Promise.all(Array.from({ length: 4 }, worker))
  } finally {
    stop.abort()
  }
  for (const step of steps) step.retain.sort()
  const team = {
    ...blank, members: run.agents, leader: run.leader,
    edges: [...new Set(run.turns.flatMap(t => t.peers.map(p => t.agent + ':' + p)))],
    budget: { ...blank.budget, max_rounds: 32, max_sessions: 128, max_messages: 512 },
  }
  const replay = rehearse(team, steps)
  check(replay.finished)
  for (const t of run.turns) {
    const active = replay.frames[t.round - 1].turns.find(a => a.agent === t.agent)
    check(active && !!active.remembered.length === t.hasState)
    for (const m of t.messages) {
      if (!m.from) continue
      const sender = replay.frames[t.round - 2].turns.find(a => a.agent === m.from)
      check(sender && sender.origins.join(':') === [...m.origins].sort().join(':'))
    }
  }
  // Reserve room for any valid ID before enabling the download.
  const test = capture(team, steps, 'captured-run')
  serializeScenarios([{ ...test, name: 'x'.repeat(64) }])
  return test
}
