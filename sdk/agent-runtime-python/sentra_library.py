# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Operator-side signed release approvals for evaluated skill libraries."""
import json
import re
import subprocess

from sentra_evals import release_gate
from sentra_experiments import _require
from sentra_harness import _digest

_NAMESPACE = "sentra-skill-release-v1"


def release_bytes(source, digest, runs, gate):
    """Bytes for a trusted evaluator to sign after testing the named library."""
    _require(isinstance(source, dict) and {"repo", "commit", "scope"} <= source.keys()
             and set(source) <= {"repo", "commit", "scope", "path", "prefix"}
             and all(isinstance(v, str) and v.strip() for v in source.values())
             and re.fullmatch("[a-f0-9]{40}", source["commit"])
             and re.fullmatch("[a-f0-9]{64}", digest), "invalid scoped release")
    verdict = release_gate(runs, **gate)
    _require(verdict["allowed"], "evaluation held release")
    manifest = dict(namespace=_NAMESPACE, source=source, digest=digest,
                    evidence=_digest(runs), policy=gate, verdict=verdict)
    return json.dumps(manifest, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def import_release(client, source, digest, runs, gate, *, signer, allowed_signers, signature, expect=None):
    """Verify a detached OpenSSH signature before preview and again before import."""
    payload = release_bytes(source, digest, runs, gate)
    _require(re.fullmatch(r"[a-zA-Z0-9_@.+-]{1,128}", signer), "invalid signer")
    result = subprocess.run(["ssh-keygen", "-Y", "verify", "-f", str(allowed_signers),
                             "-I", signer, "-n", _NAMESPACE, "-s", str(signature)],
                            input=payload, capture_output=True, timeout=10)
    _require(result.returncode == 0, "untrusted release")
    path = "skill-libraries/import"
    reply = client._request("POST", path, dict(source))
    preview = reply["library"]
    _require(reply.get("preview") is True and preview["digest"] == digest and preview["skills"]
             and preview["conflicts"] == 0 and all(preview.get(k) == v for k, v in source.items()),
             "skill preview changed or conflicting")
    review = _digest([signer, payload.decode(), preview])
    if expect is None:
        return dict(review=review, signer=signer, library=preview)
    _require(expect == review, "release review changed")
    result = client._request("POST", path, dict(source, confirm=digest))
    record = result["record"]
    _require(record["digest"] == digest and all(record.get(k) == v for k, v in source.items()),
             "unconfirmed release, inspect registry")
    return record
