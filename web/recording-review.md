# Verify agent recordings

Open **Verify recordings** from **Runs** or **Agent audit trail**. Select up to 12 sessions. Search and filters preserve your selection, including runs outside the current view. Expand **Selected runs** to check the full list.

If you know which host should have signed these recordings, obtain its public key through an independent channel. Enter all 64 hexadecimal characters. For different expected keys, review each group separately.

## What happens when you start

**Verify selected** fetches one masked recording at a time. Sentra checks that the recording belongs to the selected session, agent and version, then sends the bundle to the existing runtime verifier. The runtime logs each successful export. A later export can include this audit event, so its step count and digest may change even after the run finishes.

**Stop remaining** leaves requests already sent in flight. **Re-export and retry** fetches new copies for stopped or unavailable checks. It leaves completed verdicts intact. Start a new selection to recheck a rejected signature or a mismatched run.

## Reading the results

- **Valid signature** means the verifier accepted the recording digest and signature under the included public key. Check the expected signer separately. An unexpected signer still counts toward valid signatures.
- **Needs review** includes any unsuccessful check, unexpected signer, empty recording, unexpected zero-based step number, or unreadable or decreasing timestamp. Equal timestamps are allowed. A clean sequence cannot establish that the recording includes every action.
- **Run identity mismatch** and **Unsupported recording** stop before signature verification. Check the selected run and the runtime version.
- **Recording unavailable** means the export failed. Check access and whether the host has recording enabled. **Verification unavailable** means the verifier failed to return a usable verdict for the supplied signer.

The aggregate JSON covers the entire selection even when the results are filtered. It contains counts only, including source totals from valid recordings matched to runs. It omits signer keys, session identifiers, digests and step content. Use the individual replay page for a fresh signed recording.
