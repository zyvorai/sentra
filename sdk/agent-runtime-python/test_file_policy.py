# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import shutil
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from sentra_file_policy import binding, evidence
from sentra_machine import Machine
from sentra_projects import remote
from sentra_project_control import Project
from test_swarm import options


class ManagedFiles(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home / "vm"
        self.root.mkdir(mode=0o700)
        shutil.copy(Path(__file__).with_name("Sentrafile"), self.root)
        (self.root / "disk.qcow2").write_bytes(b"QFI\xfb" + struct.pack(">I", 3) + bytes(96))
        self.machine = Machine(self.root)
        self.project = Project(self.home, "lab")
        self.spec = dict(team=dict(options(), leader="a"), rules="review", memory="",
                         files={"src/read": {"class": "internal", "allow": ["pull"]},
                                "src/write": {"class": "internal", "allow": ["push"]},
                                "secret": {"class": "restricted", "allow": []}})
        self.project.configure(**self.spec, revision=0)
        self.pin = self.project.bind(self.machine, revision=1)
        self.machine = Machine(self.root)
        self.machine.exec = Mock()

    def test_batch_preflight_and_review(self):
        with patch("sentra_workspace.access") as read:
            with self.assertRaises(PermissionError):
                self.machine.sync(self.home, ["src/write", "secret"], apply=True)
            with self.assertRaises(PermissionError):
                self.machine.review(self.home, ["src/read", "other"], preview=True)
            read.assert_not_called()
        self.machine.exec.assert_not_called()
        events = evidence(self.root)
        self.assertEqual([e["allowed"] for e in events], [True, False, False, True])
        self.assertNotIn("secret", str(events))
        self.assertEqual(evidence(self.root, after=3), events[3:])

    def test_editor_and_listing(self):
        for op, path in [("get","src/write"), ("put","src/read"), ("edit","src/read"),
                         ("digest","unknown"), ("list","private"), ("get","secret")]:
            with self.assertRaises(PermissionError):
                remote(self.machine, op, path)
        self.machine.exec.assert_not_called()
        self.machine.exec.return_value = dict(code=0, stdout=json.dumps(
            [["src","dir"], ["src","file"], ["private","dir"], ["secret","file"]]))
        self.assertEqual(remote(self.machine, "list", ""), [["src", "dir"]])
        self.machine.exec.return_value = dict(code=0, stdout=json.dumps(
            [["read","file"], ["write","file"], ["hidden","file"]]))
        self.assertEqual(remote(self.machine, "list", "src"), [["read","file"]])
        self.machine.exec.return_value = dict(code=0, stdout='"YQ=="')
        self.assertEqual(remote(self.machine, "get", "src/read"), "YQ==")

    def test_pull_does_not_allow_publication(self):
        from sentra_git import publish
        with patch("sentra_git._api") as api, self.assertRaises(PermissionError):
            publish(self.machine, self.home, ["src/read"], repo="owner/repo",
                    base="main", branch="sentra/check", title="PR", description="test")
        api.assert_not_called()
        self.assertEqual(evidence(self.root)[0]["action"], "publish")

    def test_rotation(self):
        self.project.configure(**dict(self.spec, files={}), revision=1)
        with self.assertRaises(ValueError):
            self.project.bind(self.machine, revision=2, previous="stale")
        self.assertEqual(binding(self.root)["pin"], self.pin)
        self.project.bind(self.machine, revision=2, previous=self.pin)
        with self.assertRaises(PermissionError):
            remote(self.machine, "get", "src/read")

    def test_export_refused(self):
        with self.assertRaisesRegex(ValueError, "cannot export"):
            self.machine.export(self.home / "disk.sentra")
        self.assertFalse((self.home / "disk.sentra").exists())

    def test_unsafe_storage(self):
        (self.root / ".sentra-files.sqlite").chmod(0o644)
        with self.assertRaises(PermissionError):
            remote(self.machine, "get", "src/read")
        self.machine.exec.assert_not_called()
