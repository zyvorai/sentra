# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import copy
import json
import unittest
from unittest.mock import Mock
from uuid import uuid4

from sentra_agent import Client
from sentra_swarm import SwarmError
from test_swarm import inventory, options, send


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.opts = options()
        self.sessions = {}
        self.client.list_agents = Mock(return_value=inventory(self.opts))
        self.client.list_sessions = Mock(side_effect=lambda: list(self.sessions.values()))
        self.client.get_session = self.sessions.__getitem__
        self.client.create_session = Mock(side_effect=self.create)
        self.client.result = Mock(side_effect=self.result)
        self.execute()
        self.client.submit_batch = Mock(wraps=self.client.submit_batch)
        self.first, self.second, self.last = self.sessions.values()

    def create(self, **row):
        sid = str(uuid4())
        self.sessions[sid] = dict(row, id=sid, status="completed",
                                  agent_version=row["expected_digest_sha256"][:12])
        return self.sessions[sid]

    def result(self, sid, **kwargs):
        number = self.sessions[sid]["input"]["round"]
        return [send("b", "secret message"), send("a"), {"final": "secret answer"}][number-1]

    def execute(self, task="secret task", **kwargs):
        return self.client.run_swarm("trial", "a", task, **{**self.opts, **kwargs})

    def test_complete_snapshot_and_result_readback(self):
        plan = self.execute(inspect=True)
        self.assertNotIn("secret", json.dumps(plan))
        self.assertEqual(plan["status"], "complete")
        self.assertEqual(plan["next_agents"], [])
        result = self.execute(resume_from=json.loads(json.dumps(plan)))
        self.assertEqual(result["final"], "secret answer")
        self.client.submit_batch.assert_not_called()

    def test_recover_only_new_rounds(self):
        del self.sessions[self.last["id"]]
        del self.sessions[self.second["id"]]
        plan = self.execute(inspect=True)
        self.assertEqual((plan["status"], plan["next_agents"]), ("ready", ["b"]))
        self.client.submit_batch.assert_not_called()
        result = self.execute(resume_from=plan)
        self.assertEqual(self.client.submit_batch.call_count, 2)
        self.assertEqual(result["trace"][0]["session_id"], self.first["id"])
        with self.assertRaisesRegex(SwarmError, "stale"):
            self.execute(resume_from=plan)
        self.assertEqual(self.client.submit_batch.call_count, 2)

    def test_purge_after_inspection(self):
        plan = self.execute(inspect=True)
        del self.sessions[self.last["id"]]
        with self.assertRaisesRegex(SwarmError, "stale"):
            self.execute(resume_from=plan)
        self.client.submit_batch.assert_not_called()

    def test_missing_prefix_and_internal_gap(self):
        del self.sessions[self.second["id"]]
        with self.assertRaisesRegex(SwarmError, "missing"):
            self.execute(inspect=True)
        self.sessions.clear()
        with self.assertRaisesRegex(SwarmError, "no recorded"):
            self.execute(inspect=True)
        self.client.submit_batch.assert_not_called()

    def test_missing_sibling(self):
        self.client.result = Mock(return_value={"messages": [
            {"to": "b", "text": "one"}, {"to": "c", "text": "two"}]})
        with self.assertRaisesRegex(SwarmError, "missing"):
            self.execute(inspect=True)
        self.client.submit_batch.assert_not_called()

    def test_duplicate_foreign_or_unexpected_session(self):
        for change in (dict(id=str(uuid4())), dict(user_id="other"),
                       dict(request_id="swarm:trial:01:a"), dict(request_id="swarm:trial:4:a",
                                                                id=str(uuid4()))):
            with self.subTest(change=change), self.assertRaises(SwarmError):
                self.client.list_sessions.side_effect = lambda: [
                    *self.sessions.values(), {**self.first, **change}]
                self.execute(inspect=True)
        self.client.submit_batch.assert_not_called()

    def test_unfinished_history_does_not_poll(self):
        for status in ("running", "failed", "hibernated", "expired", "cancelled"):
            self.first["status"] = status
            with self.assertRaisesRegex(SwarmError, "unfinished"):
                self.execute(inspect=True)
        self.client.submit_batch.assert_not_called()

    def test_task_or_detail_drift(self):
        with self.assertRaisesRegex(SwarmError, "does not match"):
            self.execute(task="another task", inspect=True)
        self.client.get_session = lambda sid: dict(self.sessions[sid], shadow=True)
        with self.assertRaisesRegex(SwarmError, "input changed"):
            self.execute(inspect=True)
        self.client.submit_batch.assert_not_called()

    def test_changed_plan_or_limits(self):
        del self.sessions[self.last["id"]]
        plan = self.execute(inspect=True)
        for changes in (dict(rounds=True), dict(messages=2.0), dict(next_agents=["b"])):
            with self.assertRaisesRegex(SwarmError, "stale"):
                self.execute(resume_from={**plan, **changes})
        with self.assertRaisesRegex(SwarmError, "stale"):
            self.execute(resume_from=plan, max_sessions=33)
        self.client.submit_batch.assert_not_called()

    def test_inventory_changes_between_replay_and_write(self):
        del self.sessions[self.last["id"]]
        plan = self.execute(inspect=True)
        rows = list(self.sessions.values())
        changed = copy.deepcopy(rows)
        changed[0]["input"]["state"] = "tampered"
        self.client.list_sessions.side_effect = [rows, changed]
        with self.assertRaisesRegex(SwarmError, "history changed"):
            self.execute(resume_from=plan)
        self.client.submit_batch.assert_not_called()

    def test_invalid_modes_cannot_launch(self):
        for args in (dict(resume_from=None), dict(resume_from=[]),
                     dict(inspect=1), dict(inspect=True, resume_from={})):
            with self.assertRaises(ValueError):
                self.execute(**args)
        self.client.submit_batch.assert_not_called()
