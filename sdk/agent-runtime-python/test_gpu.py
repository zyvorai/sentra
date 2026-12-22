# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import Mock, patch
from uuid import UUID

from sentra_agent import Client, RuntimeAPIError
from sentra_gpu import _exclusive

BUSY = "no GPU is free for this agent: 2 GPU(s) requested"


def job(n, name="large", user="alice"):
    return dict(agent=name, input={"task": "private-data"}, request_id=f"key-{n}",
                ttl_seconds=60, user_id=user, expected_digest_sha256="a"*64)


def record(row, released=False):
    return dict(row, id=str(UUID(int=int(row["request_id"].split("-")[1]))),
                agent_version="a"*12, start_policy="cold-only", start_mode="cold",
                created_at="2026-12-22T02:00:00.123456Z", expires_at="2026-12-22T02:01:00.123456Z",
                sandbox_released=released)


def deployment(name):
    return dict(name=name, version="a"*12, digest_sha256="a"*64,
                manifest=dict(cell_backend="qemu", gpus=2 if name == "large" else 1))


class Admission(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.file = Path(tmp.name) / "state.json"
        self.client = Client(token="test-secret")
        self.client._request = Mock(side_effect=lambda method, path: deployment(path.split("/")[1]))
        self.client.list_sessions = Mock(return_value=[])
        self.client.create_session = Mock(side_effect=lambda **row: record(row))
        sleep = patch("sentra_gpu.time.sleep")
        sleep.start()
        self.addCleanup(sleep.stop)

    def submit(self, rows, **kwargs):
        return self.client.submit_gpu_queue(rows, journal=self.file, confirm=True, **kwargs)

    def test_dry_run_order_and_redaction(self):
        rows = [job(1), job(2), job(3, "small", "bob"), job(4, "small", "carol")]
        result = self.client.submit_gpu_queue(rows, cap=3, journal=self.file)
        self.assertEqual(result["order"], [0, 2, 3, 1])
        self.assertEqual(result["gpus"], [2, 2, 1, 1])
        self.assertFalse(self.file.exists())
        self.client.create_session.assert_not_called()
        self.assertNotIn("alice", str(result))

    def test_preflight_all_before_writing(self):
        for change in [dict(start_policy="prefer-warm"), dict(agent="../bad"),
                       dict(expected_digest_sha256="e"*64), dict(ttl_seconds=0)]:
            with self.assertRaises(ValueError):
                self.submit([job(1), dict(job(2, "small"), **change)], cap=2)
        with self.assertRaises(ValueError):
            self.submit([job(1)], cap=1)
        self.client._request.side_effect = None
        self.client._request.return_value = dict(deployment("large"), manifest=dict(cell_backend="qemu"))
        with self.assertRaises(ValueError):
            self.submit([job(1)], cap=4)
        self.client.create_session.assert_not_called()
        self.assertFalse(self.file.exists())

    def test_busy_backfill_and_resume(self):
        rows = [job(1), job(2), job(3, "small")]
        self.client.create_session.side_effect = [RuntimeAPIError(503, BUSY), record(rows[2])]
        result = self.submit(rows, cap=3)
        self.assertEqual([r["state"] for r in result["jobs"]], ["busy", "queued", "accepted"])
        self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)
        for value in ["test-secret", "private-data", "alice", "key-1"]:
            self.assertNotIn(value, self.file.read_text())
        self.client.list_sessions.side_effect = [[record(rows[2])],
            [record(rows[2]), record(rows[0], released=True)]]
        self.client.create_session.side_effect = [record(rows[0]), record(rows[1])]
        result = self.submit(rows, cap=3, polls=2)
        self.assertEqual(result["state"], "complete")
        self.assertEqual([r["attempts"] for r in result["jobs"]], [2, 1, 1])
        self.assertEqual(result["held"], 3)

    def test_no_replay_for_lost_response(self):
        for error in [RuntimeAPIError(503, "different failure"), TimeoutError(), RuntimeAPIError(502, BUSY)]:
            self.file.unlink(missing_ok=True)
            self.client.create_session.reset_mock()
            self.client.create_session.side_effect = error
            self.client.list_sessions.return_value = []
            for _ in range(2):
                result = self.submit([job(1)], cap=2, polls=3)
                self.assertEqual(result["state"], "uncertain")
            self.client.list_sessions.return_value = [record(job(1))]
            self.assertEqual(self.submit([job(1)], cap=2)["state"], "complete")
            self.assertEqual(self.client.create_session.call_count, 1)

    def test_crash_marker_precedes_launch(self):
        def crash(**kwargs):
            self.assertEqual(json.loads(self.file.read_text())["jobs"][0]["state"], "uncertain")
            raise KeyboardInterrupt
        self.client.create_session.side_effect = crash
        with self.assertRaises(KeyboardInterrupt):
            self.submit([job(1)], cap=2)
        self.assertEqual(self.submit([job(1)], cap=2)["state"], "uncertain")
        self.client.create_session.assert_called_once()

    def test_reject_changed_context_and_missing_history(self):
        self.submit([job(1)], cap=2)
        self.assertEqual(self.submit([job(1)], cap=2)["state"], "history-missing")
        self.client.list_sessions.return_value = [dict(record(job(1)), user_id="different")]
        self.assertEqual(self.submit([job(1)], cap=2)["state"], "conflict")
        with self.assertRaises(ValueError):
            self.submit([job(2)], cap=2)
        with _exclusive(self.file), self.assertRaises(BlockingIOError):
            self.submit([job(1)], cap=2)
        self.client.create_session.assert_called_once()

    def test_occupied_until_release(self):
        old = dict(record(job(1)), status="completed")
        self.client.list_sessions.return_value = [old]
        rows = [job(1), job(2)]
        self.assertEqual(self.submit(rows, cap=2)["state"], "waiting")
        self.client.create_session.assert_not_called()
        old["sandbox_released"] = True
        self.assertEqual(self.submit(rows, cap=2)["state"], "complete")
        self.client.create_session.assert_called_once()

    def test_conflict_and_stop(self):
        self.client.list_sessions.return_value = [record(job(2)), record(job(2))]
        self.assertEqual(self.submit([job(1), job(2)], cap=4)["state"], "conflict")
        stop = threading.Event()
        stop.set()
        self.assertEqual(self.submit([job(1)], cap=2, stop=stop)["state"], "stopped")
        self.client.create_session.assert_not_called()

    def test_verified_admission_over_http(self):
        posts = []

        class Runtime(BaseHTTPRequestHandler):
            def reply(self, status, body):
                self.send_response(status)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def do_GET(self):
                self.reply(200, {"/v1/agents/large": deployment("large"),
                                 "/v1/sessions": {"items": []}}[self.path])

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                posts.append((self.path, body))
                if len(posts) == 1:
                    self.reply(503, {"error": BUSY})
                else:
                    self.reply(201, record(body["request"]))

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Runtime) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            try:
                self.client = Client(f"http://127.0.0.1:{server.server_port}")
                self.assertEqual(self.submit([job(1)], cap=2, polls=2)["state"], "complete")
                self.assertEqual(posts[0], posts[1])
                path, body = posts[0]
                self.assertEqual(path, "/v1/sessions/verified")
                self.assertEqual(body["expected_digest_sha256"], "a"*64)
                self.assertEqual(body["request"]["start_policy"], "cold-only")
            finally:
                server.shutdown()

    def test_plan_matches_admission_across_job_sizes(self):
        from itertools import product
        with patch("sentra_gpu._save"):
            for names in product(["large", "small"], repeat=6):
                rows = [job(i+1, name, "alice" if i % 2 else "bob") for i, name in enumerate(names)]
                for cap in range(2, 7):
                    plan = self.client.submit_gpu_queue(rows, cap=cap)
                    actual = self.submit(rows, cap=cap)
                    accepted = [i for i in plan["order"] if actual["jobs"][i]["state"] == "accepted"]
                    self.assertEqual(accepted, plan["candidates"])
                    self.assertEqual(sum(plan["gpus"][i] for i in accepted), actual["held"])
                    self.assertLessEqual(actual["held"], cap)

    def test_rejection_never_retried(self):
        self.client.create_session.side_effect = RuntimeAPIError(412, "changed deployment")
        for _ in range(2):
            result = self.submit([job(1)], cap=3, polls=3)
            self.assertEqual(result["state"], "rejected")
            self.assertEqual(result["jobs"][0]["http_status"], 412)
        self.client.create_session.assert_called_once()
