# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import itertools
import json
import random
import unittest
from contextlib import redirect_stdout, redirect_stderr
from unittest.mock import Mock, patch

from sentra_agent import Client
from sentra_capacity import _allocate
from sentra_pool import main
from test_pool import pool, session


def view(agent, desired=2):
    return dict(pool(0, desired), agent=agent)


def event(agent, index, second=0, strict=False):
    row = session(second, policy="require-warm" if strict else "prefer-warm")
    return dict(row, agent=agent, id=f"private-{agent}-{index}")


class Capacity(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.http = self.client._request = Mock()
        self.rows = [event("alpha", 0), event("alpha", 1, 10), event("beta", 0, strict=True)]
        self.prepare()

    def prepare(self, *names):
        views = [view(name) for name in (names or ("alpha", "beta"))]
        self.http.side_effect = [*views, {"items": self.rows}, *views]

    def plan(self, **kwargs):
        return self.client.plan_warm_pools(["beta", "alpha"], min_samples=1, **kwargs)

    def test_refill_boundary_single_read(self):
        result = self.plan(budget=2, refill_seconds=[10, 11])
        self.assertEqual(result["state"], "shortfall")
        fast, slow = result["scenarios"]
        self.assertEqual(fast["minimum_budget"], 2)
        self.assertTrue(fast["meets_goal"])
        self.assertEqual(slow["extra_needed"], 1)
        self.assertEqual(slow["agents"][0]["proposed"]["cold"], 1)
        self.assertEqual(slow["agents"][1]["proposed"]["blocked"], 0)
        self.assertEqual(self.http.call_count, 5)
        self.assertTrue(all(c.args[0] == "GET" for c in self.http.call_args_list))
        self.assertNotIn("private", str(result))
        self.assertNotIn("sensitive", str(result))

    def test_strict_precedence_and_tied_cutoff(self):
        self.rows.extend([event("beta", 1), event("beta", 2)])
        result = self.plan(budget=1, limit=1)
        self.assertEqual(result["observations"][1]["samples"], 3)
        alpha, beta = result["scenarios"][0]["agents"]
        self.assertEqual(alpha["proposed"]["slots"], 0)
        self.assertEqual(beta["proposed"]["blocked"], 0)
        self.assertEqual(beta["proposed"]["cold"], 2)

    def test_ceiling_and_rounding(self):
        self.rows[:] = [event("alpha", i) for i in range(65)]
        self.prepare("alpha")
        first = self.client.plan_warm_pools(["alpha"], budget=70, coverage=100)["scenarios"][0]
        self.assertIsNone(first["minimum_budget"])
        self.assertIsNone(first["agents"][0]["minimum_slots"])
        self.assertEqual(first["used"], 64)
        self.prepare("alpha")
        second = self.client.plan_warm_pools(["alpha"], budget=70, coverage=95)["scenarios"][0]
        self.assertEqual(second["used"], 62)
        self.assertEqual(second["unused"], 8)

    def test_history_filter_and_minimum(self):
        self.rows[:] = [dict(event("alpha", 1), start_policy="cold-only"),
                        dict(event("alpha", 2), shadow=True),
                        dict(event("alpha", 3), forked_from={}),
                        dict(event("alpha", 4), agent_version="b"*12), event("beta", 1)]
        result = self.plan(budget=3)
        self.assertEqual(result["state"], "insufficient-data")
        self.assertEqual(result["scenarios"], [])
        self.assertEqual(result["observations"][0]["samples"], 0)

    def test_changed_or_disabled_pool(self):
        for before, after in [(view("alpha", 0), view("alpha")),
                              (view("alpha"), view("alpha", 3)),
                              (view("alpha"), dict(view("alpha"), agent_version="b"*12))]:
            self.http.side_effect = [before, {"items":self.rows}, after]
            with self.assertRaises(ValueError):
                self.client.plan_warm_pools(["alpha"], budget=2)

    def test_validation_before_network(self):
        for options in [dict(budget=True), dict(budget=-1), dict(budget=1, coverage=101),
                        dict(budget=1, refill_seconds=[1, 1]), dict(budget=1, limit=0)]:
            with self.assertRaises(ValueError):
                self.plan(**options)
        with self.assertRaises(ValueError):
            self.client.plan_warm_pools(["beta", "beta"], budget=2)
        self.http.assert_not_called()

    def test_allocator_against_exhaustive_search(self):
        rng = random.Random(71)
        for _ in range(60):
            curves = [[dict(slots=i, blocked=rng.randrange(4), shortfall=rng.randrange(5))
                       for i in range(5)] for _ in range(3)]
            budget = rng.randrange(13)
            best = min((sum(r["blocked"] for r in rows), sum(r["shortfall"] for r in rows),
                        sum(r["slots"] for r in rows), tuple(-r["slots"] for r in rows))
                       for rows in itertools.product(*curves) if sum(r["slots"] for r in rows) <= budget)
            self.assertEqual(_allocate(curves, budget),
                             (best[2], [-x for x in best[3]], not any(best[:2])))

    def test_cli(self):
        for budget, status in [(0, 1), (3, 0), (-1, 2)]:
            self.prepare()
            with patch("sentra_agent.Client", return_value=self.client), redirect_stdout(io.StringIO()) as out, \
                    redirect_stderr(io.StringIO()):
                self.assertEqual(main(["plan", "alpha", "beta", "--budget", str(budget),
                                       "--min-samples", "1"]), status)
                if status != 2:
                    self.assertEqual(json.loads(out.getvalue())["budget"], budget)
