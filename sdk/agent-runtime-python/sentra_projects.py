# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Local versioned templates and operator-selected workspace transfers."""
import base64
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

import sentra_workspace as ws
from sentra_file_policy import authorize
from sentra_bundle import require, unpack
from sentra_recovery import _publish


def remote(machine, op, name, **args):
    action = {"get": "pull", "put": "push", "edit": "push", "digest": "digest", "list": "list"}
    require(op in action, "unknown workspace operation")
    visible = authorize(machine, [name], action[op])
    request = json.dumps(dict(op=op, name=name, **args)).encode()
    helper = Path(ws.__file__).read_text()
    result = machine.exec(["python3", "-I", "-c", helper], stdin=request)
    require(result["code"] == 0, "guest workspace operation failed")
    value = json.loads(result["stdout"])
    if op == "list" and visible is not None:
        prefix = name + "/" if name else ""
        allowed = set()
        for path in visible:
            leaf, separator, _ = path[len(prefix):].partition("/")
            allowed.add((leaf, "dir" if separator else "file"))
        value = [row for row in value if tuple(row) in allowed]
    return value


def sync(machine, directory, files, *, direction="push", apply=False, replace=False):
    """Compute a delta. Refuse conflicting writes unless explicitly requested."""
    require(direction in ("push", "pull"), "choose push or pull")
    require(isinstance(files, (tuple, list)) and 1 <= len(files) <= 64, "select 1-64 files")
    for name in files:
        ws.parts(name)
    require(len(files) == len(set(files)), "duplicate path")
    authorize(machine, files, direction)
    plan = []
    for name in files:
        local = ws.digest(ws.access(directory, name))
        other = remote(machine, "digest", name)
        require(other is None or isinstance(other, str) and re.fullmatch("[a-f0-9]{64}", other),
                "invalid guest digest")
        src, dst = (local, other) if direction == "push" else (other, local)
        state = ("missing" if src is None else "unchanged" if src == dst else
                 "create" if dst is None else "replace" if replace is True else "conflict")
        plan.append(dict(path=name, state=state, source=src, destination=dst))
    if apply is not True or any(row["state"] in ("missing", "conflict") for row in plan):
        return plan
    for row in plan:
        if row["state"] == "unchanged":
            continue
        name = row["path"]
        if direction == "push":
            data = ws.access(directory, name)
            require(ws.digest(data) == row["source"], "source changed")
            receipt = remote(machine, "put", name, expected=row["destination"],
                             data=base64.b64encode(data).decode())
            require(receipt == row["source"], "write unconfirmed")
        else:
            data = base64.b64decode(remote(machine, "get", name), validate=True)
            require(ws.digest(data) == row["source"], "guest file changed")
            ws.access(directory, name, data, row["destination"])
        row["state"] = "copied"
    return plan


class Templates:
    def __init__(self, directory):
        self.root = Path(directory).absolute()
        self.root.mkdir(mode=0o700, exist_ok=True)
        require(not self.root.is_symlink() and self.root.stat().st_uid == os.getuid()
                and not self.root.stat().st_mode & 0o077, "use a private template directory")

    def path(self, ref):
        require(re.fullmatch("[a-z][a-z0-9-]{0,47}@[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}", ref),
                "use name@version")
        return self.root / ref

    def publish(self, machine, ref):
        dest = self.path(ref)
        require(not dest.exists() and not self.root.resolve().is_relative_to(machine.root),
                "version exists or registry inside machine")
        stage = Path(tempfile.mkdtemp(dir=self.root))
        try:
            digest = machine.export(stage / "image.sentra")
            (stage / "sha256").write_text(digest)
            _publish(stage, dest)
            return digest
        finally:
            if stage.exists():
                shutil.rmtree(stage)

    def versions(self):
        return {p.name: (p / "sha256").read_text() for p in sorted(self.root.glob("*@*"))
                if p.is_dir() and not p.is_symlink() and (p / "sha256").is_file()}

    def instantiate(self, ref, destination, digest):
        folder = self.path(ref)
        require(not Path(destination).resolve().is_relative_to(self.root.resolve()),
                "choose a directory outside the registry")
        require((folder / "sha256").read_text() == digest, "template pin mismatch")
        with (folder / "image.sentra").open("rb") as src:
            unpack(src, destination, digest)
