# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock, call

from sentra_agent import Client, RuntimeAPIError, review_batch


DIGEST = "a" * 64


def task(key, agent="reader", digest=DIGEST):
    return dict(agent=agent, request_id=key, expected_digest_sha256=digest, input="secret")


def record(row):
    session = dict(row, id="private-id")
    session["agent_version"] = session.pop("expected_digest_sha256")[:12]
    return session


class VerifiedBatchTest(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.client._request = Mock()

    def test_preflight(self):
        plain = dict(agent="reader", request_id="plain")
        with self.assertRaises(ValueError):
            self.client.plan_batch([plain], require_verified=True)
        for row in [plain, task("b", digest=DIGEST[:-1] + "b"),
                    task("b", "other", None), task("b", "other", DIGEST.upper())]:
            with self.assertRaisesRegex(ValueError, "index 1"):
                self.client.submit_batch([task("a"), row])
        self.client._request.assert_not_called()

    def test_resume(self):
        rows = [task("first"), task("next"), task("last", "writer", "b" * 64)]
        self.client._request.side_effect = [
            {"items": [record(rows[0])]}, record(rows[1]), record(rows[2])]
        result = self.client.submit_batch(rows, concurrency=1, require_verified=True)
        self.assertEqual([r["state"] for r in result], ["existing", "accepted", "accepted"])
        expected = [call("GET", "sessions")]
        for row in rows[1:]:
            request = row.copy()
            digest = request.pop("expected_digest_sha256")
            expected.append(call("POST", "sessions/verified",
                                 dict(request=request, expected_digest_sha256=digest)))
        self.assertEqual(self.client._request.call_args_list, expected)
        self.assertTrue(review_batch(result)["complete"])

    def test_conflict(self):
        self.client._request.return_value = {"items": [dict(record(task("a")), agent_version="old")]}
        result = self.client.submit_batch([task("a"), task("b")], stop_on_error=False)
        self.assertEqual([r["state"] for r in result], ["conflict", "skipped"])
        self.client._request.assert_called_once_with("GET", "sessions")

    def test_review(self):
        self.client._request.side_effect = [
            {"items": []}, *(RuntimeAPIError(code, "private") for code in [412, 404, 405, 429]),
            dict(record(task("4")), agent_version="wrong")]
        result = self.client.submit_batch([task(str(i)) for i in range(5)],
                                          stop_on_error=False, concurrency=1)
        self.assertEqual(self.client._request.call_count, 6)
        self.assertEqual(review_batch(result), dict(total=5, confirmed=[], changed=[0],
                         blocked=[1, 2], replan=[3, 4], complete=False))
        with self.assertRaises(ValueError):
            review_batch(result[::-1])
        with self.assertRaises(ValueError):
            review_batch([dict(index=0, state="accepted")])
