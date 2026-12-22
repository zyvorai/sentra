# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Offline, non-destructive checkpoint recovery for the local Linux driver."""
import ctypes
import json
import os
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

from sentra_bundle import check_disk, load_spec, require


def _run(root, *args):
    return subprocess.run(["qemu-img", *args], cwd=root, check=True,
                          stdout=subprocess.PIPE, text=True).stdout


def inventory(root, verify=False):
    disk = root / "disk.qcow2"
    check_disk(disk)
    info = json.loads(_run(root, "info", "-f", "qcow2", "--output=json", disk.name))
    require(not info.get("backing-filename") and not info.get("dirty-flag"),
            "expected clean standalone image")
    if verify:
        _run(root, "check", "-f", "qcow2", "--output=json", disk.name)
    rows = sorted(info.get("snapshots", []), key=lambda s: (s["date-sec"], s["date-nsec"]))
    names = [s["name"] for s in rows]
    require(len(names) == len(set(names)) and
            all(re.fullmatch("[a-zA-Z][a-zA-Z0-9_-]{0,47}", n) for n in names),
            "unsupported or duplicate checkpoint names")
    return dict(virtual_bytes=info["virtual-size"], allocated_bytes=info["actual-size"],
                checked=verify, checkpoints=rows)


def plan(report, selector, keep):
    require(type(keep) is int and keep >= 1, "keep must be a positive integer")
    rows = report["checkpoints"]
    names = [row["name"] for row in rows]
    if re.fullmatch("~[0-9]{1,4}", selector):
        index = len(names) - 1 - int(selector[1:])
        require(index >= 0, "generation unavailable")
    else:
        require(selector in names, "unknown checkpoint")
        index = names.index(selector)
    selected = rows[index]
    retained = names[max(0, index + 1 - keep):index + 1]
    return dict(checkpoint=selected["name"], resumable=selected["vm-state-size"] > 0,
                retained=retained, omitted=[name for name in names if name not in retained])


def _publish(stage, destination):
    # Linux RENAME_NOREPLACE also rejects a directory created during the copy.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(-100, os.fsencode(stage), -100, os.fsencode(destination), 1):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), str(destination))


def branch(machine, destination, selector, keep=1, dry_run=False):
    """Restore a checkpoint into an independent child. Never start or mutate the parent."""
    root = machine.root
    target = Path(destination).absolute()
    require(not os.path.lexists(target) and not target.resolve().is_relative_to(root),
            "choose a new destination outside the source")
    with machine.offline():
        spec = load_spec(root / "Sentrafile")
        report = inventory(root, verify=True)
        result = plan(report, selector, keep)
        result.update(destination=str(target), created=False)
        if dry_run:
            return result
        stage = Path(tempfile.mkdtemp(dir=target.parent))
        try:
            disk = "disk.qcow2"
            subprocess.run(["cp", "--reflink=auto", "--sparse=always", "--",
                            str(root / disk), str(stage / disk)], check=True)
            (stage / "Sentrafile").write_text(json.dumps(spec))
            _run(stage, "snapshot", "-f", "qcow2", "-a", result["checkpoint"], disk)
            for name in result["omitted"]:
                _run(stage, "snapshot", "-f", "qcow2", "-d", name, disk)
            child = inventory(stage, verify=True)
            require([row["name"] for row in child["checkpoints"]] == result["retained"]
                    and child["virtual_bytes"] == report["virtual_bytes"],
                    "unexpected child checkpoint inventory")
            _publish(stage, target)
            result.update(created=True, allocated_bytes=child["allocated_bytes"])
            return result
        finally:
            if stage.exists():
                shutil.rmtree(stage)


def compare(left, right):
    """Compare active guest-visible disk content, configuration and checkpoint names."""
    require(left.root != right.root, "choose two distinct machines")
    with left.offline(), right.offline():
        a, b = inventory(left.root), inventory(right.root)
        config_a, config_b = load_spec(left.root / "Sentrafile"), load_spec(right.root / "Sentrafile")
        proc = subprocess.run(["qemu-img", "compare", "-q", "-f", "qcow2", "-F", "qcow2",
                               str(left.root / "disk.qcow2"), str(right.root / "disk.qcow2")])
        if proc.returncode not in (0, 1):
            proc.check_returncode()
        names_a = {s["name"] for s in a["checkpoints"]}
        names_b = {s["name"] for s in b["checkpoints"]}
        return dict(same_disk=proc.returncode == 0 and a["virtual_bytes"] == b["virtual_bytes"],
                    changed_fields=sorted(k for k in config_a if config_a[k] != config_b[k]),
                    only_left=sorted(names_a - names_b), only_right=sorted(names_b - names_a),
                    allocated_delta_bytes=b["allocated_bytes"] - a["allocated_bytes"])
