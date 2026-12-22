# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import http.client
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_machine import Machine, Templates
import sentra_workspace as ws


class Local(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "vm"
        self.home.mkdir(mode=0o700)
        spec = Path(__file__).with_name("Sentrafile").read_text()
        (self.home / "Sentrafile").write_text(spec)
        self.vm = Machine(self.home)
        self.local = self.root / "local"
        self.local.mkdir()
        self.guest = self.root / "guest"

    def test_human_input_lock_and_return(self):
        self.vm.qmp = Mock()
        other = Machine(self.home)

        def manual(*args):
            for operation in [lambda: other.computer.keys("a"), other.computer.screenshot,
                              lambda: other.computer.click(50, 80), lambda: other.computer.scroll(1)]:
                with self.assertRaises(RuntimeError):
                    operation()
            raise KeyboardInterrupt

        with patch.object(self.vm, "_desktop", side_effect=manual), self.assertRaises(KeyboardInterrupt):
            self.vm.desktop()
        self.vm.computer.keys("ctrl", "v")
        events = self.vm.qmp.call_args.kwargs["events"]
        self.assertEqual([e["data"]["key"]["data"] for e in events], ["ctrl", "v", "v", "ctrl"])
        self.assertEqual([e["data"]["down"] for e in events], [True, True, False, False])

    def test_invalid_input(self):
        self.vm.qmp = Mock()
        for action in [lambda: self.vm.computer.scroll(21), lambda: self.vm.computer.keys(";"),
                       lambda: self.vm.computer.click(-1, 3)]:
            with self.assertRaises(ValueError):
                action()
        self.vm.qmp.assert_not_called()

    def test_templates(self):
        (self.home / "disk.qcow2").write_bytes(struct.pack(">4sI", b'QFI\xfb', 3) + bytes(128))
        store = Templates(self.root / "templates")
        pin = store.publish(self.vm, "python@3.13")
        self.assertEqual(store.versions(), {"python@3.13": pin})
        with self.assertRaises(ValueError):
            store.publish(self.vm, "python@3.13")
        with self.assertRaises(ValueError):
            store.path("../other@v1")
        with self.assertRaises(ValueError):
            store.instantiate("python@3.13", self.guest, "0"*64)
        store.instantiate("python@3.13", self.guest, pin)
        self.assertEqual(Machine(self.guest).spec, self.vm.spec)

    def fake_guest(self, argv, stdin):
        # Execute the actual guest helper in an isolated interpreter with a temporary guest root.
        cmd = [sys.executable, *argv[1:]]
        cmd[-1] = cmd[-1].replace("/var/lib/sentra-workspace", str(self.guest))
        proc = subprocess.run(cmd, input=stdin, capture_output=True)
        return dict(code=proc.returncode, stdout=proc.stdout.decode())

    def test_sync_roundtrip_conflict_and_delta(self):
        self.vm.exec = self.fake_guest
        (self.local / "src").mkdir()
        name = "src/a.txt"
        (self.local / name).write_bytes(b"")
        self.assertEqual(self.vm.sync(self.local, [name])[0]["state"], "create")
        self.assertFalse(self.guest.exists())
        self.vm.sync(self.local, [name], apply=True)
        self.assertEqual(self.vm.sync(self.local, [name], apply=True)[0]["state"], "unchanged")
        (self.guest / name).write_bytes(b"\0new")
        (self.guest / "extra").write_bytes(b"extra")
        result = self.vm.sync(self.local, ["extra", name], direction="pull", apply=True)
        self.assertEqual(result[1]["state"], "conflict")
        self.assertFalse((self.local / "extra").exists())
        self.vm.sync(self.local, [name], direction="pull", apply=True, replace=True)
        self.assertEqual((self.local / name).read_bytes(), b"\0new")

    def test_unsafe_files_and_stale_destination(self):
        for name in ("../x", ".env", "src/.git/config", "/etc/passwd", "a//b", "z\\x"):
            with self.assertRaises(ValueError):
                ws.access(self.local, name)
        path = self.local / "test"
        path.write_bytes(b"x")
        with self.assertRaises(ValueError):
            ws.access(self.local, "test", b"bad", ws.digest(b"old"))
        self.assertEqual(path.read_bytes(), b"x")
        (self.local / "link").symlink_to(path)
        with self.assertRaises(OSError):
            ws.access(self.local, "link")
        path.write_bytes(bytes(ws.LIMIT + 1))
        with self.assertRaises(ValueError):
            ws.access(self.local, "test")

    def test_preview(self):
        seen = []

        class App(BaseHTTPRequestHandler):
            def do_GET(self):
                seen.append((self.path, self.headers.get("Authorization"), self.headers.get("Cookie")))
                self.send_response(200)
                self.send_header("Content-Type", "text/html")
                self.send_header("Set-Cookie", "bad=1")
                self.end_headers()
                self.wfile.write(b"<p>ready</p>")

            def log_message(self, *args):
                pass

        with HTTPServer(("127.0.0.1", 0), App) as app:
            self.vm.spec["ports"] = [app.server_port]
            with self.assertRaises(ValueError):
                self.vm.preview(0)
            thread = threading.Thread(target=app.serve_forever, daemon=True)
            thread.start()
            self.addCleanup(app.shutdown)
            self.vm.exec = lambda args: dict(code=0, stdout=subprocess.check_output([sys.executable, *args[1:]]))
            with self.vm.preview(app.server_port) as proxy:
                def get(**headers):
                    worker = threading.Thread(target=proxy.handle_request, daemon=True)
                    worker.start()
                    conn = http.client.HTTPConnection(proxy.authority, timeout=5)
                    try:
                        conn.request("GET", "/test?v=1", headers=headers)
                        response = conn.getresponse()
                        return response.status, response.headers, response.read()
                    finally:
                        conn.close()
                        worker.join(5)

                self.assertEqual(get()[0], 401)
                self.assertEqual(get(Host="other", Authorization=proxy.authorization)[0], 403)
                status, headers, body = get(Authorization=proxy.authorization, Cookie="x=y")
                self.assertEqual((status, body), (200, b"<p>ready</p>"))
                self.assertIsNone(headers.get("Set-Cookie"))
                self.assertIn("sandbox", headers["Content-Security-Policy"])
                proxy.revoke()
                self.assertEqual(get(Authorization=proxy.authorization)[0], 410)
                self.assertEqual(seen, [("/test?v=1", None, None)])

    def test_desktop_expires_password_and_stops_workers(self):
        (self.root / "vnc.html").touch()
        self.vm.qmp = Mock()
        with patch("sentra_machine.subprocess.Popen") as launch, patch("sentra_machine.os.killpg") as stop, \
             patch("sentra_machine.webbrowser.open"), patch("sentra_machine.time.sleep"), patch("sys.stderr"):
            proxy = launch.return_value.__enter__.return_value
            proxy.poll.return_value = None
            proxy.pid = 321
            proxy.wait.side_effect = KeyboardInterrupt
            with self.assertRaises(KeyboardInterrupt):
                self.vm.desktop(assets=str(self.root))
            self.assertTrue(launch.call_args.kwargs["start_new_session"])
            stop.assert_called_once()
            self.assertEqual(stop.call_args.args[0], 321)
            self.assertNotIn("connected", self.vm.qmp.call_args_list[0].kwargs)
            self.vm.qmp.assert_called_with("expire_password", protocol="vnc", time="now")
