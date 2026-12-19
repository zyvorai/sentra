# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock

from sentra_agent import Client
from sentra_dispatch import Dispatch, DispatchError
from test_swarm import options


def quote(cost, seconds):
    return {"quote": dict(cost=cost, seconds=seconds)}


class DispatchTests(unittest.TestCase):
    def setUp(self):
        self.team = options()
        self.team.pop("user_id")
        self.team["routes"] = {k: set(v) for k, v in self.team["routes"].items()}
        self.policy = dict(max_cost=50, max_seconds=120)

    def broker(self, **policy):
        return Dispatch("a", self.team["deployments"], self.team["routes"],
                        {**self.policy, **policy}, 5, 6, 6)

    def select(self, b, c, **policy):
        broker = self.broker(**policy)
        broker.advance(2, [("c", c), ("b", b)])
        return broker.decision()

    def test_preference_secondary_key_and_stable_tie(self):
        for b, c, preference, winner in [
                (quote(4, 50), quote(6, 20), "seconds", "c"),
                (quote(4, 50), quote(6, 20), "cost", "b"),
                (quote(5, 50), quote(5, 20), "cost", "c"),
                (quote(4, 50), quote(3, 50), "seconds", "c"),
                (quote(5, 20), quote(5, 20), "cost", "b")]:
            with self.subTest(b=b, c=c, preference=preference):
                decision = self.select(b, c, prefer=preference)
                self.assertEqual(decision["selected"], winner)
                self.assertEqual([o["agent"] for o in decision["offers"]], ["b", "c"])

    def test_thresholds_declines_and_quorum(self):
        decision = self.select(quote(51, 1), quote(1, 121))
        self.assertEqual([o["status"] for o in decision["offers"]], ["over_budget", "too_slow"])
        self.assertIsNone(decision["selected"])
        self.assertEqual(decision["status"], "human_review")
        for minimum, selected in [(1, "b"), (2, None)]:
            decision = self.select(quote(50, 120), {"decline": True}, min_offers=minimum)
            self.assertEqual(decision["selected"], selected)
        self.assertEqual(self.select(quote(0, 1), quote(1, 1), max_cost=0)["selected"], "b")

    def test_malformed_offers_block_the_whole_award(self):
        for bad in (None, {}, {"decline": 1}, {"decline": True, "quote": {}},
                    quote(True, 1), quote(1.0, 3), quote(-1, 3), quote(4, 0),
                    quote(1, 86401), quote(1000000001, 1),
                    {"quote": {"agent": "c", "cost": 1, "seconds": 1}}):
            with self.subTest(bad=bad), self.assertRaises(DispatchError):
                self.select(bad, quote(0, 1))

    def test_participant_cannot_redirect_work_or_skip_phases(self):
        broker = self.broker()
        broker.advance(2, [("b", quote(2, 1)), ("c", quote(3, 1))])
        for number, outputs in [
                (1, [("a", {"final": "skip"})]),
                (2, [("b", quote(1, 1)), ("b", quote(2, 1))]),
                (3, [("a", {"assignment": "secret", "to": "c"})]),
                (4, [("c", {"result": "spoof"})]),
                (5, [("a", {"messages": []})])]:
            with self.subTest(number=number), self.assertRaises(DispatchError):
                broker.advance(number, outputs)
        self.assertEqual(broker.advance(3, [("a", {"assignment": "secret"})]),
                         [("a", {"messages": [{"to": "b", "text": "secret"}]})])

    def test_config_errors_before_network(self):
        client = Client()
        client.list_agents = Mock()
        team = options()
        team.pop("user_id")
        for bad in ({}, dict(self.policy, max_cost=False), dict(self.policy, max_seconds=0),
                    dict(self.policy, prefer="other"), dict(self.policy, min_offers=3),
                    dict(self.policy, min_offers=True), dict(self.policy, typo=2)):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                client.check_swarm(leader="a", dispatch=bad, **team)
        for change in (dict(max_rounds=4), dict(max_sessions=5), dict(max_messages=5),
                       dict(council={}), dict(routes={"a": ["b", "c"], "b": ["a"], "c": ["a"]})):
            with self.subTest(change=change), self.assertRaises(ValueError):
                client.check_swarm(leader="a", dispatch=self.policy, **{**team, **change})
        client.list_agents.assert_not_called()

    def test_check_reports_worst_case_without_admission(self):
        from test_swarm import inventory
        team = options(("a", "b", "c", "d"))
        team.pop("user_id")
        client = Client()
        client.list_agents = Mock(return_value=inventory(team))
        client.submit_batch = Mock()
        report = client.check_swarm(leader="a", dispatch=self.policy, **team)
        self.assertEqual(report["mode"], "dispatch")
        self.assertEqual(report["worst_case"], dict(rounds=5, sessions=7, messages=8))
        client.submit_batch.assert_not_called()
