# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Correction rounds must never repeat work or carry prior approvals forward."""

import unittest
from unittest.mock import Mock

from sentra_agent import Client
from sentra_dispatch import Dispatch, DispatchError, dispatch_counts
from test_swarm import inventory, options


class RevisionTests(unittest.TestCase):
    def setUp(self):
        self.team = options(("leader", "one", "two", "x", "y", "z"))
        del self.team["user_id"]
        self.policy = dict(max_cost=100, max_seconds=60, verification=dict(
            reviewers=["x", "y", "z"], quorum=2, required=["x"], revisions=2))

    def prepare(self):
        broker = Dispatch("leader", self.team["deployments"],
                          {k: set(v) for k, v in self.team["routes"].items()},
                          self.policy, 10, 17, 48, "task")
        broker.advance(1, [("leader", dict(brief="brief", state="private"))])
        broker.advance(2, [("one", dict(quote=dict(cost=10, seconds=20))),
                           ("two", dict(decline=True))])
        broker.advance(3, [("leader", dict(assignment="assignment"))])
        broker.advance(4, [("one", dict(result="work"))])
        broker.advance(5, [("leader", dict(final="first"))])
        return broker

    def votes(self, *votes):
        return [(name, dict(verdict=vote, reason="feedback from " + name))
                for name, vote in zip("xyz", votes)]

    def test_veto_takes_precedence_over_corrections(self):
        broker = self.prepare()
        self.assertIsNone(broker.advance(6, self.votes("approve", "reject", "revise")))
        self.assertEqual(broker.decision()["outcome"], "rejected")
        self.assertIsNone(broker.answer)

    def test_abstentions_do_not_trigger_corrections(self):
        broker = self.prepare()
        self.assertIsNone(broker.advance(6, self.votes("abstain", "approve", "approve")))
        self.assertEqual(broker.decision()["outcome"], "insufficient_support")
        self.assertIsNone(broker.answer)

    def test_even_a_majority_cannot_bypass_revision(self):
        broker = self.prepare()
        feedback = broker.advance(6, self.votes("approve", "approve", "revise"))
        self.assertEqual(feedback, [("z", dict(messages=[dict(to="leader", text="feedback from z")]))])
        self.assertIsNone(broker.answer)
        delivery = broker.advance(7, [("leader", dict(final="second"))])
        self.assertEqual(delivery[0][1]["state"], "work")
        self.assertEqual(len(delivery[0][1]["messages"]), 12)
        broker.advance(8, self.votes("abstain", "approve", "approve"))
        self.assertEqual(broker.decision()["outcome"], "insufficient_support")
        self.assertIsNone(broker.answer)

    def test_cycle_stops_before_another_vote(self):
        broker = self.prepare()
        objections = self.votes("revise", "revise", "revise")
        broker.advance(6, objections)
        broker.advance(7, [("leader", dict(final="second"))])
        broker.advance(8, objections)
        self.assertIsNone(broker.advance(9, [("leader", dict(final="first"))]))
        self.assertEqual(broker.decision()["outcome"], "repeated_candidate")
        self.assertEqual(len(broker.decision()["verification_history"]), 2)
        self.assertIsNone(broker.answer)

    def test_limit_and_redaction(self):
        broker = self.prepare()
        for number in (6, 8, 10):
            response = broker.advance(number, self.votes("revise", "approve", "revise"))
            if number == 10:
                self.assertIsNone(response)
            else:
                self.assertEqual(len(response), 2)
                broker.advance(number + 1, [("leader", dict(final=str(number)))])
        self.assertIsNone(broker.answer)
        decision = broker.decision()
        self.assertEqual(decision["status"], "human_review")
        self.assertEqual(decision["outcome"], "revision_limit")
        summary = dispatch_counts(dict(decision=decision, rounds=10, messages=46, trace=[]))
        self.assertEqual([r["revision"] for r in summary["history"]], [0, 1, 2])
        self.assertEqual(summary["history"][-1]["tally"]["revise"], 2)
        for hidden in ("feedback", "leader", "first", "one"):
            self.assertNotIn(hidden, str(summary))

    def test_only_leader_can_change_the_candidate(self):
        broker = self.prepare()
        broker.advance(6, self.votes("revise", "approve", "approve"))
        for agent, reply in (("one", dict(final="changed")), ("leader", dict(final=None)),
                             ("leader", dict(final="changed", assignment="new work"))):
            with self.assertRaises(DispatchError):
                broker.advance(7, [(agent, reply)])

    def test_disabled_is_wire_compatible(self):
        self.policy["verification"]["revisions"] = 0
        broker = self.prepare()
        self.assertNotIn("revision", broker.envelope(6))
        self.assertNotIn("revisions", broker.envelope(6)["policy"]["verification"])
        with self.assertRaises(DispatchError):
            broker.advance(6, self.votes("revise", "approve", "approve"))

    def test_preflight_reserves_every_round(self):
        client = Client()
        client.list_agents = Mock(return_value=inventory(self.team))
        limits = dict(max_rounds=10, max_sessions=17, max_messages=48)
        args = dict(leader="leader", dispatch=self.policy, **self.team)
        for field in limits:
            with self.assertRaises(ValueError):
                client.check_swarm(**args, **{**limits, field: limits[field] - 1})
        for invalid in (True, None, -1, 6, "1", 1.0):
            self.policy["verification"]["revisions"] = invalid
            with self.assertRaises(ValueError):
                client.check_swarm(**args, **limits)
        client.list_agents.assert_not_called()
        self.policy["verification"]["revisions"] = 2
        report = client.check_swarm(**args, **limits)
        self.assertEqual(report["worst_case"], dict(rounds=10, sessions=17, messages=48))
