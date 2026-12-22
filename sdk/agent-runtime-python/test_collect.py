# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import contextlib
import io
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import sentra_workspace as ws
from sentra_machine import Machine, main
from sentra_review import collect


def execute(machine, argv, stdin):
    argv[-1] = argv[-1].replace("/var/lib/sentra-workspace", str(machine.root))
    proc = subprocess.run([sys.executable, *argv[1:]], input=stdin, capture_output=True)
    return dict(code=proc.returncode, stdout=proc.stdout)


class Collect(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.host = self.root / "project"
        self.host.mkdir()
        self.out = self.root / "team.patch"
        self.workers = []
        ws.access(self.host, "main", b"base")
        for name in ("one", "two", "three"):
            folder = self.root / name
            folder.mkdir(mode=0o700)
            (folder / "Sentrafile").write_bytes(Path(__file__).with_name("Sentrafile").read_bytes())
            ws.access(folder, "main", b"base")
            self.workers.append(Machine(folder))
        mock = patch.object(Machine, "exec", execute)
        mock.start()
        self.addCleanup(mock.stop)

    def test_disjoint_identical_and_new_files(self):
        for worker in self.workers[:2]:
            (worker.root / "main").write_bytes(b"shared change")
        ws.access(self.workers[2].root, "new file", b"new edit")
        names = ["main", "new file"]
        report = collect(self.workers, self.host, names, preview=True)
        self.assertEqual(report["files"][0]["variants"][0]["workers"], ["one", "two"])
        self.assertEqual(report["changed"], 2)
        self.assertEqual(report["patch"].count("+shared change"), 1)
        self.assertFalse((self.host / "new file").exists())
        collect(self.workers[::-1], self.host, names[::-1], output=self.out, expect=report["review"])
        self.assertEqual(self.out.read_bytes(), report["patch"].encode())
        subprocess.run(["git", "apply", "--check", self.out], cwd=self.host, check=True)
        subprocess.run(["git", "apply", self.out], cwd=self.host, check=True)
        self.assertEqual((self.host / "new file").read_bytes(), b"new edit")
        self.assertEqual((self.host / "main").read_bytes(), b"shared change")

    def test_conflict_and_dissent_bound_to_review(self):
        for worker in self.workers[:2]:
            (worker.root / "main").write_bytes(worker.root.name.encode())
        report = collect(self.workers, self.host, ["main"])
        self.assertEqual(report["conflicts"], ["main"])
        self.assertNotIn("text", report["files"][0]["variants"][0])
        self.assertIsNone(report["review"])
        with self.assertRaisesRegex(ValueError, "resolve all"):
            collect(self.workers, self.host, ["main"], output=self.out, expect="bad")
        with self.assertRaisesRegex(ValueError, "conflicting proposal"):
            collect(self.workers, self.host, ["main"], take={"main": "three"})
        choice = {"main": "two"}
        resolved = collect(self.workers, self.host, ["main"], take=choice, preview=True)
        self.assertIn("+two", resolved["patch"])
        (self.workers[0].root / "main").write_bytes(b"changed dissent")
        with self.assertRaisesRegex(ValueError, "review changed"):
            collect(self.workers, self.host, ["main"], take=choice,
                    output=self.out, expect=resolved["review"])
        self.assertFalse(self.out.exists())

    def test_cli_conflict(self):
        args = ["sentra-machine", "collect", str(self.host), "main", "--preview"]
        for worker in self.workers[:2]:
            (worker.root / "main").write_bytes(worker.root.name.encode())
            args.extend(["--worker", str(worker.root)])
        with patch.object(sys, "argv", args), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(), 3)
            self.assertEqual(json.loads(out.getvalue())["files"][0]["variants"][1]["text"], "two")
        args.extend(["--take", "main", "one"])
        with patch.object(sys, "argv", args), contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(), 0)
            self.assertIn("+one", json.loads(out.getvalue())["patch"])

    def test_missing_and_invalid(self):
        (self.workers[1].root / "main").unlink()
        for path in ["main", "missing", "../bad"]:
            with self.assertRaises(ValueError):
                collect(self.workers, self.host, [path])
        with self.assertRaises(ValueError):
            collect([self.workers[0]] * 2, self.host, ["main"])
        with self.assertRaises(ValueError):
            collect(self.workers, self.host, ["main"], take={"main": "unknown"})
        with self.assertRaises(ValueError):
            collect(self.workers, self.host, ["main"], output=self.out)
