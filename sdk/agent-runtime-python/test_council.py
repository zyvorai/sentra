# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock
from uuid import uuid4

from sentra_agent import Client
from sentra_council import Council, CouncilError, counts_only
from sentra_swarm import SwarmError
from test_swarm import inventory, options


class CouncilTests(unittest.TestCase):
    def setUp(self):
        self.opts = options(("lead", "risk", "cost", "ops"))
        self.client = Client()
        self.sessions = {}
        self.client.list_agents = Mock(return_value=inventory(self.opts))
        self.client.list_sessions = lambda: list(self.sessions.values())
        self.client.get_session = self.sessions.__getitem__
        self.client.create_session = self.start
        self.proposal = {"proposal": "private plan"}
        self.votes = {n: {"vote": "support", "reason": "private evidence"}
                      for n in ("risk", "cost", "ops")}

    def start(self, **row):
        sid = str(uuid4())
        self.sessions[sid] = dict(row, id=sid, status="completed",
                                  agent_version=row["expected_digest_sha256"][:12])
        return self.sessions[sid]

    def execute(self, policy, **limits):
        def result(sid, **kwargs):
            agent = self.sessions[sid]["agent"]
            return self.proposal if agent == "lead" else self.votes[agent]
        self.client.result = result
        return self.client.run_swarm("launch", "lead", "plan", council=policy, **self.opts, **limits)

    def test_majority_preserves_dissent_and_summary_hides_text(self):
        self.votes["risk"]["vote"] = "challenge"
        result = self.execute({"quorum": 2})
        self.assertEqual(result["final"], "private plan")
        self.assertEqual(result["decision"]["history"][0]["tally"]["challenge"], 1)
        for hidden in ("private", "risk", "lead", "alex"):
            self.assertNotIn(hidden, str(counts_only(result)))

    def test_abstention_from_required_member_blocks_majority(self):
        self.votes["risk"]["vote"] = "abstain"
        result = self.execute({"quorum": 2, "must_support": ["risk"]})
        self.assertIsNone(result["final"])
        self.assertEqual(result["decision"]["status"], "human_review")
        self.assertEqual(result["decision"]["history"][0]["missing_required"], ["risk"])

    def test_policy_pinned_to_session_replay(self):
        self.execute({"quorum": 2})
        with self.assertRaisesRegex(SwarmError, "incomplete"):
            self.execute({"quorum": 3})
        self.assertEqual(len(self.sessions), 4)

    def test_rejects_unreachable_reviewers_and_inadequate_budgets_before_admission(self):
        for policy in ({"quorum": 1}, {"quorum": True}, {"revisions": 6},
                       {"must_support": ["lead"]}, {"must_support": ["ops", "ops"]}, {"other": 1}):
            with self.assertRaises(ValueError):
                self.execute(policy)
        for budget in ({"max_sessions": 7}, {"max_messages": 8}, {"max_rounds": 3}):
            with self.assertRaises(ValueError):
                self.execute({"revisions": 1}, **budget)
        self.opts["routes"]["cost"].remove("risk")
        with self.assertRaises(ValueError):
            self.execute({"revisions": 1})
        self.client.list_agents.assert_not_called()

    def test_cannot_short_circuit_review(self):
        self.proposal = {"final": "skip"}
        with self.assertRaisesRegex(SwarmError, "proposal"):
            self.execute({})
        self.assertEqual(len(self.sessions), 1)

    def test_reviewer_cannot_spoof_identity_or_issue_a_command(self):
        for ballot in ({"vote": "support", "reason": "ok", "reviewer": "risk"},
                       {"messages": []}, {"vote": "yes", "reason": "ok"},
                       {"vote": "challenge", "reason": " "}, {"vote": "support", "reason": "☕" * 1000}):
            self.votes["cost"] = ballot
            with self.assertRaisesRegex(SwarmError, "ballot"):
                self.execute({})

    def test_exact_repeat_after_challenge_stops_further_sessions(self):
        self.votes["cost"]["vote"] = "challenge"
        with self.assertRaisesRegex(SwarmError, "repeated"):
            self.execute({"revisions": 1})
        self.assertEqual(len(self.sessions), 5)

    def test_missing_and_duplicate_reviewers_cannot_form_quorum(self):
        panel = Council("lead", self.opts["deployments"], self.opts["routes"], {}, 8, 32, 64)
        panel.propose([("lead", self.proposal)])
        for names in (["cost", "risk"], ["cost", "cost", "risk"]):
            with self.assertRaises(CouncilError):
                panel.vote([(n, self.votes[n]) for n in names])
