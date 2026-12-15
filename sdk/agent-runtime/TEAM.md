# Run a team from an SDK client

```js
import { Fabric } from "@zyvor/sentra-agent";
import { runTeam } from "@zyvor/sentra-agent/team";

const client = new Fabric({ token: process.env.FABRIC_AGENT_TOKEN });
const results = await runTeam(client, [
  { id: "review", agent: "reviewer", input: { revision: "abc123" } },
  { id: "tests", agent: "tester", input: { revision: "abc123" } },
  { id: "summary", agent: "writer", needs: ["review", "tests"],
    mapInput: ({ review, tests }) => ({ review, tests }) },
], { concurrency: 2 });
console.log(results.map(({ id, status }) => ({ id, status })));
```

Use deployed agent names. Each step creates a separate potentially billable
session. The client validates dependencies before launch and waits for each
parallel layer to finish. The default concurrency is four. Only mapInput sees
direct dependency outputs. Its return value replaces input. Treat outputs as
untrusted data and pass only fields the recipient may read.

Results follow declaration order. Inspect failed entries for error and optional
sessionId, and skipped entries for blockedBy. A disconnected client can leave
remote sessions running. This in-process helper does not persist the plan or
retry work. Supply a distinct request_id per step for idempotent session creation.

## Produce a reviewed brief from source documents

The JavaScript and TypeScript team entry point exports `runBrief`. It takes
one objective and one to eight documents. Each document has a unique ID
(1–48 ASCII letters, digits, underscores or hyphens), title (160 characters)
and text (12,000 characters). The objective limit is 1,500 characters.
String limits and citation offsets use JavaScript UTF-16 code units.

| Deployment | Responsibilities | Data received |
| --- | --- | --- |
| brief-planner | Ask one question per document | Objective, source IDs and titles |
| brief-worker | Extract a claim and exact quotation | Objective, one question and one document per session |
| brief-reviewer | Assess relevance, support and contradictions | Objective, questions, claims and quotes |
| brief-verifier | Locate each quotation in the assigned source | All documents and findings |
| brief-supervisor | Order the reviewed findings | Objective, findings and citation offsets |

The SDK coordinates these agents on the calling machine. Only the verifier
runs without a model. The client independently checks every citation against
the original text and restricts the supervisor to reordering complete
sections. An exact match establishes where words occur. It cannot establish
that the conclusion is true or that a source is reliable.

### Try the interactive example

From `sdk/agent-runtime`, preview all five packs without starting sessions.

```sh
for role in planner worker reviewer verifier supervisor; do
  node src/cli.js pack deploy "../../examples/merion-agents/brief-$role" --dry-run
done
```

Configure the four model sockets with real endpoints, model names and
runtime credential references before deploying. The bundled manifests use
placeholders. Follow the [pack deployment guide](../../docs/merion/PACKS.md).
Use trusted deployments and a runtime authorized to receive the documents.
The model providers can receive the data listed above for their respective roles.

With the deployments available and FABRIC_AGENT_URL and FABRIC_AGENT_TOKEN
configured, run the example in an interactive terminal. Set FABRIC_USER_ID
if the deployments require a user identity.

```sh
node examples/brief.mjs examples/brief.json
```

The planner runs first. Review the proposed questions, sources and deployments.
Typing yes launches the workers, then review, verification and ordering.
A second yes prints the reviewed sections to stdout. Preview content is shown
on stderr. No external message is sent.

### Embed in an application

```js
import { runBrief } from "@zyvor/sentra-agent/team";

export async function prepareBrief(client, objective, sources, showHumanReview) {
  return runBrief(client, {
    objective, sources, concurrency: 2,
    approve: request => showHumanReview(request),
  });
}
```

The application supplies a trusted human review interface. Render data as
plain text and return literal true only after an affirmative decision.
The callback receives a copy of the plan or proposed delivery. It cannot
edit the dispatched work. These are application decisions, separate from
runtime approvals. Declining delivery withholds the report from the return
value. It does not erase session history or undo model processing.

Use the optional `agents` mapping to override deployment names by role.
The planner cannot choose deployments. Concurrency defaults to three workers
and accepts 1–8. A complete run starts one session per source plus four,
including one planner session before the first approval. Each can incur costs.

Handle `declined`, `worker_failed`, `review_failed` and `completed` separately.
Only completed results contain sections. Invalid outputs and unexpected
errors halt the run with a BriefError after validation. Inspect its sessions
for known session IDs. Keep the underlying cause private. The workflow
does not retry failed stages or cancel remote sessions on disconnect.

## Recover an interrupted brief

The Node.js workflow entry point supports a private checkpoint. From the SDK
directory, choose a path in a trusted directory outside your repository.
Use the same input file and runtime configuration when resuming.

```sh
node examples/brief.mjs examples/brief.json --checkpoint "$HOME/brief-state.json"
node examples/brief.mjs --status "$HOME/brief-state.json"
# Run this only when you want to resume the original brief.
node examples/brief.mjs examples/brief.json --resume "$HOME/brief-state.json"
```

