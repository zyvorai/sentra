# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Local version history and retirement policy for reviewed instruction catalogs."""
import argparse
import json
import os
import sqlite3
import sys
from contextlib import closing, contextmanager
from pathlib import Path

import sentra_monitor
from sentra_catalog import _load, _select, _validate
from sentra_experiments import _id, _identity, _name, _require, _version
from sentra_harness import _digest, _instruction, probe


def _key(entry):
    return _digest(_instruction(entry["lesson"]["instruction"]))


def _active(catalog, retired):
    return {k: v for k, v in catalog["entries"].items() if _key(v) not in retired}


class Registry:
    """One trusted local directory per owner, runtime and agent version."""

    def __init__(self, directory, *, agent, version):
        root = Path(directory)
        root.mkdir(mode=0o700, exist_ok=True)
        _require(root.is_dir() and not root.is_symlink() and root.stat().st_uid == os.getuid()
                 and not root.stat().st_mode & 0o077, "use a private registry directory")
        self.path = root.resolve() / "catalog.sqlite"
        self.scope = dict(agent=_name(agent), version=_version(version))
        with self._db() as db:
            db.execute("CREATE TABLE IF NOT EXISTS catalogs(pin TEXT PRIMARY KEY, body TEXT NOT NULL)")
            db.execute("CREATE TABLE IF NOT EXISTS revisions(id INTEGER PRIMARY KEY, body TEXT NOT NULL)")
            self._head(db)
            sentra_monitor.initialize(db)
            db.execute("CREATE TABLE IF NOT EXISTS repairs(review TEXT PRIMARY KEY, receipt TEXT)")

    @contextmanager
    def _db(self):
        _require(not self.path.is_symlink(), "invalid registry path")
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            yield db

    def _head(self, db):
        row = db.execute("SELECT body FROM revisions ORDER BY id DESC LIMIT 1").fetchone()
        if not row:
            return dict(self.scope, revision=0, catalog=None, retired=[], review=None)
        head = json.loads(row[0])
        pin = head.pop("review")
        _require(pin == _digest([str(self.path), head]), "invalid registry revision")
        head["review"] = pin
        _require(all(head[k] == v for k, v in self.scope.items()), "wrong registry deployment")
        return head

    def _catalog(self, db, pin):
        if pin is None:
            return dict(entries={})
        row = db.execute("SELECT body FROM catalogs WHERE pin=?", (pin,)).fetchone()
        _require(row is not None, "unknown snapshot")
        catalog = json.loads(row[0])
        _require(_digest(catalog) == pin, "corrupt catalog")
        _validate(catalog)
        _require(all(catalog[k] == v for k, v in self.scope.items()), "wrong snapshot deployment")
        return catalog

    def history(self, limit=20):
        _require(type(limit) is int and 1 <= limit <= 100, "invalid history limit")
        with self._db() as db:
            self._head(db)
            rows = db.execute("SELECT body FROM revisions ORDER BY id DESC LIMIT ?", (limit,))
            return [json.loads(row[0]) for row in rows]

    def publish(self, path, pin, *, expect=None):
        catalog = _load(path, 4 << 20)
        _require(_digest(catalog) == pin, "catalog pin mismatch")
        _validate(catalog)
        _require(all(catalog[k] == v for k, v in self.scope.items()), "wrong snapshot deployment")
        return self._change("publish", pin, expect, catalog)

    def rollback(self, revision, *, expect=None):
        _require(type(revision) is int and revision > 0, "invalid revision")
        return self._change("rollback", revision, expect)

    def retire(self, name, *, expect=None):
        return self._change("retire", _name(name), expect)

    def reinstate(self, name, *, expect=None):
        return self._change("reinstate", _name(name), expect)

    def _change(self, action, target, expect, catalog=None, *, expected_head=None):
        with self._db() as db:
            head = self._head(db)
            if expected_head is not None:
                _require(head["review"] == expected_head, "registry changed")
            previous = self._catalog(db, head["catalog"])
            retired = set(head["retired"])
            held = head.get("quarantine", {})
            before = _active(previous, retired | set(held))
            if action == "rollback":
                row = db.execute("SELECT body FROM revisions WHERE id=?", (target,)).fetchone()
                _require(row is not None, "unknown revision")
                catalog = self._catalog(db, json.loads(row[0])["catalog"])
            elif action in ("retire", "reinstate"):
                catalog = previous
                _require(target in catalog["entries"], "unknown lesson")
                key = _key(catalog["entries"][target])
                _require((key in retired) == (action == "reinstate"), "already in requested state")
                if action == "retire":
                    retired.add(key)
                else:
                    retired.remove(key)
            pin = _digest(catalog)
            _require(pin != head["catalog"] or sorted(retired) != head["retired"], "no change")
            after = _active(catalog, retired | set(held))
            diff = dict(added=sorted(after.keys() - before.keys()),
                        removed=sorted(before.keys() - after.keys()),
                        changed=sorted(k for k in before.keys() & after.keys() if before[k] != after[k]),
                        blocked=sorted(catalog["entries"].keys() - after.keys()))
            plan = dict(self.scope, revision=head["revision"]+1, previous=head["review"],
                        action=action, target=target, catalog=pin, retired=sorted(retired),
                        quarantine=held, since=head.get("since", {}), **diff)
            plan["review"] = _digest([str(self.path), plan])
            if expect is None:
                return dict(plan, applied=False)
            _require(expect == plan["review"], "registry plan changed")
            if action in ("publish", "repair"):
                db.execute("INSERT OR IGNORE INTO catalogs VALUES (?,?)", (pin, json.dumps(catalog)))
                self._catalog(db, pin)
            db.execute("INSERT INTO revisions VALUES (?,?)", (plan["revision"], json.dumps(plan)))
            return dict(plan, applied=True)

    def _choose(self, db, task, minimum, reveal, canary=None):
        head = self._head(db)
        _require(head["revision"], "empty registry")
        catalog = self._catalog(db, head["catalog"])
        held = head.get("quarantine", {})
        entries = _active(catalog, set(head["retired"]))
        if canary is None:
            catalog["entries"] = _active(catalog, set(head["retired"]) | set(held))
        else:
            _require(canary in entries and _key(entries[canary]) in held, "no eligible quarantine")
            catalog["entries"] = {canary: entries[canary]}
        result = _select(catalog, head["catalog"], task, minimum, reveal)
        if canary is not None:
            result["canary"] = _digest(_instruction(task))
        result["revision"] = head["revision"]
        result["review"] = _digest([head["review"], result["review"]])
        return result

    def select(self, task, *, minimum=1, reveal=False):
        with self._db() as db:
            return self._choose(db, task, minimum, reveal)

    def trial(self, client, parent_id, task, *, minimum=1, expect=None, canary=None):
        parent_id = _id(parent_id)
        parent = client.get_session(parent_id)
        identity = _identity(parent)
        _require(parent["id"] == parent_id and parent["status"] == "running"
                 and identity[:2] == (self.scope["agent"], self.scope["version"]), "parent mismatch")
        # Serialize submission with changes to the active retirement policy.
        with self._db() as db:
            plan = self._choose(db, task, minimum, True, canary)
            plan["review"] = _digest([parent_id, parent["sandbox_id"], identity, plan["review"]])
            if expect is None:
                return plan
            _require(plan["edits"] and expect == plan["review"], "empty or stale selection")
            entries = self._catalog(db, plan["catalog"])["entries"]
            receipt = probe(client, parent_id, task, plan["edits"], confirm=True, expected_identity=identity)
            sentra_monitor.track(db, receipt, plan, entries, parent)
            return receipt

    def reconcile(self, *, wins=3, apply=False):
        """Evaluate cached evidence atomically. Never start remote work."""
        _require(type(wins) is int and 2 <= wins <= 10 and type(apply) is bool, "invalid policy")
        with self._db() as db:
            head = self._head(db)
            _require(head["revision"], "empty registry")
            catalog = self._catalog(db, head["catalog"])
            active = _active(catalog, set(head["retired"]))
            held = dict(head.get("quarantine", {}))
            since = dict(head.get("since", {}))
            health = sentra_monitor.health(db, active, head["revision"], 10, 3, 25, since=since)
            latest = db.execute("SELECT COALESCE(MAX(id),0) FROM observations").fetchone()[0]
            blocked, restored, progress = {}, [], {}
            for name, entry in sorted(active.items()):
                key, pin = _key(entry), entry["pin"]
                if key not in held:
                    if name in health["alerts"]:
                        blocked[name] = health["skills"][name]["reasons"]
                        held[key] = dict(after=latest, reasons=blocked[name])
                    continue
                # A cohort must use the currently selected lesson digest, after
                # the block, with distinct tasks and no unresolved newer trials.
                rows = db.execute("""SELECT id,pair,outcome FROM observations
                    WHERE lesson=? AND id>? ORDER BY id DESC LIMIT ?""",
                    (pin, held[key]["after"], wins)).fetchall()
                tasks = set()
                for _, raw, outcome in rows:
                    task = json.loads(raw).get("canary")
                    if outcome != "improved" or not task or task in tasks:
                        break
                    tasks.add(task)
                progress[name] = len(tasks)
                if len(tasks) == wins:
                    restored.append(name)
                    del held[key]
                    # Keep the successful canaries while excluding the incident.
                    since[pin] = rows[-1][0] - 1
            changed = bool(blocked or restored)
            result = dict(revision=head["revision"], quarantine=blocked, recover=restored,
                          consecutive=progress, required=wins, applied=False)
            if not changed or not apply:
                return result
            available = _active(catalog, set(head["retired"]) | set(held))
            plan = dict(self.scope, revision=head["revision"]+1, previous=head["review"],
                        action="reconcile", target=dict(wins=wins, through=latest),
                        catalog=head["catalog"], retired=head["retired"], quarantine=held,
                        since=since, added=restored, removed=sorted(blocked), changed=[],
                        blocked=sorted(catalog["entries"].keys() - available.keys()))
            plan["review"] = _digest([str(self.path), plan])
            db.execute("INSERT INTO revisions VALUES (?,?)", (plan["revision"], json.dumps(plan)))
            return dict(result, revision=plan["revision"], applied=True)

    def refresh(self, client, *, limit=32):
        return sentra_monitor.refresh(self, client, limit)

    def health(self, *, window=10, minimum=3, drop=25):
        with self._db() as db:
            head = self._head(db)
            entries = _active(self._catalog(db, head["catalog"]), head["retired"])
            result = sentra_monitor.health(db, entries, head["revision"], window, minimum, drop,
                                           since=head.get("since"))
            result["quarantined"] = sorted(k for k, v in entries.items() if _key(v) in head.get("quarantine", {}))
            return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    for field in ("directory", "agent", "version"):
        parser.add_argument(field)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("history")
    policy = commands.add_parser("reconcile", help="preview quarantine and recovery from cached outcomes")
    policy.add_argument("--apply", action="store_true")
    policy.add_argument("--wins", type=int, default=3)
    health = commands.add_parser("health", help="report paired trial outcomes for active lessons")
    health.add_argument("--window", type=int, default=10)
    health.add_argument("--minimum", type=int, default=3)
    health.add_argument("--drop", type=int, default=25)
    health.add_argument("--refresh", action="store_true")
    health.add_argument("--limit", type=int, default=32)
    commands.add_parser("choose").add_argument("--minimum", type=int, default=1)
    for action in ("publish", "retire", "reinstate", "rollback"):
        cmd = commands.add_parser(action)
        cmd.add_argument("target", type=int if action == "rollback" else str)
        if action == "publish":
            cmd.add_argument("pin")
        cmd.add_argument("--expect")
    args = parser.parse_args(argv)
    try:
        registry = Registry(args.directory, agent=args.agent, version=args.version)
        if args.action == "health":
            updated = {}
            if args.refresh:
                from sentra_agent import Client
                client = Client(os.getenv("SENTRA_AGENT_URL", "http://127.0.0.1:9096"),
                                token=os.getenv("SENTRA_AGENT_TOKEN"))
                updated = registry.refresh(client, limit=args.limit)
            result = registry.health(window=args.window, minimum=args.minimum, drop=args.drop)
            if args.refresh:
                result["refresh"] = updated
            print(json.dumps(result, indent=2))
            if updated.get("unavailable"):
                return 2
            if result["alerts"] or result["quarantined"]:
                return 1
            return 0 if result["skills"] and all(
                s["state"] == "clear" for s in result["skills"].values()) else 3
        if args.action == "reconcile":
            result = registry.reconcile(wins=args.wins, apply=args.apply)
        elif args.action == "history":
            result = registry.history()
        elif args.action == "choose":
            raw = sys.stdin.buffer.read(4097)
            _require(len(raw) <= 4096, "oversized task")
            result = registry.select(raw.decode(), minimum=args.minimum)
        elif args.action == "publish":
            result = registry.publish(args.target, args.pin, expect=args.expect)
        else:
            result = getattr(registry, args.action)(args.target, expect=args.expect)
        print(json.dumps(result, indent=2))
        return int(args.action == "choose" and not result["choices"])
    except Exception as error:
        print("Registry command failed (" + type(error).__name__ + ").", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
