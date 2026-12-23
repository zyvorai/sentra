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
from sentra_file_policy import authorize


def _text(data):
    require(len(data) <= ws.LIMIT and b"\0" not in data, "expected text up to 64 KiB")
    data.decode("utf-8")


def _git_env(root):
    # Both trees contain only validated, explicitly selected paths. Avoid invoking
    # a repository's filters, external diff programs or user-supplied Git options.
    return dict(PATH=os.environ["PATH"], LC_ALL="C", HOME=str(root),
               GIT_CONFIG_NOSYSTEM="1", GIT_ATTR_NOSYSTEM="1",
               GIT_CEILING_DIRECTORIES=str(root.parent))


def _patch(root):
    result = subprocess.run(
        ["git", "diff", "--no-index", "--no-prefix", "--no-ext-diff", "--no-textconv",
         "--no-renames", "--no-color", "--full-index", "--", "a", "b"],
        cwd=root, env=_git_env(root), capture_output=True, timeout=30)
    require(result.returncode in (0, 1) and not result.stderr, "Git diff failed")
    require(bool(result.stdout) == (result.returncode == 1), "incomplete Git diff")
    return result.stdout


def _selection(files):
    require(isinstance(files, (list, tuple)) and 1 <= len(files) <= 64, "select 1-64 files")
    for name in files:
        ws.parts(name)
    selected = sorted(files)
    require(len(set(selected)) == len(files), "duplicate path")
    require(not any(b.startswith(a + "/") for a in selected for b in selected),
            "file selected as a parent")
    return selected


