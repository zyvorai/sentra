# @zyvor/sentra-agent

Model-independent TypeScript/JavaScript SDK for the Sentra Agent Runtime.
## GitHub issue workflow

[Prepare and review a draft pull request](GITHUB.md) with a pinned source snapshot, isolated Node tests, a separate reviewer and explicit publication approval.

## Route model calls

[Preview a selection, simulate costs and deploy a routed agent](ROUTING.md) using the existing model socket and host broker.

## Coordinate deployed agents

[Plan and review multi-agent missions](MISSIONS.md) with capability routing, parallel tasks, bounded revisions and checkpoint recovery.

[Record and verify mission decisions](MISSION-REVIEW.md) across runs and resumes with the optional review journal.

[Inspect a fleet of missions](MISSION-FLEET.md) for pending approvals, blocked work, deployment failures and CI thresholds.

Use [resumable workflows](WORKFLOWS.md) for priority scheduling, per-agent limits, selective output sharing and local recovery. Use [runTeam](TEAM.md) for in-memory JavaScript workflows or [runBrief](TEAM.md#produce-a-reviewed-brief-from-source-documents) for a five-agent research brief with human review.

## Start an agent locally

The command was called `fabric-agent` before; that name still works as a deprecated alias, and the old `FABRIC_AGENT_URL`/`FABRIC_AGENT_TOKEN` variables are read when the `SENTRA_*` ones are unset. The `Fabric` class is still exported as an alias of `Sentra`.

Run `sentra-agent init demo.ts` and then `sentra-agent build demo.ts`. The default echo starter returns the input. Use `sentra-agent init chat.ts interactive` to wait up to a minute for a steering message, or `sentra-agent init ask.ts model` for a text prompt that requires a configured model_socket at runtime. The CLI accepts .ts, .js and .mjs files in existing directories, refuses overwrites and makes no deployment requests.


```ts
import { defineAgent } from "@zyvor/sentra-agent";

export default defineAgent(async (ctx) => {
  const r = await ctx.fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    credential: "openai",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "gpt-5", input: ctx.input.prompt })
  });
  return r.json();
});
```

See `../../agent-runtime/README.md` for runtime deployment, credentials, session APIs, hibernation and security details.

## Merion approvals and evidence

The SDK exposes Merion's existing operator APIs. Supply a runtime API token; a user token is
restricted to its own sessions and needs the `approve` scope to decide an approval.
An agent's sandbox token cannot call these operator routes.

```ts
import { Sentra } from "@zyvor/sentra-agent";

const keep = new Sentra({ baseUrl: "https://keep.example", token: process.env.MERION_API_TOKEN });
const session = await keep.agent("research").run({ question: "Investigate this issue" },
  { user_id: "alice", request_id: "ticket-1042" });

const pending = (await keep.approvals.list()).filter(
  (a) => a.session_id === session.id && a.status === "pending",
);
// Show prompt, subject and planned_action to an authorized human before deciding.
// Merion itself never approves an action on the agent's behalf.
if (pending.length) await keep.approvals.decide(pending[0].id, "denied", { comment: "Review first" });

const cockpit = await keep.evidence.cockpit(session.id);
const audit = await keep.evidence.audit({ sessionId: session.id, limit: 100 });
const receipts = await keep.evidence.receipts({ userId: "alice" });
const metering = await keep.usage({ userId: "alice" });
console.log(cockpit, audit.chain.chain_ok, receipts.length, metering.usage.runs);
```

`audit()` reads a bounded recent view, including the chain verification result.
For a full audit export, an operator must separately mint an export token scoped to
`audit`; call `keep.evidence.exportAudit({ exportToken, sessionId })`. The SDK sends
that capability in `X-Merion-Export-Token`, never in a URL. Receipts record brokered
approved actions, not every agent action; see `agent-runtime/src/receipts.rs`.

An operator can create a restricted client token and later revoke its user's
previous tokens:

```ts
const { token } = await keep.identity.mintUserToken("alice", {
  scopes: ["read", "run"], ttlSeconds: 3600,
});
// Deliver token to Alice through your application's secret channel; never log it.
await keep.identity.revokeUserTokens("alice");
```

`identity.whoami()` reports whether the current token belongs to an operator or
a user. Approval decisions by user tokens need `approve` in their scopes, and
the runtime may additionally require a signed phone decision. The SDK does not
bypass that check; the runtime's 403 response is returned as an error.

## Session evidence bundles

`keep-evidence` collects the existing cockpit, a session-scoped audit export and
approved-action receipts into **one private JSON file**. An operator token and a
separately minted audit export token are required:

```bash
export MERION_API_TOKEN='operator-token' MERION_EXPORT_TOKEN='audit-scoped-export-token'
keep-evidence collect --url https://keep.example \
  --session d564e4fe-3658-4b13-9336-45cbbe1a89d1 --out ./incident-1042.json
keep-evidence verify ./incident-1042.json
```

The output is created with mode `0600` and an existing path is never replaced.
Keep the file in an approved private location: cockpit and audit rows can contain
sensitive metadata. The CLI never puts either token in the URL or the bundle.
`verify` requires no network access or token. It checks the local SHA-256 checksum,
format and session references. Someone who changes the file can recompute that
checksum, so it **does not establish authenticity**. The bundle records the
runtime's global audit-chain verdict but cannot independently verify the global
chain from a session-scoped slice. It also is not hardware attestation.

Exports are bounded to the newest 5,000 audit rows for a session and the newest
500 receipts across the runtime. The bundle flags saturated windows and always
labels receipts as potentially incomplete (retention and purges also apply).
Capture runs over several HTTP calls rather than one atomic snapshot; its
`captured_from` and `captured_until` fields show that interval. For long-lived
retention, schedule periodic exports before the windows fill.

The Node API is available from `@zyvor/sentra-agent/evidence`:

```ts
import { collectEvidence, verifyEvidence } from "@zyvor/sentra-agent/evidence";
const bundle = await collectEvidence(keep, { sessionId, exportToken });
const result = verifyEvidence(bundle); // local checksum and shape only
```

## Idempotent fan-out

```ts
const sessions = await sentra.sessions.createMany([
  { agent: "research", input: { target: "a" }, request_id: "scan:a" },
  { agent: "research", input: { target: "b" }, request_id: "scan:b" }
], { concurrency: 2 });
```

`request_id` prevents duplicate sandboxes when a caller retries the same agent start. `createMany` bounds client-side launch concurrency and preserves input/result ordering.

## Warm pools

Deploy with `sentra-agent deploy agent.ts --name research --template node22-agent --warm-pool 4`, then inspect or force reconciliation through the SDK:

```ts
const pool = await sentra.agents.warmPool("research");
console.log(pool.ready, pool.desired);
await sentra.agents.reconcileWarmPool("research");

const session = await sentra.agent("research").run(
  { prompt: "hello" },
  { start_policy: "prefer-warm" },
);
console.log(session.start_mode, session.startup_ms, session.sandbox_released);
```

Standby VMs are single-use. Sentra never returns a sandbox to the pool after user agent code has executed in it. Use `start_policy: "require-warm"` when a caller prefers backpressure over a cold start, or `"cold-only"` to bypass the pool.

## Packs: one-command deploy

`sentra-agent pack` deploys a directory with a `pack.json` (see [docs/merion/PACKS.md](../../docs/merion/PACKS.md)):

```bash
export MERION_POLICY_SEED=$(openssl rand -hex 32)       # your signing key (Merion mode)
sentra-agent pack keys                                # public key to register on the runtime
sentra-agent pack deploy ./my-pack --run              # build, sign, deploy, apply policy, start a session
sentra-agent pack deploy ./my-usecase --test          # declarative use case: save, run on its sample, need 0 CONNECT
sentra-agent pack bundle ./my-pack                    # <name>.merionpack.json for the console's Deploy a pack
```

Signing uses Node's built-in Ed25519, byte-compatible with `merion_sign_policy`, so no Rust toolchain
is needed. `--dry-run` prints the plan without contacting the runtime.

## Evaluate a deployed agent

Each case starts a real session and can incur model costs. Create a set once,
then reuse its ID across deployments. The run records the live agent version.

```ts
import { Sentra } from "@zyvor/sentra-agent";

const client = new Sentra({ token: process.env.SENTRA_AGENT_TOKEN });
const set = await client.evals.create({
  name: "echo smoke",
  agent: "echo-agent",
  cases: [{
    name: "greeting",
    input: { text: "hello" },
    checks: [{ kind: "completed" }, { kind: "max_cost", usd: 0.05 }],
  }],
});
const started = await client.evals.run(set.id);
// Check again later until the matching run has status "done".
const history = await client.evals.runs({ evalId: set.id });
console.log(history.find(run => run.id === started.id)?.results);
```

Use `client.evals.list()` to find saved sets, `client.evals.runs()` for all
run history and `client.evals.delete(set.id)` to remove a set. A finished
run can still contain failed cases. Check each result's `passed` flag.

## Follow a session and resume after a checkpoint

```ts
import { Sentra } from "@zyvor/sentra-agent";

const client = new Sentra({
  baseUrl: process.env.SENTRA_AGENT_URL,
  token: process.env.SENTRA_AGENT_TOKEN,
});
const session = await client.sessions.get(process.env.SESSION_ID!);
let cursor = 0; // Restore the last processed sequence for this session.
const signal = AbortSignal.timeout(60_000);
for await (const event of session.events({ after: cursor, signal })) {
  console.log(event.seq, event.kind);
  cursor = event.seq; // Persist with the session ID after processing succeeds.
  if (event.kind === "approval.requested") break;
}
```

The cursor is exclusive. Breaking the loop closes the response. Aborting the signal stops the client wait without cancelling the remote session. Each event has a 16 MiB default size limit including framing. Override it with `maxEventBytes` in the options for `events` or `result`.

To retrieve the final output, call `await session.result({ signal: AbortSignal.timeout(120_000) })`. This reads from the beginning by default. Pass `after` only when the saved sequence precedes the result. When the stream ends cleanly and the session advertises newer events, the helper opens one additional stream from the last sequence received. A completed session with no output after the cursor returns undefined. Transport failures propagate and no session creation is retried.

## Inspect a host report and signed recording

```ts
const report = await session.report();
console.log(report.status, report.checked.length, report.remaining.length);

const recording = await session.recording();
const verdict = await client.evidence.verifyRecording(recording);
const expected = process.env.SENTRA_EXPECTED_SIGNER;
if (!expected || !verdict.valid || verdict.signer !== expected) {
  throw new Error("Recording signature or signer mismatch");
}
```

Obtain the expected public key independently from the operator. Each successful recording export creates an audit entry. The report and recording are separate requests, so reading a report does not export a recording.

## Plan and submit multiple sessions

Use stable request IDs to resume a partially admitted workload. These methods are separate from `createMany`, which returns session objects directly.

```ts
const requests = ["a", "b", "c"].map(doc => ({
  agent: "reader",
  input: { doc },
  request_id: "import-17:" + doc,
}));
const preview = await client.sessions.planBatch(requests);
console.log(preview.map(row => row.state));

const stop = new AbortController();
const outcomes = await client.sessions.submitBatch(requests, {
  concurrency: 2,
  signal: stop.signal,
});
for (const item of outcomes) {
  console.log(item.index, item.state, item.session_id);
}
```

Call `stop.abort()` to stop queued work. In-flight submissions can still complete. The default concurrency is four, configurable from one to 32. Set `stopOnError: false` to continue after a rejected or uncertain request. A conflict detected in the initial inventory always blocks new submissions.

Set `requireVerified: true` on both calls and supply `expected_digest_sha256` per row to pin deployments. Use `reviewBatch(outcomes)` to group row indexes by recovery action.

The [batch recovery guide](../SESSION_BATCHES.md) covers input validation, outcome states and how to resume with either SDK.

## Evaluate a deployed agent

Starting an evaluation launches real sessions. Wait for the run returned by the start request, even when other runs are present.

```ts
import { Sentra, evaluateRun } from "@zyvor/sentra-agent";

const runtime = new Sentra({
  baseUrl: process.env.SENTRA_AGENT_URL,
  token: process.env.SENTRA_AGENT_TOKEN,
});
const started = await runtime.evals.run(process.env.EVAL_ID!);
const finished = await runtime.evals.wait(started, {
  maxPolls: 300,
  intervalMs: 2_000,
  signal: AbortSignal.timeout(600_000),
});
const review = evaluateRun(finished, { minPassRate: 1, maxCost: 0.50 });
if (!review.ok) throw new Error(review.reasons.join(", "));
```

Use `runtime.evals.runs({ evalId })` to recover a previous run by ID. Aborting the wait leaves the evaluation running on the host. Set `runtime.evals.setNightly(evalId, true)` to opt into automatic evaluations or pass false to disable them. The TypeScript check definitions also support `{ kind: "judge", rubric: "Answers the question", threshold: 0.8 }`.

See the [evaluation guide](../EVALUATIONS.md) for baseline comparisons and reported cost limits.

### Gate a release from CI

`sentra-agent eval run <id or name>` starts the saved evaluation against the agent's live version, waits for it and checks the result with the same policy as `evaluateRun`. It exits 0 when the gate passes, 2 when it fails and 1 on an error, so a pipeline can stop a release:

```sh
SENTRA_AGENT_URL=https://sentra.example.com SENTRA_AGENT_TOKEN=... \
  sentra-agent eval run basics --min-pass-rate 0.9 --max-cost 0.50 --baseline latest --max-regressions 0
```

`--baseline latest` also compares with the most recent earlier finished run, and `--json` prints the full report (case names and counts, no prompts or output). Inside GitHub Actions the result is also written to the job summary. It starts real sessions, so it costs what the evaluation costs.

The same gate is a GitHub Action in `sdk/agent-runtime/action`:

```yaml
- uses: zyvorai/sentra/sdk/agent-runtime/action@main
  with:
    eval: basics
    url: ${{ vars.SENTRA_URL }}
    token: ${{ secrets.SENTRA_TOKEN }}
    min-pass-rate: "0.9"
    baseline: latest
```

The runtime URL must be reachable from the runner (a Sentra host that listens only on loopback needs a tunnel or a self-hosted runner). Pin the action to a tag or commit instead of `@main` in a real pipeline.

## Recurring agents

[Preview UTC schedules, set run and cost limits, and review overlapping starts](../SCHEDULES.md).

## Feedback and regression cases

[Rate finished runs, review disagreements by version and save corrected examples as evaluations](../FEEDBACK.md).

## Agent goals

[Request and review plans, manage automatic execution and track blocked steps and retries](../GOALS.md).
