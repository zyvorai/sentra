# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from sentra_operator import connect, operate
from test_experiments import uid


class Operator(unittest.TestCase):
    def setUp(self):
        self.pending = dict(id=uid(2), session_id=uid(1), status="pending", prompt="send report")
        self.writes = []
        owner = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def answer(self, result):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(result).encode())

            def do_GET(self):
                if self.headers["Authorization"] != "Bearer demo":
                    self.send_error(403)
                elif self.path == "/v1/sessions/" + uid(1):
                    self.answer(dict(id=uid(1), agent="ops", status="running", last_event_seq=1, updated_at="now"))
                elif self.path == "/v1/approvals":
                    self.answer(dict(items=[owner.pending, dict(owner.pending, session_id=uid(3))]))
                elif self.path == "/v1/sessions":
                    self.answer(dict(items=[]))
                else:
                    self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                owner.writes.append((self.path, body))
                if self.path == "/v1/sessions/verified":
                    self.answer(dict(body["request"], id=uid(1), agent_version="a"*12))
                elif self.path == "/v1/approvals/" + uid(2):
                    self.answer(dict(owner.pending, status=body["decision"]))
                else:
                    self.send_error(404)

        server = HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.client = connect("http://127.0.0.1:" + str(server.server_port), "demo")

    def test_loop(self):
        request = dict(agent="ops", request_id="new", input="hello", expected_digest_sha256="a"*64)
        launch = operate(self.client, dict(op="launch", request=request))
        self.assertEqual(launch["state"], "accepted")
        session = launch["session_id"]
        self.assertEqual(operate(self.client, dict(op="status", session=session))["sequence"], 1)
        item, = operate(self.client, dict(op="pending", session=session))
        result = operate(self.client, dict(op="decide", session=session, decision="approved", review=item["review"]))
        self.assertFalse(result["apply_error"])
        self.assertEqual(self.writes[-1][1], dict(decision="approved", scope="once"))

    def test_changed_approval(self):
        item, = operate(self.client, dict(op="pending", session=uid(1)))
        self.pending["prompt"] = "changed"
        with self.assertRaises(ValueError):
            operate(self.client, dict(op="decide", session=uid(1), decision="approved", review=item["review"]))
        self.assertEqual(self.writes, [])
        with self.assertRaises(ValueError):
            connect("http://remote.example", "demo")
