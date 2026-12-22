# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Review selected guest outputs without writing them into the host checkout."""
import base64
import json
import os
import subprocess
import tempfile
from pathlib import Path

import sentra_workspace as ws
from sentra_bundle import require
from sentra_projects import remote


def _text(data):
    require(len(data) <= ws.LIMIT and b"\0" not in data, "expected text up to 64 KiB")
    data.decode("utf-8")


def _patch(root):
    # Both trees contain only validated, explicitly selected paths. Avoid invoking
    # a repository's filters, external diff programs or user-supplied Git options.
    env = dict(PATH=os.environ["PATH"], LC_ALL="C", HOME=str(root),
               GIT_CONFIG_NOSYSTEM="1", GIT_ATTR_NOSYSTEM="1",
               GIT_CEILING_DIRECTORIES=str(root.parent))
    result = subprocess.run(
        ["git", "diff", "--no-index", "--no-prefix", "--no-ext-diff", "--no-textconv",
         "--no-renames", "--no-color", "--full-index", "--", "a", "b"],
        cwd=root, env=env, capture_output=True, timeout=30)
    require(result.returncode in (0, 1) and not result.stderr, "Git diff failed")
    require(bool(result.stdout) == (result.returncode == 1), "incomplete Git diff")
    return result.stdout


def review(machine, directory, files, *, preview=False, output=None, expect=None):
    """Capture a bounded selection twice across review and export, pinning both sides."""
    require((output is None) == (expect is None), "use --output and --expect together")
    require(isinstance(files, (list, tuple)) and 1 <= len(files) <= 64, "select 1-64 files")
    for name in files:
        ws.parts(name)
    selected = sorted(files)
    require(len(set(selected)) == len(files), "duplicate path")
    require(not any(b.startswith(a + "/") for a in selected for b in selected),
            "file selected as a parent")
    rows = []
    with tempfile.TemporaryDirectory(prefix="sentra-review-") as temp:
        root = Path(temp)
        before, after = root / "a", root / "b"
        before.mkdir()
        after.mkdir()
        for name in selected:
            local = ws.access(directory, name)
            encoded = remote(machine, "get", name)
            require(isinstance(encoded, str) and len(encoded) <= 4 * ((ws.LIMIT + 2) // 3),
                    "missing or oversized guest file")
            guest = base64.b64decode(encoded, validate=True)
            _text(guest)
            if local is not None:
                _text(local)
                ws.access(before, name, local)
            ws.access(after, name, guest)
            state = "create" if local is None else "unchanged" if guest == local else "modify"
            rows.append(dict(path=name, state=state, host=ws.digest(local), guest=ws.digest(guest)))
        patch = _patch(root)
    changed = sum(row["state"] != "unchanged" for row in rows)
    require(bool(changed) == bool(patch), "unexpected Git diff")
    manifest = dict(files=rows, changed=changed, patch_sha256=ws.digest(patch))
    pin = ws.digest(json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode())
    if output is not None:
        require(pin == expect, "review changed, inspect a fresh preview")
        require(changed, "nothing to export")
        with open(output, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as dest:
            dest.write(patch)
            dest.flush()
            os.fsync(dest.fileno())
    if preview:
        manifest["patch"] = patch.decode("utf-8")
    return dict(manifest, review=pin)