The status command works offline. A session marked completed has returned
a result. This says nothing about review, delivery or factual accuracy.

```js
import { briefStatus, runCheckpointedBrief } from "@zyvor/sentra-agent/workflow";

export async function resumeBrief(client, options, checkpoint, signal) {
  const { runId, sessions } = briefStatus(checkpoint);
  console.log(runId, sessions.map(row => row.status));
  return runCheckpointedBrief(client, options, { checkpoint, resume: true, signal });
}
```

A checkpoint contains a random run ID, deployment names, session IDs,
progress states and hashes of the configuration, requests and results.
It omits raw documents, model responses, credentials and approval decisions.
Treat the metadata and hashes as sensitive. Use a separate file per brief.
Writes use a private temporary file, sync and rename. A sibling lock excludes
concurrent writers. After a process crash, check the recorded PID and confirm
the previous writer has exited before removing its stale lock.

Recovery requires retained remote sessions and results. The client retrieves
known sessions by ID and checks their identity, input and saved result hashes.
If the create response was lost, it resends the same request ID. Deduplication
depends on runtime retention. Changing the source data, objective, user ID,
deployment names or runtime URL requires a new checkpoint. Concurrency may
change. Keep the same authenticated principal across attempts.

The plan and delivery prompts run again whenever reached. Ordinary resume does not
replay past consent, replace a failed remote session or guarantee delivery
exactly once. A declined brief can be reviewed again. AbortSignal stops local
waiting and new work after detection. In-flight HTTP calls and approval
callbacks can still finish. Remote sessions continue independently.

## Replace failed workers selectively

Use live inspection when a checkpointed brief returns `worker_failed`.
A transport error can interrupt a worker that is still healthy. Inspect
the runtime before authorizing another billable session.

```sh
node examples/brief.mjs examples/brief.json --inspect "$HOME/brief-state.json"
```

Inspection reads worker sessions without reading their event streams or
changing the checkpoint. Supply the original documents, account and runtime
configuration. The report includes source IDs, attempt numbers, prior session
IDs and terminal states. It omits document bodies, questions and model outputs.
Treat source IDs and session references as private.

| Eligibility | Interpretation | Action |
| --- | --- | --- |
| eligible | The runtime reports failed or expired and attempts remain. | Select the current session ID for replacement. |
| retained | The checkpoint holds a result hash. | Resume to retrieve and check the retained result. |
| unconfirmed | A create request has no saved session ID. | Resume with the original request ID. |
| resume_only | The session is active, cancelled or otherwise ineligible. | Inspect it directly. A cancelled session cannot be replaced. |
| exhausted | All three attempts for this source have been used. | Investigate before starting a new brief. |

To replace two workers, set WORKER_A and WORKER_B to their current eligible
session UUIDs. Omit the second one to select a single worker.

```sh
node examples/brief.mjs examples/brief.json --retry "$HOME/brief-state.json" "$WORKER_A" "$WORKER_B"
```

The SDK checks the entire selection before submitting work. Each ID must be
distinct and belong to the current worker attempt. The plan prompt lists
requested replacements under `retries`. The SDK checks each selected worker
again after approval. The limit is three attempts per source including the
first. A batch can partially succeed if a session changes or connectivity
fails during dispatch. Reinspect before choosing further replacements.

```js
import { inspectBriefWorkers, runCheckpointedBrief } from "@zyvor/sentra-agent/workflow";

export async function repair(client, options, checkpoint, chooseSessions) {
  const rows = await inspectBriefWorkers(client, options, { checkpoint });
  const selected = await chooseSessions(rows.filter(row => row.eligibility === "eligible"));
  if (!selected.length) return;
  return runCheckpointedBrief(client, options, {
    checkpoint, resume: true, retryWorkers: selected,
  });
}
```

Keep the approval callback in options. Ordinary resume reconnects existing
workers, including unselected failures. Review and verification only start
after every worker returns a finding. Those downstream sessions may also
incur costs. An interrupted replacement saves its new request ID before
submission. Use ordinary resume after a lost response to reuse that identity.
A failed planner, rejected review or failed verification needs separate
investigation. Worker retries cannot override those decisions.

## Estimate model usage for a checkpointed brief

Use the same input file, runtime URL, user identity and deployment mapping as
the original run. The usage command reads one checkpoint snapshot and asks
the runtime for session metadata and recent audit records. It does not start
or resume sessions, prompt for approval or change the checkpoint.

```sh
node examples/brief.mjs examples/brief.json --usage "$HOME/brief-state.json"
node examples/brief.mjs examples/brief.json --usage "$HOME/brief-state.json" prices.json 0.50
```

The first command reports usage without pricing. The second compares the
estimated model cost with a local threshold of 0.50 in the price file's
currency. The price file uses the runtime's per-million-token format.
For example, the following illustrative rates apply to model ID small-1.

```json
{
  "currency": "USD",
  "prices": {
    "small-1": { "input_per_mtok": 2, "output_per_mtok": 4 }
  }
}
```

