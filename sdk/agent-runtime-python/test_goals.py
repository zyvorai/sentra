# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import threading
import unittest
from concurrent.futures import CancelledError
from unittest.mock import Mock, call
from uuid import uuid4

from sentra_agent import Client, goal_progress

GID, SID = str(uuid4()), str(uuid4())
PATH = f"goals/{GID}"
TICKET = dict(goal_id=GID, session_id=SID)
PROPOSAL = dict(session_id=SID, tainted=False, steps=[dict(title="read", input="private")])
GOAL = dict(id=GID, plan=[], status="open", proposed_plan=PROPOSAL, autorun=False)
WAITING = dict(GOAL, planning_session_id=SID, proposed_plan=dict(PROPOSAL, session_id=str(uuid4())))


class GoalTest(unittest.TestCase):
    def setUp(self):
        client = Client()
        self.request = client._request = Mock(return_value=GOAL)
        self.api = client.goals

    def test_management(self):
        self.request.side_effect = [{"items": [GOAL]}, GOAL, GOAL, GOAL]
        self.assertEqual(self.api.list(agent="a & b", user_id="x", session_id=SID, limit=5), [GOAL])
        plan = [dict(title="send", requires_approval=True)]
        self.api.create("a", "review", plan=plan)
        self.api.configure(GID, autorun=False, max_attempts=2)
        self.api.cancel(GID)
        self.assertEqual(self.request.call_args_list, [
            call("GET", f"goals?agent=a+%26+b&user_id=x&session_id={SID}&limit=5"),
            call("POST", "goals", dict(agent="a", title="review", plan=plan, description="", autorun=False)),
            call("PATCH", PATH, dict(autorun=False, max_attempts=2)),
            call("PATCH", PATH, dict(status="cancelled")),
        ])

    def test_invalid_mutations_never_sent(self):
        for options in [dict(autorun=True), dict(autorun=1), dict(max_attempts=11),
                        dict(plan=[dict(title="x", requiresApproval=True)]),
                        dict(plan=[dict(title="x", input="😀"*4096)]),
                        dict(plan=[dict(title="x", approval_reason="a"*241)])]:
            with self.assertRaises(ValueError):
                self.api.create("a", "b", **options)
        with self.assertRaises(ValueError):
            self.api.configure(GID)
        with self.assertRaises(ValueError):
            self.api.get("../sessions")
        with self.assertRaises(ValueError):
            self.api.list(limit=501)
        self.request.assert_not_called()

    def test_wait_ignores_old_proposal(self):
        self.request.side_effect = [TICKET, WAITING, GOAL]
        ticket = self.api.plan(GID, planner="planner")
        self.assertEqual(self.api.wait_plan(ticket, interval=0, max_polls=2), GOAL)
        self.assertEqual(self.request.call_args_list, [
            call("POST", PATH + "/plan", {"planner": "planner"}),
            call("GET", PATH), call("GET", PATH),
        ])

    def test_poll_limits_and_cancellation(self):
        stop = threading.Event()
        stop.set()
        with self.assertRaises(CancelledError):
            self.api.wait_plan(TICKET, stop=stop)
        self.request.assert_not_called()
        self.request.return_value = WAITING
        with self.assertRaises(TimeoutError):
            self.api.wait_plan(TICKET, max_polls=1)
        for changed in [dict(id=str(uuid4())), dict(status="cancelled"),
                        dict(planning_session_id=str(uuid4()))]:
            self.request.return_value = dict(GOAL, **changed)
            with self.assertRaises(RuntimeError):
                self.api.wait_plan(TICKET, max_polls=1)

    def test_stale_decisions(self):
        self.request.return_value = dict(GOAL, proposed_plan=dict(PROPOSAL, steps=[dict(title="changed")]))
        for action in (self.api.accept, self.api.reject):
            with self.assertRaisesRegex(ValueError, "replacement"):
                action(WAITING)
            with self.assertRaisesRegex(RuntimeError, "changed"):
                action(GOAL)
        self.assertEqual(self.request.call_args_list, [call("GET", PATH)] * 2)

    def test_decision_flags(self):
        risky = dict(GOAL, autorun=True, proposed_plan=dict(PROPOSAL, tainted=True))
        for flags in [dict(autorun=True), dict(confirm_tainted=True), dict(confirm_tainted="false")]:
            with self.assertRaises(ValueError):
                self.api.accept(risky, **flags)
        self.request.assert_not_called()
        self.request.side_effect = [risky, GOAL, GOAL, GOAL]
        self.api.accept(risky, autorun=True, confirm_tainted=True)
        self.api.reject(GOAL)
        self.assertEqual(self.request.call_args_list, [
            call("GET", PATH), call("POST", PATH + "/plan/accept", dict(autorun=True, confirm_tainted=True)),
            call("GET", PATH), call("POST", PATH + "/plan/reject", {}),
        ])

    def test_progress(self):
        report = goal_progress(dict(GOAL, max_attempts=3, plan=[
            dict(id="a", status="blocked", blocked_on="approval", approval_id=SID, last_error="private"),
            dict(id="b", status="pending", attempts=2, next_attempt_at="later", input="private"),
            dict(id="c", status="skipped"),
        ]))
        self.assertEqual(report["counts"]["skipped"], 1)
        self.assertEqual(report["blockers"], [dict(step_id="a", reason="approval", approval_id=SID)])
        self.assertEqual(report["retries"], [dict(step_id="b", at="later", remaining=1)])
        self.assertNotIn("private", str(report))
