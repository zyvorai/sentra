# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock

from sentra_experiments import promote_branch, review_branches
from test_experiments import session, uid


class BranchReview(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.client.cancel.return_value = dict(id=uid(3), status="cancelled")
        self.client.get_session.side_effect = lambda sid: session([uid(i) for i in range(4)].index(sid))
        self.client.report.side_effect = lambda sid: dict(session_id=sid, agent="ops", checked=[],
                                                         remaining=[], rollback=[], not_checked=[])
        self.record = dict(id=uid(9), kind="changeset", status="pending", session_id=uid(2),
                           planned_action=dict(changeset_id=uid(10), exit_code=0, paths=["a"]))
        self.receipt = dict(self.record, status="approved")
        self.client._request.side_effect = lambda method, path, *args: (
            dict(items=[self.record, dict(self.record, kind="egress")])
            if method == "GET" else self.receipt)
        self.rows = review_branches(self.client, uid(1), [uid(2), uid(3)])

    def promote(self, **kwargs):
        return promote_branch(self.client, uid(1), self.rows, uid(2), uid(9), **kwargs)

    def test_plan_and_apply(self):
        self.assertEqual(self.promote()["state"], "planned")
        self.assertTrue(all(c.args[0] == "GET" for c in self.client._request.call_args_list))
        result = self.promote(confirm=True, discard_others=True)
        self.client._request.assert_called_with("POST", "approvals/" + uid(9), {"decision": "approved"})
        self.client.cancel.assert_called_once_with(uid(3))
        self.assertEqual(result["discarded"], [uid(3)])

    def test_failed_apply_retains_siblings(self):
        self.receipt["apply_error"] = "conflict"
        with self.assertRaises(ValueError):
            self.promote(confirm=True, discard_others=True)
        self.client.cancel.assert_not_called()

    def test_stale_or_unrelated(self):
        with self.assertRaises(ValueError):
            promote_branch(self.client, uid(1), self.rows, uid(3), uid(9), confirm=True)
        self.record["status"] = "denied"
        with self.assertRaises(ValueError):
            self.promote(confirm=True)
        self.assertTrue(all(c.args[0] == "GET" for c in self.client._request.call_args_list))

    def test_wrong_cancellation_receipt(self):
        self.client.cancel.return_value = dict(id=uid(2), status="cancelled")
        result = self.promote(confirm=True, discard_others=True)
        self.assertEqual(result["unconfirmed"], [uid(3)])
        self.assertFalse(result["discarded"])
