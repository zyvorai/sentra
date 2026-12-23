# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import base64
import tempfile
import unittest
from unittest.mock import patch

from sentra_git import publish


class Git(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = temp.name
        self.writes = []
        self.base = "a"*40
        self.guest = b"hello\n"
        api = patch("sentra_git._api", side_effect=self.call)
        remote = patch("sentra_review.remote", side_effect=lambda *a: base64.b64encode(self.guest).decode())
        for mock in (remote, api):
            mock.start()
            self.addCleanup(mock.stop)

    def call(self, path, body=None):
        if body is not None:
            self.writes.append(body)
            if path.endswith("pulls"):
                return dict(head=dict(sha="c"*40), base=dict(sha=self.base), html_url="example")
            return dict(sha="c"*40)
        if "/commits/" in path:
            return dict(tree=dict(sha="b"*40))
        if "/trees/" in path:
            return dict(truncated=False, tree=[])
        return dict(object=dict(sha=self.base))

    def publish(self, expect=None):
        return publish(None, self.root, ["src/file"], repo="org/repo", base="main",
                       branch="sentra/change", title="Title", description="Body", expect=expect)

    def test_publish(self):
        plan = self.publish()
        self.assertEqual(self.writes, [])
        result = self.publish(plan["review"])
        self.assertEqual(result["commit"], "c"*40)
        self.assertTrue(self.writes[-1]["draft"])
        self.assertEqual(self.writes[0]["tree"][0]["content"], "hello\n")

    def test_stale(self):
        plan = self.publish()
        self.guest = b"other"
        with self.assertRaises(ValueError):
            self.publish(plan["review"])
        self.assertEqual(self.writes, [])
