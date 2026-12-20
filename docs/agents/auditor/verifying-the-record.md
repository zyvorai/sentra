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

### Check a pack offline

`keep-evidence verify` does not check this pack: it answers `unknown evidence format`, because it reads a different format, and no `sentra-agent` command verifies a `/v1/evidence` pack yet. To check a pack with no help from the runtime:

1. Take the `bundle` object and write it as compact JSON (no spaces; the runtime's keys are already in sorted order). The SHA-256 of those bytes must equal `digest`.
2. Verify `signature` (hex) as an Ed25519 signature over the **raw 32 digest bytes**, not the 64-character hex text, using `signer` (hex, the 32-byte public key). Signing the hex text does not verify.
3. Compare `signer` with the public key you recorded earlier for this runtime. A pack signed by an unknown key only proves it is self-consistent.

```python
import json, sys, hashlib
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.exceptions import InvalidSignature

pack = json.load(open(sys.argv[1]))
compact = json.dumps(pack["bundle"], separators=(",", ":"), sort_keys=True, ensure_ascii=False).encode()
digest = hashlib.sha256(compact).digest()          # 32 raw bytes
if digest.hex() != pack["digest"]:
    sys.exit("digest mismatch: the bundle was changed")
key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(pack["signer"]))
try:
    key.verify(bytes.fromhex(pack["signature"]), digest)   # sign over the raw digest bytes
except InvalidSignature:
    sys.exit("signature invalid")
print("valid; signer", pack["signer"])
```

Run it with `python3 verify_evidence.py evidence.json`; it needs the `cryptography` package. On a pack it accepts it prints `valid; signer <key>`; on a changed bundle it stops with `digest mismatch`.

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

## Verified on 2026-12-20, lab host, what ran

- The chain and the evidence pack: `GET /v1/evidence`, `GET /v1/sessions/{id}/recording`, and `POST /v1/recordings/verify` returned `valid: true`; an edited bundle returned `{"valid": false, "reason": "the bundle does not match its digest"}`.
- The offline check above, done in Python with `cryptography` against a real pack from the lab host: the digest equalled the SHA-256 of the compact `bundle`, and the Ed25519 signature verified over the raw digest bytes with the `signer` key. Signing the hex text did not verify.
- Backup and restore: after a restore `GET /v1/audit` gave `chain_ok: true`, and the evidence pack and a recording verified; removing the last two lines of `audit.jsonl` left `chain_ok: true` with fewer entries, as described above.
- The script printed here was run on 2026-12-21 on a laptop (Python 3 with `cryptography`) against a pack in the same shape built locally with a throwaway key and fake data: accepted the intact pack and refused an edited one with `digest mismatch`. It was not re-run against a pack from a runtime.
- Earlier, on 2026-12-18: the four journal tests in the table and the `audit_chain` summary.

## Not verified

- OCSF export for a SIEM, scheduled evidence packs (`ZYVOR_AGENT_EVIDENCE_DIR`), the console's evidence page.
- Whether a recording signed before a key change still verifies after a restore with a different key.
- Packs with non-ASCII text in the bundle: the script uses UTF-8 without escaping; this was not checked against the runtime.
