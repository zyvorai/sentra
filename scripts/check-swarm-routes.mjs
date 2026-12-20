// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Node 22.18+ runs the same TypeScript modules as the console without a build.
import { policyImpact } from '../web/src/lib/swarmImpact.ts'
import { open } from 'node:fs/promises'
import { importTeam, teamFileLimit } from '../web/src/lib/swarmImport.ts'
import { routeCoverage } from '../web/src/lib/swarmCoverage.ts'
import { parseScenarios } from '../web/src/lib/swarmScenarios.ts'

async function read(path) {
  const file = await open(path, 'r')
  try {
    if (!(await file.stat()).isFile()) throw new Error()
    const bytes = Buffer.alloc(teamFileLimit + 1)
    let total = 0
    while (total < bytes.length) {
      const { bytesRead } = await file.read(bytes, total, bytes.length - total, null)
      if (!bytesRead) break
      total += bytesRead
    }
    if (total > teamFileLimit) throw new Error()
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, total))
  } finally {
    await file.close()
  }
}

try {
  const options = process.argv.slice(4)
  const minimum = options.find(arg => arg.startsWith('--min-coverage='))
  const baseline = options.find(arg => arg.startsWith('--baseline='))
  const requireChanges = options.includes('--require-change-coverage')
  if ((requireChanges && !baseline) || baseline === '--baseline=' || new Set(options).size !== options.length ||
      options.some(arg => arg !== '--coverage' && arg !== minimum && arg !== baseline && arg !== '--require-change-coverage') ||
      (minimum && !/^--min-coverage=(?:100|[1-9]?\d)$/.test(minimum))) throw new Error()
  const threshold = minimum ? Number(minimum.split('=')[1]) : 0
  const team = importTeam(await read(process.argv[2]))
  if (team.council || team.dispatch) throw new Error()
  const tests = parseScenarios(await read(process.argv[3]))
  const report = routeCoverage(team, tests)
  const { counts, failures: results } = report
  let impact
  if (baseline) {
    const previous = importTeam(await read(baseline.slice('--baseline='.length)))
    if (previous.council || previous.dispatch) throw new Error()
    impact = policyImpact(previous, team, tests, report).summary
  }
  const failures = results.flatMap((error, index) => error ? [index + 1] : [])
  const below = counts.all.percent < threshold
  console.log(JSON.stringify({ total: tests.length, passed: tests.length - failures.length, failures,
    ...(impact ? { impact } : {}),
    ...(minimum || options.includes('--coverage') ? { coverage: counts } : {}),
    ...(minimum ? { minimum: threshold, below } : {}) }))
  process.exitCode = failures.length || below || (requireChanges && impact.uncovered > 0) ? 1 : 0
} catch {
  console.error('Provide a valid conversation team and test suite: node scripts/check-swarm-routes.mjs team.json route-tests.json [--coverage] [--min-coverage=0..100] [--baseline=team.json [--require-change-coverage]]')
  process.exitCode = 2
}
