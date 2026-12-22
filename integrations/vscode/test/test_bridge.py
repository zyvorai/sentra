# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock

from bridge import handle
from sentra_workspace import access, digest


class Integration(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        access(self.root, "dir/work", b"initial")
        self.vm = Mock()

        def execute(argv, stdin):
            argv[-1] = argv[-1].replace("/var/lib/sentra-workspace", str(self.root))
            result = subprocess.run(argv, input=stdin, capture_output=True)
            return dict(code=result.returncode, stdout=result.stdout)

        self.vm.exec.side_effect = execute

    def test_guest_roundtrip(self):
        self.assertEqual(handle(self.vm, dict(op="list")), [["dir", "dir"]])
        self.assertEqual(handle(self.vm, dict(op="list", name="dir")), [["work", "file"]])
        opened = handle(self.vm, dict(op="read", name="dir/work"))
        self.assertEqual(opened["text"], "initial")
        save = dict(op="save", name="dir/work", revision=opened["revision"], text="₹")
        self.assertEqual(handle(self.vm, save), dict(revision=digest("₹".encode())))
        self.assertEqual(handle(self.vm, save), dict(conflict=True))
        self.assertEqual(access(self.root, "dir/work"), "₹".encode())

    def test_invalid_inputs(self):
        for name in ["..", "/file", ".env"]:
            with self.assertRaises(ValueError):
                handle(self.vm, dict(op="read", name=name))
        self.vm.exec.assert_not_called()
        access(self.root, "binary", bytes(12))
        with self.assertRaises(ValueError):
            handle(self.vm, dict(op="read", name="binary"))
        self.vm.exec.return_value = None
        self.vm.exec.side_effect = None
        self.vm.exec.return_value = dict(code=0, stdout='[["../unsafe","file"]]')
        with self.assertRaises(ValueError):
            handle(self.vm, dict(op="list"))

    def test_checkpoint(self):
        handle(self.vm, dict(op="checkpoint", name="before"))
        self.vm.checkpoint.assert_called_once_with("before")
