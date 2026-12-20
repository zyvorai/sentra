// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
// Node 22.18+ runs the same TypeScript modules as the console without a build.
import { open } from 'node:fs/promises'
import { importTeam, teamFileLimit } from '../web/src/lib/swarmImport.ts'
import { parseScenarios, runScenario } from '../web/src/lib/swarmScenarios.ts'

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
  if (process.argv.length !== 4) throw new Error()
  const team = importTeam(await read(process.argv[2]))
  if (team.council || team.dispatch) throw new Error()
  const tests = parseScenarios(await read(process.argv[3]))
  const failures = []
  for (const [index, test] of tests.entries()) {
    if (runScenario(team, test)) failures.push(index + 1)
  }
  console.log(JSON.stringify({ total: tests.length, passed: tests.length - failures.length, failures }))
  process.exitCode = failures.length ? 1 : 0
} catch {
  console.error('Provide a valid conversation team and test suite: node scripts/check-swarm-routes.mjs team.json route-tests.json')
  process.exitCode = 2
}
