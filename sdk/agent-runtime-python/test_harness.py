# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from sentra_harness import assess, compose, probe, recall, remember
from test_experiments import session, uid


def report(i, *results):
    return dict(agent="ops", session_id=uid(i), status="completed", remaining=[], rollback=[],
                not_checked=["unobserved"], checked=[
                    dict(source="receipt", check=f"private-url-{n}", result=result)
                    for n, result in enumerate(results)])


class Harness(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.parent = session(1)
        self.sessions = {uid(i): session(i) for i in range(1, 6)}
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.client.fork_session.side_effect = [self.sessions[uid(i)] for i in range(2, 6)]
        self.task = "private task"
        self.edits = {"verification": "verify outputs", "planning": "plan first"}
        self.reports = {uid(2): report(2, "failed", "failed"),
                        uid(3): report(3, "passed", "failed"),
                        uid(4): report(4, "failed", "passed")}
        self.client.report.side_effect = self.reports.__getitem__

    def run_trial(self, edits=None):
        receipt = probe(self.client, uid(1), self.task, edits or self.edits, confirm=True)
        for row in receipt["trials"]:
            self.sessions[row["session_id"]]["status"] = "completed"
        return receipt

    def test_preview_and_limits(self):
        preview = probe(self.client, uid(1), self.task, self.edits)
        self.assertNotIn("private", str(preview))
        self.client.fork_session.assert_not_called()
        self.client.steer.assert_not_called()
        for edits in [{}, {"guardrails": "disable"}, {"planning": "a"*4096},
                      {"planning": "a", "verification": "a"}]:
            with self.assertRaises(ValueError):
                probe(self.client, uid(1), self.task, edits, confirm=True)
        self.client.fork_session.assert_not_called()

    def test_compose_and_detect_changed_checks(self):
        receipt = self.run_trial()
        self.assertEqual(self.client.steer.call_count, 3)
        args = self.client, receipt, self.task, self.edits
        result = assess(*args)
        self.assertNotIn("private", str(result))
        proposal = compose(*args, expect=result["review"])
        self.assertEqual(proposal["instruction"], "plan first\n\nverify outputs")
        self.assertEqual(self.client.steer.call_count, 3)
        for value in self.reports.values():
            value["checked"][0]["check"] = "different"
        with self.assertRaisesRegex(ValueError, "changed"):
            compose(*args, expect=result["review"])

    def test_missing_checks_and_risk(self):
        receipt = self.run_trial()
        args = self.client, receipt, self.task, self.edits
        self.reports[uid(3)]["checked"].pop()
        self.reports[uid(4)]["remaining"].append("private")
        result = assess(*args)
        self.assertEqual(result["contrasts"]["planning"]["state"], "incomparable")
        self.assertEqual(result["contrasts"]["verification"]["state"], "regression")
        with self.assertRaisesRegex(ValueError, "no supported"):
            compose(*args, expect=result["review"])
        for row in self.reports.values():
            row["checked"] = []
        self.assertTrue(all(v["state"] == "incomparable" for v in assess(*args)["contrasts"].values()))

    def test_no_credit_for_trading_checks(self):
        receipt = self.run_trial()
        self.reports[uid(2)] = report(2, "passed", "failed")
        result = assess(self.client, receipt, self.task, self.edits)
        self.assertEqual(result["contrasts"]["verification"]["state"], "regression")
        self.assertEqual(result["contrasts"]["planning"]["state"], "unchanged")

    def test_identity_and_incomplete_receipts(self):
        receipt = self.run_trial()
        args = self.client, receipt, self.task, self.edits
        for changes in [dict(status="running"), dict(user_id="other"), dict(sandbox_id=uid(102)),
                        dict(forked_from=dict(session_id=uid(1), seq=100))]:
            self.sessions[uid(3)] = dict(session(3), **changes)
            with self.assertRaises(ValueError):
                assess(*args)
        receipt["trials"][1]["state"] = "steer-unconfirmed"
        with self.assertRaisesRegex(ValueError, "incomplete"):
            assess(*args)

    def test_pinned_lesson(self):
        edits = {"combined": "review assumptions"}
        receipt = self.run_trial(edits)
        args = self.client, receipt, self.task
        with tempfile.TemporaryDirectory() as root:
            dest = Path(root) / "lesson.json"
            with self.assertRaises(ValueError):
                remember(*args, edits["combined"], dest, expect=assess(*args, edits)["review"])
            self.assertFalse(dest.exists())
            self.reports[uid(3)] = report(3, "passed", "passed")
            review = assess(*args, edits)["review"]
            pin = remember(*args, edits["combined"], dest, expect=review)
            self.assertEqual(dest.stat().st_mode & 0o077, 0)
            self.assertNotIn("private", dest.read_text())
            self.assertEqual(recall(dest, pin, agent="ops", version="a"*12), edits["combined"])
            with self.assertRaises(FileExistsError):
                remember(*args, edits["combined"], dest, expect=review)
            with self.assertRaises(ValueError):
                recall(dest, pin, agent="ops", version="b"*12)
            dest.write_text("{}")
            with self.assertRaises(ValueError):
                recall(dest, pin, agent="ops", version="a"*12)
