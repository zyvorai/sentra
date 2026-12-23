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
