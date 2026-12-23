# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from unittest.mock import Mock, patch

from sentra_behavior import _journal, watch
from sentra_security import act, details, serve, snapshot
from test_experiments import session, uid
from test_timeline import KEY, SID


class Dashboard(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = tmp.name
        self.client = Mock()
        self.client.get_session.return_value = session(1)
        self.client.cancel.return_value = dict(id=SID, status="cancelled")
        self.report = dict(recording_digest="b"*64, status="running", counts=dict(failed_actions=0))
        verify = patch("sentra_security.timeline", return_value=self.report)
        self.verify = verify.start()
        self.addCleanup(verify.stop)
        self.review = self.trigger(8)
        self.stop = dict(action="cancel", review=self.review, revision=2, confirm=SID)

    def trigger(self, run):
        counts = dict(open=1, connect=4, exec=0)
        sample = dict(session_id=SID, seconds=2, cgroup_id=7, counts=counts)
        policy = dict(seconds=2, cgroup_id=7, limits=dict(counts, connect=1))
        args = self.client, SID, KEY, policy, self.root
        opts = dict(run_id=uid(run), consecutive=2, windows=2)
        review = watch(*args, **opts)["review"]
        with patch("sentra_behavior.capture", return_value=sample), patch(
                "sentra_behavior.timeline", return_value=self.report):
            watch(*args, **opts, expect=review)
        return review

    def claim(self):
        act(self.root, "alice", dict(self.stop, action="claim", revision=1))

    def test_priority_and_resolution(self):
        case, = snapshot(self.root, "alice")["cases"]
        self.assertEqual((case["risk"], case["agent"]), (65, "ops"))
        self.trigger(9)
        self.assertEqual(snapshot(self.root, "alice")["cases"][0]["risk"], 100)
        self.claim()
        act(self.root, "alice", dict(self.stop, action="resolve"))
        active, closed = snapshot(self.root, "alice")["cases"]
        self.assertEqual((active["risk"], closed["points"]), (65, 0))
        self.assertEqual(details(self.root, self.review)["samples"][0]["violations"], ["connect"])

    def test_guards(self):
        self.claim()
        with self.assertRaises(ValueError):
            act(self.root, "alice", self.stop)
        for actor, req in [("bob", self.stop), ("alice", dict(self.stop, revision=1)),
                           ("alice", dict(self.stop, confirm=uid(3)))]:
            with self.assertRaises(ValueError):
                act(self.root, actor, req, self.client)
        self.verify.assert_not_called()
        self.client.get_session.return_value["sandbox_id"] = uid(205)
        with self.assertRaises(ValueError):
            act(self.root, "alice", self.stop, self.client)
        self.client.cancel.assert_not_called()

    def test_release_during_verification(self):
        self.claim()

        def release(*args):
            act(self.root, "alice", dict(self.stop, action="release"))
            return self.report

        self.verify.side_effect = release
        with self.assertRaises(ValueError):
            act(self.root, "alice", self.stop, self.client)
        self.client.cancel.assert_not_called()

    def test_cancel_audit(self):
        self.claim()
        self.assertTrue(snapshot(self.root, "alice", True)["cases"][0]["can_stop"])
        act(self.root, "alice", self.stop, self.client)
        self.verify.assert_called_once_with(self.client, SID, KEY)
        self.client.cancel.assert_called_once_with(SID)
        trail = details(self.root, self.review)["audit"]
        self.assertEqual([a["action"] for a in trail], ["claim", "reserved", "cancelled"])

    def test_timeout_blocks_second_review(self):
        self.claim()
        self.client.cancel.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            act(self.root, "alice", self.stop, self.client)
        self.assertEqual(snapshot(self.root, "alice")["cases"][0]["state"], "unconfirmed")
        self.review = self.trigger(10)
        self.stop["review"] = self.review
        self.claim()
        with self.assertRaises(ValueError):
            act(self.root, "alice", self.stop, self.client)
        self.client.cancel.assert_called_once_with(SID)

    def test_legacy_alert(self):
        with _journal(self.root) as db:
            event = dict(review=KEY, state="alert", at_ns=123)
            db.execute("INSERT INTO incidents(session,body) VALUES (?,?)", (SID, json.dumps(event)))
        act(self.root, "alice", dict(review=KEY, action="claim", revision=1))
        with self.assertRaises(ValueError):
            act(self.root, "alice", dict(self.stop, review=KEY), self.client)
        self.verify.assert_not_called()

    def test_origin_and_token(self):
        server, url = serve(self.root, "alice")
        self.addCleanup(server.server_close)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.shutdown)
        origin, token = url.split("/#")
        for source, secret, status in [(origin, "", 403), ("https://example.org", token, 403),
                                       (origin, token, 200)]:
            conn = HTTPConnection(*server.server_address, timeout=3)
            self.addCleanup(conn.close)
            conn.request("POST", "/snapshot", "{}", {"Origin": source, "Authorization": "Bearer "+secret})
            response = conn.getresponse()
            self.assertEqual(response.status, status)
            self.assertNotIn(token, response.read().decode())

    def uncertain(self):
        self.claim()
        self.client.cancel.side_effect = TimeoutError
        with self.assertRaises(TimeoutError):
            act(self.root, "alice", self.stop, self.client)
        self.client.cancel.reset_mock()
        case, = snapshot(self.root, "alice")["cases"]
        act(self.root, "alice", dict(self.stop, action="claim", revision=case["revision"]))
        return dict(action="check", review=self.review, revision=case["revision"]+1)

    def test_verified_observation_does_not_retry_or_close(self):
        req = self.uncertain()
        self.client.get_session.return_value["status"] = self.report["status"] = "cancelled"
        self.assertFalse(snapshot(self.root, "alice")["cases"][0]["can_check"])
        result = act(self.root, "alice", req, verifier=self.client)
        case, = snapshot(self.root, "alice", checks=True)["cases"]
        self.assertEqual(case["observation"], result)
        self.assertEqual((case["state"], case["status"]), ("unconfirmed", "claimed"))
        self.assertTrue(case["can_check"])
        self.assertFalse(case["can_stop"])
        self.assertEqual(details(self.root, self.review)["audit"][-1]["action"], "observed cancelled")
        with self.assertRaises(ValueError):
            act(self.root, "alice", dict(req, action="resolve"))
        with _journal(self.root) as db:
            self.assertEqual(db.execute("SELECT session FROM stops").fetchall(), [(SID,)])
        self.client.cancel.assert_not_called()

    def test_check_permissions(self):
        self.claim()
        req = dict(self.stop, action="check")
        with self.assertRaises(ValueError):
            act(self.root, "alice", req, verifier=self.client)
        self.verify.assert_not_called()
        with self.assertRaises(ValueError):
            act(self.root, "alice", self.stop, verifier=self.client)
        self.client.cancel.assert_not_called()

    def test_verification_failures_preserve_case(self):
        req = self.uncertain()
        before = snapshot(self.root, "alice")
        for change in (dict(status="completed"), dict(id=uid(7)), dict(agent_version="changed"),
                       dict(sandbox_id=uid(777))):
            self.client.get_session.return_value = dict(session(1), **change)
            with self.assertRaises(ValueError):
                act(self.root, "alice", req, verifier=self.client)
        with self.assertRaises(ValueError):
            act(self.root, "bob", req, verifier=self.client)
        with self.assertRaises(ValueError):
            act(self.root, "alice", req)
        self.assertEqual(snapshot(self.root, "alice"), before)
        self.client.cancel.assert_not_called()

    def test_check_race(self):
        req = self.uncertain()

        def race(*args):
            act(self.root, "alice", dict(req, action="release"))
            return self.report

        self.verify.side_effect = race
        with self.assertRaises(ValueError):
            act(self.root, "alice", req, verifier=self.client)
        self.assertIsNone(snapshot(self.root, "alice")["cases"][0]["observation"])
        self.client.cancel.assert_not_called()

    def test_batch_cursor_and_redaction(self):
        from sentra_security import check_pending
        self.uncertain()
        with _journal(self.root) as db:
            event = json.loads(db.execute("SELECT event FROM cases").fetchone()[0])
            event.update(review=KEY, state="reserved")
            db.execute("INSERT INTO incidents(session,body) VALUES (?,?)", (SID, json.dumps(event)))
        act(self.root, "alice", dict(review=KEY, revision=1, action="claim"))
        self.verify.side_effect = [ValueError("private details"), self.report]
        self.assertEqual(check_pending(self.root, "bob", self.client)["results"], [])
        page = check_pending(self.root, "alice", self.client, limit=1)
        self.assertIn("error", page["results"][0])
        self.assertNotIn("private details", json.dumps(page))
        self.assertIsNotNone(page["next_after"])
        page = check_pending(self.root, "alice", self.client, after=page["next_after"])
        self.assertEqual(page["results"][0]["observation"]["status"], "running")
        self.assertIsNone(page["next_after"])
        self.client.cancel.assert_not_called()

    def test_offer_expiration_and_withdrawal(self):
        self.claim()
        offer = dict(self.stop, action="offer", recipient="bob")
        with patch("sentra_desk.time.time", return_value=100):
            act(self.root, "alice", offer)
            case, = snapshot(self.root, "bob", True)["cases"]
            self.assertEqual(case["handoff"], dict(recipient="bob", expires=1000))
            self.assertFalse(case["can_stop"])
        with patch("sentra_desk.time.time", return_value=1000):
            with self.assertRaises(ValueError):
                act(self.root, "bob", dict(offer, action="accept", revision=3))
            self.assertIsNone(snapshot(self.root, "bob")["cases"][0]["handoff"])
            act(self.root, "alice", dict(offer, revision=3))
            act(self.root, "alice", dict(offer, action="withdraw", revision=4))
            with self.assertRaises(ValueError):
                act(self.root, "bob", dict(offer, action="accept", revision=4))
            self.assertTrue(snapshot(self.root, "alice", True)["cases"][0]["can_stop"])

    def test_decline_keeps_owner(self):
        self.claim()
        offer = dict(self.stop, action="offer")
        for name in ("alice", "", "bad name"):
            with self.assertRaises(ValueError):
                act(self.root, "alice", dict(offer, recipient=name))
        act(self.root, "alice", dict(offer, recipient="bob"))
        with self.assertRaises(ValueError):
            act(self.root, "mallory", dict(offer, action="accept", revision=3))
        self.assertEqual(act(self.root, "bob", dict(offer, action="decline", revision=3))["owner"], "alice")
        self.client.cancel.assert_not_called()
