# Review an agent release

Administrators can open **Agents → Versions → Review release** for any
non-live version. The same link appears in Marketplace version history.
The URL identifies the agent and candidate. Opening it fetches fresh
evidence, so the live baseline can change between visits.

## Before a switch

1. Record the full live version ID in the change record. Verify the intended
   candidate ID, especially when several versions share a short prefix.
2. Filter configuration changes by category. Review additions and removals
   of credential references, outbound hosts and private network access.
   Check storage compatibility in both directions and verify runtime limits.
3. Choose a session window of 1, 7 or 30 days. Follow the latest failure
   links or compare the latest traces. These runs may have different inputs.
4. Check repeated passes across 2, 3, 5, 10 or 20 candidate attempts. Inspect
   regressions and gaps in Evals. Use the replay filter to inspect differing
   outputs, errors or regressions against the live baseline.
5. Check pending schedules and pause status. Agree on monitoring ownership
   and rollback thresholds. Refresh before acting if the deployment changed.
6. Download the review for the change record. Use the existing Versions
   controls separately if a switch is approved.

## Interpreting evidence

| Panel | Scope and limitations |
| --- | --- |
| Manifest | Selected fields and digest only. Membership ignores repeated values and ordering. Omitted settings may inherit runtime defaults. |
| Performance | Visible sessions by start time. Success divides completions by completed, failed and expired sessions. Timings cover completed sessions from creation to last update. |
| Suites | Each set compares its latest complete runs using case names and matching checks. Streaks also consider incomplete attempts. Historical input equality cannot be established. |
| Replay | The newest dated replay for this candidate is used even if unfinished. Only pairs from the current live version are counted. |
| Schedules | Counts each schedule once by its next listed start. The next 24 hours include the snapshot instant and exclude the end boundary. |
| Pauses | Reports global or selected-agent pauses. An unavailable response leaves the state unknown. |

Requests run concurrently and do not form an atomic database snapshot.
A failure to identify the live record stops the review. Optional source
failures appear as unavailable. Absence of findings cannot establish safety.

## Rollback and export

To prepare a rollback, recheck the current live version and locate the
previously recorded version. Review the reverse comparison. After an
authorized switch, check new sessions and scheduled work. External effects
and persistent data changes require separate recovery procedures.

The checklist is local. Refreshing, changing criteria or switching candidate
resets it. The JSON schema `sentra.release-review.v1` uses suite ordinals,
field labels, aggregate metrics, findings and checklist booleans in page order.
It excludes raw session and version IDs, case names, hostnames, credential
references, manifest values and replay notes. Review aggregate statistics
before sharing. The page URL itself contains identifiers.

## Verification

From the web directory run `npm test`, `npm run typecheck`, `npm run build`
and `node release-review-smoke.mjs` with Chromium available. The browser
fixture covers registry navigation, partial data, comparison links, mobile
layout, checklist reset, download, a changed live pointer and absence of
write requests.
