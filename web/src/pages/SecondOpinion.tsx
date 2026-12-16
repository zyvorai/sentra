// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { useEffect, useState } from 'react'
import { getSecondOpinion, type SecondOpinion } from '../api/agents'
import { Pill, type PillTone } from '../components/ui'

const WORDS: Record<SecondOpinion['verdict'], { label: string; tone: PillTone }> = {
  looks_routine: { label: 'Looks routine', tone: 'ok' },
  unsure: { label: 'Unsure', tone: 'idle' },
  concern: { label: 'Concern', tone: 'bad' },
}

/** What the review model said. Always labelled as advice, with the model that gave it, so it is never mistaken for a decision. */
export function SecondOpinionView({ opinion }: { opinion: SecondOpinion }) {
  const word = WORDS[opinion.verdict] ?? { label: opinion.verdict, tone: 'idle' as PillTone }
  return <p className="aq-opinion" aria-label="Second opinion">
    <Pill tone={word.tone}>{word.label}</Pill>{' '}
    <span>Second opinion from {opinion.model}, advice only{opinion.reason ? ': ' + opinion.reason : '.'}</span>
  </p>
}

// One request per approval for the life of the page. Most hosts have the feature off, so a miss is remembered too.
const seen = new Map<string, SecondOpinion | null>()

/** Shows the second opinion on an approval when there is one, and nothing at all when there is not. */
export default function SecondOpinionNote({ approvalId }: { approvalId: string }) {
  const [opinion, set] = useState<SecondOpinion | null>(seen.get(approvalId) ?? null)
  useEffect(() => {
    if (seen.has(approvalId)) return
    let live = true
    void getSecondOpinion(approvalId).then(found => {
      // A miss may be "not answered yet", so only a found opinion is kept for good.
      if (found) seen.set(approvalId, found)
      if (live) set(found)
    })
    return () => { live = false }
  }, [approvalId])
  return opinion ? <SecondOpinionView opinion={opinion} /> : null
}
