# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_agent import Client, RuntimeAPIError
from sentra_placement import dispatch, main, plan
from test_gpu import BUSY, deployment, job, record


def pool(name, available=2, rate=10):
    return dict(cluster=name, node="node1", resource="nvidia.com/gpu", isolation="dedicated",
                ready=True, observed=100, memory_mib=40960, watts=300, available=available, rate=rate)


def task(i, count=2):
    return dict(request=job(i, "large" if count == 2 else "small"), count=count,
                clusters=["east", "west"], resource="nvidia.com/gpu", max_rate=40, memory_mib=32000)


class Placement(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.now = 110
        self.routes = {n.upper(): dict(cluster=n, node="node1", url=f"https://{n}.example.org")
                       for n in ["east", "west"]}
        self.pools = [pool("west", rate=15), pool("east")]
        self.jobs = [task(1), task(2)]
        self.clients = {}
        for name, route in self.routes.items():
            c = Client(route["url"])
            c._request = Mock(side_effect=lambda method, path: deployment(path.split("/")[1]))
            c.list_sessions = Mock(return_value=[])
            c.create_session = Mock(side_effect=lambda **row: record(row))
            self.clients[name] = c
        self.east, self.west = self.clients["EAST"], self.clients["WEST"]

    def plan(self):
        return plan(self.jobs, self.pools, self.routes, now=self.now)

    def run_plan(self, pin):
        return dispatch(self.jobs, self.pools, self.routes, pin=pin,
                        directory=self.root / "state", clock=lambda: self.now,
                        client_factory=lambda name, route: self.clients[name])

    def test_stable_placement_and_capacity(self):
        report = self.plan()
        self.assertEqual([a["route"] for a in report["assignments"]], ["EAST", "WEST"])
        self.assertEqual(report["total_rate"], 50)
        self.assertEqual(report["total_watts"], 1200)
        self.pools.reverse()
        self.assertEqual(report, self.plan())
        self.assertNotIn("private-data", str(report))
        self.jobs.append(task(3, 1))
        blocked = self.plan()
        self.assertIsNone(blocked["pin"])
        self.assertEqual(blocked["blocked"][0]["reasons"], {"capacity": 2})

    def test_exclusions(self):
        self.jobs = [task(1)]
        for update in [dict(observed=79), dict(observed=111), dict(ready=False), dict(rate=21),
                       dict(isolation="shared"), dict(isolation="mig"), dict(memory_mib=100),
                       dict(resource="nvidia.com/mig-1g.10gb")]:
            self.pools = [dict(pool("east"), **update)]
            self.assertIsNone(self.plan()["pin"])
        self.pools = [pool("east"), pool("east")]
        with self.assertRaises(ValueError):
            self.plan()

    def test_prevent_reroute_on_changed_pin(self):
        pin = self.plan()["pin"]
        self.routes["WEST"]["url"] = "https://other.example.org"
        with self.assertRaisesRegex(ValueError, "plan changed"):
            self.run_plan(pin)
        self.east._request.assert_not_called()
        self.west._request.assert_not_called()

    def test_wrong_gpu_count_blocks_every_site(self):
        self.jobs[1]["count"] = 1
        with self.assertRaisesRegex(ValueError, "exceeds queue capacity"):
            self.run_plan(self.plan()["pin"])
        self.east.create_session.assert_not_called()
        self.west.create_session.assert_not_called()

    def test_resume_uses_reviewed_host_even_when_cheaper_site_exists(self):
        pin = self.plan()["pin"]
        self.west.create_session.side_effect = RuntimeAPIError(503, BUSY)
        self.assertEqual(self.run_plan(pin)["state"], "waiting")
        self.east.list_sessions.return_value = [record(job(1))]
        self.pools = [pool("east", 8, 1), pool("west", 2, 15)]
        self.west.create_session.side_effect = lambda **row: record(row)
        self.assertEqual(self.run_plan(pin)["state"], "complete")
        self.east.create_session.assert_called_once()
        self.assertEqual(self.west.create_session.call_count, 2)
        self.assertEqual(self.west.create_session.call_args.kwargs["request_id"], "key-2")
        self.assertNotIn("private-data", (self.root / "state/placement.json").read_text())

    def test_never_redirect_uncertain_work(self):
        pin = self.plan()["pin"]
        self.east.create_session.side_effect = TimeoutError()
        self.assertEqual(self.run_plan(pin)["state"], "uncertain")
        self.pools.reverse()
        self.assertEqual(self.run_plan(pin)["state"], "halted")
        self.east.create_session.assert_called_once()
        self.west.create_session.assert_not_called()

    def test_inventory_expires_during_final_read(self):
        def stale():
            self.now = 131
            return []
        self.east.list_sessions.side_effect = [[], []]
        self.west.list_sessions.side_effect = stale
        result = self.run_plan(self.plan()["pin"])
        self.assertEqual(result["reason"], "freshness")
        self.east.create_session.assert_not_called()

    def test_expiry_between_submissions(self):
        self.pools = [pool("east", 4)]
        def first(**kwargs):
            self.now = 131
            return record(kwargs)
        self.east.create_session.side_effect = first
        result = self.run_plan(self.plan()["pin"])
        self.assertEqual(result["state"], "blocked")
        self.east.create_session.assert_called_once()

    def test_cli_plan_is_offline(self):
        argv = []
        for i, data in enumerate((self.jobs, self.pools, self.routes)):
            path = self.root / str(i)
            path.write_text(json.dumps(data))
            argv.append(str(path))
        with patch("sentra_placement.time.time", return_value=110), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(argv), 0)
        self.assertEqual(json.loads(out.getvalue()), self.plan())

    def test_two_runtime_http_dispatch_and_site_credentials(self):
        import os
        import threading
        from contextlib import ExitStack
        from http.server import BaseHTTPRequestHandler, HTTPServer

        posts = []
        credentials = []

        class Runtime(BaseHTTPRequestHandler):
            def reply(self, body):
                credentials.append((self.server.site, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(body).encode())

            def do_GET(self):
                self.reply({"/v1/agents/large": deployment("large"), "/v1/sessions": {"items": []}}[self.path])

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                posts.append((self.server.site, self.path, body["request"]["request_id"]))
                self.reply(record(body["request"]))

            def log_message(self, *args):
                pass

        with ExitStack() as stack:
            for name in self.routes:
                server = stack.enter_context(HTTPServer(("127.0.0.1", 0), Runtime))
                server.site = name
                self.routes[name]["url"] = f"http://127.0.0.1:{server.server_port}"
                threading.Thread(target=server.serve_forever, kwargs={"poll_interval": .05}, daemon=True).start()
                stack.callback(server.shutdown)
            with patch.dict(os.environ, SENTRA_SITE_EAST_TOKEN="east-key", SENTRA_SITE_WEST_TOKEN="west-key"):
                report = dispatch(self.jobs, self.pools, self.routes, pin=self.plan()["pin"],
                                  directory=self.root / "state", clock=lambda: 110)
        self.assertEqual(report["state"], "complete")
        self.assertEqual(posts, [("EAST", "/v1/sessions/verified", "key-1"),
                                 ("WEST", "/v1/sessions/verified", "key-2")])
        for site, value in credentials:
            self.assertEqual(value, "Bearer " + site.lower() + "-key")
        self.assertNotIn("east-key", str(report))

    def test_rate_change_blocks_pending_jobs_on_resume(self):
        pin = self.plan()["pin"]
        self.east.create_session.side_effect = RuntimeAPIError(503, BUSY)
        self.assertEqual(self.run_plan(pin)["state"], "waiting")
        self.pools = [pool("east", rate=11), pool("west", rate=15)]
        result = self.run_plan(pin)
        self.assertEqual(result["reason"], "estimate-increased")
        self.east.create_session.assert_called_once()
        self.west.create_session.assert_not_called()
