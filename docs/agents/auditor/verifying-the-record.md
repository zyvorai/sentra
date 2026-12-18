---
title: Verifying the record
sidebar_position: 0
---

# Verifying the audit record and evidence

## What is recorded

The runtime writes an append-only journal, `audit.jsonl` in its state directory. It holds approval events (`planned`, `approved`, `denied`), brokered outside calls (method, host and path only, never the query string, headers or credentials), and exports. Every entry stores the SHA-256 of the one before it.

## Check the chain

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$URL/v1/audit?limit=5"
```

The answer includes `chain: {"chain_ok": true, "entries": 18}`. If it is broken it says `chain_ok: false` and `broken_at`, the position of the first entry that does not match.

Tests on a copy of a real journal:

| Change made to the file | Result |
|---|---|
| one line edited | `chain_ok: false`, `broken_at` the edited entry |
| one line deleted from the middle | `chain_ok: false`, `broken_at` the entry after it |
| the last three lines removed | **`chain_ok: true`**, 15 entries instead of 18 |
| change reverted | `chain_ok: true` again |

**The chain cannot detect removal of the newest entries**, because nothing follows them to disagree. To catch that, keep earlier evidence: each pack records the chain's `last_seq` and `last_hash` (below). If a later pack has a lower `last_seq` than an earlier one, entries were removed. Anyone who can write the state directory can also rewrite the whole file with a fresh chain; the chain protects against partial edits, not against an owner of the machine.

## Evidence pack

Needs `ZYVOR_AGENT_RECORDING_KEY` on the runtime; without it the route answers 404.

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$URL/v1/evidence" > evidence.json
```

The answer has `bundle`, `digest`, `signature` and `signer` (the public key). The bundle lists agents, approvals, controls, emergency stops, and an `audit_chain` summary:

```json
{"verified": true, "first_seq": 0, "last_seq": 18, "entries_total": 19,
 "last_hash": "f4f6a2dc…", "broken_at": null}
```

Store each pack with its date.

## Session recording

```bash
curl -s -H "Authorization: Bearer $TOKEN" "$URL/v1/sessions/$ID/recording" > rec.json
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  "$URL/v1/recordings/verify" -d @rec.json
```

The check answered `{"signer": "…", "valid": true}`. The recording masks event data and approval text; the journal detail inside it is an allowlist of plain values.

## What this proves, and what it does not

Proves: a journal, or a recording, has not been edited in the middle since it was written, and a signed bundle came from the holder of the signing key.

Does not prove: that the machine was honest when it wrote an entry, that nothing was removed from the end (see above), or who the signing key belongs to unless you have recorded the public key somewhere you trust. Whether a recording signed before a key change still verifies after a state restore with a different key was not tested.

## What was checked

On 2026-12-18 on a lab host: the four journal tests in the table, the evidence pack's shape and `audit_chain` summary, a signed recording verified as valid. Not checked: OCSF export for a SIEM, scheduled evidence packs (`ZYVOR_AGENT_EVIDENCE_DIR`), the console's evidence page.
