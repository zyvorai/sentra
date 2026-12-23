# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_catalog import build
from sentra_harness import _digest
from sentra_registry import Registry
from sentra_repair import prepare, publish, status, submit
from test_experiments import session, uid
from test_harness import report


class Repair(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.reg = Registry(self.root / "registry", agent="ops", version="a"*12)
        lesson = dict(self.reg.scope, source="b"*64, review="c"*64, instruction="old text", wins=2, tasks=2)
        path = self.root / "lesson"
        path.write_text(json.dumps(lesson))
        entry = dict(component="planning", keywords=["fixture"], exclude=["exclude"],
                     path=path, pin=_digest(lesson))
        catalog = self.root / "catalog"
        pin = build(catalog, {"guide": entry}, **self.reg.scope)
        self.reg.publish(catalog, pin, expect=self.reg.publish(catalog, pin)["review"])
        self.client = Mock()
        self.sessions = {uid(i): session(i) for i in (1, 2, 3)}
        self.reports = {}
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.client.fork_session.side_effect = self.fork
        self.client.report.side_effect = self.reports.__getitem__
        self.tasks = {uid(2): "fixture private alpha", uid(3): "fixture private beta"}
        self.args = self.reg, self.client, self.tasks
        self.preview = self.reg, self.client, "guide", self.tasks
        args = self.client, uid(1), "fixture"
        self.reg.trial(*args, expect=self.reg.trial(*args)["review"])
        self.finish(4, "passed")
        self.finish(5, "failed")
        self.reg.refresh(self.client)
        self.reg.reconcile(apply=True)
        self.client.fork_session.reset_mock()

    def fork(self, parent):
        i = len(self.sessions)+1
        child = session(i)
        child["forked_from"]["session_id"] = parent
        self.sessions[uid(i)] = child
        return child

    def finish(self, i, result):
        self.sessions[uid(i)]["status"] = "completed"
        self.reports[uid(i)] = report(i, result)

    def run_repair(self):
        plan = prepare(*self.preview, budget=4)
        self.assertNotIn("private", str(plan))
        self.assertNotIn("old text", plan["instruction"])
        self.client.fork_session.assert_not_called()
        run = submit(*self.args, plan, expect=plan["review"])
        self.assertEqual(status(self.reg, plan["review"]), run)
        self.assertNotIn("private", str(run))
        for i in range(6, 10):
            self.finish(i, "passed" if i % 2 else "failed")
        return plan

    def test_publish_and_rollback(self):
        plan = self.run_repair()
        change = publish(*self.args, plan)
        self.assertFalse(change["applied"])
        self.assertEqual(self.reg.select("fixture")["state"], "abstained")
        published = publish(*self.args, plan, expect=change["review"])
        self.assertEqual(published["action"], "repair")
        self.assertEqual(self.reg.select("fixture", reveal=True)["edits"]["planning"], plan["instruction"])
        self.assertEqual(self.reg.select("fixture exclude")["state"], "abstained")
        self.reg.rollback(1, expect=self.reg.rollback(1)["review"])
        self.assertEqual(self.reg.select("fixture")["state"], "abstained")
        with self.assertRaisesRegex(ValueError, "registry changed"):
            publish(*self.args, plan)

    def test_recheck_after_score_changes(self):
        plan = self.run_repair()
        pin = publish(*self.args, plan)["review"]
        self.finish(9, "failed")
        self.assertEqual(publish(*self.args, plan)["state"], "rejected")
        with self.assertRaises(ValueError):
            publish(*self.args, plan, expect=pin)
        self.assertEqual(self.reg.health()["quarantined"], ["guide"])

    def test_stale_plan_and_repeated_submit(self):
        plan = self.run_repair()
        with self.assertRaisesRegex(ValueError, "already reserved"):
            submit(*self.args, plan, expect=plan["review"])
        self.assertEqual(self.client.fork_session.call_count, 4)
        with self.assertRaises(ValueError):
            publish(*self.args, dict(plan, instruction="modified"))
        self.reg.retire("guide", expect=self.reg.retire("guide")["review"])
        with self.assertRaises(ValueError):
            publish(*self.args, plan)

    def test_reject_bad_tasks_and_replacement(self):
        for opts in [dict(budget=3), dict(budget=4, replacement="old text"),
                     dict(budget=4, limits={"bad": 1}), dict(budget=4, minimum=3)]:
            with self.assertRaises(ValueError):
                prepare(*self.preview, **opts)
        plan = prepare(*self.preview, budget=4, replacement="new text")
        self.tasks[uid(2)] = "fixture changed"
        with self.assertRaises(ValueError):
            submit(*self.args, plan, expect=plan["review"])
        self.tasks[uid(2)] = "fixture exclude"
        with self.assertRaises(ValueError):
            prepare(*self.preview, budget=4)
        self.client.fork_session.assert_not_called()

    def test_partial_run(self):
        plan = prepare(*self.preview, budget=4)
        self.client.fork_session.side_effect = TimeoutError()
        self.assertEqual(submit(*self.args, plan, expect=plan["review"])["state"], "incomplete")
        with self.assertRaises(ValueError):
            publish(*self.args, plan)
        self.assertEqual(self.client.fork_session.call_count, 1)

    def test_uncertain_submission(self):
        plan = prepare(*self.preview, budget=4)
        with patch("sentra_repair.benchmark", side_effect=[plan["benchmark"], TimeoutError()]):
            with self.assertRaises(TimeoutError):
                submit(*self.args, plan, expect=plan["review"])
        self.assertEqual(status(self.reg, plan["review"])["state"], "uncertain")
        with self.assertRaisesRegex(ValueError, "already reserved"):
            submit(*self.args, plan, expect=plan["review"])

    def stage(self, percent=100):
        draft = self.run_repair()
        policy = dict(percent=percent, samples=2)
        change = publish(*self.args, draft, rollout=policy)
        self.assertEqual(self.reg.rollout_status()["state"], "inactive")
        self.assertEqual(change["added"], [])
        with self.assertRaises(ValueError):
            publish(*self.args, draft, expect=change["review"])
        publish(*self.args, draft, rollout=policy, expect=change["review"])
        self.assertEqual(self.reg.select("fixture")["state"], "abstained")
        return change["review"]

    def sample(self, stage, i, task):
        args = self.client, uid(i), task
        preview = self.reg.rollout_trial(*args, stage=stage)
        return self.reg.rollout_trial(*args, stage=stage, expect=preview["review"])

    def test_rollout_promote(self):
        stage = self.stage()
        self.sample(stage, 1, "fixture one")
        for i, task in [(1, "fixture two"), (2, "fixture one")]:
            with self.assertRaisesRegex(ValueError, "duplicate"):
                self.sample(stage, i, task)
        self.sample(stage, 2, "fixture two")
        self.assertEqual(self.reg.rollout_status()["state"], "waiting")
        with self.assertRaisesRegex(ValueError, "sampling stopped"):
            self.sample(stage, 3, "fixture three")
        with self.assertRaisesRegex(ValueError, "not ready"):
            self.reg.promote(stage)
        for i in range(10, 14):
            self.finish(i, "passed" if i % 2 else "failed")
        self.reg.refresh(self.client)
        self.assertEqual(self.reg.rollout_status()["state"], "ready")
        change = self.reg.promote(stage)
        self.assertEqual(self.reg.select("fixture")["state"], "abstained")
        self.reg.promote(stage, expect=change["review"])
        self.assertEqual(self.reg.select("fixture")["state"], "selected")
        self.assertEqual(self.reg.rollout_status()["state"], "inactive")

    def test_regression_stops_rollout(self):
        stage = self.stage()
        self.sample(stage, 1, "fixture one")
        self.finish(10, "passed")
        self.finish(11, "failed")
        self.reg.refresh(self.client)
        self.assertEqual(self.reg.history()[0]["action"], "auto-abort")
        self.assertEqual(self.reg.health()["quarantined"], ["guide"])
        with self.assertRaisesRegex(ValueError, "stale"):
            self.sample(stage, 2, "fixture two")
        with self.assertRaises(ValueError):
            self.reg.promote(stage)

    def test_rollout_incomplete(self):
        stage = self.stage()
        self.client.fork_session.side_effect = TimeoutError()
        self.sample(stage, 1, "fixture one")
        self.assertEqual(self.reg.history()[0]["action"], "auto-abort")

    def test_rollout_holdout_and_abort(self):
        stage = self.stage(1)
        parent = next(uid(i) for i in range(1, 4) if int(_digest([stage, uid(i)]), 16) % 100)
        for _ in range(2):
            plan = self.reg.rollout_trial(self.client, parent, "fixture one", stage=stage)
            self.assertEqual(plan, dict(state="holdout", forks=0))
        self.assertEqual(self.client.fork_session.call_count, 4)
        self.reg.abort(stage, expect=self.reg.abort(stage)["review"])
        self.assertEqual(self.reg.health()["quarantined"], ["guide"])

    def test_rollout_uncertain(self):
        stage = self.stage()
        with patch("sentra_registry.probe", side_effect=TimeoutError()):
            with self.assertRaises(TimeoutError):
                self.sample(stage, 1, "fixture one")
        self.assertEqual(self.reg.rollout_status()["state"], "uncertain")
        with self.assertRaisesRegex(ValueError, "sampling stopped"):
            self.sample(stage, 2, "fixture two")

    def progressive(self):
        draft = self.run_repair()
        policy = dict(phases=[dict(percent=p, samples=2) for p in (5, 25, 50, 100)])
        change = publish(*self.args, draft, rollout=policy)
        stage = change["review"]
        self.assertEqual(change["target"]["samples"], 8)
        policy["phases"][0]["percent"] = 10
        with self.assertRaisesRegex(ValueError, "plan changed"):
            publish(*self.args, draft, rollout=policy, expect=stage)
        policy["phases"][0]["percent"] = 5
        publish(*self.args, draft, rollout=policy, expect=stage)
        return stage

    def cohort(self, stage, low, high, count=2):
        parents = []
        for i in range(10000, 20000):
            if low <= int(_digest([stage, uid(i)]), 16) % 100 < high:
                self.sessions[uid(i)] = session(i)
                parents.append(i)
                if len(parents) == count:
                    return parents
        self.fail("missing cohort")

    def complete_pair(self, receipt, regression=False):
        for index, row in enumerate(receipt["trials"]):
            sid = row["session_id"]
            self.sessions[sid]["status"] = "completed"
            result = "passed" if bool(index) != regression else "failed"
            self.reports[sid] = dict(report(1, result), session_id=sid)

    def test_progressive_expansion(self):
        stage = self.progressive()
        low = 0
        for number, percent in enumerate((5, 25, 50, 100), 1):
            parents = self.cohort(stage, low, percent)
            progress = self.reg.rollout_status()
            self.assertEqual((progress["phase"], progress["percent"]), (number, percent))
            self.assertEqual(progress["phase_submitted"], 0)
            self.assertEqual(progress["remaining_forks"], 4*(5-number))
            if percent < 100:
                parent = self.cohort(stage, percent, percent+1, 1)[0]
                preview = self.reg.rollout_trial(self.client, uid(parent), "fixture", stage=stage)
                self.assertEqual(preview["state"], "holdout")
            pairs = [self.sample(stage, i, f"fixture {i}") for i in parents]
            self.complete_pair(pairs[1])
            self.reg.refresh(self.client)
            progress = self.reg.rollout_status()
            self.assertEqual((progress["state"], progress["phase_improved"]), ("waiting", 1))
            with self.assertRaisesRegex(ValueError, "not ready"):
                self.reg.promote(stage)
            self.complete_pair(pairs[0])
            self.reg.refresh(self.client)
            low = percent
        progress = self.reg.rollout_status()
        self.assertEqual((progress["state"], progress["remaining_forks"]), ("ready", 0))
        self.assertEqual(self.client.fork_session.call_count, 20)
        self.assertEqual(self.reg.select("fixture")["state"], "abstained")
        self.reg.promote(stage, expect=self.reg.promote(stage)["review"])
        self.assertEqual(self.reg.select("fixture")["state"], "selected")

    def test_progressive_restart_and_late_regression(self):
        stage = self.progressive()
        a, b, c = self.cohort(stage, 0, 5, 3)
        stale = self.reg.rollout_trial(self.client, uid(c), "fixture stale", stage=stage)
        for i in (a, b):
            self.complete_pair(self.sample(stage, i, f"fixture {i}"))
        self.reg.refresh(self.client)
        self.reg = Registry(self.root / "registry", **self.reg.scope)
        self.assertEqual(self.reg.rollout_status()["percent"], 25)
        with self.assertRaisesRegex(ValueError, "stale selection"):
            self.reg.rollout_trial(self.client, uid(c), "fixture stale", stage=stage,
                                   expect=stale["review"])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            self.sample(stage, a, "fixture repeat")
        self.complete_pair(self.sample(stage, c, "fixture new"), regression=True)
        self.reg.refresh(self.client)
        head = self.reg.history()[0]
        self.assertEqual((head["action"], head["target"]["phase"]), ("auto-abort", 2))
        self.assertEqual(self.reg.health()["quarantined"], ["guide"])

    def test_progressive_policy_validation(self):
        draft = self.run_repair()
        for schedule in ([], [(100, 2)], [(10, 2), (50, 2)], [(5, 1), (100, 2)],
                         [(5, 2), (5, 2), (100, 2)], [(True, 2), (100, 2)],
                         [(50, 20), (100, 13)], [(50, 2), (25, 2), (100, 2)]):
            policy = dict(phases=[dict(percent=p, samples=n) for p, n in schedule])
            with self.subTest(schedule=schedule), self.assertRaises(ValueError):
                publish(*self.args, draft, rollout=policy)
        self.assertEqual(self.reg.rollout_status()["state"], "inactive")

    def metered(self, **options):
        draft = self.run_repair()
        resources = dict(budget_usd=0.3, reserve_usd=0.15, max_latency_ms=500, max_pending=2)
        resources.update(options)
        policy = dict(percent=100, samples=2, resources=resources)
        stage = publish(*self.args, draft, rollout=policy)["review"]
        publish(*self.args, draft, rollout=policy, expect=stage)
        self.events = {}
        self.client.events.side_effect = self.events.__getitem__
        return stage

    def measure_pair(self, receipt, costs, ms=500):
        self.complete_pair(receipt)
        requests = {call.args[0]: call.args[1] for call in self.client.steer.call_args_list}
        for row, cost in zip(receipt["trials"], costs):
            sid = row["session_id"]
            self.sessions[sid]["last_event_seq"] = 2
            self.events[sid] = [
                dict(session_id=sid, seq=1, kind="session.steer.requested", data=requests[sid],
                     timestamp="2026-01-01T00:00:00Z"),
                dict(session_id=sid, seq=2, kind="session.result", data=dict(cost=cost),
                     timestamp=f"2026-01-01T00:00:00.{ms:03d}Z")]

    def test_metered_throttle_and_resume(self):
        stage = self.metered(max_pending=1)
        one = self.sample(stage, 1, "fixture secret one")
        progress = self.reg.rollout_status()
        self.assertEqual(progress["state"], "throttled")
        self.assertEqual(progress["resources"]["reserved_usd"], .15)
        with self.assertRaisesRegex(ValueError, "sampling stopped"):
            self.sample(stage, 2, "fixture two")
        self.measure_pair(one, [.05, .1])
        self.reg.refresh(self.client)
        self.assertEqual(self.reg.rollout_status()["state"], "sampling")
        self.measure_pair(self.sample(stage, 2, "fixture two"), [.1, .05])
        self.reg.refresh(self.client)
        self.reg = Registry(self.root / "registry", **self.reg.scope)
        progress = self.reg.rollout_status()
        self.assertEqual(progress["state"], "ready")
        self.assertEqual(progress["resources"]["spent_usd"], .3)
        self.assertEqual(progress["resources"]["peak_latency_ms"], 500)
        with self.reg._db() as db:
            self.assertNotIn("secret", str(db.execute("SELECT pair FROM observations").fetchall()))
        self.reg.promote(stage, expect=self.reg.promote(stage)["review"])

    def test_metered_latency_abort(self):
        stage = self.metered()
        self.measure_pair(self.sample(stage, 1, "fixture one"), [.05, .05], 501)
        self.reg.refresh(self.client)
        self.assertTrue(self.reg.history()[0]["target"]["resources"]["over_latency"])
        self.assertEqual(self.reg.health()["quarantined"], ["guide"])

    def test_metered_budget_exceeded(self):
        stage = self.metered()
        self.measure_pair(self.sample(stage, 1, "fixture one"), [.2, .11])
        self.reg.refresh(self.client)
        self.assertTrue(self.reg.history()[0]["target"]["resources"]["over_budget"])

    def test_metered_insufficient_reserve(self):
        stage = self.metered(budget_usd=.2)
        self.measure_pair(self.sample(stage, 1, "fixture one"), [.05, .05])
        self.assertEqual(self.reg.rollout_status()["state"], "throttled")
        self.reg.refresh(self.client)
        self.assertEqual(self.reg.history()[0]["action"], "auto-abort")
        self.assertEqual(self.reg.history()[0]["target"]["resources"]["available_usd"], .1)

    def test_metered_untrusted_events_stay_pending(self):
        stage = self.metered(max_pending=1)
        pair = self.sample(stage, 1, "fixture one")
        self.measure_pair(pair, [.05, None])
        self.assertEqual(self.reg.refresh(self.client), {"unavailable": 1})
        events = self.events[pair["trials"][1]["session_id"]]
        events[1]["data"]["cost"] = .05
        events[0]["data"] = dict(instruction="unrelated")
        self.assertEqual(self.reg.refresh(self.client), {"unavailable": 1})
        self.assertEqual(self.reg.rollout_status()["state"], "throttled")
        self.assertEqual(self.reg.rollout_status()["resources"]["spent_usd"], 0)

    def test_metered_invalid_policy(self):
        draft = self.run_repair()
        for invalid in [dict(budget_usd=True), dict(reserve_usd=4), dict(max_pending=.1),
                        dict(max_latency_ms=0), dict(extra=1), dict(budget_usd=float("nan"))]:
            resources = dict(budget_usd=1, reserve_usd=.1, max_latency_ms=1, max_pending=1)
            resources.update(invalid)
            with self.assertRaisesRegex(ValueError, "invalid rollout resources"):
                publish(*self.args, draft, rollout=dict(percent=100, samples=2, resources=resources))

    def test_resources_carry_across_phases(self):
        draft = self.run_repair()
        resources = dict(budget_usd=.3, reserve_usd=.1, max_latency_ms=500, max_pending=2)
        policy = dict(phases=[dict(percent=p, samples=2) for p in (50, 100)], resources=resources)
        stage = publish(*self.args, draft, rollout=policy)["review"]
        publish(*self.args, draft, rollout=policy, expect=stage)
        self.events = {}
        self.client.events.side_effect = self.events.__getitem__
        for i in self.cohort(stage, 0, 50):
            self.measure_pair(self.sample(stage, i, f"fixture {i}"), [.05, .05])
        self.reg.refresh(self.client)
        progress = self.reg.rollout_status()
        self.assertEqual(progress["phase"], 2)
        self.assertEqual(progress["resources"]["spent_usd"], .2)
        self.assertEqual(progress["resources"]["slots"], 1)
