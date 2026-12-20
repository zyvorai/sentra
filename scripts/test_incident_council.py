# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Run the real swarm router and JS deployment bundles with an in-memory transport."""
import json
from pathlib import Path
import subprocess
import sys
import unittest
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "sdk/agent-runtime-python"))
from sentra_agent import Client

PACKS = ROOT / "examples/merion-agents"
NODE = """
import { bundlePack } from './sdk/agent-runtime/src/pack.js'
import { readFileSync } from 'node:fs'
const pack = await bundlePack(process.argv[1])
const body = JSON.parse(pack.deploy_json)
const mod = await import('data:text/javascript;base64,' + body.bundle_base64)
console.log(JSON.stringify(await mod.default.run({input:JSON.parse(readFileSync(0, 'utf8'))})))
"""


class IncidentTrial(unittest.TestCase):
    def test_revision_and_hold(self):
        config = json.loads((PACKS / "incident-lead/team.json").read_text())
        sample = json.loads((PACKS / "incident-lead/example.json").read_text())
        client = Client()
        sessions = {}
        inventory = []
        for i, name in enumerate(config["deployments"]):
            digest = str(i) * 64
            config["deployments"][name] = digest
            manifest = json.loads((PACKS / name / "pack.json").read_text())["manifest"]
            inventory.append(dict(name=name, version=digest[:12], digest_sha256=digest, manifest=manifest))

        def start(**row):
            sid = str(uuid4())
            sessions[sid] = dict(row, id=sid, status="completed", agent_version=row["expected_digest_sha256"][:12])
            return sessions[sid]

        def reply(sid, **kwargs):
            session = sessions[sid]
            return json.loads(subprocess.check_output(
                ["node", "--input-type=module", "-e", NODE, str(PACKS / session["agent"])],
                input=json.dumps(session["input"]), text=True, cwd=ROOT, timeout=30))

        client.list_agents = lambda: inventory
        client.list_sessions = lambda: list(sessions.values())
        client.get_session = sessions.__getitem__
        client.create_session = start
        client.result = reply
        run = client.run_swarm("review", task=json.dumps(sample), user_id="operator", **config)
        self.assertEqual(run["decision"]["status"], "supported")
        self.assertEqual(json.loads(run["final"])["choice"], 1)
        self.assertEqual(len(sessions), 8)
        sample["options"][1]["accessReviewed"] = False
        hold = client.run_swarm("hold", task=json.dumps(sample), user_id="operator", **config)
        self.assertEqual(hold["decision"]["status"], "human_review")
        self.assertIsNone(hold["final"])


if __name__ == "__main__":
    unittest.main()