Use actual provider rates for the period being reviewed. A call with
1,000 input and 500 output tokens at those example rates contributes
0.004 USD. The SDK applies the supplied rates to all attempts. It does
not retrieve historical rates, convert currencies or enforce spending limits.

```js
import { briefUsage } from "@zyvor/sentra-agent/workflow";

export async function showUsage(client, config, checkpoint, priceFile) {
  const report = await briefUsage(client, config, { checkpoint, priceFile, budget: 0.50 });
  console.table(report.roles.map(({ role, usage }) => ({ role, ...usage })));
  console.log(report.currency, report.totals.knownCost, report.budget.state);
  return report.sessions.filter(row => row.issues.length);
}
```

For config, pass the original objective and sources plus any custom agents
and user_id. A local approval callback is unnecessary. The SDK accepts an
optional AbortSignal in the settings and stops between requests.

### Reading the estimate

- Totals count performed model calls and their reported tokens. Failed
  calls, budget refusals, failovers and cache hits have separate counters.
  Only performed calls with both token counts and a matching price contribute
  to knownCost. This excludes infrastructure, storage and other provider fees.
- Roles and models are separate views of the same totals. Events without
  a model ID appear under a null model. Replacements include attempts two
  and three. Their cost is already in totals. A previous session can also
  be a replacement if a third attempt ran.
- Each session row reports its attempt number, whether it was superseded
  and any coverage issues. No raw audit detail, document text, credentials,
  user IDs or model responses appear in the returned report. Session IDs,
  model names and costs can still be sensitive.
- Partial reports flag active sessions, unconfirmed creates, unavailable
  sessions, missing prices or token counts, empty audit responses and
  responses at the 500-row window limit. A reached threshold remains
  reached on partial data. Otherwise a partial comparison returns unknown
  and the remaining amount is null.
- The runtime verifies its audit chain. A failed chain verdict, unexpected
  session identity or duplicate audit sequence stops the report. The SDK
  does not request the full export. Retention and concurrent changes can
  affect coverage even when no warning is visible. Use provider billing
  records for reconciliation.

## Export and verify an approved brief

Use the final `--bundle` flag on a run, checkpoint, resume or retry to write a
versioned JSON report to stdout. The interactive plan and delivery reviews
still apply. The example below starts a new brief, which can incur model costs.
Use a private working directory and a new filename for the redirect.

```sh
umask 077
node examples/brief.mjs examples/brief.json --bundle > reviewed.json
```

Only a completed brief produces a bundle. Check the exit status before using
the file, since a shell redirect can leave an empty file after a decline.
Record the SHA-256 digest printed on stderr separately from the report.

The bundle contains the objective, ordered claims, quotes, titles, source IDs,
UTF-16 offsets and a SHA-256 hash of each complete source text. It omits the
remaining document text, session IDs and reviewer identities. Claims and
quotes can still disclose sensitive information. Review them before sharing.

### Check, compare and render offline

The following commands run locally without a runtime connection or model
calls. The verify and render commands require the original input documents.
Use an independently retained digest as the optional final argument to
detect a rewritten bundle whose author also recomputed the checksum.

```sh
node examples/brief-evidence.mjs verify reviewed.json examples/brief.json
node examples/brief-evidence.mjs verify reviewed.json examples/brief.json "$EXPECTED_SHA256"
node examples/brief-evidence.mjs compare reviewed.json revised.json
node examples/brief-evidence.mjs render reviewed.json examples/brief.json report.html "$EXPECTED_SHA256"
```

Verification returns exit code 0 on a match, 1 for source or objective
changes and 2 for invalid input, checksum errors or file errors. A change
outside the quoted range also invalidates the source hash. Keep whitespace,
Unicode and line endings intact. A moved quote means the same text can
still be found elsewhere. The verifier never rewrites a citation.

Comparison checks both bundles' local checksums and aligns sections by
source ID. It reports added and removed sources, changes in the relative
order of retained sources and fields that differ. It does not read original
documents or print the text of the differences.

Rendering checks the documents before writing a new HTML file. It refuses
to replace an existing file. The standalone report uses no remote assets
or scripts. Use the browser's print dialog to save a PDF if needed.

### Use the Node SDK

```js
import {
  createBriefEvidence, verifyBriefEvidence, compareBriefEvidence, renderBriefEvidence,
} from "@zyvor/sentra-agent/evidence";

export function reviewRevision(result, config, previous) {
  const bundle = createBriefEvidence(result, config);
  const check = verifyBriefEvidence(bundle, config);
  if (!check.ok) throw new Error("Source documents changed");
  return {
    bundle,
    changes: previous ? compareBriefEvidence(previous, bundle) : undefined,
    html: renderBriefEvidence(bundle, config),
  };
}
```

Pass the completed result from runBrief or runCheckpointedBrief and the
original objective and sources. The checksum covers a fixed JSON field
order and section order. A reformat of the JSON file preserves the digest.
Checksums cannot prove who approved a report, authenticate its author or
establish that a claim follows from a quotation. Use a trusted source for
any expected digest and review the interpretation separately.
