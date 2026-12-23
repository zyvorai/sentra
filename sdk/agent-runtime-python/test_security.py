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

    def test_deadline_boundaries(self):
        from sentra_security import Deadlines
        policy = Deadlines(2, 10, 1)
        for elapsed, expected in [(59999, "on-track"), (60000, "due-soon"),
                                  (119999, "due-soon"), (120000, "overdue")]:
            self.assertEqual(policy.evaluate("open", 0, elapsed)["phase"], expected)
        self.assertEqual(policy.evaluate("claimed", 0, 600000)["phase"], "overdue")
        self.assertIsNone(policy.evaluate("resolved", 0, 900000))
        for args in [(0, 1, 0), (1, 2, 3), (2, 1, 0), (1, 43201, 0), (True, 2, 0)]:
            with self.assertRaises(ValueError):
                Deadlines(*args)

    def test_transfer_does_not_extend_deadline(self):
        first, = snapshot(self.root, "alice")["cases"]
        self.claim()
        claimed, = snapshot(self.root, "alice")["cases"]
        act(self.root, "alice", dict(self.stop, action="offer", recipient="bob"))
        act(self.root, "bob", dict(self.stop, action="accept", revision=3))
        transferred, = snapshot(self.root, "bob")["cases"]
        self.assertEqual(transferred["deadline"], claimed["deadline"])
        self.assertEqual(transferred["deadline"]["due_ms"], first["at"]+3600000)
        act(self.root, "bob", dict(self.stop, action="release", revision=4))
        self.assertEqual(snapshot(self.root, "bob")["cases"][0]["deadline"], first["deadline"])

    def test_resolution_and_reopening(self):
        from sentra_security import deadline_report
        self.claim()
        act(self.root, "alice", dict(self.stop, action="resolve"))
        self.assertEqual(sum(sum(p.values()) for p in deadline_report(self.root)["counts"].values()), 0)
        with _journal(self.root) as db:
            event = dict(review=self.review, state="unconfirmed", at_ns=1000000000)
            db.execute("INSERT INTO incidents(session,body) VALUES (?,?)", (SID, json.dumps(event)))
        row, = deadline_report(self.root)["attention"]
        self.assertEqual((row["stage"], row["due_ms"], row["owner"]), ("claim", 901000, None))

    def test_metrics_are_aggregate(self):
        from sentra_security import deadline_report, deadline_metrics
        self.claim()
        self.trigger(10)
        with patch("sentra_security.time.time_ns", return_value=10**20):
            report = deadline_report(self.root)
        self.assertEqual(report["counts"]["claim"]["overdue"], 1)
        self.assertEqual(report["counts"]["resolve"]["overdue"], 1)
        self.assertEqual([r["stage"] for r in report["attention"]], ["claim", "resolve"])
        metrics = deadline_metrics(report)
        self.assertEqual(len(metrics.splitlines()), 8)
        for value in (SID, "alice", self.review, "ops"):
            self.assertNotIn(value, metrics)
        self.assertIn('stage="resolve",phase="overdue"} 1', metrics)

    def test_deadline_command(self):
        import io
        from sentra_security import main
        for fmt, code in [("json", 1), ("prometheus", 0)]:
            with patch("sys.argv", ["sentra-security", self.root, "--report", fmt]), \
                    patch("sentra_security.connect") as connect, patch("sys.stdout", new=io.StringIO()) as out, \
                    patch("sentra_security.time.time_ns", return_value=10**20):
                self.assertEqual(main(), code)
                self.assertIn("overdue", out.getvalue())
                connect.assert_not_called()

    def test_missing_report_journal_fails(self):
        from sentra_security import deadline_report
        with tempfile.TemporaryDirectory() as empty:
            with self.assertRaisesRegex(ValueError, "missing behavior journal"):
                deadline_report(empty)

    def feed(self, minutes, **kwargs):
        from sentra_security import deadline_events
        at = snapshot(self.root, "alice")["cases"][0]["at"] + minutes * 60000
        with patch("sentra_security.time.time_ns", return_value=at*1000000):
            return deadline_events(self.root, **kwargs)

    def test_feed_replay_and_recovery(self):
        self.assertEqual(self.feed(9)["events"], [])
        warning = self.feed(10)
        self.assertEqual(warning["events"][0]["kind"], "due-soon")
        self.assertEqual(self.feed(11), warning)
        breach = self.feed(15, after=warning["next_after"])
        self.assertEqual([e["kind"] for e in breach["events"]], ["overdue"])
        self.claim()
        clear = self.feed(16, after=breach["next_after"])
        self.assertEqual(clear["events"][0]["reason"], "claimed")
        self.assertEqual(self.feed(17, after=clear["next_after"])["events"], [])
        with self.assertRaisesRegex(ValueError, "clock"):
            self.feed(14)
        self.client.cancel.assert_not_called()

    def test_feed_transfer_and_resolution(self):
        self.claim()
        self.feed(55)
        act(self.root, "alice", dict(self.stop, action="offer", recipient="bob"))
        self.assertEqual(self.feed(56, after=1)["events"], [])
        act(self.root, "bob", dict(self.stop, action="accept", revision=3))
        page = self.feed(61, after=1, limit=1)
        event, = page["events"]
        self.assertEqual((event["kind"], event["previous_owner"], event["owner"]),
                         ("reassigned", "alice", "bob"))
        self.assertTrue(page["has_more"])
        act(self.root, "bob", dict(self.stop, action="resolve", revision=4))
        tail = self.feed(62, after=page["next_after"])
        self.assertEqual([e["kind"] for e in tail["events"]], ["overdue", "cleared"])
        self.assertEqual(tail["events"][-1]["reason"], "resolved")
        self.assertFalse(tail["has_more"])

    def test_feed_superseded_evidence(self):
        old = self.feed(20)["events"][0]
        with _journal(self.root) as db:
            event = dict(review=self.review, state="unconfirmed", at_ns=old["observed_ms"]*1000000)
            db.execute("INSERT INTO incidents(session,body) VALUES (?,?)", (SID, json.dumps(event)))
        page = self.feed(20, after=1)
        cleared, warning, new = page["events"]
        self.assertEqual((warning["kind"], new["kind"]), ("due-soon", "overdue"))
        self.assertEqual(cleared["reason"], "new-evidence")
        self.assertGreater(new["sequence"], old["sequence"])
        for value in (SID, KEY, "connect"):
            self.assertNotIn(value, json.dumps(page))

    def test_feed_policy_isolation(self):
        from sentra_security import Deadlines
        self.feed(11)
        self.assertEqual(self.feed(11, deadlines=Deadlines(20, 60, 5))["events"], [])
        for kw in (dict(limit=0), dict(limit=501), dict(after=-1), dict(after=2)):
            with self.assertRaises(ValueError):
                self.feed(12, **kw)
        self.assertEqual(self.feed(13, after=1)["events"], [])

    def test_feed_concurrent_pollers(self):
        from concurrent.futures import ThreadPoolExecutor
        from sentra_security import deadline_events
        with patch("sentra_security.time.time_ns", return_value=10**20), ThreadPoolExecutor(4) as pool:
            pages = list(pool.map(deadline_events, [self.root]*4))
        self.assertTrue(all(page == pages[0] for page in pages))
        self.assertEqual(len(pages[0]["events"]), 1)

    def at_minute(self, minute):
        opened = snapshot(self.root, "alice")["cases"][0]["at"]
        return patch("sentra_desk.time.time_ns", return_value=(opened+minute*60000)*1000000)

    def test_replay_complete_case_between_polls(self):
        self.feed(1)
        with self.at_minute(21):
            self.claim()
        with self.at_minute(70):
            act(self.root, "alice", dict(self.stop, action="resolve"))
        page = self.feed(80)
        events = page["events"]
        self.assertEqual([e["kind"] for e in events], ["due-soon", "overdue", "cleared"]*2)
        self.assertEqual([e["reason"] for e in events if e["kind"] == "cleared"], ["claimed", "resolved"])
        self.assertEqual([e["stage"] for e in events], ["claim"]*3 + ["resolve"]*3)
        self.assertEqual(self.feed(81), page)
        self.assertEqual(self.feed(82, after=6)["events"], [])

    def test_replay_before_deadline_and_release(self):
        self.feed(0)
        with self.at_minute(4):
            self.claim()
        with self.at_minute(22):
            act(self.root, "alice", dict(self.stop, action="release"))
        with self.at_minute(23):
            act(self.root, "alice", dict(self.stop, action="claim", revision=3))
        events = self.feed(25)["events"]
        self.assertEqual([e["kind"] for e in events], ["overdue", "cleared"])
        self.assertEqual(events[0]["stage"], "claim")

    def test_replay_transfers_without_duplicate_breaches(self):
        self.claim()
        self.feed(50)
        for minute, sender, target, rev in [(62, "alice", "bob", 2), (63, "bob", "alice", 4)]:
            with self.at_minute(minute):
                act(self.root, sender, dict(self.stop, action="offer", recipient=target, revision=rev))
                act(self.root, target, dict(self.stop, action="accept", revision=rev+1))
        events = self.feed(70)["events"]
        self.assertEqual([e["kind"] for e in events], ["due-soon", "overdue", "reassigned", "reassigned"])
        self.assertEqual([e["owner"] for e in events], ["alice", "alice", "bob", "alice"])

    def test_replay_independent_clocks(self):
        from sentra_security import Deadlines
        slower = Deadlines(30, 60, 0)
        self.feed(1)
        self.feed(1, deadlines=slower)
        with self.at_minute(20):
            self.claim()
        self.assertEqual(len(self.feed(21)["events"]), 3)
        self.assertEqual(self.feed(21, deadlines=slower)["events"], [])
        with self.assertRaisesRegex(ValueError, "clock"):
            self.feed(19, deadlines=slower)

    def test_first_poll_skips_preexisting_history(self):
        self.claim()
        with self.at_minute(75):
            act(self.root, "alice", dict(self.stop, action="resolve"))
        self.assertEqual(self.feed(80)["events"], [])

    def test_replay_retention_waits_for_slowest_policy(self):
        from sentra_security import Deadlines
        slower = Deadlines(20, 60, 0)
        self.feed(0)
        self.feed(0, deadlines=slower)
        with self.at_minute(25):
            self.claim()
        with self.at_minute(30):
            act(self.root, "alice", dict(self.stop, action="resolve"))
        self.feed(31)
        with _journal(self.root) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM case_intervals").fetchone()[0], 2)
        self.assertEqual([e["kind"] for e in self.feed(32, deadlines=slower)["events"]], ["overdue", "cleared"])
        with _journal(self.root) as db:
            self.assertEqual(db.execute("SELECT count(*) FROM case_intervals").fetchone()[0], 1)
