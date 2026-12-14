# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock, call
from uuid import uuid4

from sentra_agent import Client, RuntimeAPIError, preview_regression, review_feedback

ID = str(uuid4())
RUN = dict(id=ID, agent="billing", agent_version="v2", status="completed", input="private")
VOTE = dict(id="first", session_id=ID, agent="billing", agent_version="v2", rating="up",
            user_id="rater", note="private", at="2026-01-01T00:00:00Z")
OTHER = dict(VOTE, id="second", rating="down", user_id="someone", correction=" INR ",
             at="2026-01-02T00:00:00Z")


class FeedbackTest(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.client._request = Mock(return_value={"items": [VOTE]})

    def test_routes(self):
        client = self.client
        path = f"sessions/{ID}/feedback"
        self.assertEqual(client.list_feedback(), [VOTE])
        client.list_feedback(agent="a & b", rating="down")
        self.assertEqual(client.session_feedback(ID), [VOTE])
        client.rate_session(ID, "down", note=" fix ", correction=" INR ", user_id="sam")
        save = f"sessions/{ID}/save-as-eval"
        client.save_as_eval(ID)
        client.save_as_eval(ID, name="tax")
        client.save_as_eval(ID, eval_id=ID, case_name=" tax ")
        self.assertEqual(client._request.call_args_list, [
            call("GET", "feedback"),
            call("GET", "feedback?agent=a+%26+b&rating=down"),
            call("GET", path),
            call("POST", path, dict(rating="down", note="fix", correction="INR", user_id="sam")),
            call("POST", save, {}),
            call("POST", save, dict(name="tax")),
            call("POST", save, dict(eval_id=ID, case_name="tax")),
        ])

    def test_invalid_mutations(self):
        for options in [dict(name="é"*61), dict(eval_id=ID, name="x"),
                        dict(eval_id=".."), dict(case_name=" ")]:
            with self.assertRaises(ValueError):
                self.client.save_as_eval(ID, **options)
        for options in [dict(note="x"*1001), dict(correction="x"*2001), dict(user_id="")]:
            with self.assertRaises(ValueError):
                self.client.rate_session(ID, "down", **options)
        with self.assertRaises(ValueError):
            self.client.rate_session(ID, "bad")
        with self.assertRaises(ValueError):
            self.client.session_feedback("../agents")
        self.client._request.assert_not_called()

    def test_snapshot(self):
        report = review_feedback([VOTE, OTHER, dict(VOTE, session_id="b", agent_version="v3")])
        self.assertEqual(report["versions"], [
            dict(agent="billing", agent_version="v2", sessions=1, up=1, down=1, disputed=1),
            dict(agent="billing", agent_version="v3", sessions=1, up=1, down=0, disputed=0),
        ])
        self.assertEqual(report["sessions"][0]["corrections"], 1)
        self.assertNotRegex(str(report), "INR|rater|someone|private")
        with self.assertRaises(ValueError):
            review_feedback([VOTE, VOTE])
        with self.assertRaises(ValueError):
            review_feedback([VOTE, dict(OTHER, agent_version="x")])

    def test_latest_rating(self):
        self.assertEqual(preview_regression(RUN, [VOTE, OTHER], cost=1), dict(
            case_name="run " + ID[:8], feedback_id="second", cost_unknown=False,
            checks=[dict(kind="completed"), dict(kind="contains", text="INR")]))
        down = dict(OTHER, correction=None)
        with self.assertRaisesRegex(ValueError, "correction"):
            preview_regression(RUN, [down])
        for status in ("failed", "expired", "cancelled"):
            preview = preview_regression(dict(RUN, status=status), [down], cost=1)
            self.assertEqual(preview["checks"], [dict(kind="completed")])
        with self.assertRaises(ValueError):
            preview_regression(dict(RUN, status="running"), [])
        with self.assertRaises(ValueError):
            preview_regression(RUN, [dict(VOTE, session_id="another")])

    def test_unicode(self):
        correction = "😀"*501
        self.client.rate_session(ID, "down", correction=correction, note="😀"*1000)
        with self.assertRaisesRegex(ValueError, "UTF-8"):
            preview_regression(RUN, [dict(OTHER, correction=correction)])

    def test_cost_and_destination(self):
        self.assertTrue(preview_regression(RUN, [])["cost_unknown"])
        for cost, cap in [(0.001, 0.01), (0.123456, 0.247)]:
            self.assertEqual(preview_regression(RUN, [VOTE], cost=cost)["checks"][1],
                             dict(kind="max_cost", usd=cap))
        with self.assertRaises(ValueError):
            preview_regression(RUN, [], cost=float("inf"))
        for target in [dict(agent="x", cases=[]), dict(agent="billing", cases=[{}]*50),
                       dict(agent="billing", cases=[dict(name="tax")])]:
            with self.assertRaises(ValueError):
                preview_regression(RUN, [], target=target, case_name=" tax ")

    def test_no_automatic_retry(self):
        self.client._request.side_effect = RuntimeAPIError(409, "duplicate")
        with self.assertRaises(RuntimeAPIError):
            self.client.save_as_eval(ID)
        self.client._request.assert_called_once()
