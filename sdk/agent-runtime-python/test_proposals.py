# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import threading
import unittest
from contextlib import redirect_stdout
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, patch

from sentra_proposals import main, probe_proposals, propose
from test_experiments import session, uid


def failure(source):
    return dict(source=source, check="private URL", result="failed")


class Proposals(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.ids = [uid(i) for i in range(2, 5)]
        self.sessions = {sid: dict(session(i), status="completed", input="private") for i, sid
                         in enumerate(self.ids, 2)}
        self.sessions[uid(1)] = session(1)
        self.reports = {sid: dict(session_id=sid, agent="ops", status="completed",
                                  remaining=[], checked=[failure("changeset exit_code")])
                        for sid in self.ids}
        self.client.get_session.side_effect = self.sessions.__getitem__
        self.client.report.side_effect = self.reports.__getitem__
        self.args = self.client, uid(1), self.ids, "private task"

    def test_rank_and_redact(self):
        for sid in self.ids[:2]:
            self.reports[sid]["checked"].extend([failure("journal changeset.verify"),
                                                  failure("private unknown source")])
            self.reports[sid]["remaining"] = [{"what": "private prompt"}]
        draft = propose(*self.args)
        self.assertEqual(draft["forks"], 4)
        self.assertEqual(draft["signals"]["verification"], {"verification": 2})
        self.assertEqual(draft, propose(self.client, uid(1), self.ids[::-1], "private task"))
        self.assertEqual(propose(*self.args, limit=1)["signals"], {"tool_guidance": {"command": 3}})
        self.assertNotIn("private", str(draft))
        self.assertNotIn(uid(1), str(draft))
        self.client.fork_session.assert_not_called()

    def test_deduplicate_sessions_and_abstain(self):
        self.reports[uid(2)]["checked"] *= 12
        for sid in self.ids[1:]:
            self.reports[sid]["checked"][0]["result"] = "passed"
        generate = Mock()
        draft = propose(*self.args, generate=generate)
        self.assertEqual(draft["forks"], 0)
        generate.assert_not_called()
        with self.assertRaises(ValueError):
            probe_proposals(*self.args, draft, expect=draft["review"])
        with self.assertRaises(ValueError):
            propose(self.client, uid(1), [uid(2), uid(2)], "task")

    def test_generator_gets_counts_once_and_reviewed_text_is_submitted(self):
        generate = Mock(return_value={"tool_guidance": "inspect exit codes"})
        draft = propose(*self.args, generate=generate)
        self.client.fork_session.side_effect = [session(5), session(6)]
        receipt = probe_proposals(*self.args, draft, expect=draft["review"])
        generate.assert_called_once_with({"samples": 3, "signals": {"tool_guidance": {"command": 3}}})
        self.assertEqual([r["state"] for r in receipt["trials"]], ["submitted", "submitted"])
        self.client.steer.assert_any_call(uid(6), {"instruction": "private task\n\ninspect exit codes"})
        self.client.steer.assert_any_call(uid(5), {"instruction": "private task"})

    def test_stale_draft_or_task_never_forks(self):
        draft = propose(*self.args)
        pin = draft["review"]
        for task, modified in [("different", draft),
                               ("private task", dict(draft, edits={"tool_guidance": "changed"})),
                               ("private task", dict(draft, forks=1))]:
            with self.assertRaises(ValueError):
                probe_proposals(*self.args[:3], task, modified, expect=pin)
        self.reports[uid(3)]["checked"] = []
        with self.assertRaises(ValueError):
            probe_proposals(*self.args, draft, expect=pin)
        self.client.fork_session.assert_not_called()

    def test_invalid_candidates_and_bounds(self):
        for value in [{}, {"combined": "new"}, {"tool_guidance": " "}, {"tool_guidance": "a"*4096}]:
            with self.assertRaises(ValueError):
                propose(*self.args, generate=Mock(return_value=value))
        for opts in [dict(minimum=True), dict(minimum=4), dict(limit=0), dict(limit=4)]:
            with self.assertRaises(ValueError):
                propose(*self.args, **opts)

    def test_session_scope_and_report_checks(self):
        for changes in [dict(shadow=True), dict(agent_version="b"*12), dict(user_id="other"),
                        dict(status="running")]:
            with patch.dict(self.sessions[uid(2)], changes), self.assertRaises(ValueError):
                propose(*self.args)
        with patch.dict(self.reports[uid(3)], session_id=uid(4)), self.assertRaises(ValueError):
            propose(*self.args)
        self.reports[uid(4)]["checked"][0]["result"] = "unknown"
        with self.assertRaises(ValueError):
            propose(*self.args)

    def test_preview_cli_loopback(self):
        routes = {"/v1/sessions/" + sid: value for sid, value in self.sessions.items()}
        routes.update({"/v1/sessions/" + sid + "/report": value for sid, value in self.reports.items()})

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(routes[self.path]).encode())

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            url = f"http://127.0.0.1:{server.server_port}"
            try:
                with patch.dict("os.environ", SENTRA_AGENT_URL=url, SENTRA_AGENT_TOKEN=""), \
                        patch("sys.stdin", io.TextIOWrapper(io.BytesIO(b"private task"))), \
                        redirect_stdout(io.StringIO()) as output:
                    self.assertEqual(main([uid(1), *self.ids]), 0)
                    self.assertEqual(json.loads(output.getvalue()), propose(*self.args))
            finally:
                server.shutdown()
