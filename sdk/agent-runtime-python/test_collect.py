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
from sentra_review import baseline, collect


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

    def capture(self, files=("main",)):
        path = self.root / "shared.json"
        result = baseline(self.workers, self.host, files, path)
        self.assertEqual(path.stat().st_mode & 0o077, 0)
        return path, result["sha256"]

    def test_three_way_preserves_host_and_both_workers(self):
        data = b"one\ntwo\nthree\nfour\nfive\nsix\nseven\n"
        for root in [self.host] + [w.root for w in self.workers]:
            (root / "main").write_bytes(data)
        base = self.capture()
        (self.host / "main").write_bytes(data.replace(b"four", b"HOST"))
        (self.workers[0].root / "main").write_bytes(data.replace(b"one", b"A"))
        (self.workers[1].root / "main").write_bytes(data.replace(b"seven", b"B"))
        report = collect(self.workers, self.host, ["main"], base=base, preview=True)
        self.assertEqual(report["files"][0]["state"], "merged")
        self.assertTrue(report["files"][0]["host_changed"])
        self.assertEqual(report["baseline_sha256"], base[1])
        collect(self.workers[::-1], self.host, ["main"], base=base,
                expect=report["review"], output=self.out)
        subprocess.run(["git", "apply", self.out], cwd=self.host, check=True)
        self.assertEqual((self.host / "main").read_bytes(), b"A\ntwo\nthree\nHOST\nfive\nsix\nB\n")

    def test_host_only_and_overlapping_edits(self):
        base = self.capture()
        (self.host / "main").write_bytes(b"host")
        result = collect(self.workers, self.host, ["main"], base=base)
        self.assertEqual(result["changed"], 0)
        for worker in self.workers[:2]:
            (worker.root / "main").write_bytes(worker.root.name.encode())
        report = collect(self.workers, self.host, ["main"], base=base, take={"main": "one"})
        self.assertEqual(report["conflicts"], ["main"])
        with self.assertRaisesRegex(ValueError, "resolve all"):
            collect(self.workers, self.host, ["main"], base=base, output=self.out, expect="bad")
        self.assertFalse(self.out.exists())
        (self.host / "main").write_bytes(b"base")
        report = collect(self.workers, self.host, ["main"], base=base, take={"main": "one"})
        self.assertEqual(report["files"][0]["state"], "resolved")

    def test_baseline_scope_and_tampering(self):
        base = self.capture()
        with self.assertRaisesRegex(ValueError, "selection mismatch"):
            collect(self.workers[:2], self.host, ["main"], base=base)
        with self.assertRaisesRegex(ValueError, "selection mismatch"):
            collect(self.workers, self.host, ["other"], base=base)
        with self.assertRaises(FileExistsError):
            self.capture()
        base[0].write_bytes(b"{}")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            collect(self.workers, self.host, ["main"], base=base)

    def test_reject_divergent_start(self):
        (self.workers[2].root / "main").write_bytes(b"different")
        with self.assertRaisesRegex(ValueError, "differs"):
            self.capture()
        self.assertFalse((self.root / "shared.json").exists())
        with self.assertRaisesRegex(ValueError, "outside"):
            baseline(self.workers, self.host, ["main"], self.host / "baseline")

    def test_cli_new_file_conflict(self):
        path = self.root / "base.json"
        args = ["sentra-machine", "baseline", str(self.host), "new"]
        for worker in self.workers:
            args.extend(["--worker", str(worker.root)])
        with patch.object(sys, "argv", args + ["--output", str(path)]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(), 0)
            digest = json.loads(out.getvalue())["sha256"]
        for worker in self.workers[:2]:
            ws.access(worker.root, "new", worker.root.name.encode())
        args[1] = "collect"
        with patch.object(sys, "argv", args + ["--base", str(path), digest]), \
                contextlib.redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(), 3)
            self.assertEqual(json.loads(out.getvalue())["conflicts"], ["new"])
