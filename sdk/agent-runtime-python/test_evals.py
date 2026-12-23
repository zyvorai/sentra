# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import threading
import unittest
from concurrent.futures import CancelledError
from unittest.mock import Mock
from uuid import uuid4

from sentra_agent import Client, evaluate_run


def case(name, passed=True, cost=0):
    return dict(name=name, passed=passed, cost=cost, checks=[])


def run(*cases, **changes):
    data = dict(id=str(uuid4()), eval_id="suite", agent="reader", agent_version="v2",
                status="done", total=len(cases), results=list(cases))
    return {**data, **changes}


class EvaluationTest(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.client._request = Mock()
        self.suite = str(uuid4())
        self.started = run(eval_id=self.suite, total=2, status="running")
        self.done = dict(self.started, status="done", results=[case("a"), case("b")])

    def test_management_routes(self):
        cases = [{"name": "a", "checks": [{"kind": "judge", "rubric": "Complete"}]}]
        request = self.client._request
        request.return_value = {"items": []}
        self.assertEqual(self.client.list_evals(), [])
        request.assert_called_with("GET", "evals")
        self.client.create_eval("quality", "reader", cases)
        request.assert_called_with("POST", "evals", {"name": "quality", "agent": "reader", "cases": cases})
        path = "evals/" + self.suite
        self.client.run_eval(self.suite)
        request.assert_called_with("POST", path + "/run")
        self.client.set_eval_nightly(self.suite, False)
        request.assert_called_with("PATCH", path, {"nightly": False})
        self.client.list_eval_runs()
        request.assert_called_with("GET", "eval-runs")
        self.client.delete_eval(self.suite)
        request.assert_called_with("DELETE", path)

    def test_invalid_management_requests(self):
        with self.assertRaises(ValueError):
            self.client.set_eval_nightly(self.suite, 1)
        with self.assertRaises(ValueError):
            self.client.run_eval("../other")
        self.client._request.assert_not_called()

    def test_polls_only_the_requested_run(self):
        self.client._request.side_effect = [
            {"items": [dict(self.done, id="other"), self.started]}, {"items": [self.done]}
        ]
        self.assertEqual(self.client.wait_eval(self.started, interval=0), self.done)
        self.assertEqual(self.client.wait_eval(self.done), self.done)
        self.assertEqual(len(self.client._request.call_args_list), 2)
        for call in self.client._request.call_args_list:
            self.assertEqual(call.args, ("GET", "eval-runs?eval_id=" + self.suite))

    def test_missing_duplicate_and_replaced_run(self):
        for items in ([], [self.done, self.done], [dict(self.done, agent_version="other")],
                      [dict(self.done, total=3)], [dict(self.done, status="unknown")]):
            self.client._request.return_value = {"items": items}
            with self.assertRaises(ValueError):
                self.client.wait_eval(self.started, interval=0)

    def test_stop_and_timeout_leave_remote_run_alone(self):
        stop = threading.Event()
        stop.set()
        with self.assertRaises(CancelledError):
            self.client.wait_eval(self.started, stop=stop)
        for options in ({"interval": -1}, {"interval": float("nan")}, {"max_polls": 0}):
            with self.assertRaises(ValueError):
                self.client.wait_eval(self.started, **options)
        self.client._request.assert_not_called()
        self.client._request.return_value = {"items": [self.started]}
        with self.assertRaises(TimeoutError):
            self.client.wait_eval(self.started, interval=0, max_polls=2)
        self.assertEqual(self.client._request.call_count, 2)

    def test_stable_pass_rate_does_not_hide_regressions(self):
        previous = run(case("a"), case("b", False), agent_version="v1")
        current = run(case("b"), case("a", False))
        report = evaluate_run(current, baseline=previous, min_pass_rate=0.5)
        self.assertEqual(report["reasons"], ["regressions"])
        self.assertEqual(report["regressions"], ["a"])
        self.assertEqual(report["recovered"], ["b"])
        self.assertTrue(evaluate_run(current, baseline=previous, min_pass_rate=0.5, max_regressions=1)["ok"])

    def test_changed_cases_block_comparison(self):
        report = evaluate_run(run(case("new")), baseline=run(case("old")))
        self.assertEqual(report["reasons"], ["case_set_changed"])
        self.assertEqual(report["added"], ["new"])
        self.assertEqual(report["removed"], ["old"])

    def test_requires_finished_complete_unambiguous_results(self):
        for invalid in (self.started, run(), run(case("a"), total=2), run(case("x"), case("x")),
                        run(case("x", 1)), run(case("x", cost=float("inf")))):
            with self.assertRaises(ValueError):
                evaluate_run(invalid)
        for baseline in (self.done, run(case("x")), dict(self.done, id="other", agent="writer")):
            with self.assertRaises(ValueError):
                evaluate_run(self.done, baseline=baseline)

    def test_cost_coverage_and_error_privacy(self):
        current = run(case("a", cost=1), case("b", cost=0))
        self.assertTrue(evaluate_run(current, max_cost=1)["ok"])
        self.assertEqual(evaluate_run(current, max_cost=0)["reasons"], ["cost"])
        current["results"][1].pop("cost")
        current["results"][1]["error"] = "private details"
        report = evaluate_run(current, min_pass_rate=0, max_cost=5)
        self.assertEqual(report["reasons"], ["case_errors", "incomplete_cost"])
        self.assertEqual(report["current"]["passed"], 1)
        self.assertNotIn("private", json.dumps(report))

    def test_invalid_policy(self):
        for options in ({"min_pass_rate": 90}, {"max_cost": -1}, {"max_regressions": True}):
            with self.assertRaises(ValueError):
                evaluate_run(self.done, **options)


class GateTests(unittest.TestCase):
    def setUp(self):
        self.first = run(case("a", cost=.1), case("b", cost=.2))
        self.last = run(case("a", cost=.3), case("b"), agent_version="f"*12)

    def gate(self):
        from sentra_evals import release_gate
        return release_gate([self.first, self.last], baseline_id=self.first["id"],
                            pin="f"*64, min_pass_rate=.5, max_cost=.4)

    def test_regression_and_cost(self):
        self.assertTrue(self.gate()["allowed"])
        self.last["results"][0].update(passed=False, cost=.35)
        self.assertEqual(self.gate()["trend"][-1]["reasons"], ["regressions", "cost_growth"])
        self.assertFalse(self.gate()["allowed"])

    def test_missing_case_cost_and_wrong_version(self):
        self.last["results"][0].pop("cost")
        self.assertFalse(self.gate()["allowed"])
        self.last["agent_version"] = "b"*12
        with self.assertRaises(ValueError):
            self.gate()
