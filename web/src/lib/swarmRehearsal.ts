// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { Draft } from './swarmBuilder'

export type Delivery = { from: string; to: string; count: number }
export type Step = { messages: Delivery[]; retain: string[]; finish: boolean }
export const emptyStep: Step = { messages: [], retain: [], finish: false }

type Inbox = { count: number; origins: Set<string> }
type Usage = { rounds: number; sessions: number; messages: number }
type Turn = { agent: string; received: number; origins: string[]; remembered: string[] }
type Frame = { turns: Turn[]; usage: Usage }
type Result = { frames: Frame[]; finished: boolean; errors: string[] }

export function missingRoutes(edges: Set<string>, turn: Turn, to: string) {
  return turn.origins.filter(origin => origin !== to && !edges.has(origin + ':' + to))
}

// Replay from the operator task so that a change to an earlier route or
// budget invalidates the affected suffix. No payload or agent code is needed.
export function rehearse(team: Draft, steps: Step[]): Result {
  const { members, leader, budget } = team
  const frames: Frame[] = []
  const blocked = (...errors: string[]) => ({ frames, finished: false, errors })
  if (team.dispatch || team.council || !members.includes(leader) || members.length < 2 || members.length > 16) {
    return blocked('Choose a conversation team and leader.')
  }
  const caps = [budget.max_rounds, budget.max_sessions, budget.max_messages]
  if (caps.some((n, i) => !Number.isInteger(n) || n < 1 || n > [32, 128, 512][i])) {
    return blocked('Set valid round, session and message limits.')
  }
  const edges = new Set(team.edges)
  const states = new Map<string, string[]>()
  let inboxes = new Map<string, Inbox>([[leader, { count: 1, origins: new Set() }]])
  let sessions = 0
  let messages = 0
  for (let index = 0; index <= steps.length; index++) {
    const rounds = index + 1
    sessions += inboxes.size
    if (rounds > budget.max_rounds) return blocked('Round limit exceeded. Need ' + rounds + ' rounds.')
    if (sessions > budget.max_sessions) return blocked('Session limit exceeded. Need ' + sessions + ' sessions.')
    const turns = [...inboxes.keys()].sort().map(agent => {
      const inbox = inboxes.get(agent)!
      const remembered = states.get(agent) ?? []
      const origins = [...new Set([agent, ...inbox.origins, ...remembered])].sort()
      return { agent, received: inbox.count, origins, remembered }
    })
    frames.push({ turns, usage: { rounds, sessions, messages } })
    if (index === steps.length) break
    const step = steps[index]
    const senders = new Map(turns.map(t => [t.agent, t]))
    if (step.retain.some(n => !senders.has(n))) return blocked('Only active agents can save state.')
    if (step.finish) {
      if (!senders.has(leader)) return blocked('Only an active leader can finish.')
      if (step.messages.length) return blocked('A final answer cannot accompany outgoing messages.')
      if (index + 1 !== steps.length) return blocked('Unexpected turns after the final answer.')
      return { frames, finished: true, errors: [] }
    }
    if (!step.messages.length) return blocked('Send at least one message or finish with the leader.')
    const next = new Map<string, Inbox>()
    const errors = new Set<string>()
    for (const { from, to, count } of step.messages) {
      const turn = senders.get(from)
      if (!turn || !members.includes(to) || from === to) return blocked('Invalid sender or recipient.')
      if (!Number.isInteger(count) || count < 1 || count > 16) return blocked('Send 1–16 messages per delivery.')
      for (const origin of missingRoutes(edges, turn, to)) {
        errors.add(origin === from ? from + ' → ' + to + ' is disabled.' :
          from + ' cannot forward to ' + to + '. Missing upstream permission ' + origin + ' → ' + to + '.')
      }
      const inbox = next.get(to) ?? { count: 0, origins: new Set<string>() }
      inbox.count += count
      messages += count
      if (inbox.count > 16) errors.add(to + ' would receive more than 16 messages.')
      for (const origin of turn.origins) inbox.origins.add(origin)
      next.set(to, inbox)
    }
    if (messages > budget.max_messages) errors.add('Message limit exceeded. Need ' + messages + ' messages.')
    if (errors.size) return blocked(...errors)
    // State persists while idle. An active agent that omits state clears it
    // only after this round's deliveries have inherited the previous origins.
    for (const turn of turns) {
      if (step.retain.includes(turn.agent)) states.set(turn.agent, turn.origins)
      else states.delete(turn.agent)
    }
    inboxes = next
  }
  return { frames, errors: [], finished: false }
}

export function rehearsalCounts(result: Result) {
  return { schema: 'sentra.route-rehearsal.v1', finished: result.finished,
    blocked: result.errors.length > 0, rounds: result.frames.map(({ usage, turns }) => ({
      ...usage, active: turns.length, withState: turns.filter(t => t.remembered.length).length,
    })) }
}

export function cutoverSteps(): Step[] {
  const [lead, copy, gate] = ['swarm-lead', 'swarm-copy', 'swarm-gate']
  function send(...pairs: [string, string][]): Step {
    return { ...emptyStep, messages: pairs.map(([from, to]) => ({ from, to, count: 1 })) }
  }
  return [send([lead, copy], [lead, gate]), send([copy, gate], [gate, copy]),
    send([copy, lead], [gate, lead]), { ...emptyStep, finish: true }]
}
