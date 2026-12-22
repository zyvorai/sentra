# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_harness import remember, recall
from sentra_refinement import refine
from test_experiments import session, uid


def measurement(i, command, service):
    checks = [dict(source=source, check="private label", result="passed" if ok else "failed")
              for source, ok in [("changeset exit_code", command), ("receipt status", service)]]
    return dict(agent="ops", status="completed", session_id=uid(i), checked=checks,
                remaining=[], rollback=[], not_checked=[])


class Refinement(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.task = "private task"
        self.client = Mock()
        self.sessions = {uid(i): session(i) for i in range(1, 4)}
        self.reports = {}
        for i in (2, 3):
            self.finish(i, False, True)
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.client.report.side_effect = self.reports.__getitem__
        self.client.fork_session.side_effect = self.fork
        self.args = self.client, uid(1), [uid(2), uid(3)], self.task, self.root

    def fork(self, parent):
        i = len(self.sessions)+1
        self.sessions[uid(i)] = session(i)
        return self.sessions[uid(i)]

    def finish(self, i, command, service):
        self.sessions[uid(i)]["status"] = "completed"
        self.reports[uid(i)] = measurement(i, command, service)

    def launch(self, budget=6, rounds=3):
        plan = refine(*self.args, budget=budget, rounds=rounds)
        self.assertEqual(plan["state"], "planned")
        self.assertNotIn("private", str(plan))
        return refine(*self.args, budget=budget, rounds=rounds, expect=plan["review"])

    def test_recursive_control_and_final_retest(self):
        self.assertEqual(self.launch()["state"], "waiting")
        self.assertEqual(refine(*self.args, budget=6)["state"], "waiting")
        self.assertEqual(self.client.fork_session.call_count, 2)
        self.finish(4, False, False)
        self.finish(5, True, False)
        plan = refine(*self.args, budget=6)
        self.assertIn("service", plan["edits"]["tool_guidance"])
        self.launch()
        calls = dict(call.args for call in self.client.steer.call_args_list)
        self.assertEqual(calls[uid(6)], calls[uid(5)])
        self.assertIn("service", calls[uid(7)]["instruction"])
        self.finish(6, True, False)
        self.finish(7, True, True)
        self.assertEqual(refine(*self.args, budget=6)["phase"], "validation")
        self.launch()
        self.finish(8, False, False)
        self.finish(9, True, True)
        result = refine(*self.args, budget=6)
        self.assertEqual(result["state"], "validated")
        self.assertEqual(result["spent"], 6)
        self.assertEqual(len(result["completed"]), 2)
        self.assertEqual(result["stop"], "fork-limit")
        self.client.steer.assert_any_call(uid(8), {"instruction": self.task})
        self.assertNotIn("private", "".join(p.read_text() for p in self.root.iterdir()))
        self.assertTrue(all(p.stat().st_mode & 0o077 == 0 for p in self.root.iterdir()))
        self.assertEqual(refine(*self.args, budget=6), result)
        self.assertEqual(self.client.fork_session.call_count, 6)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "lesson"
            pin = remember(self.client, result["receipt"], self.task, result["instruction"],
                           path, expect=result["validation"]["review"])
            self.assertEqual(recall(path, pin, agent="ops", version="a"*12), result["instruction"])

    def test_tie_abstains(self):
        for i in (2, 3):
            self.reports[uid(i)]["remaining"] = ["private"]
        self.launch()
        self.finish(4, False, True)
        self.finish(5, True, True)
        self.finish(6, True, True)
        result = refine(*self.args, budget=6)
        self.assertEqual((result["state"], result["stop"]), ("abstained", "tie"))
        self.assertEqual(self.client.fork_session.call_count, 3)

    def test_validation_rejection(self):
        self.launch(rounds=1)
        self.finish(4, False, True)
        self.finish(5, True, True)
        self.launch(rounds=1)
        self.finish(6, False, False)
        self.finish(7, True, False)
        result = refine(*self.args, budget=6, rounds=1)
        self.assertEqual(result["state"], "rejected")
        self.assertEqual(result["stop"], "round-limit")

    def test_changed_inputs_and_previous_scores(self):
        plan = refine(*self.args, budget=6)
        with self.assertRaisesRegex(ValueError, "plan changed"):
            refine(*self.args, budget=5, expect=plan["review"])
        self.client.fork_session.assert_not_called()
        self.launch()
        self.finish(4, False, False)
        self.finish(5, True, False)
        self.launch()
        self.reports[uid(4)]["checked"][0]["check"] = "changed"
        with self.assertRaisesRegex(ValueError, "previous evidence changed"):
            refine(*self.args, budget=6)
        self.assertEqual(self.client.fork_session.call_count, 4)

    def test_interrupted_write_never_resubmits(self):
        with patch("sentra_refinement.probe", side_effect=TimeoutError()), self.assertRaises(TimeoutError):
            self.launch()
        self.assertEqual(refine(*self.args, budget=6)["state"], "uncertain")
        self.client.fork_session.assert_not_called()

    def test_failed_or_partial_children_stop(self):
        self.client.fork_session.side_effect = TimeoutError()
        self.assertEqual(self.launch()["state"], "incomplete")
        self.assertEqual(refine(*self.args, budget=6)["state"], "incomplete")
        self.assertEqual(self.client.fork_session.call_count, 1)

    def test_budget_and_permissions(self):
        for budget in [True, 3, 27]:
            with self.assertRaises(ValueError):
                refine(*self.args, budget=budget)
        self.root.chmod(0o755)
        with self.assertRaises(ValueError):
            refine(*self.args, budget=6)
        self.client.get_session.assert_not_called()

    def test_repeated_signal_does_not_loop(self):
        self.launch(budget=10)
        self.finish(4, False, False)
        self.finish(5, False, True)
        plan = refine(*self.args, budget=10)
        self.assertEqual(plan["phase"], "validation")
        self.assertEqual(plan["stop"], "no-new-guidance")
        self.assertEqual(plan["forks"], 2)

    def test_insufficient_evidence_never_submits(self):
        self.finish(2, True, True)
        result = refine(*self.args, budget=6)
        self.assertEqual(result["state"], "abstained")
        self.assertEqual(result["spent"], 0)
        self.client.fork_session.assert_not_called()
        self.assertEqual(list(self.root.iterdir()), [])

    def test_terminal_child_failure(self):
        self.launch()
        self.sessions[uid(4)]["status"] = "failed"
        self.assertEqual(refine(*self.args, budget=6)["state"], "failed")
        self.assertEqual(self.client.fork_session.call_count, 2)
