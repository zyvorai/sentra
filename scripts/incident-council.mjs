// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Run the deployable guest bundles locally. No host or credentials required.
import { buildBundle } from '../sdk/agent-runtime/src/bundle.js'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const lead = 'incident-lead'
const reviewers = ['incident-capacity', 'incident-continuity', 'incident-policy']
export async function loadCouncil() {
  const agents = new Map()
  for (const name of [lead, ...reviewers]) {
    const entry = new URL('../examples/merion-agents/' + name + '/agent.ts', import.meta.url)
    const { bundle } = await buildBundle(fileURLToPath(entry))
    const mod = await import('data:text/javascript;base64,' + Buffer.from(bundle).toString('base64'))
    agents.set(name, mod.default)
  }
  return async function rehearse(scenario) {
    const history = []
    let messages = [{ from: null, text: JSON.stringify(scenario) }]
    let state = null
    for (let revision = 0; revision <= 1; revision++) {
      const { proposal } = await agents.get(lead).run({ input: {
        council: {phase:'propose', revision}, messages, state,
      } })
      const { choice, plan } = JSON.parse(proposal)
      const ballots = await Promise.all(reviewers.map(async from => {
        const ballot = await agents.get(from).run({ input: {
          council: {phase:'vote', revision}, messages: [{from:lead, text:proposal}],
        } })
        return { from, ...ballot }
      }))
      history.push({ choice, target: plan.options[choice]?.target ?? null,
        ballots: ballots.map(b => ({ reviewer:b.from, vote:b.vote, ...JSON.parse(b.reason) })) })
      if (choice >= 0 && ballots.every(b => b.vote === 'support')) return { status:'supported', history }
      state = proposal
      messages = ballots.map(({from, vote, reason}) => ({from, text:JSON.stringify({vote,reason})}))
    }
    return { status:'human_review', history }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw Error()
    const raw = await readFile(process.argv[2])
    if (raw.length > 4096) throw Error()
    const rehearse = await loadCouncil()
    const report = await rehearse(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)))
    console.log(JSON.stringify(report,null,2))
    process.exitCode = report.status === 'supported' ? 0 : 1
  } catch {
    console.error('Provide a valid incident scenario of at most 4096 bytes and install the agent SDK dependencies.')
    process.exitCode = 2
  }
}
