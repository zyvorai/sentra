# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import contextlib
import io
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import sentra_workspace as ws
from sentra_machine import Machine, main


class Review(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.host = self.root / "host"
        self.guest = self.root / "guest"
        self.out = self.root / "changes.patch"
        self.host.mkdir()
        self.guest.mkdir()
        (self.root / "Sentrafile").write_bytes(Path(__file__).with_name("Sentrafile").read_bytes())
        self.vm = Machine(self.root)
        self.vm.exec = self.execute
        ws.access(self.host, "src/main.py", b"old\n")
        ws.access(self.guest, "src/main.py", b"new\n")
        self.files = ["src/main.py"]

    def execute(self, argv, stdin):
        argv[-1] = argv[-1].replace("/var/lib/sentra-workspace", str(self.guest))
        proc = subprocess.run([sys.executable, *argv[1:]], input=stdin, capture_output=True)
        return dict(code=proc.returncode, stdout=proc.stdout)

    def review(self, **kwargs):
        return self.vm.review(self.host, self.files, **kwargs)

    def test_apply_with_git(self):
        for name, data in [("new file.txt", "₹".encode()), ("empty", b""), ("same", b"x")]:
            self.files.append(name)
            ws.access(self.guest, name, data)
        ws.access(self.host, "same", b"x")
        initial = self.review(preview=True)
        self.assertEqual(initial["changed"], 3)
        self.assertIn("+new", initial["patch"])
        self.files.reverse()
        with patch.dict(os.environ, {"GIT_EXTERNAL_DIFF":"/does/not/exist", "GIT_DIR":"/invalid"}):
            receipt = self.review(output=self.out, expect=initial["review"])
        self.assertNotIn("patch", receipt)
        self.assertEqual(receipt["patch_sha256"], ws.digest(self.out.read_bytes()))
        self.assertEqual(stat.S_IMODE(self.out.stat().st_mode), 0o600)
        self.assertEqual(ws.access(self.host, "src/main.py"), b"old\n")
        with self.assertRaises(FileExistsError):
            self.review(output=self.out, expect=initial["review"])
        for args in [["--check"], []]:
            subprocess.run(["git", "apply", *args, self.out], cwd=self.host, check=True)
        self.assertEqual(self.review()["changed"], 0)

    def test_stale_or_unselected(self):
        pin = self.review()["review"]
        for path in (self.host, self.guest):
            file = path / self.files[0]
            saved = file.read_bytes()
            file.write_bytes(b"changed")
            with self.assertRaisesRegex(ValueError, "review changed"):
                self.review(output=self.out, expect=pin)
            file.write_bytes(saved)
        for root in (self.host, self.guest):
            ws.access(root, "extra", b"unchanged")
        self.files.append("extra")
        with self.assertRaisesRegex(ValueError, "review changed"):
            self.review(output=self.out, expect=pin)
        self.assertFalse(self.out.exists())

    def test_identical_file_changes_on_both_sides(self):
        self.files.append("matched")
        for root in (self.host, self.guest):
            ws.access(root, "matched", b"same")
        previous = self.review()
        for root in (self.host, self.guest):
            (root / "matched").write_bytes(b"still matched")
        self.assertEqual(previous["patch_sha256"], self.review()["patch_sha256"])
        with self.assertRaisesRegex(ValueError, "review changed"):
            self.review(output=self.out, expect=previous["review"])
        self.assertFalse(self.out.exists())

    def test_reject_invalid_requests(self):
        with self.assertRaises(ValueError):
            self.review(output=self.out)
        with self.assertRaises(ValueError):
            self.review(expect="a")
        for files in [[], ["x"]*65, ["a", "a"], ["a", "a/b"], ["../escape"], [".git/config"]]:
            with self.assertRaises(ValueError):
                self.vm.review(self.host, files)
        self.assertFalse(self.out.exists())

    def test_reject_non_text_and_missing(self):
        file = self.guest / self.files[0]
        for data in (b"\xff", b"x\0", b"x" * 65537):
            file.write_bytes(data)
            with self.assertRaises(ValueError):
                self.review()
        file.unlink()
        with self.assertRaises(ValueError):
            self.review()
        file.symlink_to(self.host / self.files[0])
        with self.assertRaises(ValueError):
            self.review()

    def test_cli_summary(self):
        args = ["sentra-machine", "review", str(self.root), str(self.host), *self.files, "--check"]
        with patch.object(sys, "argv", args), patch.object(Machine, "exec", self.execute):
            with contextlib.redirect_stdout(io.StringIO()) as buf:
                self.assertEqual(main(), 3)
            report = json.loads(buf.getvalue())
            self.assertNotIn("patch", report)
            self.assertEqual(report["files"][0]["state"], "modify")
            (self.host / self.files[0]).write_bytes(b"new\n")
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertIsNone(main())
