# Follow an agent conversation

Start a conversation with the [Python swarm router](https://github.com/zyvorai/sentra/blob/main/sdk/agent-runtime-python/SWARMS.md). Open **Runs → Swarms** at `/app/runs?view=swarms` in the console connected to that runtime.

The view updates with the Runs poll. It follows the latest updated conversation until you select a specific conversation. The owner and run ID together distinguish conversations. Access follows the session list returned by the gateway.

## Trace a decision

1. Check the leader, number of participants and peer deliveries. The operator's initial task is shown in round one and excluded from peer message counts.
2. Expand **Delivered routes** to see how many messages reached each recipient from each sender. A message appears once the receiving session is visible. An outbound message waiting at the router is not yet visible here.
3. Choose a participant to find turns they received or sent messages into. Each card represents one recipient's complete inbox for that round. The round selector narrows the timeline without changing the summary.
4. Use **Reveal text** for an individual message. The console renders untrusted text literally. Messages come from the existing session inventory and may contain secrets. Hiding a message is a display preference. The monitor does not display the agent's private state field.
5. If the last round includes a completed leader and there are no detected gaps or blockers, **Reveal leader answer** reads that session's event stream. The reader requires matching session IDs and increasing sequence numbers. It stops after ten seconds or 2 MiB. A final answer must match the swarm protocol and fit in 16 KiB. Check the router's own result before acting. The router can reject a final answer when other messages are pending.

## Investigate interruptions

- **Needs attention** includes waiting, overdue, failed, expired, cancelled, hibernating and hibernated sessions. A running session with no updates for 15 minutes is marked quiet. Open its run before deciding whether to intervene.
- **Check history** indicates inconsistent or incomplete visible records. Missing prior senders, changed peer lists, duplicate turns and unconfirmed routes can arise from incomplete history or reused identifiers. Session inputs are claims about routing. They cannot establish authenticated provenance.
- **Turns ended** describes the visible sessions only. If the router stopped before admitting the next round, inspect its trace. Follow the SDK recovery instructions with the original run ID and configuration.
- **Export full conversation counts** downloads aggregate counts and warning categories for all visible rounds of the selected conversation, regardless of the timeline filters. The export excludes names, IDs, messages, state and the leader answer.

This view does not start, resume or cancel sessions.

## Build a specialist dispatch team

Open **Build a swarm team** and select **Transfer dispatch** to use the
[three example agents](https://github.com/zyvorai/sentra/blob/main/sdk/agent-runtime-python/SWARMS.md#dispatch-one-task-to-a-specialist).
For a custom team, choose **Specialist dispatch** under **Coordination**.
Select one leader and 2–15 workers. All peer routes must be available under
the deployed manifests. The builder never changes those permissions.

1. Choose the maximum cost in a common unit, maximum estimated seconds and
   minimum number of eligible offers. Choose the lowest cost or shortest
   time as the first selection criterion.
2. Open **Compare sample quotes**. Enter whole numbers or mark each worker
   as declining. Missing or invalid entries block the preview. A valid
   scenario with too few eligible offers shows human review.
3. Try **Load 100 GiB example** with the preset. Express wins on time and
   economy wins on cost. Reduce the cost ceiling to 200 with two offers
   required to see why neither would get the assignment. Ties use the other
   metric and then the worker name in ASCII order.
4. Load deployments, review the route matrix and choose the sizing button
   under **Execution limits**. For N workers the five-round protocol reserves
   N + 4 sessions and 2N + 2 messages. Timeout and parallelism stay unchanged.
5. Review the pinned versions and download team.json. Run
   `sentra-swarm team.json --check` against the intended runtime.

The simulator does not contact workers. It can model a policy before
deployments are available. It cannot predict actual offers or enforce
spending. Quotes live only in the open editor and never enter the exported
team. Changing members or leader clears the sample quotes. The export
contains the current policy, including any ceilings changed during simulation.

## Explain a recorded dispatch

Select a dispatch conversation under **Runs → Swarms**. The monitor reads
the visible session inputs. It makes no new requests for quotes. Each round
shows its phase, including any verification and correction rounds.

When the leader receives an award inbox, the monitor checks the recorded
offers against the policy and ranks them again. It checks the declared winner,
eligible count, deployment versions, peer lists, phase sequence and worker
and reviewer roles. The deciding factor compares the top two eligible offers.
A single qualifying offer wins only if the policy allows it.

- **Compare recorded quotes** reveals cost and duration estimates and the
  policy ceilings. Eligible workers appear in selection order. Declines,
  over-budget offers and offers above the time ceiling follow. The generic
  timeline can still expose individual messages through **Reveal text**.
- **No award is visible** can mean bidding is still underway, the coordinator
  stopped, or too few workers qualified. Consult the router for the outcome.
- **Check history** suppresses the ranking when required turns are missing
  or inconsistent. Refresh after parallel turns appear. Session data alone
  cannot establish the authenticity of a claim.
- With verification enabled, a completed leader turn can contain an unapproved
  candidate. The monitor hides the leader answer shortcut for the entire run.
  Review the router decision for the final verdict. Verification inboxes still
  contain sensitive evidence, including proposed answers.
- The counts export adds worker, reviewer, eligible offer and correction counts
  where available. It excludes worker names, prices, reasons and answers.

## Configure reviewers and preview decisions

In **Runs → Swarms → Build a swarm team**, choose **Verified transfer** for
the four-pack transfer example, or enable **Verify answers before release**
under **Specialist dispatch**. Deploy compatible packs and check the digests
against approved builds. The preset reserves eight rounds, nine sessions and
15 messages for the initial answer and one possible correction.

1. Select at least one dedicated reviewer. Each needs a distinct deployment
   digest across the team. Reviewers receive the full task, assignment,
   worker result and proposed answer. Confirm they may see that information.
   Keep two or more bidding workers. Only workers appear in sample quotes.
2. Set a strict majority or unanimity and mark any mandatory approvals.
   Changing membership, leader or reviewer selection resets the threshold
   to unanimity. If no reviewers remain, the builder blocks export until
   you choose replacements or explicitly turn verification off.
3. Set a correction limit from zero to five. Zero disables corrections.
   Each correction asks the leader to revise its answer and all reviewers
   to vote again. The worker does not repeat its task.
4. Open **Try sample votes**. Choose a verdict for each reviewer. Any
   rejection takes precedence over a correction request. A correction
   request on the final permitted answer leads to human review. Abstentions
   never count toward approval. Switching answer version clears sample votes.
5. Use the sizing button after changing roles or correction limits. It
   updates rounds, sessions and messages while preserving timeout and
   concurrency. Review the exported JSON, then run
   `sentra-swarm team.json --check` against the intended runtime.

The preview models a single complete vote. It does not invoke agents, inspect
actual evidence or detect repeated proposed answers. Sample votes stay local
and are excluded from the configuration. The runtime can still stop on
malformed replies, repeated answers or a deployment change.

## Inspect recorded reviewer votes

Open a verified dispatch in **Runs → Swarms**. Once a complete verification
round is visible, choose **Inspect completed votes**. This is a read-only
operation. It reads result events for the assignment, worker output, proposed
answers and completed voting rounds. It starts no sessions.

The console compares the task, assignment, work result and proposed answer
in each reviewer's inbox with the corresponding records. It checks that
correction feedback came from reviewers requesting changes, that each new
answer differs from earlier candidates and that the same policy applies
throughout. A missing or inconsistent result prevents the tally from being
shown. Refresh the run and check the router trace if this happens.

Each round shows approval, rejection, correction and abstention counts.
A rejection blocks release. A correction request takes precedence over a
majority of approvals. When no corrections remain, the request requires
human review. Mandatory approvals and quorum apply to each new answer
independently. The view can show earlier complete rounds while a later vote
is still running. A correction request does not prove another round started.

- **Reveal reviewers and reasons** displays the individual votes and
  potentially sensitive text. Missing mandatory reviewers are named in the
  summary. Hide verification history to discard the loaded details.
- **Export vote counts** downloads the inspected round numbers, outcomes,
  vote totals and counts of missing mandatory approvals. It excludes names,
  reasons, session IDs, task content and proposed answers.

A read has a 30-second deadline, at most four concurrent streams and a 2 MiB
limit per stream. Session inputs and events are evidence of visible guest
activity. Only the router can confirm the final run outcome.

## Compare two runs

Select a conversation, expand **Compare runs** and choose a baseline.
The selector includes only other visible runs from the same owner and
coordination mode with no history warnings. It disappears when no suitable
baseline exists. Select a specific conversation to keep it in view while
new runs arrive.

Read the change column as selected minus baseline. A positive delivery count
means the selected run received more messages. Expand **Changed delivery
counts by route** to see which sender and recipient pairs account for the
difference. A missing route contributes zero visible deliveries. Participant
changes reflect agents that received turns, and version comparisons use the
version labels recorded on those turns.

For dispatch runs the view shows both worker selections, eligible offer
counts when both awards are visible, reviewer counts and corrections started.
It flags changes to selection policy or review rules. A missing award can
reflect an incomplete run. Different tasks, retention and in-flight sessions
can all affect the comparison.

Choose **Compare completed votes** when both runs have completed ballots.
The console reads result events for one run at a time with a shared 45-second
deadline. Council rounds show support and challenge counts. Verified dispatch
rounds show approvals, rejections and correction requests. If either read
fails, the comparison displays no vote totals. Inspect each run to investigate
the failure or confirm the final router decision.

**Export comparison counts** downloads workload totals, signed differences,
membership and route change counts, and flags for changed leaders, selections
and policies. It omits individual route labels, participant names, version
strings, run IDs, quotes, ballots, task text and answers.

## Reuse a saved team and review deployment changes

Open **Runs → Swarms → Build a swarm team → Import team.json**. Select a
UTF-8 JSON file up to 128 KiB. The console reads it locally. It never uploads
the file, starts a session or changes a deployment.

1. Preview the coordination mode, leader, participants and route count.
   Verified dispatch teams also identify who will receive the full task.
   Click **Discard file** to keep the existing draft, or **Replace draft
   with saved team** to load the file and clear sample votes and quotes.
2. Load or refresh deployments. Missing agents, ambiguous names, invalid
   versions or routes blocked by the current manifest prevent export.
3. For a changed build, compare the full saved and deployed digests with
   your approved build records. Even a change after the first 12 characters
   blocks export. **Use deployed digest** updates that participant in the
   draft only. Reimport the original file to restore its pins.
4. Review the edited policy, routes and limits. **Recheck and download
   team.json** reads the inventory again. If the deployments change during
   review, refresh and inspect the new differences. Use a fresh run ID
   after changing pins or policy. Recovery requires the original team.

The importer accepts conversation, council, dispatch and verified dispatch
files. It uses SDK defaults for omitted optional fields. Export normalizes
field order and defaults. The builder requires two-way leader routes and
whole-number limits. Duplicate JSON fields, unknown options, invalid rosters
and incomplete budgets for the configured protocol fail before the draft
changes. Use a team configuration file without runtime credentials, tasks,
recovery snapshots or session records.

## Review draft edits before export

Open **Build a swarm team** and apply a saved team or choose a preset.
That starting configuration becomes the baseline. A new team starts with
an empty roster and the default execution limits.

**Review changes** compares the current draft with its baseline. It shows
the original and proposed participant roles, leader, accepted pins, directed
routes, voting rules, dispatch settings and execution limits. Reordering
participants or routes does not count as a change. An empty numeric input
appears as unset while you edit it.

Use **Highlights only** to focus on newly enabled routes, new reviewers,
leadership changes, accepted deployment pins, reduced approval requirements
and increased limits. Highlights are prompts for review. Check the complete
list before exporting. A newly selected route still needs permission in
the sender's live manifest.

- **Undo** and **Redo** retain up to 50 edits in this open editor. Loading a
  preset or applying a file can also be undone. The previous draft and its
  baseline return together. Editing after undo clears the redo list.
- **Restore** returns to the starting configuration, including its saved
  digests. You can undo a restore. Live deployment inventory stays current,
  so restoring an old pin can block export again.
- **Export all change counts** downloads category totals, including enabled
  and disabled route counts, even when the list is filtered. It excludes
  participant names, digest values, route labels and configuration values.
- **Reset team and clear history** or close the editor to discard the draft
  and its history. Undo and redo do not recover sample votes, quotes or
  unapplied file previews.

The editor keeps history in memory. Downloading team.json leaves the
baseline unchanged. Apply the downloaded team to use it as a new baseline.

## Rehearse a conversation before launch

In **Build a swarm team**, select **Conversation** and at least two agents.
Open **Rehearse message routes** below the execution limits. This local
exercise uses the draft route matrix. It sends no requests, runs no agents
and accepts no task or message text. The council and dispatch protocols have
their own decision previews.

1. Start with the leader's operator task. It uses one session and does not
   count toward the peer message budget. Enter the number of messages from
   each active agent to each recipient. Zero means no delivery.
2. Choose **Keep state for the next turn** for any sender that will retain
   information. The preview combines the sender, upstream origins of all
   its incoming messages and origins from its saved state. Every origin
   must allow the destination, except when the destination is that origin.
   Saved origins persist while the agent is idle. Clearing state takes effect
   after the current turn's outgoing messages.
3. Check the projected recipients and cumulative usage. Each recipient gets
   one session in the next round. All senders together can deliver at most
   16 messages to one inbox per round. A single invalid delivery blocks the
   whole round. Choose **Advance round** to record a valid step.
4. When the leader is active again, leave all outgoing counts at zero and
   choose **Finish with a leader answer**. For a worked example, choose the
   cutover preset and **Try cutover exchange**. The four rounds require six
   sessions and six peer messages.

**Edit previous round** reopens the last step. Editing routes or limits
replays recorded steps and identifies the first blocked round. Restarting,
changing participants or leader, undoing draft changes or closing the
builder discards the rehearsal. The team configuration never includes it.
**Export recorded round counts** omits names, routes and the uncommitted
next step.

Use the deployment checks separately. A successful rehearsal only covers
the proposed deliveries, origin rules, inbox capacity and workload limits.
It cannot predict guest output, execution time or live deployment permissions.

## Save and automate routing regression tests

Under **Rehearse message routes**, use **Route tests** to retain a set of
expected outcomes while editing a conversation team. Every draft change
replays the suite locally. Tests are advisory and do not block team export.

- **Expected completion**. Finish a rehearsal involving at least one peer.
  Enter a unique lowercase test ID such as `cutover-check` and choose
  **Save route test**. The same conversation must still reach the leader's
  final answer within the draft limits.
- **Expected denial**. Advance through the allowed rounds, then plan exactly
  one blocked sender and recipient pair. Leave state retention off for this
  last step. Save the test without advancing. It records every origin missing
  permission to send to that recipient. The same set must block that delivery.
  Opening the route, adding a new blocker, losing a participant or failing
  in an earlier round all fail the test.

For example, start with the cutover team and choose **Leader and peers only**.
Send one message from swarm-lead to swarm-copy and advance. Plan one message
from swarm-copy to swarm-gate. Save this denial as `no-direct-handoff`.
Choose **All peer pairs** to see the regression, then restore the hub routes.

Use **Load into rehearsal** to examine a test. Imported suites replace the
current list only after confirmation. Tests stay separate from team.json
and draft undo history. Resetting the team or closing the builder clears
them. Save a copy with **Download route tests**. Files contain test IDs,
participant names, message counts, routing choices and state retention
flags. They exclude message contents, agent results, deployment pins and
credentials. The limit is 32 tests and 128 KiB per suite.

### Run from the repository root

Use Node 22.18+ with a conversation team exported by the builder. The runner
uses the same TypeScript logic as the console and needs no web build,
runtime connection or credentials.

```sh
node scripts/check-swarm-routes.mjs team.json route-tests.json
```

| Exit | Meaning |
| --- | --- |
| 0 | Every expected outcome matched |
| 1 | One or more routing expectations changed |
| 2 | Invalid arguments, team or suite, or unreadable input |

For valid inputs, stdout contains total, passed and failures. The failures
array lists one-based test positions in file order, omitting participant
names and test IDs. This checks the saved routing configuration only.
Run `sentra-swarm team.json --check` separately against the target runtime
to verify deployed permissions and pins.

## Find gaps in route tests

Open **Explore route coverage** under **Route tests**. The summary counts
each direction separately. A team with N participants has N × (N − 1)
possible directions. The allowed and blocked totals reflect the draft
matrix. A group with no possible routes shows **No routes**.

A direction counts as covered when flipping that one permission would
break a currently passing test. Failing tests earn no credit. One test can
exercise several directions and several tests can exercise the same direction.

- **Direct tests** lists test positions where that sender attempts delivery
  to that recipient.
- **Upstream tests** lists positions where another agent forwards information
  originating from that sender, including origins retained in saved state.
- **Upstream only** finds permissions exercised through forwarding but never
  by the sender directly.

For example, if B forwards a message from A to C, the router checks both
B → C and A → C. A test expecting only A → C to block the delivery protects
both directions. Allowing A → C removes the expected denial. Disabling B → C
adds a second blocker and also fails the test.

Choose **Load exchange** or **Load denial** to replace the rehearsal with a
short example for a gap. Inspect the sequence and confirm it expresses the
intended policy before giving it a test ID and saving it. Loading an example
never edits permissions or saves a test automatically. **No short example**
means the proposed path through the leader could not exercise that direction
under the current limits and routes. A different plan may still work.

**Export coverage counts** omits test IDs and participant names. To use the
same measurements offline, add the following options to the repository's
Node runner.

```sh
node scripts/check-swarm-routes.mjs team.json route-tests.json --coverage
node scripts/check-swarm-routes.mjs team.json route-tests.json --min-coverage=90
```

The minimum is a whole percentage from 0 to 100 across all directions.
It implies coverage reporting. The runner rounds percentages down and returns
exit 1 if the overall percentage is below the minimum or any test fails.
Invalid options return exit 2. Without options the existing output is unchanged.
Full coverage only measures individual permission changes in this model.
It cannot establish that the policy is correct or cover every combination
of changes, guest behavior or live deployment constraints.

## Turn a conversation into a routing regression test

1. Select a completed conversation with at least two active participants and
   a leader turn in the last round. Dispatch and council runs are excluded.
2. Choose **Capture routing test** to read every visible turn, even when a
   participant filter is active. This opens up to four event streams at a
   time with a 45 second overall timeout and a 2 MiB limit per stream.
   Cancel or switch conversations to stop the reads.
3. Give the test a unique, non-sensitive ID and download `route-tests.json`.
   In the team builder, import the file and choose **Append tests** to
   keep existing cases. Duplicate IDs or a combined suite beyond 32 tests
   or 128 KiB leave the original suite intact. Download the combined suite
   to run it against a team file with the CLI above.

Capture checks the leader's final reply, reconciles each sender's messages
with the next round in order per recipient, and replays peer permissions,
origin propagation and state retention. Missing results or inconsistent
deliveries prevent export. The test records agent names, routes, counts,
retention decisions and completion. It omits prompts, message bodies,
answers, private state values, session identifiers and deployment pins.
Review the agent names and test ID before sharing. Replay checks routing
behavior. It does not compare private state values or verify answer quality.

## Compare a proposed routing policy with a baseline

Open **Compare routing policies** in Route tests and select a previously
exported conversation team. Edit the draft or the suite to refresh both
sides of the comparison. The baseline stays in memory until cleared,
replaced or the panel unmounts. Neither team is deployed.

Inspect new failures first. Expand a group to see each test's previous
and current result. Rehearse a case with the current leader to investigate
a failure. The panel also lists roster, leadership and budget changes.
Timeout and concurrency settings are displayed but rehearsal only enforces
round, session and message limits. Deployment pins and live permissions
are outside this comparison.

For a CI check, run the same suite on both team files.

```sh
node scripts/check-swarm-routes.mjs proposed.json route-tests.json \
  --baseline=previous.json --require-change-coverage
```

The optional baseline adds an `impact` object to stdout. The console
download contains that object alone. Test positions start at one in file
order. The four groups are `regressions`, `fixes`, `stillFailing` and
`passing`. The summary omits names and failure messages. Compare covered
and total permissions together when the roster changes.

- All candidate failures still return exit 1, including existing failures.
  A baseline failure alone does not fail the check.
- With `--require-change-coverage`, exit 1 also applies when any newly
  enabled or disabled permission lacks a passing candidate test. Direct
  and upstream checks both count, including expected denials. An enabled
  edge involving a new member counts as a change. Previously enabled
  routes to or from departed members count as retired and are excluded.
- Use `--min-coverage` as well to enforce overall candidate coverage.
  Invalid inputs or a change gate without a baseline return exit 2.
