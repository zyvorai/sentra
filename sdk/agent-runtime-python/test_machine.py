# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import io
import json
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_bundle import unpack, validate
from sentra_machine import Machine, Templates, transfer
from sentra_oci import export_layout, import_layout


class Machines(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.home = self.root / "one"
        self.home.mkdir(mode=0o700)
        self.spec = json.loads(Path(__file__).with_name("Sentrafile").read_text())
        (self.home / "Sentrafile").write_text(json.dumps(self.spec))
        self.disk = self.home / "disk.qcow2"
        self.disk.write_bytes(struct.pack(">4sI", b'QFI\xfb', 3) + bytes(128))
        self.machine = Machine(self.home)
        self.output = self.root / "machine.sentra"

    def test_strict_config(self):
        for bad in [dict(version=True), dict(cpus=0), dict(gpu="cuda"), dict(ports=[True]),
                    dict(ports=[22, 22]), dict(network="off"), dict(args=["-drive"])]:
            with self.assertRaises(ValueError):
                validate({**self.spec, **bad})
        args = self.machine.launch_args()
        self.assertIn("user,id=lan,restrict=on", args)
        self.assertIn("unix:display.sock,password=on", args)
        self.machine.spec.update(gpu="virgl", network="off", ports=[])
        args = self.machine.launch_args()
        self.assertIn("virtio-vga-gl", args)
        self.assertIn("none", args)
        with self.assertRaises(ValueError):
            self.machine.launch_args("s1")

    def test_stream_integrity_and_no_overwrite(self):
        digest = self.machine.export(self.output)
        blob = self.output.read_bytes()
        target = self.root / "two"
        for data in [blob[:-1], blob + b"x", blob[:-1] + b"x", b"x"*4097]:
            with self.assertRaises(ValueError):
                unpack(io.BytesIO(data), target, digest)
            self.assertFalse(target.exists())
        unpack(io.BytesIO(blob), target, digest)
        self.assertEqual(Machine(target).spec, self.spec)
        self.assertEqual((target / self.disk.name).read_bytes(), self.disk.read_bytes())
        with self.assertRaises(ValueError):
            unpack(io.BytesIO(blob), target, digest)
        with self.assertRaises(FileExistsError):
            self.machine.export(self.output)

    def test_external_storage_and_running_vm_refused(self):
        data = bytearray(self.disk.read_bytes())
        for offset in [15, 19, 79]:
            bad = data.copy()
            bad[offset] = 4
            self.disk.write_bytes(bad)
            with self.assertRaises(ValueError):
                self.machine.export(self.output)
        self.disk.write_bytes(data)
        (self.home / "monitor.sock").touch()
        with self.assertRaises(ValueError):
            self.machine.export(self.output)

    def test_watch_only_allowlisted_and_cleanup(self):
        self.machine.exec = Mock(side_effect=[
            dict(code=0, stdout="LISTEN 0 1 0.0.0.0:3000 x\nLISTEN 0 1 *:22 x\nLISTEN 0 1 127.0.0.1:8080 x"),
            dict(code=0, stdout="LISTEN 0 1 *:8080 x")])
        self.machine.qmp = Mock(side_effect=["", "host forwarding rule for tcp:127.0.0.1:3000 removed\r\n",
                                             "", "host forwarding rule for tcp:127.0.0.1:8080 removed\r\n"])
        watch = self.machine.watch_ports(0)
        self.assertEqual(next(watch), [3000])
        self.assertEqual(next(watch), [8080])
        watch.close()
        self.assertEqual([c.kwargs["command-line"] for c in self.machine.qmp.call_args_list], [
            "hostfwd_add lan tcp:127.0.0.1:3000-:3000", "hostfwd_remove lan tcp:127.0.0.1:3000",
            "hostfwd_add lan tcp:127.0.0.1:8080-:8080", "hostfwd_remove lan tcp:127.0.0.1:8080"])

    def test_transfer_rejects_remote_shell_syntax(self):
        digest = self.machine.export(self.output)
        with patch("subprocess.run") as run:
            for host, dest in [("-oProxyCommand=x", "ok"), ("host", "bad;id"), ("host", "../vm")]:
                with self.assertRaises(ValueError):
                    transfer(self.output, digest, host, dest)
            run.assert_not_called()
            transfer(self.output, digest, "lab", "clone")
            self.assertEqual(run.call_args.args[0][-5:], ["sentra-machine", "import", "clone", "-", digest])

    @unittest.skipUnless(shutil.which("qemu-img") and shutil.which("qemu-system-x86_64"),
                         "requires QEMU")
    def test_tcg_snapshot_roundtrip(self):
        raw = self.root / "raw"
        raw.write_bytes(bytes(1 << 20))
        vm = Machine.create(self.root / "real", raw, self.home / "Sentrafile")
        self.run_vm(vm)
        child = self.root / "branch"
        result = vm.branch(child, "~0")
        self.assertTrue(result["resumable"])
        self.run_vm(Machine(child), result["checkpoint"])
        digest = vm.export(self.output)
        with self.output.open("rb") as stream:
            unpack(stream, self.root / "restored", digest)
        self.run_vm(Machine(self.root / "restored"), "test")

    @unittest.skipUnless(shutil.which("qemu-img") and shutil.which("qemu-system-x86_64"),
                         "requires QEMU")
    def test_resume_from_oci_template(self):
        raw = self.root / "raw"
        raw.write_bytes(bytes(1 << 20))
        vm = Machine.create(self.root / "vm", raw, self.home / "Sentrafile")
        self.run_vm(vm)
        source = Templates(self.root / "source")
        dest = Templates(self.root / "dest")
        pin = source.publish(vm, "checkpoint@1")
        receipt = export_layout(source, "checkpoint@1", pin, self.root / "oci")
        imported = import_layout(dest, "clone@2", self.root / "oci", receipt["manifest"])
        self.assertEqual(imported["bundle"], pin)
        dest.instantiate("clone@2", self.root / "clone", pin)
        self.run_vm(Machine(self.root / "clone"), "test")

    def run_vm(self, machine, checkpoint=None):
        # Standard I/O keeps the integration test independent of host socket permissions.
        args = machine.launch_args(checkpoint, tablet=True)
        args = args[:args.index("-qmp")] + ["-qmp", "stdio"] + args[args.index("-daemonize")+1:]
        with subprocess.Popen(args, cwd=machine.root, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              text=True) as proc:
            def call(command, **kwargs):
                proc.stdin.write(json.dumps(dict(execute=command, arguments=kwargs)) + "\n")
                proc.stdin.flush()
                while True:
                    msg = json.loads(proc.stdout.readline())
                    if "event" not in msg:
                        self.assertNotIn("error", msg)
                        return msg["return"]
            try:
                self.assertIn("QMP", json.loads(proc.stdout.readline()))
                machine.qmp = call
                call("qmp_capabilities")
                machine.computer.keys("ctrl", "a")
                machine.computer.scroll(1)
                machine.computer.click(500, 900)
                self.assertTrue(machine.computer.screenshot().startswith(b"P6"))
                if not checkpoint:
                    machine.checkpoint("test")
                    machine.rewind("~0")
                self.assertEqual(machine.history()[0]["name"], "test")
                self.assertTrue(call("query-status")["running"])
                call("quit")
                proc.wait(timeout=10)
            finally:
                if proc.poll() is None:
                    proc.kill()
