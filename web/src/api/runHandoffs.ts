// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { getSession, getSessionReport, type AgentRecord, type SessionView } from './agents'
import { admit } from './operationsLab'
import { prepareHandoff, unchanged, type Assignment } from '../lib/runHandoffs'

export async function reviewHandoff(source: SessionView, target: AgentRecord, assignment: Assignment,
  brief: string, includeCounts: boolean) {
  const report = includeCounts ? await getSessionReport(source.id) : undefined
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
  const ticket = prepareHandoff(source, target, assignment, brief, nonce, report)
  // Retain only the source fields needed for admission revalidation.
  const { id, agent, agent_version, user_id, status, updated_at, last_event_seq } = source
  return { ticket, source: { id, agent, agent_version, user_id, status, updated_at, last_event_seq } }
}

export type Review = Awaited<ReturnType<typeof reviewHandoff>>

export async function confirmHandoff(review: Review) {
  const current = await getSession(review.source.id)
  if (!unchanged(review.source, current)) throw new Error('Source changed. Review again.')
  return admit(review.ticket)
}
