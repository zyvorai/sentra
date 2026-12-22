# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, call, patch

from sentra_agent import Client
from sentra_pool import main

DIGEST = "a" * 64
VERSION = DIGEST[:12]
PATH = "agents/worker/warm-pool"


def pool(ready, desired=4, version=VERSION):
    sandboxes = [dict(agent="worker", agent_version=version, state="ready", sandbox_id=f"private-{i}")
                 for i in range(ready)]
    return dict(agent="worker", agent_version=version, desired=desired, ready=ready,
                claiming=0, reconciling=0, sandboxes=sandboxes)


def task(i, **options):
    return dict(agent="worker", input={"task": "sensitive"}, request_id=f"job-{i}",
                expected_digest_sha256=DIGEST, **options)


def session(i, ms=1, mode="warm", policy="require-warm"):
    return dict(agent="worker", agent_version=VERSION, id=f"id-{i}", input={"task": "sensitive"},
                request_id=f"job-{i}", start_policy=policy, start_mode=mode, startup_ms=ms,
                created_at=f"2026-01-01T12:00:{i:02}Z")


class PoolTests(unittest.TestCase):
    def setUp(self):
        self.client = Client()
        self.http = self.client._request = Mock()
        sleep = patch("sentra_pool.time.sleep")
        sleep.start()
        self.addCleanup(sleep.stop)

    def test_percentiles_and_fallbacks(self):
        rows = [session(i, i) for i in range(20)]
        rows += [session(20, 400, "cold", "prefer-warm"), session(21, 500, "cold", "cold-only"),
                 session(22, None), dict(session(23), forked_from={"session_id": "other"}),
                 dict(session(24), agent_version="b"*12)]
        self.http.side_effect = [pool(2), {"items": rows}, pool(1)]
        data = self.client.pool_report("worker", burst=5, budget_ms=18)
        self.assertEqual(data["warm"], dict(samples=20, p50_ms=9, p95_ms=18, p99_ms=19))
        self.assertEqual(data["warm_p95_gate"], "pass")
        self.assertEqual(data["cold_fallbacks"], 1)
        self.assertEqual(data["unmeasured"], 1)
        self.assertEqual(data["ready_shortfall"], 4)
        self.assertEqual(data["target_shortfall"], 1)
        self.assertNotIn("sensitive", str(data))
        self.assertNotIn("private", str(data))

    def test_latest_only_and_insufficient_data(self):
        for minimum, verdict in [(1, "fail"), (2, "insufficient-data")]:
            self.http.side_effect = [pool(2), {"items": [session(5, 100), session(1, 2)]}, pool(2)]
            data = self.client.pool_report("worker", limit=1, min_samples=minimum, budget_ms=99)
            self.assertEqual(data["warm_p95_gate"], verdict)
            self.assertIsNone(data["cold"]["p95_ms"])

    def test_reconcile_once_and_read_back(self):
        self.http.side_effect = [pool(0), dict(created=2, removed=1, repaired=0, ready=2),
                                 pool(1), pool(2)]
        result = self.client.wait_warm_pool("worker", minimum=2, polls=2, reconcile=True)
        self.assertEqual(result["state"], "ready")
        self.assertEqual(self.http.call_args_list, [call("GET", PATH), call("POST", PATH, {}),
                                                    call("GET", PATH), call("GET", PATH)])

    def test_readiness_guards(self):
        self.http.side_effect = [pool(0), pool(3, version="b"*12)]
        self.assertEqual(self.client.wait_warm_pool("worker")["state"], "changed")
        self.http.side_effect = [pool(0, desired=0)]
        self.assertEqual(self.client.wait_warm_pool("worker", reconcile=True)["state"], "undersized")
        self.http.side_effect = [pool(0), pool(0)]
        self.assertEqual(self.client.wait_warm_pool("worker", polls=2)["state"], "timeout")
        self.assertTrue(all(c.args[0] == "GET" for c in self.http.call_args_list))

    def test_no_fabricated_capacity(self):
        for raw in [dict(pool(0), ready=2), dict(pool(1), ready=True),
                    dict(pool(2), sandboxes=pool(1)["sandboxes"]*2)]:
            self.http.return_value = raw
            with self.assertRaises(ValueError):
                self.client.warm_pool("worker")

    def test_batch_preflight(self):
        for jobs in [[], [task(1, start_policy="prefer-warm")], [task(1), task(1)],
                     [task(1), dict(task(2), agent="other")], [dict(task(1), agent="..")]]:
            with self.assertRaises(ValueError):
                self.client.submit_warm_batch(jobs, confirm=True)
        self.http.assert_not_called()
        self.http.side_effect = [dict(items=[]), pool(2)]
        plan = self.client.submit_warm_batch([task(0), task(1)], reserve=1)
        self.assertEqual(plan["next_wave"], 1)
        self.assertNotIn("sensitive", str(plan))
        self.assertTrue(all(c.args[0] == "GET" for c in self.http.call_args_list))

    def test_verified_waves_and_resumption(self):
        self.http.side_effect = [dict(items=[session(1)]), pool(1), pool(2), dict(items=[]), session(0),
                                 pool(2), dict(items=[]), session(2)]
        result = self.client.submit_warm_batch([task(i) for i in range(3)], reserve=1, confirm=True)
        self.assertEqual(result["state"], "complete")
        self.assertEqual((result["waves"], result["polls"]), (2, 3))
        self.assertEqual([r["session_id"] for r in result["outcomes"]], ["id-0", "id-1", "id-2"])
        posts = [c.args for c in self.http.call_args_list if c.args[0] == "POST"]
        self.assertEqual(len(posts), 2)
        for _, endpoint, body in posts:
            self.assertEqual(endpoint, "sessions/verified")
            self.assertEqual(body["expected_digest_sha256"], DIGEST)
            self.assertEqual(body["request"]["start_policy"], "require-warm")

    def test_partial_outcomes_survive_errors(self):
        for last, state in [(TimeoutError(), "pool-unavailable"), (pool(2, version="c"*12), "changed")]:
            self.http.side_effect = [dict(items=[]), pool(1), dict(items=[]), session(0), last]
            result = self.client.submit_warm_batch([task(0), task(1)], confirm=True)
            self.assertEqual(result["state"], state)
            self.assertEqual(result["outcomes"][0]["session_id"], "id-0")
            self.assertEqual(result["outcomes"][1]["state"], "missing")

    def test_no_retry_after_lost_receipt(self):
        self.http.side_effect = [dict(items=[]), pool(1), dict(items=[]), TimeoutError()]
        result = self.client.submit_warm_batch([task(0), task(1)], confirm=True)
        self.assertEqual(result["state"], "halted")
        self.assertEqual([r["state"] for r in result["outcomes"]], ["unknown", "missing"])
        self.assertEqual(self.http.call_count, 4)

    def test_stop_during_wait(self):
        stop = Mock()
        stop.is_set.return_value = False
        stop.wait.return_value = True
        self.http.side_effect = [dict(items=[]), pool(0)]
        result = self.client.submit_warm_batch([task(0)], confirm=True, stop=stop)
        self.assertEqual(result["state"], "stopped")
        self.assertEqual(self.http.call_count, 2)

    def test_cli_against_loopback_runtime(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                data = {"/v1/" + PATH: pool(2), "/v1/sessions": dict(items=[session(1)])}[self.path]
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(data).encode())

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            url = f"http://127.0.0.1:{server.server_port}"
            try:
                with patch.dict("os.environ", SENTRA_AGENT_URL=url, SENTRA_AGENT_TOKEN=""):
                    with redirect_stdout(io.StringIO()) as output:
                        self.assertEqual(main(["report", "worker", "--budget-ms", "50"]), 1)
                    self.assertEqual(json.loads(output.getvalue())["warm_p95_gate"], "insufficient-data")
            finally:
                server.shutdown()

    def test_half_open_refill_window(self):
        rows = [session(0), session(1, None), session(2, 20, "cold", "cold-only"),
                session(3, 20, "cold", "prefer-warm"), session(4)]
        self.http.side_effect = [pool(1, desired=1), dict(items=rows), pool(1, desired=1)]
        report = self.client.pool_report("worker", refill_seconds=3)
        self.assertEqual(report["demand"], dict(refill_seconds=3, arrivals=4, peak=2,
                                               above_target=1, above_runtime_limit=0))

    def test_peak_matches_brute_force(self):
        from datetime import datetime, timedelta
        from itertools import combinations_with_replacement
        from sentra_pool import _demand
        for times in combinations_with_replacement(range(7), 5):
            arrivals = [datetime(2026, 1, 1) + timedelta(seconds=t) for t in times]
            for seconds in range(1, 8):
                expected = max(sum(t-seconds < other <= t for other in times) for t in times)
                self.assertEqual(_demand(arrivals, seconds, 4)["peak"], expected)
