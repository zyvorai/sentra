# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock
from uuid import UUID

from sentra_agent import Client
from sentra_experiments import (compare_trials, fork_trials, promote_reviewed,
                                recover_task, release_review, start_trial)


def uid(n):
    return str(UUID(int=n))


def session(i):
    return dict(id=uid(i), sandbox_id=uid(100 + i), agent="ops", agent_version="a"*12,
                status="running", user_id="operator", forked_from=dict(session_id=uid(1), seq=i))


def replay():
    return dict(id=uid(50), agent="ops", candidate_version="b"*12, status="done", total=5,
                items=[dict(baseline_session=uid(i), candidate_session=uid(i+10),
                            baseline_version="a"*12, verdict="same", candidate_status="completed",
                            baseline_cost=1, candidate_cost=1) for i in range(1, 6)])


def request(i):
    return dict(agent="ops", request_id=str(i), start_policy="cold-only", ttl_seconds=60,
                input="private", expected_digest_sha256="a"*64)


def attempt(i, status):
    return dict(request(i), id=uid(i), status=status, agent_version="a"*12,
                created_at="2026-01-01T00:00:00Z", expires_at="2026-01-01T00:01:00Z")


class ExperimentTests(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.client._request = Mock()
        self.instructions = ["private-a", "private-b"]
        self.chain = [request(1), request(2)]

    def test_dry_run(self):
        self.client._request.return_value = session(1)
        rows = fork_trials(self.client, uid(1), self.instructions)
        self.assertNotIn("private", repr(rows))
        self.client._request.assert_called_once_with("GET", "sessions/" + uid(1))

    def test_forks_before_steering(self):
        api = self.client._request
        api.side_effect = [session(1), session(2), session(3), {}, {}]
        rows = fork_trials(self.client, uid(1), self.instructions, confirm=True)
        self.assertEqual([r["state"] for r in rows], ["submitted"]*2)
        self.assertEqual(api.call_args_list[2].args[1], "sessions/" + uid(1) + "/fork")
        self.assertEqual({c.args[1] for c in api.call_args_list[3:]},
                         {"sessions/" + uid(i) + "/steer" for i in [2, 3]})

    def test_partial_failure_and_foreign_receipts(self):
        for final in [TimeoutError(), session(2), dict(session(3), user_id="other"),
                      dict(session(3), sandbox_id=uid(101))]:
            self.client._request.side_effect = [session(1), session(2), final]
            rows = fork_trials(self.client, uid(1), self.instructions, confirm=True)
            self.assertEqual(rows[0]["state"], "idle")
            self.assertEqual(rows[1]["state"], "fork-unconfirmed")
            self.assertEqual(self.client._request.call_count, 3)
            self.client._request.reset_mock()

    def test_report(self):
        report = dict(session_id=uid(2), agent="ops", checked=[dict(result="passed", text="private")],
                      not_checked=[], remaining=[], rollback=[])
        self.client._request.side_effect = [session(1), session(2), report]
        result = compare_trials(self.client, uid(1), [uid(2)])
        self.assertEqual(result[0]["passed"], 1)
        self.assertNotIn("private", repr(result))
        self.client._request.side_effect = [session(1), dict(session(2), forked_from=dict(session_id=uid(9)))]
        with self.assertRaises(ValueError):
            compare_trials(self.client, uid(1), [uid(2)])

    def test_recovery(self):
        first, second = attempt(1, "failed"), attempt(2, "completed")
        self.client._request.side_effect = [dict(items=[first]), first, second, second]
        result = recover_task(self.client, self.chain, confirm=True)
        self.assertEqual([r["state"] for r in result], ["failed", "completed"])
        self.assertNotIn("private", repr(result))
        self.assertEqual(self.client._request.call_args_list[2].args[1], "sessions/verified")

    def test_no_speculative_fallback(self):
        for status in ["running", "completed", "cancelled", "hibernated"]:
            first = attempt(1, status)
            self.client._request.side_effect = [dict(items=[first]), first]
            self.assertEqual(recover_task(self.client, self.chain, confirm=True)[0]["state"], status)
        for final in [TimeoutError(), dict(attempt(1, "failed"), input="changed")]:
            self.client._request.side_effect = [dict(items=[]), final]
            result = recover_task(self.client, self.chain, confirm=True)
            self.assertEqual(result, [dict(index=0, state="unconfirmed")])

    def test_history_gap(self):
        self.client._request.return_value = dict(items=[attempt(2, "running")])
        result = recover_task(self.client, self.chain, confirm=True)
        self.assertEqual(result[0]["state"], "history-gap")
        self.assertEqual(self.client._request.call_count, 1)

    def test_invalid_before_io(self):
        for change in [dict(ttl_seconds=0), dict(user_id="other"), dict(start_policy="prefer-warm")]:
            with self.assertRaises(ValueError):
                recover_task(self.client, [request(1), dict(request(2), **change)], confirm=True)
        with self.assertRaises(ValueError):
            fork_trials(self.client, uid(1), ["a", "a"], confirm=True)
        self.client._request.assert_not_called()

    def test_release(self):
        start_trial(self.client, "ops", "b"*12)
        self.client._request.assert_called_once_with("POST", "agents/ops/shadow", {"limit": 10, "version": "b"*12})
        self.client._request.side_effect = [replay(), dict(live="a"*12), {}]
        promote_reviewed(self.client, "ops", uid(50), expected_live="a"*12, candidate="b"*12)
        self.assertTrue(self.client._request.call_args.args[2]["require_eval"])

    def test_release_gates(self):
        for patch in [dict(verdict="changed"), dict(candidate_cost=2), dict(candidate_status="failed")]:
            data = replay()
            data["items"][0].update(patch)
            self.assertFalse(release_review(data, "a"*12)["eligible"])
        for patch in [dict(candidate_session=uid(2)), dict(baseline_version="c"*12),
                      dict(candidate_cost=float("nan"))]:
            data = replay()
            data["items"][0].update(patch)
            with self.assertRaises(ValueError):
                release_review(data, "a"*12)

    def test_drift(self):
        self.client._request.side_effect = [replay(), dict(live="a"*12)]
        with self.assertRaises(ValueError):
            promote_reviewed(self.client, "ops", uid(50), expected_live="c"*12, candidate="b"*12)
        self.assertEqual(self.client._request.call_count, 2)