def _guest(machine, name, *, optional=False):
    encoded = remote(machine, "get", name)
    if optional and encoded is None:
        return None
    require(isinstance(encoded, str) and len(encoded) <= 4 * ((ws.LIMIT + 2) // 3),
            "missing or oversized guest file")
    guest = base64.b64decode(encoded, validate=True)
    _text(guest)
    return guest


def _finish(manifest, patch, preview, output, expect):
    changed = manifest["changed"]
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


def review(machine, directory, files, *, preview=False, output=None, expect=None):
    """Capture a bounded selection twice across review and export, pinning both sides."""
    require((output is None) == (expect is None), "use --output and --expect together")
    selected = _selection(files)
    authorize(machine, selected, "pull")
    rows = []
    with tempfile.TemporaryDirectory(prefix="sentra-review-") as temp:
        root = Path(temp)
        before, after = root / "a", root / "b"
        before.mkdir()
        after.mkdir()
        for name in selected:
            local = ws.access(directory, name)
            guest = _guest(machine, name)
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
    return _finish(manifest, patch, preview, output, expect)


def _group(machines, files):
    require(isinstance(machines, (list, tuple)) and 2 <= len(machines) <= 32, "select 2-32 workers")
    workers = {m.root.name: m for m in machines}
    require(len(workers) == len(machines), "duplicate worker name")
    selected = _selection(files)
    require(len(selected) * len(workers) <= 256, "limit collection to 256 guest reads")
    for worker in workers.values():
        authorize(worker, selected, "pull")
    return workers, selected


def _scope(workers, directory):
    return dict(workspace=str(Path(directory).resolve()),
                workers={name: str(vm.root) for name, vm in workers.items()})


def baseline(machines, directory, files, output):
    """Capture the shared starting bytes only after all workers agree."""
    workers, selected = _group(machines, files)
    destination = Path(output).resolve()
    require(not destination.is_relative_to(Path(directory).resolve())
            and all(not destination.is_relative_to(m.root) for m in workers.values()),
            "save the baseline outside the project and worker directories")
    contents = {}
    for path in selected:
        local = ws.access(directory, path)
        if local is not None:
            _text(local)
        for machine in workers.values():
            require(_guest(machine, path, optional=True) == local, "worker differs from starting tree")
        contents[path] = None if local is None else base64.b64encode(local).decode()
    snapshot = dict(version=1, scope=_scope(workers, directory), files=contents)
    data = json.dumps(snapshot, sort_keys=True, separators=(",", ":")).encode()
    require(len(data) <= 8 << 20, "snapshot too large")
    with open(output, "xb", opener=lambda p, flags: os.open(p, flags, 0o600)) as dest:
        dest.write(data)
        dest.flush()
        os.fsync(dest.fileno())
    return dict(sha256=ws.digest(data), files=len(contents), workers=len(workers))


def _load_base(base, workers, directory, selected):
    require(isinstance(base, (tuple, list)) and len(base) == 2, "supply baseline and digest")
    with open(base[0], "rb") as stream:
        data = stream.read((8 << 20) + 1)
    require(len(data) <= 8 << 20 and ws.digest(data) == base[1], "baseline digest mismatch")
    snapshot = json.loads(data)
    require(snapshot["version"] == 1 and snapshot["scope"] == _scope(workers, directory)
            and sorted(snapshot["files"]) == selected, "baseline selection mismatch")
    result = {}
    for path, value in snapshot["files"].items():
        result[path] = None if value is None else base64.b64decode(value, validate=True)
        if value is not None:
            _text(result[path])
    return result


def _merge(root, original, current, proposals):
    """Return (clean, bytes). Never put conflict markers into the patch."""
    for incoming in proposals:
        if current == incoming:
            continue
        if current == original:
            current = incoming
            continue
        if None in (original, current):
            return False, None
        for name, data in (("current", current), ("base", original), ("incoming", incoming)):
            (root / name).write_bytes(data)
        result = subprocess.run(["git", "merge-file", "-p", "current", "base", "incoming"],
                                cwd=root, env=_git_env(root), capture_output=True, timeout=30)
        require(0 <= result.returncode <= 127 and not result.stderr, "Git merge failed")
        if result.returncode:
            return False, None
        current = result.stdout
        _text(current)
    return True, current


def collect(machines, directory, files, *, base=None, take=None, preview=False, output=None, expect=None):
    """Consolidate whole-file proposals against one shared, quiescent baseline."""
    require((output is None) == (expect is None), "use --output and --expect together")
    workers, selected = _group(machines, files)
    starting = _load_base(base, workers, directory, selected) if base is not None else None
    take = {} if take is None else take
    require(isinstance(take, dict) and all(path in selected and worker in workers
                                          for path, worker in take.items()), "invalid worker choice")
    rows, conflicts = [], []
    with tempfile.TemporaryDirectory(prefix="sentra-collect-") as temp:
        before, after = Path(temp) / "a", Path(temp) / "b"
        before.mkdir()
        after.mkdir()
        for path in selected:
            local = ws.access(directory, path)
            if local is not None:
                _text(local)
            original = local if starting is None else starting[path]
            variants, unchanged = {}, []
            for worker in sorted(workers):
                data = _guest(workers[worker], path, optional=original is None)
                if data == original:
                    unchanged.append(worker)
                else:
                    variants.setdefault(data, []).append(worker)
            require(starting is not None or local is not None or variants, "selected file absent everywhere")
            options = [dict(sha256=ws.digest(data), workers=names) for data, names in variants.items()]
            choice = take.get(path)
            chosen = local
            state = "unchanged"
            proposals = list(variants)
            if choice is not None:
                require(len(variants) > 1 and choice not in unchanged, "choose a conflicting proposal")
                proposals = [data for data, names in variants.items() if choice in names]
            if starting is None:
                clean = len(proposals) <= 1
                chosen = proposals[0] if proposals else local
            else:
                clean, chosen = _merge(Path(temp), original, local, proposals)
            if not clean:
                state = "conflict"
                conflicts.append(path)
                if preview:
                    for option, data in zip(options, variants):
                        option["text"] = data.decode("utf-8")
            elif chosen != local:
                if choice is not None:
                    state = "resolved"
                elif len(variants) > 1 or original != local:
                    state = "merged"
                else:
                    state = "create" if local is None else "modify"
            rows.append(dict(path=path, state=state, host=ws.digest(local), unchanged=unchanged,
                             variants=options, take=choice,
                             selected=ws.digest(chosen) if state != "conflict" else None))
            if starting is not None:
                rows[-1].update(original=ws.digest(original), host_changed=original != local)
            if clean and chosen != local:
                if local is not None:
                    ws.access(before, path, local)
                ws.access(after, path, chosen)
        patch = b"" if conflicts else _patch(Path(temp))
    if conflicts:
        require(output is None, "resolve all conflicting files before export")
        return dict(files=rows, conflicts=conflicts, review=None, patch_sha256=None)
    changed = sum(row["selected"] != row["host"] for row in rows)
    require(bool(changed) == bool(patch), "unexpected Git diff")
    manifest = dict(files=rows, conflicts=[], changed=changed, patch_sha256=ws.digest(patch),
                    **_scope(workers, directory))
    if starting is not None:
        manifest["baseline_sha256"] = base[1]
    return _finish(manifest, patch, preview, output, expect)
