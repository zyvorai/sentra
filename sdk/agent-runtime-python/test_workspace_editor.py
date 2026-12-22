# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import os
import tempfile
import unittest
from pathlib import Path

from sentra_workspace import access, browse, digest, LIMIT


class WorkspaceEditor(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        access(self.root, "src/file", b"abc")

    def test_directory_filter(self):
        root = self.root
        (root / "link").symlink_to(root / "src")
        (root / ".hidden").touch()
        (root / "large").write_bytes(bytes(LIMIT + 1))
        (root / "hard").touch()
        os.link(root / "hard", root / "other")
        os.mkfifo(root / "pipe")
        (root / "regular").touch()
        self.assertEqual(browse(root, ""), [["src", "dir"], ["regular", "file"]])
        self.assertEqual(browse(root, "src"), [["file", "file"]])
        with self.assertRaises(OSError):
            browse(root, "link")
        for name in ["../", ".hidden", "/src", "src/.."]:
            with self.assertRaises(ValueError):
                browse(root, name)

    def test_limit(self):
        for n in range(256):
            (self.root / str(n)).touch()
        with self.assertRaises(ValueError):
            browse(self.root, "")

    def test_edit_constraints(self):
        with self.assertRaises(ValueError):
            access(self.root, "missing", b"x", edit=True)
        self.assertIsNone(access(self.root, "missing/file", b"x", edit=True))
        self.assertFalse((self.root / "missing").exists())
        access(self.root, "src/file", b"changed", digest(b"abc"), edit=True)
        with self.assertRaises(ValueError):
            access(self.root, "src/file", b"x", digest(b"abc"), edit=True)
        (self.root / "src/file").chmod(0o755)
        with self.assertRaises(ValueError):
            access(self.root, "src/file", b"x", digest(b"changed"), edit=True)
        self.assertEqual(access(self.root, "src/file"), b"changed")
