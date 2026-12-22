# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import sentra_oci as oci
from sentra_machine import Machine, Templates


class Distribution(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.store = Templates(self.root / "source")
        self.dest = Templates(self.root / "dest")
        self.layout = self.root / "layout"
        home = self.root / "machine"
        home.mkdir(mode=0o700)
        shutil.copyfile(Path(__file__).with_name("Sentrafile"), home / "Sentrafile")
        self.disk = home / "disk.qcow2"
        self.disk.write_bytes(struct.pack(">4sI", b'QFI\xfb', 3) + bytes(1024))
        self.machine = Machine(home)
        self.ref = "dev@1"
        self.digest = self.store.publish(self.machine, self.ref)
        self.receipt = oci.export_layout(self.store, self.ref, self.digest, self.layout)
        self.pin = self.receipt["manifest"]

    def test_round_trip_and_reproducibility(self):
        self.assertEqual(self.receipt, oci.verify(self.store, self.ref, self.digest))
        self.assertEqual(self.receipt, oci.import_layout(self.dest, "new@2", self.layout, self.pin))
        self.assertEqual(self.receipt, oci.export_layout(self.dest, "new@2", self.digest, self.root / "copy"))
        self.dest.instantiate("new@2", self.root / "clone", self.digest)
        self.assertEqual((self.root / "clone" / "disk.qcow2").read_bytes(), self.disk.read_bytes())
        with self.assertRaises(ValueError):
            oci.import_layout(self.dest, "new@2", self.layout, self.pin)

    def test_corrupt_content_never_published(self):
        blobs = self.layout / "blobs" / "sha256"
        for key in [self.digest, self.pin[7:]]:
            path = blobs / key
            initial = path.read_bytes()
            for damaged in [initial[:-1], initial + b"x", initial[:-1] + b"x"]:
                path.write_bytes(damaged)
                with self.assertRaises(ValueError):
                    oci.import_layout(self.dest, self.ref, self.layout, self.pin)
                self.assertEqual(list(self.dest.root.iterdir()), [])
            path.write_bytes(initial)

    def test_reject_non_template_and_large_layers(self):
        original = json.loads((self.layout / "blobs" / "sha256" / self.pin[7:]).read_bytes())
        for extra in [dict(mediaType="text/plain"), dict(size=1 << 50),
                      dict(urls=["https://example.org/other"]), dict(digest="../bad")]:
            doc = dict(original, layers=[dict(original["layers"][0], **extra)])
            data = json.dumps(doc).encode()
            with self.assertRaises(ValueError):
                oci._parse(data, oci._sha(data))

    def test_bad_pins_and_names_before_network(self):
        with patch("subprocess.Popen") as proc:
            for repo in ["--help", "x.io/../../tmp", "x.io/r:latest", "user:pass@x.io/name"]:
                with self.assertRaises(ValueError):
                    oci.pull(self.dest, self.ref, repo, self.pin)
            with self.assertRaises(ValueError):
                oci.pull(self.dest, self.ref, "x.io/dev", "latest")
            with self.assertRaises(ValueError):
                oci.push(self.store, self.ref, "0"*64, "x.io/dev", "latest")
            proc.assert_not_called()

    def test_cli_verify(self):
        output = subprocess.check_output([sys.executable, str(Path(__file__).with_name("sentra_machine.py")),
                                          "template-verify", self.store.root, self.ref, self.digest])
        self.assertEqual(json.loads(output), self.receipt)

    @unittest.skipUnless(shutil.which("oras") and shutil.which("docker-registry"),
                         "requires ORAS and Distribution")
    def test_loopback_registry_and_moving_tag(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        config = self.root / "registry.yml"
        config.write_text(f"version: 0.1\nstorage:\n  filesystem:\n    rootdirectory: {self.root}/data\n"
                          f"http:\n  addr: 127.0.0.1:{port}\n")
        with subprocess.Popen(["docker-registry", "serve", str(config)], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as service:
            try:
                for _ in range(100):
                    self.assertIsNone(service.poll())
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=.2):
                            break
                    except OSError:
                        time.sleep(.05)
                else:
                    self.fail("test registry failed to start")
                repo = f"localhost:{port}/test/sandbox"
                first = oci.push(self.store, self.ref, self.digest, repo, "edge")
                self.assertEqual(first["manifest"], self.pin)
                with self.disk.open("ab") as disk:
                    disk.write(b"new generation")
                second = self.store.publish(self.machine, "dev@2")
                moved = oci.push(self.store, "dev@2", second, repo, "edge")
                self.assertNotEqual(moved["manifest"], self.pin)
                self.assertEqual(oci.pull(self.dest, self.ref, repo, self.pin), self.receipt)
                self.assertEqual(self.dest.versions(), {self.ref: self.digest})
            finally:
                service.terminate()
