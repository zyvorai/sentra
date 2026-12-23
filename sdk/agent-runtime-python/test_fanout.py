# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import patch

from sentra_machine import Machine, main
from sentra_recovery import _digest


class Fanout(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.source = self.root / "parent"
        self.source.mkdir(mode=0o700)
        self.out = self.root / "agent fleet"
        shutil.copy(Path(__file__).with_name("Sentrafile"), self.source)
        self.disk = self.source / "disk.qcow2"
        self.disk.write_bytes(b"QFI\xfb" + struct.pack(">I", 3) + bytes(96))
        self.machine = Machine(self.source)
        monitor = patch("sentra_recovery._run", side_effect=self.qemu)
        self.run = monitor.start()
        self.addCleanup(monitor.stop)

    def qemu(self, root, command, *args):
        if command == "snapshot":
            if "-a" in args:
                with (root / "disk.qcow2").open("ab") as disk:
                    disk.write(b"restored")
            return ""
        if command == "check":
            return "{}"
        self.assertEqual(command, "info")
        names = ["base", "agent"] if root == self.source else ["agent"]
        return json.dumps({"virtual-size": 1024, "actual-size": 512, "snapshots": [
            {"name": n, "date-sec": i, "date-nsec": 0, "vm-state-size": 0}
            for i, n in enumerate(names)]})

    def fan(self, **kwargs):
        return self.machine.fanout(self.out, "~0", 3, **kwargs)

    def test_standalone_children_and_one_restore(self):
        original = self.disk.read_bytes()
        report = self.fan()
        self.assertEqual(report["total_virtual_bytes"], 3072)
        self.assertEqual(report["total_memory_mib"], 6144)
        self.assertEqual(report["total_vcpus"], 6)
        self.assertFalse(self.out.exists())
        result = self.fan(expect=report["plan_sha256"])
        self.assertTrue(result["created"])
        self.assertEqual(sum("-a" in c.args for c in self.run.call_args_list), 1)
        disks = [Machine(self.out / name).root / self.disk.name for name in result["children"]]
        self.assertEqual(len({p.stat().st_ino for p in disks}), 3)
        self.assertEqual({_digest(p) for p in disks}, {result["child_sha256"]})
        disks[0].write_bytes(b"edit")
        self.assertEqual(disks[1].read_bytes(), original + b"restored")
        self.assertEqual(self.disk.read_bytes(), original)

    def test_bound_fanout(self):
        from sentra_file_policy import authorize, binding, install
        stale = self.fan()["plan_sha256"]
        pin = install(self.source, "example", 1, {})
        with self.assertRaisesRegex(ValueError, "plan changed"):
            self.fan(expect=stale)
        plan = self.fan()
        self.assertEqual(plan["workspace_policy"]["pin"], pin)
        result = self.fan(expect=plan["plan_sha256"])
        for child in result["children"]:
            machine = Machine(self.out / child)
            self.assertEqual(binding(machine.root)["pin"], pin)
            with self.assertRaises(PermissionError):
                authorize(machine, ["blocked"], "pull")

    def test_plan_binding_and_budget(self):
        pin = self.fan(max_virtual_bytes=1024)["plan_sha256"]
        with self.assertRaisesRegex(ValueError, "budget exceeded"):
            self.fan(max_virtual_bytes=1024, expect=pin)
        with self.assertRaisesRegex(ValueError, "plan changed"):
            self.fan(expect=pin)
        pin = self.fan()["plan_sha256"]
        self.disk.write_bytes(self.disk.read_bytes() + b"change")
        with self.assertRaisesRegex(ValueError, "plan changed"):
            self.fan(expect=pin)
        self.assertFalse(self.out.exists())

    def test_last_child_failure_cleans_stage(self):
        pin = self.fan()["plan_sha256"]

        def corrupt(root, command, *args):
            if root.name == "worker-03" and command == "check":
                (root / self.disk.name).write_bytes(b"broken")
            return self.qemu(root, command, *args)

        self.run.side_effect = corrupt
        with self.assertRaisesRegex(ValueError, "invalid child"):
            self.fan(expect=pin)
        self.assertEqual(list(self.root.iterdir()), [self.source])

    def test_destination_race(self):
        pin = self.fan()["plan_sha256"]

        def race(root, command, *args):
            if root.name == "worker-03" and command == "check":
                self.out.mkdir()
            return self.qemu(root, command, *args)

        self.run.side_effect = race
        with self.assertRaises(FileExistsError):
            self.fan(expect=pin)
        self.assertEqual(list(self.out.iterdir()), [])
        self.assertFalse(list(self.root.glob(".sentra-fanout-*")))

    def test_invalid_or_running(self):
        for count in (1, True, 33):
            with self.assertRaises(ValueError):
                self.machine.fanout(self.out, "~0", count)
        with self.assertRaises(ValueError):
            self.machine.fanout(self.source / "inside", "~0", 2)
        (self.source / "monitor.sock").touch()
        with self.assertRaises(ValueError):
            self.fan()
        self.run.assert_not_called()

    def test_cli_preview(self):
        args = ["sentra-machine", "fanout", str(self.source), str(self.out), "agent",
                "--count", "4", "--max-virtual-bytes", "2048"]
        with patch.object(sys, "argv", args), redirect_stdout(io.StringIO()) as out:
            self.assertEqual(main(), 1)
        self.assertFalse(json.loads(out.getvalue())["within_budget"])
        self.assertFalse(self.out.exists())


@unittest.skipUnless(shutil.which("qemu-img"), "requires qemu-img")
class LiveDisk(unittest.TestCase):
    def test_real_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            raw = root / "base.raw"
            raw.write_bytes(bytes(2 << 20))
            vm = Machine.create(root / "parent", raw, Path(__file__).with_name("Sentrafile"))
            for name in ("before", "after"):
                subprocess.run(["qemu-img", "snapshot", "-c", name, vm.root / "disk.qcow2"], check=True)
            target = root / "group"
            pin = vm.fanout(target, "before", 2)["plan_sha256"]
            batch = vm.fanout(target, "before", 2, expect=pin)
            for name in batch["children"]:
                child = Machine(target / name)
                self.assertEqual(vm.compare(child)["only_left"], ["after"])
                self.assertTrue(child.inspect(verify=True)["checked"])
