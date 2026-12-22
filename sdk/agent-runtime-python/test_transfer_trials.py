# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_harness import _digest, recall
from sentra_transfer_trials import benchmark, retain, score
from test_experiments import session, uid
from test_harness import report


class TransferTrials(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.client = Mock()
        self.tasks = {uid(i): f"private task {i}" for i in (1, 2, 3)}
        self.sessions = {uid(i): session(i) for i in range(1, 4)}
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.reports = {}
        self.client.report.side_effect = self.reports.__getitem__
        self.client.fork_session.side_effect = self.fork
        self.lessons = {}
        for key in ("planning", "verification"):
            lesson = dict(agent="ops", version="a"*12, instruction=f"private instruction {key}")
            path = self.root / key
            path.write_text(json.dumps(lesson))
            self.lessons[key] = (path, _digest(lesson))
        self.args = self.client, self.tasks, self.lessons

    def fork(self, parent):
        i = len(self.sessions) + 1
        child = session(i)
        child["forked_from"]["session_id"] = parent
        self.sessions[uid(i)] = child
        return child

    def submit(self):
        plan = benchmark(*self.args, budget=9)
        self.assertEqual(plan["forks"], 9)
        self.assertNotIn("private", str(plan))
        self.client.fork_session.assert_not_called()
        run = benchmark(*self.args, budget=9, expect=plan["plan_sha256"])
        self.assertEqual(run["state"], "submitted")
        self.assertEqual(self.client.steer.call_count, 9)
        self.assertNotIn("private", str(run))
        for i in range(4, 13):
            self.sessions[uid(i)]["status"] = "completed"
            self.reports[uid(i)] = report(i, "passed" if i % 3 == 2 else "failed")
        return run

    def test_reusable_winner_and_private_summary(self):
        run = self.submit()
        args = self.client, run, self.tasks, self.lessons
        result = score(*args)
        self.assertEqual(result["winner"], "planning")
        self.assertEqual(result["scores"]["planning"]["improved"], 3)
        self.assertNotIn("private", str(result))
        self.assertNotIn(uid(1), str(result))
        output = self.root / "winner"
        pin = retain(*args, output, expect=result["review"])
        self.assertEqual(recall(output, pin, agent="ops", version="a"*12), "private instruction planning")
        self.assertEqual(output.stat().st_mode & 0o077, 0)
        self.assertEqual(json.loads(output.read_text())["source"], self.lessons["planning"][1])
        with self.assertRaises(FileExistsError):
            retain(*args, output, expect=result["review"])

    def test_tie_and_changed_evidence(self):
        run = self.submit()
        args = self.client, run, self.tasks, self.lessons
        previous = score(*args)
        for i in (6, 9, 12):
            self.reports[uid(i)] = report(i, "passed")
        self.assertEqual(score(*args)["state"], "tie")
        with self.assertRaises(ValueError):
            retain(*args, self.root / "winner", expect=previous["review"])
        self.reports[uid(6)] = report(6, "failed")
        self.assertEqual(score(*args)["winner"], "planning")
        with self.assertRaises(ValueError):
            retain(*args, self.root / "winner", expect=previous["review"])
        self.assertFalse((self.root / "winner").exists())

    def test_abstain_on_regression_or_missing_measurements(self):
        run = self.submit()
        args = self.client, run, self.tasks, self.lessons
        self.reports[uid(5)]["remaining"].append("unfinished")
        self.assertEqual(score(*args)["state"], "abstained")
        self.reports[uid(5)] = report(5)
        self.assertEqual(score(*args)["scores"]["planning"]["incomparable"], 1)
        self.reports[uid(5)] = report(5, "passed")
        self.reports[uid(4)] = report(4, "passed")
        self.assertEqual(score(*args, minimum=3)["state"], "abstained")
        self.assertEqual(score(*args, minimum=2)["state"], "selected")

    def test_budget_and_scope(self):
        for budget in (8, True, 81):
            with self.assertRaises(ValueError):
                benchmark(*self.args, budget=budget)
        self.client.get_session.assert_not_called()
        plan = benchmark(*self.args, budget=9)
        self.tasks[uid(1)] = "new task"
        with self.assertRaisesRegex(ValueError, "plan changed"):
            benchmark(*self.args, budget=9, expect=plan["plan_sha256"])
        self.sessions[uid(3)]["user_id"] = "other"
        with self.assertRaisesRegex(ValueError, "scope"):
            benchmark(*self.args, budget=9)
        self.client.fork_session.assert_not_called()

    def test_interrupted_group_stops_future_work(self):
        plan = benchmark(*self.args, budget=9)

        def fail_second(parent):
            if parent == uid(2):
                raise TimeoutError()
            return self.fork(parent)

        self.client.fork_session.side_effect = fail_second
        run = benchmark(*self.args, budget=9, expect=plan["plan_sha256"])
        self.assertEqual(run["state"], "incomplete")
        self.assertEqual(len(run["rounds"]), 2)
        self.assertEqual(run["rounds"][1]["trials"][0]["state"], "fork-unconfirmed")
        self.assertEqual(self.client.steer.call_count, 3)
        self.assertEqual(self.client.fork_session.call_count, 4)
        with self.assertRaises(ValueError):
            score(self.client, run, self.tasks, self.lessons)

    def test_reject_duplicate_and_changed_inputs(self):
        with self.assertRaises(ValueError):
            benchmark(self.client, {uid(1): "same", uid(2): " same "}, self.lessons, budget=9)
        run = self.submit()
        run["rounds"][1]["trials"][0]["session_id"] = uid(4)
        with self.assertRaisesRegex(ValueError, "reused"):
            score(self.client, run, self.tasks, self.lessons)
        self.lessons["planning"][0].write_text("{}")
        with self.assertRaisesRegex(ValueError, "lesson"):
            score(self.client, run, self.tasks, self.lessons)

    def measured(self):
        run = self.submit()
        self.events = {}
        for call in self.client.steer.call_args_list:
            sid, message = call.args
            self.sessions[sid]["last_event_seq"] = 2
            self.events[sid] = [
                dict(session_id=sid, seq=1, kind="session.steer.requested",
                     timestamp="2026-01-01T00:00:00Z", data=message),
                dict(session_id=sid, seq=2, kind="session.result",
                     timestamp="2026-01-01T00:00:01Z", data=dict(cost=0.1, text="private"))]
        self.client.events.side_effect = self.events.__getitem__
        return self.client, run, self.tasks, self.lessons

    def test_paired_resource_gates(self):
        args = self.measured()
        self.events[uid(5)][1]["data"]["cost"] = 0.11
        self.events[uid(5)][1]["timestamp"] = "2026-01-01T00:00:01.000001Z"
        limits = dict(cost_factor=1.1, max_cost_usd=0.11, latency_factor=1.001, max_latency_ms=1001)
        result = score(*args, limits=limits)
        self.assertEqual(result["winner"], "planning")
        self.assertNotIn("private", str(result))
        self.assertEqual(result["scores"]["planning"]["resources"]["peak"],
                         dict(cost_usd=0.11, latency_ms=1001))
        strict = score(*args, limits=dict(cost_factor=1, max_latency_ms=1000))
        self.assertEqual(strict["state"], "abstained")
        self.assertEqual(strict["scores"]["planning"]["resources"]["violations"],
                         dict(cost_factor=1, max_latency_ms=1))

    def test_missing_cost_and_zero_control(self):
        args = self.measured()
        self.events[uid(4)][1]["data"]["cost"] = 0
        self.events[uid(8)][1]["data"].pop("cost")
        result = score(*args, limits=dict(cost_factor=2))
        self.assertEqual(result["scores"]["planning"]["resources"]["violations"],
                         dict(cost_factor=1, missing_cost_usd=1))
        self.assertEqual(score(*args, limits=dict(latency_factor=1))["winner"], "planning")

    def test_resource_pins_include_losing_measurements(self):
        args = self.measured()
        limits = dict(max_cost_usd=1)
        pin = score(*args, limits=limits)["review"]
        path = self.root / "selected"
        with self.assertRaises(ValueError):
            retain(*args, path, expect=pin)
        self.events[uid(6)][1]["data"]["cost"] = 0.12
        with self.assertRaises(ValueError):
            retain(*args, path, expect=pin, limits=limits)
        self.assertFalse(path.exists())
        retain(*args, path, limits=limits, expect=score(*args, limits=limits)["review"])
        self.assertTrue(path.exists())

    def test_resource_history_integrity(self):
        args = self.measured()
        for change in (dict(seq=4), dict(session_id=uid(99)), dict(data={"instruction": "wrong"})):
            with patch.dict(self.events[uid(5)][0], change), self.assertRaises(ValueError):
                score(*args, limits=dict(cost_factor=1))
        self.events[uid(5)].pop()
        with self.assertRaisesRegex(ValueError, "incomplete trial history"):
            score(*args, limits=dict(cost_factor=1))

    def test_legacy_scoring_skips_events_and_rejects_invalid_limits(self):
        args = self.measured()
        score(*args)
        for limits in ({}, {"invalid": 1}, {"max_cost_usd": True}, {"latency_factor": -1},
                       {"cost_factor": float("nan")}, {"max_latency_ms": float("inf")}):
            with self.assertRaises(ValueError):
                score(*args, limits=limits)
        self.client.events.assert_not_called()
