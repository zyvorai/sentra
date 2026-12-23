# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import Mock

from sentra_catalog import build
from sentra_harness import _digest
from sentra_registry import Registry, main
from test_experiments import session, uid
from test_harness import report


class Monitor(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.scope = dict(agent="ops", version="a"*12)
        self.reg = Registry(self.root / "registry", **self.scope)
        self.publish("planning", "check assumptions")
        self.sessions = {uid(1): session(1)}
        self.reports = {}
        self.client = Mock()
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.client.report.side_effect = self.reports.__getitem__
        self.client.fork_session.side_effect = self.fork

    def publish(self, name, text):
        lesson = dict(self.scope, instruction=text, wins=2, tasks=3, source="c"*64, review="a"*64)
        path = self.root / "lesson"
        path.write_text(json.dumps(lesson))
        spec = dict(path=path, keywords=["test"], component="planning", pin=_digest(lesson))
        dest = self.root / name
        pin = build(dest, {name: spec}, **self.scope)
        plan = self.reg.publish(dest, pin)
        self.reg.publish(dest, pin, expect=plan["review"])

    def fork(self, parent):
        i = len(self.sessions)+1
        self.sessions[uid(i)] = session(i)
        return self.sessions[uid(i)]

    def submit(self, control="failed", candidate="passed"):
        args = self.client, uid(1), "private test"
        plan = self.reg.trial(*args)
        self.reg.trial(*args, expect=plan["review"])
        end = len(self.sessions)
        for index, outcome in [(end-1, control), (end, candidate)]:
            self.sessions[uid(index)]["status"] = "completed"
            self.reports[uid(index)] = report(index, outcome)

    def test_drift_and_idempotent_refresh(self):
        for _ in range(3):
            self.submit()
        self.submit("passed")
        self.submit()
        self.submit()
        self.assertEqual(self.reg.refresh(self.client), {"improved": 5, "unchanged": 1})
        self.assertEqual(self.reg.refresh(self.client), {})
        result = self.reg.health(window=3, minimum=3, drop=33)
        skill = result["skills"]["planning"]
        self.assertEqual(skill["reasons"], ["win-rate-drop"])
        self.assertEqual(skill["recent"]["win_percent"], 66.67)
        self.assertEqual(skill["prior"]["win_percent"], 100)
        self.assertEqual(self.reg.health(window=3, drop=34)["alerts"], [])
        self.assertNotIn("private", str(result))
        with closing(sqlite3.connect(self.reg.path)) as db:
            self.assertNotIn("private", str(db.execute("SELECT * FROM observations").fetchall()))

    def test_regression_and_failed_control(self):
        self.submit("passed", "failed")
        self.submit()
        self.sessions[uid(4)]["status"] = "failed"
        self.reg.refresh(self.client)
        skill = self.reg.health()["skills"]["planning"]
        self.assertEqual(skill["reasons"], ["regression"])
        self.assertEqual(skill["recent"]["comparable"], 1)
        self.assertEqual(skill["recent"]["outcomes"]["control-failed"], 1)
        self.assertEqual(self.reg.select("test")["state"], "selected")

    def test_pending_queue_fairness(self):
        self.submit()
        self.submit()
        self.sessions[uid(2)]["status"] = "running"
        self.assertEqual(self.reg.refresh(self.client, limit=1), {"pending": 1})
        self.assertEqual(self.reg.refresh(self.client, limit=1), {"improved": 1})
        skill = self.reg.health(minimum=1)["skills"]["planning"]
        self.assertEqual(skill["state"], "partial")
        self.sessions[uid(2)]["status"] = "completed"
        self.sessions[uid(3)]["status"] = "cancelled"
        self.assertEqual(self.reg.refresh(self.client), {"candidate-failed": 1})
        self.assertEqual(self.reg.health()["alerts"], ["planning"])

    def test_history_follows_pin(self):
        self.submit()
        self.reg.refresh(self.client)
        self.publish("alias", "check assumptions")
        self.assertEqual(self.reg.health(minimum=1)["skills"]["alias"]["state"], "clear")
        self.publish("replacement", "check something else")
        self.assertEqual(self.reg.health()["skills"]["replacement"]["recent"]["total"], 0)
        self.reg.rollback(1, expect=self.reg.rollback(1)["review"])
        self.assertEqual(self.reg.health()["skills"]["planning"]["recent"]["total"], 1)

    def test_unavailable_then_incomparable(self):
        self.submit()
        self.sessions[uid(3)]["user_id"] = "another"
        self.assertEqual(self.reg.refresh(self.client), {"unavailable": 1})
        self.sessions[uid(3)]["user_id"] = "operator"
        self.reports[uid(3)]["checked"] = []
        self.assertEqual(self.reg.refresh(self.client), {"incomparable": 1})
        self.assertIsNone(self.reg.health()["skills"]["planning"]["recent"]["win_percent"])

    def test_incomplete_trial(self):
        self.client.fork_session.side_effect = TimeoutError()
        args = self.client, uid(1), "test"
        self.reg.trial(*args, expect=self.reg.trial(*args)["review"])
        self.assertEqual(self.reg.health()["skills"]["planning"]["recent"]["outcomes"], {"incomplete": 1})
        self.assertEqual(self.reg.refresh(self.client), {})

    def test_offline_cli_and_bounds(self):
        args = [str(self.reg.path.parent), "ops", "a"*12, "health", "--minimum", "1"]
        for code in (3, 0, 1):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(args), code)
                self.assertIn("planning", json.loads(out.getvalue())["skills"])
            self.submit("passed" if code == 0 else "failed", "failed" if code == 0 else "passed")
            self.reg.refresh(self.client)
        for invalid in [dict(minimum=True), dict(window=501), dict(drop=0), dict(window=2, minimum=3)]:
            with self.assertRaises(ValueError):
                self.reg.health(**invalid)

    def quarantine(self):
        self.submit("passed", "failed")
        self.reg.refresh(self.client)
        preview = self.reg.reconcile()
        self.assertFalse(preview["applied"])
        self.assertEqual(preview["quarantine"], {"planning": ["regression"]})
        self.assertEqual(self.reg.select("test")["state"], "selected")
        result = self.reg.reconcile(apply=True)
        self.assertTrue(result["applied"])
        self.assertEqual(self.reg.select("test")["state"], "abstained")
        self.assertEqual(self.reg.health()["quarantined"], ["planning"])

    def canary(self, task, name="planning", checks=("passed",)):
        args = self.client, uid(1), "test " + task
        plan = self.reg.trial(*args, canary=name)
        self.assertEqual(plan["forks"], 2)
        self.reg.trial(*args, canary=name, expect=plan["review"])
        end = len(self.sessions)
        for i, outcomes in [(end-1, ("failed",)*len(checks)), (end, checks)]:
            self.sessions[uid(i)]["status"] = "completed"
            self.reports[uid(i)] = report(i, *outcomes)

    def test_quarantine_recovery_and_recurrence(self):
        args = self.client, uid(1), "test"
        old = self.reg.trial(*args)
        self.quarantine()
        with self.assertRaises(ValueError):
            self.reg.trial(*args, expect=old["review"])
        for task in ("one", "two", "three"):
            self.canary(task)
        self.assertEqual(self.reg.reconcile()["consecutive"]["planning"], 0)
        self.reg.refresh(self.client)
        self.assertEqual(self.reg.reconcile()["recover"], ["planning"])
        self.assertEqual(self.reg.select("test")["state"], "abstained")
        self.assertTrue(self.reg.reconcile(apply=True)["applied"])
        self.assertEqual(self.reg.health()["skills"]["planning"]["state"], "clear")
        self.assertFalse(self.reg.reconcile(apply=True)["applied"])
        self.assertEqual(self.reg.select("test")["state"], "selected")
        self.quarantine()

    def test_duplicate_and_partial_wins_do_not_restore(self):
        self.quarantine()
        for task in ("one", "two", "two"):
            self.canary(task)
        self.reg.refresh(self.client)
        result = self.reg.reconcile(apply=True)
        self.assertFalse(result["applied"])
        self.assertEqual(result["consecutive"]["planning"], 1)
        self.canary("partial", checks=("passed", "failed"))
        self.reg.refresh(self.client)
        self.assertEqual(self.reg.reconcile()["consecutive"]["planning"], 0)
        self.assertNotIn("test partial", self.reg.path.read_bytes().decode(errors="ignore"))

    def test_rollback_and_manual_retirement(self):
        self.quarantine()
        self.publish("alias", "check assumptions")
        self.assertEqual(self.reg.health()["quarantined"], ["alias"])
        self.assertEqual(self.reg.select("test")["state"], "abstained")
        self.reg.rollback(1, expect=self.reg.rollback(1)["review"])
        self.assertEqual(self.reg.select("test")["state"], "abstained")
        self.reg.retire("planning", expect=self.reg.retire("planning")["review"])
        with self.assertRaises(ValueError):
            self.reg.trial(self.client, uid(1), "test", canary="planning")
        self.assertFalse(self.reg.reconcile(apply=True)["applied"])
        self.reg.reinstate("planning", expect=self.reg.reinstate("planning")["review"])
        self.assertEqual(self.reg.select("test")["state"], "abstained")

    def test_new_instruction_and_canary_scope(self):
        with self.assertRaises(ValueError):
            self.reg.trial(self.client, uid(1), "test", canary="planning")
        self.quarantine()
        self.publish("replacement", "new text")
        self.assertEqual(self.reg.select("test")["state"], "selected")
        with self.assertRaises(ValueError):
            self.reg.trial(self.client, uid(1), "test", canary="replacement")
        self.reg.rollback(1, expect=self.reg.rollback(1)["review"])
        self.assertEqual(self.reg.select("test")["state"], "abstained")

    def test_policy_cli(self):
        self.submit("passed", "failed")
        self.reg.refresh(self.client)
        args = [str(self.reg.path.parent), "ops", "a"*12, "reconcile"]
        for extra in ([], ["--apply"]):
            with redirect_stdout(io.StringIO()) as out:
                self.assertEqual(main(args + extra), 0)
                self.assertEqual(json.loads(out.getvalue())["applied"], bool(extra))
        for invalid in (1, 11, True):
            with self.assertRaises(ValueError):
                self.reg.reconcile(wins=invalid)
