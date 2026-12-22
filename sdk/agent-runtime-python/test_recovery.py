# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from sentra_machine import Machine
from sentra_recovery import plan


class Policy(unittest.TestCase):
    def test_relative_and_named_retention(self):
        report = dict(checkpoints=[{"name": n, "vm-state-size": i}
                                   for i, n in enumerate(["a", "b", "c"])])
        self.assertEqual(plan(report, "~1", 2), plan(report, "b", 2))
        self.assertEqual(plan(report, "~1", 2)["retained"], ["a", "b"])
        self.assertEqual(plan(report, "a", 100)["omitted"], ["b", "c"])
        self.assertFalse(plan(report, "a", 1)["resumable"])
        for name, keep in [("~3", 1), ("a", 0), ("b", True), ("missing", 2)]:
            with self.assertRaises(ValueError):
                plan(report, name, keep)


@unittest.skipUnless(shutil.which("qemu-img"), "requires qemu-img")
class Recovery(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        raw = self.root / "base.raw"
        raw.write_bytes(bytes(2 << 20))
        self.parent = Machine.create(self.root / "source", raw, Path(__file__).with_name("Sentrafile"))
        self.disk = self.parent.root / "disk.qcow2"
        self.target = self.root / "new branch"
        self.snapshot("clean")

    def snapshot(self, name):
        subprocess.run(["qemu-img", "snapshot", "-c", name, str(self.disk)], check=True)

    def test_cli_plan_and_keep(self):
        self.snapshot("middle")
        self.snapshot("latest")
        cmd = [sys.executable, str(Path(__file__).with_name("sentra_machine.py")),
               "branch", self.parent.root, self.target, "~1", "--keep", "2"]
        preview = json.loads(subprocess.check_output(cmd + ["--dry-run"]))
        self.assertFalse(preview["created"])
        self.assertFalse(self.target.exists())
        result = json.loads(subprocess.check_output(cmd))
        self.assertEqual(result["retained"], ["clean", "middle"])
        self.assertTrue(result["created"])
        child = Machine(self.target)
        diff = self.parent.compare(child)
        self.assertTrue(diff["same_disk"])
        self.assertEqual(diff["only_left"], ["latest"])
        self.assertTrue(child.inspect(verify=True)["checked"])

    @unittest.skipUnless(shutil.which("qemu-io"), "requires qemu-io")
    def test_rewinds_the_disk_and_leaves_parent_unmodified(self):
        subprocess.run(["qemu-io", "-f", "qcow2", "-c", "write -P 0x42 0 4096",
                        str(self.disk)], check=True, stdout=subprocess.PIPE)
        self.snapshot("changed")
        original = self.disk.read_bytes()
        self.parent.branch(self.target, "clean")
        child = Machine(self.target)
        self.assertFalse(self.parent.compare(child)["same_disk"])
        subprocess.run(["qemu-io", "-r", "-f", "qcow2", "-c", "read -P 0 0 4096",
                        str(child.root / "disk.qcow2")], check=True, stdout=subprocess.PIPE)
        self.assertEqual(original, self.disk.read_bytes())

    def test_existing_nested_and_running_refused(self):
        self.target.mkdir()
        for target in [self.target, self.parent.root / "inside"]:
            with self.assertRaises(ValueError):
                self.parent.branch(target, "clean")
        (self.parent.root / "monitor.sock").touch()
        with self.assertRaises(ValueError):
            self.parent.branch(self.root / "other", "clean")

    def test_concurrent_destination_creation(self):
        from sentra_recovery import _publish

        def race(stage, dest):
            dest.mkdir()
            _publish(stage, dest)

        with patch("sentra_recovery._publish", side_effect=race):
            with self.assertRaises(FileExistsError):
                self.parent.branch(self.target, "clean")
        self.assertEqual(list(self.target.iterdir()), [])

    def test_validation_failure_cleans_stage(self):
        before = set(self.root.iterdir())
        with patch("sentra_recovery.inventory", side_effect=[self.parent.inspect(), ValueError()]):
            with self.assertRaises(ValueError):
                self.parent.branch(self.target, "clean")
        self.assertEqual(before, set(self.root.iterdir()))

    def test_compare_failure_is_not_a_difference(self):
        self.parent.branch(self.target, "clean")
        with patch("sentra_recovery.inventory", return_value=self.parent.inspect()), \
             patch("subprocess.run", return_value=subprocess.CompletedProcess([], 2)):
            with self.assertRaises(subprocess.CalledProcessError):
                self.parent.compare(Machine(self.target))
