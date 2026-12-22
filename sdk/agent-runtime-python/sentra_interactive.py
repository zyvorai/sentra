# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Cooperative desktop handoff and short-lived local application previews."""
import base64
import fcntl
import hmac
import json
import re
import secrets
import sys
import tempfile
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, HTTPServer

from sentra_bundle import require


@contextmanager
def control(machine):
    with (machine.root / ".desktop-control").open("a") as stream:
        try:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("desktop already controlled") from exc
        yield


class Computer:
    """QMP input coordinates are absolute, normalized to [0, 32767]."""

    def __init__(self, machine):
        self.machine = machine

    def _send(self, events):
        with control(self.machine):
            self.machine.qmp("input-send-event", events=events)

    def click(self, x, y, button="left"):
        require(all(type(v) is int and 0 <= v <= 32767 for v in (x, y)), "invalid coordinates")
        require(button in ("left", "middle", "right"), "invalid mouse button")
        events = [dict(type="abs", data=dict(axis=axis, value=value))
                  for axis, value in (("x", x), ("y", y))]
        events.extend(dict(type="btn", data=dict(button=button, down=down)) for down in (True, False))
        self._send(events)

    def scroll(self, lines):
        require(type(lines) is int and 1 <= abs(lines) <= 20, "invalid scroll distance")
        button = "wheel-up" if lines > 0 else "wheel-down"
        self._send([dict(type="btn", data=dict(button=button, down=down))
                    for _ in range(abs(lines)) for down in (True, False)])

    def keys(self, *codes):
        require(1 <= len(codes) <= 6 and all(isinstance(k, str) and
                re.fullmatch("[a-z0-9-]{1,24}", k) for k in codes), "invalid QEMU key chord")
        self._send([dict(type="key", data=dict(down=down, key=dict(type="qcode", data=key)))
                    for down, keys in [(True, codes), (False, reversed(codes))] for key in keys])

    def screenshot(self):
        with control(self.machine), tempfile.TemporaryDirectory(dir=self.machine.root) as tmp:
            from pathlib import Path
            path = Path(tmp) / "screen.ppm"
            self.machine.qmp("screendump", filename=str(path))
            return path.read_bytes()


# The guest gets only a port and request path. No browser headers, credentials
# or host network connections cross the guest boundary.
FETCH = """
import base64, http.client, json, sys
c = http.client.HTTPConnection("127.0.0.1", int(sys.argv[1]), timeout=5)
c.request("GET", sys.argv[2], headers={"Accept-Encoding":"identity"})
r = c.getresponse()
data = r.read(262145)
if len(data) > 262144:
    raise ValueError("oversized resource")
print(json.dumps([r.status, r.headers.get_content_type(), base64.b64encode(data).decode()]))
"""

TYPES = {"text/html", "text/plain", "text/css", "application/json", "image/jpeg",
         "image/png", "image/gif", "image/webp", "image/x-icon"}


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, status, body=b"", kind="text/plain"):
        self.send_response(status)
        if status == 401:
            self.send_header("WWW-Authenticate", 'Basic realm="Sentra preview"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "sandbox; default-src 'none'; style-src 'self' 'unsafe-inline'; "
                         "img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        server = self.server
        if not server.active():
            return self.reply(410)
        if self.headers.get_all("Host") != [server.authority]:
            return self.reply(403)
        if self.headers.get("Sec-Fetch-Site", "none") not in ("same-origin", "none"):
            return self.reply(403)
        auth = self.headers.get("Authorization", "")
        if not auth.isascii() or not hmac.compare_digest(auth, server.authorization):
            return self.reply(401)
        if not re.fullmatch(r"/[!-~]{0,2047}", self.path) or self.path.startswith("//"):
            return self.reply(400)
        try:
            data = server.machine.exec(["python3", "-I", "-c", FETCH, str(server.guest_port), self.path])
            require(data["code"] == 0, "guest fetch failed")
            status, kind, encoded = json.loads(data["stdout"])
            require(type(status) is int and status in (200, 404) and kind in TYPES, "unsupported response")
            body = base64.b64decode(encoded, validate=True)
            require(len(body) <= 262144, "oversized response")
        except Exception:
            return self.reply(502)
        if not server.active():
            return self.reply(410)
        self.reply(status, body, kind)


class Preview(HTTPServer):
    """Single-request-at-a-time static preview. Run inside a with block."""
    allow_reuse_address = False

    def __init__(self, machine, port, ttl=300):
        require(type(port) is int and port in machine.spec["ports"], "port not allowlisted")
        require(type(ttl) is int and 1 <= ttl <= 3600, "invalid preview lifetime")
        super().__init__(("127.0.0.1", 0), _Handler)
        self.timeout = .3
        self.machine, self.guest_port = machine, port
        self.deadline = time.monotonic() + ttl
        self.authority = "127.0.0.1:" + str(self.server_port)
        self.password = secrets.token_urlsafe(24)
        self.authorization = "Basic " + base64.b64encode(("preview:" + self.password).encode()).decode()

    def active(self):
        return time.monotonic() < self.deadline

    def revoke(self):
        self.deadline = 0

    def get_request(self):
        conn, addr = super().get_request()
        conn.settimeout(5)
        return conn, addr

    def run(self):
        print(f"http://{self.authority}/  user=preview  password={self.password}", file=sys.stderr)
        while self.active():
            self.handle_request()
