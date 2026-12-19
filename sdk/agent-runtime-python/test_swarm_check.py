# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import ThreadingHTTPServer
from unittest.mock import Mock

from sentra_agent import Client
from sentra_swarm import SwarmError
from test_swarm import Runtime, inventory, options


class TeamCheck(unittest.TestCase):
    def setUp(self):
        self.config = options()
        del self.config["user_id"]
        self.client = Client()
        self.client._request = Mock(return_value={"items": inventory(self.config)})

    def test_only_reads_live_deployments(self):
        result = self.client.check_swarm(leader="a", council={"revisions": 1}, **self.config)
        self.assertEqual(result["worst_case"], {"rounds": 4, "sessions": 6, "messages": 6})
        self.assertEqual(result["routes"], 6)
        self.client._request.assert_called_once_with("GET", "agents")

    def test_routes_cannot_bypass_origin_policy_by_using_an_intermediary(self):
        self.config["routes"]["a"].remove("b")
        self.config["routes"]["c"].remove("a")
        result = self.client.check_swarm(leader="a", **self.config)
        self.assertEqual(result["unreachable"], ["b"])
        self.assertEqual(result["no_reply"], ["c"])

    def test_validates_budgets_before_accessing_runtime(self):
        with self.assertRaises(ValueError):
            self.client.check_swarm(leader="a", max_messages=5, council={"revisions": 1}, **self.config)
        self.client._request.assert_not_called()

    def test_drift_and_policy_changes_fail_closed(self):
        for change in [{"digest_sha256": "f" * 64}, {"manifest": {"may_call": []}}]:
            agents = inventory(self.config)
            agents[0].update(change)
            self.client._request.return_value = {"items": agents}
            with self.assertRaises(SwarmError):
                self.client.check_swarm(leader="a", **self.config)

    def test_cli_rejects_duplicate_keys_and_missing_launch_identity(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "config.json"
            path.write_text('{"leader":"a","leader":"b"}')
            for args in (["--check"], [], ["--run-id", "x", "--check"]):
                result = subprocess.run([sys.executable, "-m", "sentra_swarm", str(path), *args],
                                        capture_output=True, timeout=5)
                self.assertEqual(result.returncode, 2)

    @unittest.skipUnless(shutil.which("node"), "requires Node 22.18+")
    def test_console_exports_against_cli(self):
        major, minor = map(int, subprocess.check_output(
            ["node", "-p", "process.versions.node"]).decode().split(".")[:2])
        if (major, minor) < (22, 18):
            self.skipTest("requires Node 22.18+")
        source = Path(__file__).resolve().parents[2] / "web/src/lib/swarmBuilder.ts"
        script = """
          const { preset, dispatchPreset, verifiedPreset, recheck } = require(process.argv[1])
          const draft = process.argv[2] === 'verified' ? verifiedPreset() :
            process.argv[2] === 'dispatch' ? dispatchPreset() : preset(process.argv[2] === 'council')
          const agents = draft.members.map((name, i) => ({
            name, version: String(i).repeat(12), digest_sha256: String(i).repeat(64), manifest: {}
          }))
          const { importTeam } = require(require('node:path').join(
            require('node:path').dirname(process.argv[1]), 'swarmImport.ts'))
          const saved = recheck(draft, agents, agents)
          const restored = recheck(importTeam(saved), agents, agents)
          if (saved !== restored) throw new Error('Team changed after import')
          process.stdout.write(restored)
        """
        with ThreadingHTTPServer(("127.0.0.1", 0), Runtime) as server, tempfile.TemporaryDirectory() as folder:
            server.sessions = {}
            thread = threading.Thread(target=server.serve_forever, args=(0.01,))
            thread.start()
            try:
                env = dict(os.environ, SENTRA_AGENT_URL=f"http://127.0.0.1:{server.server_port}",
                           SENTRA_AGENT_TOKEN="loopback-only")
                path = Path(folder) / "team.json"
                cmd = [sys.executable, "-m", "sentra_swarm", str(path), "--check"]
                for mode, names in [
                    ("verified", ("dispatch-lead", "dispatch-economy", "dispatch-express", "dispatch-verifier")),
                    ("dispatch", ("dispatch-lead", "dispatch-economy", "dispatch-express")),
                    ("swarm", ("swarm-lead", "swarm-copy", "swarm-gate")),
                    ("council", ("council-lead", "council-capacity", "council-risk")),
                ]:
                    server.opts = options(names)
                    path.write_bytes(subprocess.check_output(["node", "-e", script, str(source), mode]))
                    result = subprocess.run(cmd, capture_output=True, env=env, timeout=5, check=True)
                    summary = json.loads(result.stdout)
                    self.assertEqual(summary["mode"], "dispatch" if mode == "verified" else mode)
                    self.assertEqual(summary["agents"], len(names))
                    self.assertEqual(summary["routes"], len(names) * (len(names) - 1))
                    if mode == "verified":
                        self.assertEqual(summary["worst_case"], dict(rounds=8, sessions=9, messages=15))
                        self.assertEqual(summary["policy"]["verification"], dict(
                            reviewers=["dispatch-verifier"], required=["dispatch-verifier"],
                            quorum=1, revisions=1))
                    if mode == "swarm":
                        missing = json.loads(path.read_bytes())
                        missing["routes"][names[0]] = []
                        path.write_text(json.dumps(missing))
                        result = subprocess.run(cmd, capture_output=True, env=env, timeout=5)
                        self.assertEqual(result.returncode, 4)
                self.assertFalse(server.sessions)
            finally:
                server.shutdown()
                thread.join()
