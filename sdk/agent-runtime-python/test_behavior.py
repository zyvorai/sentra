# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import unittest
from unittest.mock import Mock, patch

from sentra_behavior import capture, assess
from test_timeline import SID, KEY


class Behavior(unittest.TestCase):
    @patch("sentra_behavior.subprocess.run")
    def test_probe(self, run):
        run.return_value = Mock(stdout="@open: 4\n@connect: 2\n@exec: 1\n", stderr="")
        self.assertEqual(capture(SID, 17)["counts"]["connect"], 1)
        self.assertIn("cgroup == 17", run.call_args.args[0][-1])
        run.return_value.stdout = "@open: 2"
        with self.assertRaises(ValueError):
            capture(SID, 17)

    @patch("sentra_behavior.timeline")
    def test_review(self, timeline):
        timeline.return_value = dict(recording_digest="a"*64, status="running", counts=dict(failed_actions=1))
        client = Mock()
        client.get_session.return_value = dict(id=SID, status="running")
        client.cancel.return_value = dict(id=SID, status="cancelled")
        sample = dict(session_id=SID, seconds=5, cgroup_id=12, counts=dict(open=1, connect=1, exec=0))
        policy = dict(seconds=5, cgroup_id=12, limits=dict(open=4, connect=0, exec=0))
        args = client, SID, KEY, sample, policy
        plan = assess(*args)
        self.assertEqual(plan["violations"], ["connect"])
        sample["counts"]["connect"] = 2
        with self.assertRaises(ValueError):
            assess(*args, expect_stop=plan["review"])
        client.cancel.assert_not_called()
        assess(*args, expect_stop=assess(*args)["review"])
        client.cancel.assert_called_once_with(SID)


class Watch(unittest.TestCase):
    def setUp(self):
        import tempfile
        from test_experiments import session, uid
        from sentra_behavior import watch, history
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.client = Mock()
        self.client.get_session.return_value = session(1)
        self.client.cancel.return_value = dict(id=SID, status="cancelled")
        self.policy = dict(seconds=2, cgroup_id=7, limits=dict(open=2, connect=0, exec=1))
        self.options = dict(run_id=uid(8), consecutive=2, windows=4)
        self.run_watch = lambda **kw: watch(self.client, SID, KEY, self.policy, temp.name,
                                           **{**self.options, **kw})
        self.history = lambda: history(temp.name, SID)
        sensor = patch("sentra_behavior.capture")
        self.capture = sensor.start()
        self.addCleanup(sensor.stop)
        recording = patch("sentra_behavior.timeline")
        self.report = recording.start()
        self.addCleanup(recording.stop)
        self.report.return_value = dict(recording_digest="b"*64, status="running",
                                        counts=dict(failed_actions=0))

    def sample(self, net=1, files=0):
        return dict(session_id=SID, seconds=2, cgroup_id=7, counts=dict(open=files, connect=net, exec=0))

    def start(self, **kw):
        return self.run_watch(expect=self.run_watch(**kw)["review"], **kw)

    def test_alert_resets_by_counter(self):
        self.capture.side_effect = [self.sample(), self.sample(0, 5), self.sample(), self.sample()]
        result = self.start()
        self.assertEqual((result["state"], result["window"], result["counters"]), ("alert", 4, ["connect"]))
        self.client.cancel.assert_not_called()
        self.assertEqual(len(self.history()), 6)

    def test_no_trigger(self):
        self.capture.return_value = self.sample(0, 2)
        self.assertEqual(self.start(action="cancel")["state"], "finished")
        self.client.cancel.assert_not_called()

    def test_cancel_once(self):
        from test_experiments import uid
        self.capture.return_value = self.sample()
        self.assertEqual(self.start(action="cancel")["state"], "cancelled")
        self.assertEqual(self.history()[-2]["state"], "reserved")
        with self.assertRaisesRegex(ValueError, "already started"):
            self.start(action="cancel")
        self.assertEqual(self.start(action="cancel", run_id=uid(9))["state"], "already-reserved")
        self.client.cancel.assert_called_once_with(SID)

    def test_timeout(self):
        self.capture.return_value = self.sample()
        self.client.cancel.side_effect = TimeoutError("private detail")
        with self.assertRaises(TimeoutError):
            self.start(action="cancel")
        self.assertEqual(self.history()[-1]["state"], "unconfirmed")
        self.assertNotIn("private", str(self.history()))

    def test_scope_change(self):
        from test_experiments import uid
        def moved(*args):
            self.client.get_session.return_value["sandbox_id"] = uid(99)
            return self.sample()
        self.capture.side_effect = moved
        with self.assertRaises(ValueError):
            self.start(action="cancel")
        self.client.cancel.assert_not_called()
        self.assertEqual(self.history()[-1]["state"], "interrupted")

    def test_review_and_interruption(self):
        import threading
        preview = self.run_watch()
        self.capture.assert_not_called()
        with self.assertRaisesRegex(ValueError, "changed"):
            self.run_watch(action="cancel", expect=preview["review"])
        stop = threading.Event()
        stop.set()
        self.assertEqual(self.start(action="cancel", stop=stop)["state"], "stopped")
        self.capture.assert_not_called()

    def test_recording_failure(self):
        self.capture.return_value = self.sample()
        self.report.side_effect = ValueError("invalid signature")
        with self.assertRaisesRegex(ValueError, "signature"):
            self.start(action="cancel")
        self.client.cancel.assert_not_called()

    def test_baseline(self):
        from sentra_behavior import baseline
        rows = [self.sample(n) for n in range(10)]
        self.assertEqual(baseline(rows)["limits"]["connect"], 17)
        rows[0]["seconds"] = 3
        with self.assertRaises(ValueError):
            baseline(rows)
