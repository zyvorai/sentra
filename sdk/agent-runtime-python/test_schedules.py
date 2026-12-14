# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock, call
from uuid import uuid4

from sentra_agent import Client, preview_cron, review_schedules

START = "2026-01-01T00:00:00Z"
NEXT = "2026-01-01T01:00:00Z"
BOUNDS = dict(max_runs=8, max_duration_secs=7200, max_no_progress=2, max_cost=1.5)
RECORD = dict(id="a", agent="reader", enabled=True, started_at=START, next_run_at=NEXT,
              runs=1, consecutive_no_progress=1, accumulated_cost=0.5, bounds=BOUNDS,
              active_session_id="s", input="sensitive")


class ScheduleTest(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.client._request = Mock()

    def test_routes(self):
        identifier = uuid4()
        definition = dict(agent="reader", cron="*/15 * * * *", input=False,
                          bounds=BOUNDS, user_id="alex")
        record = dict(definition, id=str(identifier))
        self.client._request.side_effect = [record, {"items": [record]}, None]
        self.assertEqual(self.client.create_schedule(**definition), record)
        self.assertEqual(self.client.list_schedules(), [record])
        self.client.delete_schedule(identifier)
        self.assertEqual(self.client._request.call_args_list, [
            call("POST", "schedules", definition), call("GET", "schedules"),
            call("DELETE", f"schedules/{identifier}"),
        ])

    def test_invalid_requests_do_not_send(self):
        for cron in ("@daily", "60 * * * *", "*/0 * * * *", "1-0 * * * *", "0 0 31 2 *",
                     "0 0 * * 8", "0 0 0 * *", "*/4294967296 * * * *", "1," * 33 + "1 * * * *"):
            with self.subTest(cron=cron), self.assertRaises(ValueError):
                self.client.create_schedule("reader", cron)
        for bounds in ({"max_runs": True}, {"max_run": 4}, {"max_cost": float("nan")},
                       {"max_duration_secs": 2**64}, {"max_runs": 2**32},
                       {"max_no_progress": 1.2}, {"max_cost": 0}, []):
            with self.subTest(bounds=bounds), self.assertRaises(ValueError):
                self.client.create_schedule("reader", "* * * * *", bounds=bounds)
        with self.assertRaises(ValueError):
            self.client.delete_schedule("../agents")
        self.client._request.assert_not_called()

    def test_utc_order_and_exclusive_start(self):
        self.assertEqual(preview_cron("10,2-8/3,2 * * * *", count=3,
                                      after="2026-01-01T05:32:59+05:30"),
                         ["2026-01-01T00:05:00Z", "2026-01-01T00:08:00Z", "2026-01-01T00:10:00Z"])
        for sunday in (0, 7):
            self.assertEqual(preview_cron(f"0 0 1 * {sunday}", after=START, count=2),
                             ["2026-02-01T00:00:00Z", "2026-03-01T00:00:00Z"])

    def test_horizon_per_occurrence(self):
        self.assertEqual(preview_cron("0 0 1 1 *", after=START, count=4)[-1], "2030-01-01T00:00:00Z")
        with self.assertRaisesRegex(ValueError, "366"):
            preview_cron("0 0 29 2 *", after=START, count=1)
        with self.assertRaises(ValueError):
            preview_cron("* * * * *", after="2026-01-01")
        for count in (0, 1001, False, 1.5):
            with self.assertRaises(ValueError):
                preview_cron("* * * * *", count=count)

    def test_collision_eligibility_and_accounting(self):
        report = review_schedules([
            RECORD, dict(RECORD, id="b", accounted_session_id="s", bounds={"max_runs": None}),
            dict(RECORD, id="c", bounds={"max_duration_secs": 3600}),
            dict(RECORD, id="d", enabled=False, stopped_reason="no_progress"),
        ], now="2026-01-01T00:30:00Z")
        self.assertEqual(report["collisions"], [dict(minute=NEXT, ids=["a", "b"])])
        rows = report["rows"]
        self.assertEqual([r["state"] for r in rows],
                         ["scheduled", "scheduled", "expires_before_run", "stopped"])
        self.assertEqual(rows[0]["remaining"], dict(max_runs=7, max_duration_secs=5400,
                                                   max_cost=1, max_no_progress=1))
        self.assertEqual(rows[0]["pending_session_id"], "s")
        self.assertIsNone(rows[1]["pending_session_id"])
        self.assertEqual(rows[1]["remaining"], {})
        self.assertNotIn("sensitive", str(report))
        self.assertEqual(review_schedules([RECORD], now=NEXT)["rows"][0]["state"], "due")

    def test_stop_priority_and_clamping(self):
        for changes, reason in [
            (dict(runs=9, accumulated_cost=2), "max_runs"),
            (dict(bounds=dict(BOUNDS, max_duration_secs=1)), "max_duration"),
            (dict(accumulated_cost=2, consecutive_no_progress=2), "max_cost"),
            (dict(consecutive_no_progress=2), "no_progress"),
        ]:
            row = review_schedules([dict(RECORD, **changes)], now=NEXT)["rows"][0]
            self.assertEqual(row["state"], "limit_reached")
            self.assertEqual(row["reason"], reason)
            self.assertEqual(min(row["remaining"].values()), 0)
