# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Exercise the console rehearsal against the SDK router without a runtime."""
import json
from pathlib import Path
import random
import shutil
import subprocess
import unittest

from sentra_swarm import _route, SwarmError


def scenario(rng):
    names = list("abcd")
    edges = [f"{a}:{b}" for a in names for b in names if a != b and rng.random() < 0.85]
    budget = dict(max_rounds=8, max_sessions=32, max_messages=64)
    draft = dict(leader="a", members=names, edges=edges, budget=budget)
    routes = {a: {b for b in names if f"{a}:{b}" in edges} for a in names}
    inboxes = {"a": [{"origins": []}]}
    states = {}
    steps = []
    frames = []
    sessions = messages = 0
    for number in range(1, 8):
        turns = []
        sessions += len(inboxes)
        for sender, inbox in sorted(inboxes.items()):
            remembered = states[sender][1] if sender in states else set()
            origins = {sender}.union(remembered, *(row["origins"] for row in inbox))
            turns.append(dict(agent=sender, received=len(inbox), origins=sorted(origins),
                              remembered=sorted(remembered)))
        frames.append(dict(turns=turns, usage=dict(rounds=number, sessions=sessions, messages=messages)))
        if number == 7:
            break
        step = dict(messages=[], retain=[], finish=False)
        steps.append(step)
        outputs = []
        for sender in sorted(inboxes):
            result = {"messages": []}
            if rng.random() < 0.5:
                result["state"] = "remember"
                step["retain"].append(sender)
            peers = [name for name in names if name != sender]
            for to in rng.sample(peers, rng.choice([1, 1, 2])):
                count = rng.choice([1, 1, 2, 3])
                step["messages"].append({"from": sender, "to": to, "count": count})
                result["messages"].extend([dict(to=to, text="example")] * count)
            outputs.append((sender, result))
        try:
            inboxes, _, sent, states = _route(outputs, inboxes, routes, "a", 64 - messages, [], states)
        except SwarmError:
            return draft, steps, frames, True
        messages += sent
    return draft, steps, frames, False


@unittest.skipUnless(shutil.which("node"), "requires Node 22.18+")
class RehearsalTests(unittest.TestCase):
    def test_router_parity(self):
        major, minor = map(int, subprocess.check_output(
            ["node", "-p", "process.versions.node"]).decode().split(".")[:2])
        if (major, minor) < (22, 18):
            self.skipTest("requires Node 22.18+")
        source = Path(__file__).resolve().parents[2] / "web/src/lib/swarmRehearsal.ts"
        rng = random.Random(17)
        cases = [scenario(rng) for _ in range(200)]
        script = """
          const { rehearse } = require(process.argv[1])
          const cases = JSON.parse(require('node:fs').readFileSync(0, 'utf8'))
          process.stdout.write(JSON.stringify(cases.map(([team, steps]) => {
            const result = rehearse(team, steps)
            return [result.frames, result.errors.length > 0]
          })))
        """
        payload = json.dumps([[draft, steps] for draft, steps, _, _ in cases]).encode()
        actual = json.loads(subprocess.check_output(["node", "-e", script, str(source)],
                                                    input=payload, timeout=30))
        self.assertEqual(len(actual), len(cases))
        for index, (_, _, frames, blocked) in enumerate(cases):
            with self.subTest(index=index):
                self.assertEqual(actual[index], [frames, blocked])
