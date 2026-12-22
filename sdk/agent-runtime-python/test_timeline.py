# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import tempfile
import threading
import unittest
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import UUID

from sentra_agent import Client
from sentra_timeline import compare, html, main, _union

SID = str(UUID(int=1))
KEY = "a"*64
VALID = dict(valid=True, signer=KEY)


def at(n):
    return f"2026-01-02T00:00:{n:02}.000Z"


def fixture():
    steps = [
        dict(source="event", at=at(0), kind="session.running", seq=1),
        dict(source="approval", at=at(1), id=str(UUID(int=2)), kind="changeset",
             status="approved", decided_at=at(7)),
        dict(source="event", at=at(2), kind="session.waiting", seq=2),
        dict(source="approval", at=at(3), id=str(UUID(int=3)), kind="egress",
             status="denied", decided_at=at(5)),
        dict(source="event", at=at(4), kind="session.checkpoint", seq=3),
        dict(source="event", at=at(4), kind="session.hibernated", seq=4),
        dict(source="event", at=at(6), kind="session.resumed", seq=5),
        dict(source="journal", at=at(7), action="changeset.apply", phase="performed",
             detail={"private": "sensitive"}),
        dict(source="event", at=at(8), kind="session.running", seq=6),
        dict(source="event", at=at(9), kind="<script>sensitive</script>", seq=7),
        dict(source="event", at=at(10), kind="session.result", seq=8)]
    session = dict(id=SID, agent="sensitive", status="completed", created_at=at(0), updated_at=at(11))
    return dict(bundle=dict(format="merion-recording/1", session=session,
                            steps=[dict(item, n=i) for i, item in enumerate(steps)]),
                signature="sensitive", signer=KEY, digest="b"*64)


def client_for(record):
    client = Client()
    client.recording = Mock(return_value=record)
    client.verify_recording = Mock(return_value=VALID)
    return client


class Timelines(unittest.TestCase):
    def setUp(self):
        self.record = fixture()
        self.steps = self.record["bundle"]["steps"]
        self.client = client_for(self.record)

    def read(self):
        return self.client.timeline(SID, signer=KEY)

    def test_merged_holds_and_order(self):
        report = self.read()
        self.assertEqual(report["totals"], dict(observed_ms=11000, approval_ms=6000, waiting_ms=6000,
                                                hibernated_ms=2000, any_hold_ms=7000))
        self.assertEqual(report["counts"]["checkpoints"], 1)
        self.assertEqual([r["duration_ms"] for r in report["rows"] if r["source"] == "decision"],
                         [2000, 6000])
        self.assertEqual([r["source"] for r in report["rows"] if r["offset_ms"] == 7000],
                         ["journal", "decision"])
        self.assertNotIn("sensitive", json.dumps(report))
        self.assertNotIn("sensitive", html(report))
        self.assertNotIn("<script>", html(report))

    def test_union_against_discrete_clock(self):
        intervals = [(a, b) for a in range(5) for b in range(a, 5)]
        for x in intervals:
            for y in intervals:
                for z in intervals:
                    expect = len(set(range(*x)) | set(range(*y)) | set(range(*z)))
                    self.assertEqual(_union([x, y, z]), expect)

    def test_open_intervals_and_sequence_warning(self):
        self.steps[1].update(status="pending", decided_at=None)
        self.steps[-1]["seq"] = 12
        data = self.read()
        self.assertEqual(data["totals"]["approval_ms"], 10000)
        self.assertEqual(data["counts"]["pending"], 1)
        self.assertEqual(data["warnings"]["event_discontinuity"], 1)

    def test_reject_malformed_order_and_time(self):
        for index, fields in [(1, dict(decided_at=at(0))), (5, dict(n=12)),
                              (3, dict(at=at(0))), (3, dict(id=str(UUID(int=2))))]:
            record = fixture()
            record["bundle"]["steps"][index].update(fields)
            with self.assertRaises(ValueError):
                client_for(record).timeline(SID, signer=KEY)

    def test_pin_and_session_binding(self):
        with self.assertRaises(ValueError):
            self.client.timeline(SID, signer="bad")
        self.client.recording.assert_not_called()
        with self.assertRaises(ValueError):
            self.client.timeline(SID, signer="0"*64)
        self.client.verify_recording.assert_not_called()
        for receipt in [dict(valid=True, signer="1"*64), dict(valid=False), dict(valid=1, signer=KEY)]:
            self.client.verify_recording.return_value = receipt
            with self.assertRaises(ValueError):
                self.read()
        self.client.verify_recording.return_value = VALID
        self.record["bundle"]["session"]["id"] = str(UUID(int=20))
        with self.assertRaises(ValueError):
            self.read()

    def test_comparison(self):
        baseline = self.read()
        self.record["bundle"]["session"]["updated_at"] = at(15)
        result = compare(self.read(), baseline)
        self.assertEqual(result["delta"]["observed_ms"], 4000)
        self.assertIsNone(result["first_change"])
        self.steps[0]["kind"] = "session.created"
        self.assertEqual(compare(self.read(), baseline)["first_change"]["index"], 0)
        self.steps[0]["kind"] = "session.running"
        self.steps.pop()
        self.assertIsNone(compare(self.read(), baseline)["first_change"]["current"])

    def test_cli_gates_and_exclusive_output(self):
        with patch("sentra_agent.Client", return_value=self.client), tempfile.TemporaryDirectory() as tmp:
            args = [SID, "--signer", KEY]
            with redirect_stdout(io.StringIO()):
                self.assertEqual(main(args + ["--require-clean"]), 1)
                self.assertEqual(main(args + ["--max-approval-ms", "6000"]), 0)
                self.assertEqual(main(args + ["--max-approval-ms", "5999"]), 1)
            path = Path(tmp) / "timeline.html"
            self.assertEqual(main(args + ["--html", str(path)]), 0)
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with redirect_stderr(io.StringIO()):
                self.assertEqual(main(args + ["--html", str(path)]), 2)

    def test_runtime_contract(self):
        requests = []

        class Runtime(BaseHTTPRequestHandler):
            def reply(self, value):
                requests.append((self.command, self.path))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(value).encode())

            def do_GET(self):
                self.reply(fixture())

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                self.reply(VALID if body == fixture() else {"valid": False})

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Runtime) as runtime:
            threading.Thread(target=runtime.serve_forever, daemon=True).start()
            try:
                client = Client(f"http://127.0.0.1:{runtime.server_port}")
                self.assertEqual(client.timeline(SID, signer=KEY)["session_id"], SID)
                self.assertEqual(requests, [("GET", f"/v1/sessions/{SID}/recording"),
                                            ("POST", "/v1/recordings/verify")])
            finally:
                runtime.shutdown()
