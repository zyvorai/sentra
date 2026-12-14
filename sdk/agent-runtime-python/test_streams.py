# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import threading
import unittest
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from uuid import uuid4

from sentra_agent import Client, RuntimeAPIError, SessionError, StreamError


class Handler(BaseHTTPRequestHandler):
    def handle_request(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        self.server.calls.append((self.command, self.path, self.headers["Authorization"],
                                  self.headers["Accept"], json.loads(body) if body else None))
        code, content, data = self.server.replies.pop(0)
        self.send_response(code)
        self.send_header("Content-Type", content)
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = handle_request

    def log_message(self, *args):
        pass


class StreamTest(unittest.TestCase):
    def setUp(self):
        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.server.calls = []
        self.server.replies = []
        thread = threading.Thread(target=self.server.serve_forever, args=(0.01,))
        thread.start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(self.server.shutdown)
        self.client = Client(f"http://127.0.0.1:{self.server.server_port}/runtime/", token="test")
        self.sid = str(uuid4())
        self.path = "/runtime/v1/sessions/" + self.sid

    def stream(self, data):
        self.server.replies.append((200, "text/event-stream; charset=utf-8", data))

    def reply(self, value, code=200):
        self.server.replies.append((code, "application/json", json.dumps(value).encode()))

    def frame(self, seq, kind="progress", data=None):
        row = {"session_id": self.sid, "seq": seq, "kind": kind, "data": data}
        return b"data: " + json.dumps(row, ensure_ascii=False).encode() + b"\n\n"

    def test_exclusive_cursor_and_multiline_utf8(self):
        frame = self.frame(3, data="café").replace(b", ", b",\ndata: ")
        self.stream(b"\xef\xbb\xbf: heartbeat\r\n\r\n" + self.frame(2) +
                    frame.replace(b"\n", b"\r\n") + self.frame(3))
        events = list(self.client.events(self.sid, after=2))
        self.assertEqual([r["data"] for r in events], ["café"])
        self.assertEqual(self.server.calls, [
            ("GET", self.path + "/events?after=2", "Bearer test", "text/event-stream", None)
        ])

    def test_one_read_after_racing_eof(self):
        self.stream(self.frame(1))
        self.reply({"id": self.sid, "last_event_seq": 2, "status": "completed"})
        self.stream(self.frame(1) + self.frame(2, "session.result", False))
        self.assertIs(self.client.result(self.sid), False)
        self.assertEqual([call[1] for call in self.server.calls], [
            self.path + "/events?after=0", self.path, self.path + "/events?after=1"
        ])

    def test_terminal_events(self):
        for status in ("expired", "failed", "cancelled"):
            self.stream(self.frame(8, "session." + status, {"error": "reason"}))
            with self.assertRaisesRegex(SessionError, "reason") as error:
                self.client.result(self.sid, after=7)
            self.assertEqual(error.exception.status, status)
            self.assertEqual(error.exception.session_id, self.sid)

    def test_missing_result_is_distinct_from_null(self):
        self.stream(self.frame(1, "session.result", None))
        self.assertIsNone(self.client.result(self.sid))
        self.stream(b"")
        self.reply({"status": "completed", "last_event_seq": 0})
        with self.assertRaisesRegex(StreamError, "without a result"):
            self.client.result(self.sid)

    def test_catch_up_is_bounded(self):
        for _ in range(2):
            self.stream(b"")
            self.reply({"status": "failed", "last_event_seq": 1, "error": "boot failed"})
        with self.assertRaisesRegex(SessionError, "boot failed"):
            self.client.result(self.sid)
        self.assertEqual(len(self.server.calls), 4)

    def test_bad_streams_do_not_expose_raw_data(self):
        wrong = self.frame(1).replace(self.sid.encode(), str(uuid4()).encode())
        for data in (b'event: error\ndata: {"error":"private"}\n\n', b"data: private\n\n",
                     self.frame(1).rstrip(), wrong, self.frame(True), self.frame(-1)):
            self.stream(data)
            with self.assertRaises(StreamError) as exc:
                list(self.client.events(self.sid))
            self.assertNotIn("private", str(exc.exception))

    def test_frame_limit_resets_for_each_record(self):
        self.stream(self.frame(1) + self.frame(2))
        self.assertEqual(len(list(self.client.events(self.sid, max_event_bytes=len(self.frame(1))))), 2)
        self.stream(self.frame(1))
        with self.assertRaisesRegex(StreamError, "exceeds"):
            list(self.client.events(self.sid, max_event_bytes=10))

    def test_invalid_options_make_no_requests(self):
        for opts in ({"after": True}, {"after": -1}, {"after": 2**64}, {"max_event_bytes": 0}):
            with self.assertRaises(ValueError):
                list(self.client.events(self.sid, **opts))
        self.assertFalse(self.server.calls)

    def test_http_error_and_wrong_content_type(self):
        self.reply({"error": "denied"}, 403)
        with self.assertRaises(RuntimeAPIError) as exc:
            list(self.client.events(self.sid))
        self.assertEqual(exc.exception.status, 403)
        self.reply({})
        with self.assertRaisesRegex(StreamError, "text/event-stream"):
            list(self.client.events(self.sid))

    def test_partial_consumption(self):
        self.stream(self.frame(1) + self.frame(2))
        with closing(self.client.events(self.sid)) as events:
            self.assertEqual(next(events)["seq"], 1)
        self.assertIsNone(events.gi_frame)

    def test_host_evidence_routes(self):
        for name in ("report", "cockpit", "recording"):
            self.reply({"name": name})
            self.assertEqual(getattr(self.client, name)(self.sid), {"name": name})
            self.assertEqual(self.server.calls[-1][:2], ("GET", self.path + "/" + name))
        self.reply({"valid": False})
        self.assertEqual(self.client.verify_recording({"bundle": "fixture"}), {"valid": False})
        self.assertEqual(self.server.calls[-1], ("POST", "/runtime/v1/recordings/verify",
                         "Bearer test", "application/json", {"bundle": "fixture"}))
