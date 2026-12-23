# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import tempfile
import unittest
from unittest.mock import Mock, patch

from sentra_project_control import Project
from test_swarm import options


class Projects(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.project = Project(temp.name, "billing")
        self.spec = dict(team=dict(options(), leader="a"), rules="review", memory="private",
                         files={"src/a": {"class": "internal", "allow": ["push"]},
                                "secret": {"class": "restricted", "allow": []}})
        self.project.configure(**self.spec, revision=0)

    def test_access(self):
        with patch("sentra_projects.sync", return_value=[dict(path="src/a", state="copied", source="digest")]) as call:
            for paths in [["secret"], ["src/a", "unknown"]]:
                with self.assertRaises(ValueError):
                    self.project.sync(None, ".", paths, revision=1)
            with self.assertRaises(ValueError):
                self.project.sync(None, ".", ["src/a"], revision=1, direction="pull")
            call.assert_not_called()
            self.project.sync(None, ".", ["src/a"], revision=1)
            call.assert_called_once()
        records = self.project.evidence()
        self.assertEqual(sum(row.get("allowed") is False for row in records), 3)
        self.assertNotIn("secret", str(records))
        self.assertNotIn("private", str(records))

    def test_review_and_revision(self):
        client = Mock()
        client.run_swarm.return_value = dict(trace=[])
        args = client, "run1", "fix"
        first = self.project.run(*args)
        self.project.configure(**self.spec, revision=1)
        with self.assertRaises(ValueError):
            self.project.run(*args, expect=first["review"])
        plan = self.project.run(*args)
        self.project.run(*args, expect=plan["review"])
        self.assertIn("private", client.run_swarm.call_args.kwargs["task"])
        with self.assertRaises(ValueError):
            self.project.run(*args, expect=plan["review"])
        client.run_swarm.assert_called_once()
