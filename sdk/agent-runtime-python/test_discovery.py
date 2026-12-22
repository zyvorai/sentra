# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import Mock, patch

from sentra_discovery import discover, main, trial
from test_experiments import session, uid
from test_timeline import KEY, fixture


def recording(sid, steps):
    signed = fixture()
    bundle = signed["bundle"]
    bundle["session"].update(id=sid, agent="ops", agent_version="a"*12)
    bundle["steps"] = [dict(n=i, at=bundle["session"]["created_at"], source="journal",
                            action=step, phase="performed", detail={"private": "sensitive"})
                       for i, step in enumerate(steps)]
    return signed


class Discovery(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.ids = [uid(i) for i in range(2, 6)]
        self.sessions = {uid(1): session(1)}
        self.reports, self.records = {}, {}
        self.pattern = ["changeset.snapshot", "changeset.apply", "changeset.verify"]
        for i, sid in enumerate(self.ids, 2):
            self.sessions[sid] = dict(session(i), status="completed")
            self.records[sid] = recording(sid, self.pattern if i < 4 else self.pattern[1:])
            check = dict(source="journal changeset.verify", check="private URL",
                         result="passed" if i < 4 else "failed")
            self.reports[sid] = dict(agent="ops", session_id=sid, status="completed", checked=[check])
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.client.report.side_effect = self.reports.__getitem__
        self.client.recording.side_effect = self.records.__getitem__
        self.client.verify_recording.return_value = dict(valid=True, signer=KEY)
        self.args = self.client, uid(1), self.ids, "private task"

    def test_contrast_redaction_and_order(self):
        draft = discover(*self.args, signer=KEY)
        self.assertEqual(draft["forks"], 3)
        self.assertEqual(draft["patterns"]["verification"],
                         dict(steps=self.pattern, passing=2, failing=0, gap_points=100))
        self.assertEqual(draft["patterns"]["tool_guidance"]["steps"], self.pattern[:2])
        self.assertEqual(self.client.verify_recording.call_count, 4)
        self.client.fork_session.assert_not_called()
        self.assertEqual(discover(self.client, uid(1), self.ids[::-1], "private task", signer=KEY), draft)
        for value in ("private", "sensitive", uid(1), uid(2)):
            self.assertNotIn(value, str(draft))

    def test_count_once_and_require_comparison(self):
        self.records[uid(2)] = recording(uid(2), self.pattern * 10)
        self.records[uid(3)] = recording(uid(3), self.pattern[1:])
        self.assertEqual(discover(*self.args, signer=KEY)["state"], "abstained")
        self.reports[uid(4)]["checked"][0]["result"] = "passed"
        self.assertEqual(discover(*self.args, signer=KEY)["forks"], 0)

    def test_gap_and_failed_steps(self):
        self.records[uid(4)] = recording(uid(4), self.pattern)
        self.records[uid(4)]["bundle"]["steps"][-1]["phase"] = "failed"
        report = discover(*self.args, signer=KEY, gap=50)
        self.assertEqual(report["patterns"]["verification"]["failing"], 1)
        self.assertEqual(discover(*self.args, signer=KEY, gap=51)["edits"], {})

    def test_reject_mismatches(self):
        with self.assertRaises(ValueError):
            discover(*self.args, signer="c"*64)
        self.client.verify_recording.return_value["valid"] = False
        with self.assertRaises(ValueError):
            discover(*self.args, signer=KEY)
        self.client.verify_recording.return_value["valid"] = True
        for changes in [dict(user_id="other"), dict(shadow=True), dict(status="running")]:
            with patch.dict(self.sessions[uid(2)], changes), self.assertRaises(ValueError):
                discover(*self.args, signer=KEY)
        with patch.dict(self.records[uid(2)]["bundle"]["session"], agent="other"), self.assertRaises(ValueError):
            discover(*self.args, signer=KEY)
        self.reports[uid(5)]["checked"][0]["source"] = "other"
        with self.assertRaises(ValueError):
            discover(*self.args, signer=KEY)

    def test_changed_evidence_blocks_launch(self):
        pin = discover(*self.args, signer=KEY)["review"]
        self.reports[uid(3)]["checked"][0]["check"] = "another check"
        with self.assertRaises(ValueError):
            trial(*self.args, signer=KEY, expect=pin)
        self.client.fork_session.assert_not_called()

    def test_reexport_noise_and_submission(self):
        draft = discover(*self.args, signer=KEY)
        self.records[uid(2)] = recording(uid(2), self.pattern + ["merion.recording.export"])
        self.records[uid(2)]["digest"] = "f"*64
        self.client.fork_session.side_effect = [session(i) for i in (6, 7, 8)]
        receipt = trial(*self.args, signer=KEY, expect=draft["review"])
        self.assertEqual([row["state"] for row in receipt["trials"]], ["submitted"]*3)
        self.client.steer.assert_any_call(uid(7), {"instruction": "private task\n\n" + draft["edits"]["tool_guidance"]})

    def test_cli_and_input_limits(self):
        for opts in (dict(gap=0), dict(gap=True), dict(minimum=3)):
            with self.assertRaises(ValueError):
                discover(*self.args, signer=KEY, **opts)
        self.client.get_session.assert_not_called()
        with patch("sentra_agent.Client", return_value=self.client), \
                patch("sys.stdin", io.TextIOWrapper(io.BytesIO(b"private task"))), \
                redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main([uid(1), *self.ids, "--signer", KEY]), 0)
            self.assertEqual(json.loads(out.getvalue())["state"], "proposed")
