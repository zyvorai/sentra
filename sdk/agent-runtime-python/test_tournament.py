# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import uuid4

from sentra_tournament import compare, compete, plan

LIVE, A, B = (c * 12 for c in "abc")


def replay(version, sources, cost):
    return dict(id=str(uuid4()), agent="reader", candidate_version=version, total=len(sources),
                status="done", items=[
                    dict(baseline_session=sid, baseline_status="completed", baseline_version=LIVE,
                         baseline_cost=1, candidate_session=str(uuid4()), candidate_status="completed",
                         candidate_cost=cost, verdict="same") for sid in sources])


class Tournament(unittest.TestCase):
    def setUp(self):
        self.policy = plan("reader", LIVE, [A, B], sample=2, budget=10)
        sources = [str(uuid4()), str(uuid4())]
        self.a = replay(A, sources, 0.75)
        self.b = replay(B, sources[::-1], 0.5)
        self.runs = [self.a, self.b]
        self.starts = []
        self.live = LIVE
        self.waiting = False
        self.lost = False
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "job"

    def _request(self, method, path, payload=None):
        if method == "POST":
            self.assertEqual(path, "agents/reader/shadow")
            self.assertEqual(payload["limit"], 2)
            self.starts.append(payload["version"])
            if self.lost:
                raise TimeoutError()
            return next(r for r in self.runs if r["candidate_version"] == payload["version"])
        if path == "agents/reader/versions":
            return dict(live=self.live, items=[dict(version=v) for v in [A, B]])
        row = next(r for r in self.runs if path == "shadow-runs/" + r["id"])
        return dict(row, status="running", items=[]) if self.waiting else row

    def execute(self):
        return compete(self, self.policy, self.root, confirm=True, polls=1)

    def test_preview_is_local(self):
        self.assertEqual(compete(None, self.policy, self.root)["max_sessions"], 4)
        self.assertFalse(self.root.exists())

    def test_policy(self):
        for patch in (dict(budget=True), dict(sample=21), dict(cost_factor=float("nan")),
                      dict(candidates=[A,A]), dict(candidates=[LIVE,A]), dict(agent="../bad")):
            with self.assertRaises(ValueError):
                plan(**{**self.policy, **patch})

    def test_best_cost_with_reordered_sources(self):
        result = self.execute()
        self.assertEqual(result["winner"], B)
        self.assertEqual(result["spent"], 2.5)
        self.assertEqual(result, self.execute())
        self.assertEqual(self.starts, [A,B])

    def test_improved_completion(self):
        self.a["items"][0].update(baseline_status="failed", verdict="improved")
        self.b["items"][1].update(baseline_status="failed", verdict="unchanged", candidate_status="failed")
        self.assertEqual(self.execute()["winner"], A)

    def test_no_advantage_or_regression(self):
        self.a["items"][0].update(candidate_cost=1.25)
        self.b["items"][0].update(verdict="changed")
        self.assertEqual(self.execute()["status"], "retain_live")

    def test_missing_candidate(self):
        self.b["items"][0].update(candidate_session=None, verdict="error")
        self.assertEqual(self.execute()["winner"], A)

    def test_cost_factor(self):
        self.policy["cost_factor"] = 0.4
        self.assertIsNone(self.execute()["winner"])

    def test_budget_stops_next_admission(self):
        self.policy["budget"] = 1.5
        self.assertEqual(self.execute()["status"], "budget_exhausted")
        self.assertEqual(self.starts, [A])

    def test_overrun_blocks_review(self):
        self.policy["budget"] = 2
        self.assertIsNone(self.execute()["winner"])

    def test_stop_on_live_change(self):
        self.live = B
        with self.assertRaisesRegex(ValueError, "live version"):
            self.execute()
        self.assertFalse(self.starts)

    def test_resume_polling(self):
        self.waiting = True
        self.assertEqual(self.execute()["waiting_for"], self.a["id"])
        self.waiting = False
        self.assertEqual(self.execute()["winner"], B)
        self.assertEqual(self.starts, [A,B])

    def test_lost_ack_needs_reconciliation(self):
        self.lost = True
        with self.assertRaises(TimeoutError):
            self.execute()
        self.lost = False
        with self.assertRaisesRegex(ValueError, "uncertain"):
            self.execute()
        self.assertEqual(self.starts, [A])
        (self.root / (A + ".json")).write_text(json.dumps(self.a["id"]))
        self.assertEqual(self.execute()["winner"], B)
        self.assertEqual(self.starts, [A,B])

    def test_policy_locked(self):
        self.execute()
        self.policy["sample"] = 1
        with self.assertRaisesRegex(ValueError, "identical policy"):
            self.execute()

    def test_drift_and_invalid_evidence(self):
        for patch in (dict(baseline_session=str(uuid4())), dict(baseline_cost=2),
                      dict(candidate_cost=float("nan")), dict(baseline_version=A),
                      dict(candidate_session=self.a["items"][0]["candidate_session"])):
            changed = dict(self.b, items=[dict(self.b["items"][0], **patch), self.b["items"][1]])
            with self.assertRaises(ValueError):
                compare(self.policy, [self.a, changed])

    def test_duplicate_runs(self):
        self.b["id"] = self.a["id"]
        with self.assertRaisesRegex(ValueError, "duplicate replay"):
            compare(self.policy, self.runs)

    def test_command_over_http(self):
        import os
        import subprocess
        import sys
        import threading
        from http.server import BaseHTTPRequestHandler, HTTPServer

        fixture = self

        class Runtime(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                if self.headers.get("Authorization") != "Bearer test" or not self.path.startswith("/v1/"):
                    self.send_error(403)
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length)) if length else None
                reply = fixture._request(self.command, self.path[4:], body)
                self.send_response(202 if body else 200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps(reply).encode())

            do_POST = do_GET

        with HTTPServer(("127.0.0.1", 0), Runtime) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                env = dict(os.environ, SENTRA_URL="http://127.0.0.1:%d" % server.server_port,
                           SENTRA_TOKEN="test")
                config = self.root.parent / "plan.json"
                config.write_text(json.dumps(self.policy))
                cmd = [sys.executable, "-m", "sentra_tournament", str(config), str(self.root)]
                for args in ([], ["--execute"], ["--execute"]):
                    data = subprocess.check_output(cmd + args, env=env, cwd=Path(__file__).parent)
                    self.assertEqual(json.loads(data)["status"], "review" if args else "preview")
                self.assertEqual(self.starts, [A,B])
            finally:
                server.shutdown()
                thread.join()
