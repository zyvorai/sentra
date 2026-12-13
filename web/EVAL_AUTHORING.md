# Building agent evaluations

Administrators can open **Evals** and choose **New eval** for a starter case or **Copy eval** to reuse the cases and agent from a saved suite. Copies start in JSON mode. Choose **Edit in form** to work on individual cases. Use a different name for the copy so operators can tell the suites apart.

## Prepare cases

1. Select the agent and enter an eval name of up to 120 UTF-8 bytes.
2. Add, duplicate, reorder or remove cases. Each case has a name, optional JSON input and checks. Use distinct names to support [run comparisons](EVAL_COMPARISON.md).
3. Add up to ten checks per case. All checks must pass. A suite supports up to 50 cases. The editor keeps unfinished fields while moving between cases. Correct errors before switching modes, exporting or saving.
4. Use **Test a sample result locally** on a valid form draft to preview one case. Enter a JSON result such as `{"total":42}`, a sample cost and the completion state. A text response needs JSON quotes.
5. Choose **Save eval** to create a new suite. The original suite, history and nightly settings remain untouched. Running the new suite or enabling its nightly schedule is a separate action that can incur model charges.

| Check | Local preview |
| --- | --- |
| Session completes | Uses the sample completion flag |
| Contains or excludes text | Case-sensitive match on the string or compact JSON, with null treated as empty text |
| JSON value equals | Compares the value at a JSON pointer, including nested arrays and escaped keys. An empty pointer selects the entire result |
| Maximum cost | Passes at or below the USD limit |
| Regular expression | Requires the runtime's Rust regex engine |
| Model judge | Requires the configured judge model. An omitted threshold defaults to 0.7 |

The preview supplies no evidence about real model performance. Server validation remains authoritative, including regex syntax. Numeric precision and JSON serialization can affect results. Keep large integer identifiers as strings.

## Import and export

Export writes a plain UTF-8 JSON array containing the case inputs and check definitions. Review for sensitive data before sharing. Sample outputs, sample costs, run history, scheduling preferences and the selected agent are excluded. Import accepts files up to 2 MiB and asks before replacing all draft cases. Invalid files leave the draft intact.

Drafts live on the page. Leaving or refreshing it discards unsaved edits. Switching between the Evals and Security tests tabs preserves the draft.

## Verify

From web, run npm test and npm run build. With Chromium available, run node eval-authoring-smoke.mjs and node eval-comparison-smoke.mjs. Both use the mock gateway.
