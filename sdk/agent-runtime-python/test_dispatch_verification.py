# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock

from sentra_agent import Client
from sentra_dispatch import Dispatch, DispatchError, dispatch_counts
from test_swarm import options


class VerificationTests(unittest.TestCase):
    def setUp(self):
        self.team = options(("lead", "fast", "slow", "risk", "cost", "quality"))
        del self.team["user_id"]
        self.config = dict(reviewers=["risk", "cost", "quality"], quorum=2, required=["risk"])
        self.policy = dict(max_cost=10, max_seconds=30, verification=self.config)

    def ready(self):
        broker = Dispatch("lead", self.team["deployments"],
                          {k: set(v) for k, v in self.team["routes"].items()},
                          self.policy, 6, 9, 18, "original")
        brief = broker.advance(1, [("lead", dict(brief="requirements", state="private"))])
        recipients = [m["to"] for m in brief[0][1]["messages"]]
        self.assertEqual(recipients, ["fast", "slow"])
        broker.advance(2, [("fast", dict(quote=dict(cost=1, seconds=3))),
                           ("slow", dict(decline=True))])
        broker.advance(3, [("lead", dict(assignment="details"))])
        broker.advance(4, [("fast", dict(result="evidence"))])
        batch = broker.advance(5, [("lead", dict(final="answer"))])
        messages = batch[0][1]["messages"]
        self.assertEqual(len(messages), 12)
        for name in self.config["reviewers"]:
            self.assertEqual([m["text"] for m in messages if m["to"] == name],
                             ["original", "details", "evidence", "answer"])
        return broker

    def ballots(self, votes):
        return [(name, dict(verdict=vote, reason="private reason"))
                for name, vote in zip(self.config["reviewers"], votes)]

    def test_quorum_required_and_veto(self):
        for votes, passed in [
                (["approve", "abstain", "approve"], True),
                (["abstain", "approve", "approve"], False),
                (["approve", "approve", "reject"], False),
                (["approve", "abstain", "abstain"], False)]:
            with self.subTest(votes=votes):
                broker = self.ready()
                self.assertIsNone(broker.advance(6, self.ballots(votes)))
                decision = broker.decision()
                self.assertEqual(decision["status"], "verified" if passed else "human_review")
                self.assertEqual(broker.answer, "answer" if passed else None)
                report = decision["verification"]
                self.assertEqual(report["missing_required"], [] if votes[0] == "approve" else ["risk"])
                self.assertEqual([b["reviewer"] for b in report["ballots"]], ["cost", "quality", "risk"])
                summary = dispatch_counts(dict(decision=decision, rounds=6, messages=18, trace=[]))
                self.assertEqual(summary["tally"]["approve"], votes.count("approve"))
                for text in ("private", "fast", "risk", "answer"):
                    self.assertNotIn(text, str(summary))

    def test_default_unanimity(self):
        del self.config["quorum"]
        broker = self.ready()
        broker.advance(6, self.ballots(["approve", "approve", "abstain"]))
        self.assertIsNone(broker.answer)
        self.assertEqual(broker.decision()["verification"]["quorum"], 3)

    def test_reject_invalid_ballots(self):
        for reply in (None, dict(verdict="approve"), dict(verdict=True, reason="yes"),
                      dict(verdict="approve", reason="yes", reviewer="risk"),
                      dict(verdict="approve", reason="  "), dict(verdict="approve", reason="☕" * 342),
                      dict(verdict="approve", reason="\ud800")):
            broker = self.ready()
            ballots = self.ballots(["approve"] * 3)
            ballots[-1] = ("quality", reply)
            with self.assertRaises(DispatchError):
                broker.advance(6, ballots)
            self.assertIsNone(broker.answer)

    def test_missing_duplicate_and_impersonated_reviewers(self):
        ballots = self.ballots(["approve"] * 3)
        for replacement in ([], [ballots[0]], [("fast", ballots[-1][1])]):
            with self.assertRaises(DispatchError):
                self.ready().advance(6, ballots[:2] + replacement)

    def test_preflight_before_network(self):
        client = Client()
        client.list_agents = Mock()
        for config in (None, {}, dict(reviewers=[]), dict(reviewers=["risk", "risk"]),
                       dict(reviewers=["lead"]), dict(reviewers=["absent"]),
                       dict(self.config, required=["fast"]), dict(self.config, quorum=True),
                       dict(self.config, quorum=1), dict(self.config, quorum=4),
                       dict(self.config, required=["risk", "risk"]), dict(self.config, extra=1),
                       dict(reviewers=["risk", "quality", "cost", "fast"])):
            with self.subTest(config=config), self.assertRaises(ValueError):
                client.check_swarm(leader="lead", **self.team,
                                   dispatch=dict(self.policy, verification=config))
        for limits in (dict(max_rounds=5), dict(max_messages=17), dict(max_sessions=8)):
            with self.assertRaises(ValueError):
                client.check_swarm(leader="lead", **self.team, dispatch=self.policy, **limits)
        for name in ("lead", "fast", "quality"):
            self.team["deployments"]["risk"] = self.team["deployments"][name]
            with self.assertRaisesRegex(ValueError, "distinct"):
                client.check_swarm(leader="lead", **self.team, dispatch=self.policy)
        client.list_agents.assert_not_called()
