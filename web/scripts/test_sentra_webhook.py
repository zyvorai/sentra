# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import contextlib
import hashlib
import hmac
import io
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import sentra_webhook as sender


class SenderTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.sample = Path(directory.name) / "test.PDF"
        self.sample.write_bytes(b"\x00payload\r\n\xff")
        self.config = Path(directory.name) / "config.json"
        self.settings = {
            "format": "sentra-webhook/1",
            "accepts": ["pdf"],
            "max_bytes": 100,
            "hook": "/v1/triggers/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/hook",
        }
        self.config.write_text(json.dumps(self.settings))
        self.args = [str(self.config), str(self.sample)]
        self.env = {"SENTRA_RUNTIME_ORIGIN": "https://runtime.example:8443",
                    "SENTRA_WEBHOOK_SECRET": "ab" * 32}

    def test_dry_run_needs_no_secret_or_network(self):
        with patch.dict(os.environ, {}, clear=True), patch.object(sender.http.client, "HTTPSConnection") as conn:
            self.assertEqual(sender.main(self.args), 0)
            conn.assert_not_called()

    def test_binary_body_signature_and_target(self):
        with patch.dict(os.environ, self.env), patch.object(sender.http.client, "HTTPSConnection") as conn:
            client = conn.return_value
            client.getresponse.return_value.status = 201
            self.assertEqual(sender.main(self.args + ["--send"]), 0)
            conn.assert_called_once_with("runtime.example", 8443, timeout=120)
            client.request.assert_called_once()
            args, kwargs = client.request.call_args
            self.assertEqual(args, ("POST", self.settings["hook"]))
            body = self.sample.read_bytes()
            self.assertEqual(kwargs["body"], body)
            signature = hmac.new(b"ab" * 32, body, hashlib.sha256).hexdigest()
            self.assertEqual(kwargs["headers"]["X-Zyvor-Signature"], "sha256=" + signature)
            self.assertEqual(kwargs["headers"]["X-Zyvor-Filename"], self.sample.name)
            client.close.assert_called_once()

    def test_redirect_and_timeout_are_not_retried(self):
        for outcome in (307, TimeoutError()):
            with patch.dict(os.environ, self.env), patch.object(sender.http.client, "HTTPSConnection") as conn:
                client = conn.return_value
                if isinstance(outcome, Exception):
                    client.getresponse.side_effect = outcome
                else:
                    client.getresponse.return_value.status = outcome
                output = io.StringIO()
                with contextlib.redirect_stderr(output), contextlib.redirect_stdout(output):
                    self.assertEqual(sender.main(self.args + ["--send"]), 1)
                self.assertNotIn(self.env["SENTRA_WEBHOOK_SECRET"], output.getvalue())
                client.request.assert_called_once()
                client.close.assert_called_once()

    def test_rejects_invalid_origins(self):
        for origin in ("", "http://example.org", "https://a:b@example.org", "https://example.org/x",
                       "https://example.org?x=1", "https://example.org#x", "https://example.org:0"):
            with self.assertRaises(ValueError):
                sender.endpoint(origin)

    def test_rejects_foreign_path_or_bad_limit(self):
        for fields in ({"hook": "https://example.org/hook"}, {"hook": "/v1/triggers/../hook"},
                       {"max_bytes": 1}, {"max_bytes": sender.MAX_BYTES + 1}, {"accepts": ["txt"]}):
            with self.assertRaises(ValueError):
                sender.validate({**self.settings, **fields}, self.sample)

    def test_empty_and_unsafe_filenames(self):
        for name in ("empty.pdf", "bad\nname.pdf", "é.pdf", "x" * 125 + ".pdf"):
            path = self.sample.with_name(name)
            path.write_bytes(b"" if name == "empty.pdf" else b"one")
            with self.assertRaises(ValueError):
                sender.validate(self.settings, path)

    def test_missing_secret_cannot_send(self):
        with patch.object(sender.http.client, "HTTPSConnection") as conn:
            with self.assertRaises(ValueError):
                sender.deliver("https://example.org", "", self.settings["hook"], "x.pdf", b"abc")
            conn.assert_not_called()


if __name__ == "__main__":
    unittest.main()
