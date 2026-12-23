# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Host-side access decisions for the managed workspace file protocol."""
import hashlib
import json
import os
import sqlite3
import stat
from contextlib import closing, contextmanager
from pathlib import Path

from sentra_workspace import parts

_NAME = ".sentra-files.sqlite"


def _pin(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def protected(root):
    try:
        info = (root / _NAME).lstat()
    except FileNotFoundError:
        return False
    if not (stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
            and info.st_nlink == 1 and not info.st_mode & 0o077):
        raise PermissionError("unsafe workspace policy")
    return True


@contextmanager
def _db(root, create=False):
    path = root / _NAME
    if not protected(root):
        if not create:
            raise PermissionError("missing workspace policy")
        os.close(os.open(path, os.O_EXCL | os.O_CREAT | os.O_WRONLY, 0o600))
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("BEGIN IMMEDIATE")
        if create:
            db.execute("CREATE TABLE IF NOT EXISTS policies(id INTEGER PRIMARY KEY, body TEXT)")
            db.execute("CREATE TABLE IF NOT EXISTS decisions(id INTEGER PRIMARY KEY, body TEXT)")
        yield db


def _current(db):
    row = db.execute("SELECT body FROM policies ORDER BY id DESC LIMIT 1").fetchone()
    if not row:
        raise PermissionError("incomplete workspace policy")
    policy = json.loads(row[0])
    pin = policy.pop("pin")
    if _pin(policy) != pin:
        raise PermissionError("workspace policy changed")
    return dict(policy, pin=pin)


def install(root, project, revision, files, *, previous=None):
    """Atomically replace a previously reviewed file policy or create a new binding."""
    if previous is not None and not protected(root):
        raise ValueError("expected an existing binding")
    policy = dict(project=project, revision=revision, files=files)
    policy["pin"] = _pin(policy)
    with _db(root, create=True) as db:
        if db.execute("SELECT 1 FROM policies").fetchone():
            prior = _current(db)
            if (prior["pin"] != previous or prior["project"] != project
                    or prior["revision"] >= revision):
                raise ValueError("stale workspace binding")
        elif previous is not None:
            raise ValueError("expected an existing binding")
        db.execute("INSERT INTO policies(body) VALUES (?)", (json.dumps(policy),))
    return policy["pin"]


def binding(root):
    if protected(root):
        with _db(root) as db:
            policy = _current(db)
            return {key: policy[key] for key in ("project", "revision", "pin")}
    return None


def inherit(root, child):
    if protected(root):
        with _db(root) as db:
            policy = _current(db)
            install(child, policy["project"], policy["revision"], policy["files"])


def evidence(root, after=0):
    with _db(root) as db:
        return [dict(json.loads(raw), sequence=seq) for seq, raw in db.execute(
            "SELECT id,body FROM decisions WHERE id>? ORDER BY id LIMIT 500", (after,))]


def authorize(machine, names, action):
    root = getattr(machine, "root", None)
    if not isinstance(root, Path) or not protected(root):
        return None
    permitted = True
    visible = []
    with _db(root) as db:
        policy = _current(db)
        files = policy["files"]
        for name in names:
            if name or action != "list":
                parts(name)
            rule = files.get(name, {})
            grants = rule.get("allow", [])
            if action == "list":
                prefix = name + "/" if name else ""
                visible = [path for path, spec in files.items()
                           if path.startswith(prefix) and "pull" in spec["allow"]]
                allowed = not name or bool(visible)
            elif action == "digest":
                allowed = bool(grants)
            else:
                allowed = action in ("pull", "push", "publish") and action in grants
            event = dict(policy=policy["pin"], revision=policy["revision"], action=action,
                         path_digest=_pin(name), classification=rule.get("class", "unclassified"),
                         allowed=allowed)
            db.execute("INSERT INTO decisions(body) VALUES (?)", (json.dumps(event),))
            permitted &= allowed
    if not permitted:
        raise PermissionError("workspace policy denied access")
    return visible
