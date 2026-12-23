# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock

from sentra_router import observe, route
from test_experiments import uid


class Routing(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.client.list_sessions.return_value = []
        self.request = dict(request_id="route-1", input="private task")
        self.profiles = {
            "fast": dict(pin="a"*64, capacity="standard", cost_usd=.01, latency_ms=100, success_pct=90),
            "deep": dict(pin="b"*64, capacity="complex", cost_usd=.05, latency_ms=500, success_pct=99)}
        self.history = []
        self.session = dict(self.request, id=uid(1), agent="fast", agent_version="a"*12,
                            created_at="2026-01-01T00:00:00Z", updated_at="2026-01-01T00:00:00.150Z",
                            status="completed", last_event_seq=1)
        self.client.create_session.return_value = self.session
        self.client.get_session.return_value = self.session
        self.client.report.return_value = dict(agent="fast", status="completed", session_id=uid(1),
                                              checked=[dict(result="passed")])
        self.client.events.return_value = [dict(session_id=uid(1), seq=1, kind="session.result",
                                                data=dict(cost=.025, text="private result"))]

    def plan(self, **options):
        limits = dict(complexity="standard", max_cost_usd=.1, max_latency_ms=1000)
        limits.update(options)
        return route(self.client, self.request, self.profiles, self.history, **limits)

    def accept(self):
        return self.plan(expect=self.plan()["review"])

    def test_preview_and_limits(self):
        plan = self.plan()
        self.assertEqual(plan["agent"], "fast")
        self.assertNotIn("private", str(plan))
        self.assertEqual(self.plan(complexity="complex")["agent"], "deep")
        self.assertEqual(self.plan(min_success_pct=95)["agent"], "deep")
        plan = self.plan(complexity="complex", max_cost_usd=.02, max_latency_ms=200)
        self.assertEqual(plan["state"], "abstained")
        self.assertEqual(plan["candidates"]["deep"]["excluded"], ["cost", "latency"])
        with self.assertRaises(ValueError):
            self.plan(complexity="complex", max_cost_usd=.02, max_latency_ms=200, expect=plan["review"])
        self.assertFalse(self.client.mock_calls)

    def test_verified_request_and_observation(self):
        receipt = self.accept()
        self.client.create_session.assert_called_once_with(**self.request, agent="fast",
                                                          expected_digest_sha256="a"*64)
        sample = observe(self.client, receipt)
        self.assertNotIn("private", str(sample))
        self.assertEqual((sample["cost_usd"], sample["latency_ms"], sample["success"]), (.025, 150, True))
        self.history.append(sample)
        self.assertEqual(self.plan(max_cost_usd=.02)["state"], "abstained")
        self.assertEqual(self.plan(complexity="simple")["candidates"]["fast"]["samples"], 0)
        self.profiles["fast"]["pin"] = "c"*64
        self.assertEqual(self.plan()["candidates"]["fast"]["samples"], 0)

    def test_failure_and_recovery(self):
        self.session["status"] = "failed"
        sample = observe(self.client, self.accept())
        self.history.append(sample)
        self.assertEqual(self.plan()["agent"], "deep")
        self.history.extend(dict(sample, success=True, session_id=uid(i)) for i in range(2, 52))
        self.assertEqual(self.plan()["candidates"]["fast"]["successes"], 50)
        self.assertEqual(self.plan()["agent"], "fast")

    def test_tie_break_and_stale_review(self):
        self.profiles["deep"] = dict(self.profiles["fast"], pin="b"*64)
        plan = self.plan()
        self.assertEqual(plan["agent"], "deep")
        self.request["input"] = "changed"
        with self.assertRaises(ValueError):
            self.plan(expect=plan["review"])
        self.client.create_session.assert_not_called()

    def test_existing_and_conflict(self):
        self.client.list_sessions.return_value = [self.session]
        self.assertEqual(self.accept()["state"], "existing")
        self.session["agent"] = "deep"
        with self.assertRaisesRegex(ValueError, "conflict"):
            self.accept()
        self.client.create_session.assert_not_called()

    def test_timeout_never_falls_back(self):
        self.client.create_session.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.accept()
        self.assertEqual(self.client.create_session.call_count, 1)

    def test_observation_checks(self):
        receipt = self.accept()
        self.client.report.return_value["checked"] = []
        self.assertFalse(observe(self.client, receipt)["success"])
        self.session["last_event_seq"] = 2
        with self.assertRaises(ValueError):
            observe(self.client, receipt)
        self.session["agent_version"] = "c"*12
        with self.assertRaises(ValueError):
            observe(self.client, receipt)

    def test_malformed(self):
        for options in [dict(max_cost_usd=True), dict(max_latency_ms=float("nan")),
                        dict(min_success_pct=101), dict(complexity="unknown")]:
            with self.assertRaises(ValueError):
                self.plan(**options)
        sample = observe(self.client, self.accept())
        self.history.extend([sample, sample])
        with self.assertRaises(ValueError):
            self.plan()

    def upgrade(self, **options):
        from sentra_router import escalate
        policy = dict(budget_usd=.075, latency_ms=650, replay_safe=True)
        policy.update(options)
        return escalate(self.client, self.receipt, self.request, self.profiles, self.history, **policy)

    def failed_check(self):
        self.receipt = self.accept()
        self.client.create_session.reset_mock()
        self.client.report.return_value["checked"] = [dict(result="failed")]
        self.client.create_session.side_effect = lambda **row: dict(
            row, id=uid(2), agent_version=row["expected_digest_sha256"][:12])

    def test_upgrade_exact_budget_and_reuse(self):
        self.failed_check()
        plan = self.upgrade()
        self.assertEqual(plan["eligible"], ["deep"])
        self.assertNotIn("private", str(plan))
        self.client.get_session.assert_not_called()
        result = self.upgrade(expect=plan["review"])
        self.assertEqual(result["escalated_from"], uid(1))
        self.assertEqual(result["agent"], "deep")
        self.assertEqual(result["request_id"], plan["request_id"])
        row = self.client.create_session.call_args.kwargs
        self.assertEqual(row["expected_digest_sha256"], "b"*64)
        self.assertEqual(row["input"], self.request["input"])
        self.client.list_sessions.return_value = [dict(row, agent_version="b"*12, id=uid(2))]
        self.assertEqual(self.upgrade(expect=plan["review"])["state"], "existing")
        self.client.create_session.assert_called_once()
        self.receipt = result
        self.request["request_id"] = result["request_id"]
        with self.assertRaisesRegex(ValueError, "source"):
            self.upgrade()

    def test_upgrade_rejects_policy_and_input_drift(self):
        self.failed_check()
        plan = self.upgrade()
        with self.assertRaisesRegex(ValueError, "policy changed"):
            self.upgrade(expect=plan["review"], budget_usd=1)
        with self.assertRaisesRegex(ValueError, "replay-safe"):
            self.upgrade(replay_safe=False)
        self.request["input"] = "different task"
        with self.assertRaisesRegex(ValueError, "request mismatch"):
            self.upgrade(expect=self.upgrade()["review"])
        self.client.create_session.assert_not_called()

    def test_upgrade_budget_and_latency(self):
        self.failed_check()
        for options, state in [({"budget_usd": .074}, "abstained"), ({"latency_ms": 649}, "abstained"),
                               ({"budget_usd": .025}, "exhausted"), ({"min_success_pct": 100}, "abstained")]:
            plan = self.upgrade(**options)
            self.assertEqual(self.upgrade(expect=plan["review"], **options)["state"], state)
        self.client.create_session.assert_not_called()

    def test_upgrade_requires_explicit_failure_and_usage(self):
        self.failed_check()
        review = self.upgrade()["review"]
        for checks, state in [([], "unverified"), ([dict(result="passed")], "passed"),
                              ([dict(result="unknown")], "unverified")]:
            self.client.report.return_value["checked"] = checks
            self.assertEqual(self.upgrade(expect=review)["state"], state)
        self.client.report.return_value["checked"] = [dict(result="failed")]
        self.client.events.return_value[0]["data"].pop("cost")
        self.assertEqual(self.upgrade(expect=review)["state"], "unknown-cost")
        self.session["status"] = "failed"
        self.assertEqual(self.upgrade(expect=review)["state"], "runtime-failure")
        self.client.create_session.assert_not_called()

    def test_upgrade_no_stronger_deployment(self):
        self.failed_check()
        self.profiles["deep"]["capacity"] = "standard"
        plan = self.upgrade()
        self.assertEqual(self.upgrade(expect=plan["review"])["state"], "no-upgrade")
        self.client.create_session.assert_not_called()

    def test_upgrade_timeout_no_fallthrough(self):
        self.failed_check()
        self.client.create_session.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.upgrade(expect=self.upgrade()["review"])
        self.client.create_session.assert_called_once()

    def supervisor(self):
        import tempfile
        from sentra_supervisor import Recovery
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.failed_check()
        policy = dict(budget_usd=.075, latency_ms=650, replay_safe=True,
                      expect=self.upgrade()["review"], interval=0, max_polls=2)
        args = self.client, self.receipt, self.request, self.profiles, self.history
        return Recovery(directory.name), args, policy

    def test_durable_supervision(self):
        worker, args, policy = self.supervisor()
        self.session["status"] = "running"
        hold = worker.run(*args, **policy)
        self.assertEqual(hold["reason"], "poll-limit")
        worker = type(worker)(worker.path.parent)
        worker.decide(uid(1), revision=hold["revision"], action="resume")
        with self.assertRaises(ValueError):
            worker.decide(uid(1), revision=hold["revision"], action="stop")
        self.session["status"] = "completed"
        self.client.create_session.side_effect = TimeoutError()
        self.assertEqual(worker.run(*args, **policy)["reason"], "unconfirmed")
        self.assertEqual(worker.run(*args, **policy)["state"], "review")
        self.client.create_session.assert_called_once()
        self.assertNotIn("private", str(worker.history(uid(1))))

    def test_supervisor_retry(self):
        worker, args, policy = self.supervisor()
        def create(**row):
            self.session.update(row, id=uid(2), agent_version="b"*12)
            self.client.report.return_value.update(session_id=uid(2), agent="deep", checked=[dict(result="passed")])
            self.client.events.return_value[0]["session_id"] = uid(2)
            return self.session
        self.client.create_session.side_effect = create
        self.assertEqual(worker.run(*args, **policy)["state"], "passed")
        self.assertEqual(worker.run(*args, **policy)["retry"]["session_id"], uid(2))
        self.client.create_session.assert_called_once()

    def test_reconcile_without_resubmission(self):
        worker, args, policy = self.supervisor()
        self.client.create_session.side_effect = TimeoutError()
        hold = worker.run(*args, **policy)
        opts = dict(budget_usd=.075, latency_ms=650, replay_safe=True, revision=hold["revision"])
        with self.assertRaisesRegex(ValueError, "no matching"):
            worker.reconcile(*args, **opts)
        row = self.client.create_session.call_args.kwargs
        self.client.list_sessions.return_value = [dict(row, agent_version="b"*12, id=uid(2))]
        self.assertEqual(worker.reconcile(*args, **opts)["retry"]["session_id"], uid(2))
        self.client.create_session.assert_called_once()
