# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import threading
import unittest
from unittest.mock import Mock

from sentra_agent import Client, RuntimeAPIError


def request(key, **fields):
    return {"agent": "reader", "request_id": key, "input": {"doc": "private-input"}, **fields}


def session(row, **fields):
    return {**row, "id": "session-" + row["request_id"], "input": row.get("input"), **fields}


class BatchTest(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.client.list_sessions = Mock(return_value=[])
        self.client.create_session = Mock(side_effect=lambda **row: session(row))
        self.rows = [request("one"), request("two"), request("three")]

    def test_validation_before_any_network_activity(self):
        for change in ({"request_id": ""}, {"request_id": "not valid"}, {"request_id": "a" * 129},
                       {"input": float("nan")}, {"input": {1: "key"}}, {"input": 2**53},
                       {"ttl_seconds": False}, {"user_id": "alice..demo"}, {"start_policy": "warm"},
                       {"agent": " "}, {"typo": 1}):
            with self.assertRaises(ValueError):
                self.client.submit_batch(self.rows + [request("bad", **change)])
        for value in (0, 33, True, 2.5):
            with self.assertRaises(ValueError):
                self.client.submit_batch(self.rows, concurrency=value)
        with self.assertRaises(ValueError):
            self.client.submit_batch(self.rows * 2)
        self.assertEqual(self.client.submit_batch([]), [])
        self.client.list_sessions.assert_not_called()
        self.client.create_session.assert_not_called()

    def test_agent_scoped_ids_and_input_order(self):
        original = request("one", input={"a": [True, 1], "b": None})
        self.client.list_sessions.return_value = [session(original, input={"b": None, "a": [True, 1]})]
        rows = self.client.plan_batch([original, request("one", agent="writer")])
        self.assertEqual([r["state"] for r in rows], ["existing", "missing"])
        self.assertEqual(rows[0]["session_id"], "session-one")
        self.client.create_session.assert_not_called()

    def test_conflicts_block_every_new_write(self):
        original = request("one", user_id="alice", input=True)
        for prior in ([session(original, input=1)], [session(original, user_id="bob")],
                      [session(original, start_policy="cold-only")], [session(original, parent_session_id="p")],
                      [session(original), session(original)]):
            self.client.list_sessions.return_value = prior
            out = self.client.submit_batch([original, request("other")], stop_on_error=False)
            self.assertEqual([r["state"] for r in out], ["conflict", "skipped"])
            self.assertIsNone(out[0]["session_id"])
        self.client.create_session.assert_not_called()

    def test_explicit_ttl_matches_admission_time(self):
        row = request("ttl", ttl_seconds=60)
        self.client.list_sessions.return_value = [
            session(row, created_at="2026-01-01T00:00:00Z", expires_at="2026-01-01T00:01:00Z")
        ]
        self.assertEqual(self.client.plan_batch([row])[0]["state"], "existing")
        row["ttl_seconds"] = 30
        self.assertEqual(self.client.plan_batch([row])[0]["state"], "conflict")

    def test_lost_reply_is_reconciled_without_a_second_create(self):
        def create(**row):
            self.client.list_sessions.return_value.append(session(row))
            raise TimeoutError("private-detail")

        self.client.create_session.side_effect = create
        first = self.client.submit_batch(self.rows, concurrency=1)
        self.assertEqual([r["state"] for r in first], ["unknown", "skipped", "skipped"])
        self.assertNotIn("private", json.dumps(first))
        self.client.create_session.side_effect = lambda **row: session(row)
        second = self.client.submit_batch(self.rows, concurrency=1)
        self.assertEqual([r["state"] for r in second], ["existing", "accepted", "accepted"])
        self.assertEqual(self.client.create_session.call_count, 3)

    def test_rejection_ambiguous_response_and_continue(self):
        self.client.create_session.side_effect = [
            RuntimeAPIError(409, "private"), RuntimeAPIError(503, "private"), {"id": "wrong"},
        ]
        out = self.client.submit_batch(self.rows, concurrency=1, stop_on_error=False)
        self.assertEqual([r["state"] for r in out], ["rejected", "unknown", "unknown"])
        self.assertEqual([r["http_status"] for r in out], [409, 503, None])
        self.assertNotIn("private", json.dumps(out))

    def test_stop_does_not_cancel_in_flight_work(self):
        stop = threading.Event()

        def create(**row):
            stop.set()
            return session(row)

        self.client.create_session.side_effect = create
        out = self.client.submit_batch(self.rows, concurrency=1, stop=stop)
        self.assertEqual([r["state"] for r in out], ["accepted", "skipped", "skipped"])
        self.assertEqual(self.client.create_session.call_count, 1)

    def test_parallel_writes_preserve_order(self):
        gate = threading.Barrier(2, timeout=3)
        first = threading.Event()
        completed = []

        def create(**row):
            if row["request_id"] != "three":
                gate.wait()
            if row["request_id"] == "one":
                self.assertTrue(first.wait(3))
            completed.append(row["request_id"])
            if row["request_id"] == "two":
                first.set()
            return session(row)

        self.client.create_session.side_effect = create
        out = self.client.submit_batch(self.rows, concurrency=2)
        self.assertEqual(completed[0], "two")
        self.assertEqual([r["session_id"] for r in out], ["session-one", "session-two", "session-three"])

    def test_snapshot_and_inventory_failure(self):
        def alter_original():
            self.rows[0]["input"]["doc"] = "changed"
            return []

        self.client.list_sessions.side_effect = alter_original
        self.client.submit_batch(self.rows[:1])
        self.assertEqual(self.client.create_session.call_args.kwargs["input"]["doc"], "private-input")
        self.client.list_sessions.side_effect = RuntimeAPIError(403, "denied")
        with self.assertRaises(RuntimeAPIError):
            self.client.submit_batch(self.rows)
        self.assertEqual(self.client.create_session.call_count, 1)
