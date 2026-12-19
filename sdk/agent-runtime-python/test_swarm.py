# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import json
import os
import sys
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

from sentra_agent import Client
from sentra_swarm import SwarmError

# Tests run `python -m sentra_swarm` in child processes. `unittest discover -s DIR`
# puts DIR on sys.path but the children start in the caller's cwd, so hand them DIR.
os.environ["PYTHONPATH"] = os.pathsep.join(
    filter(None, [str(Path(__file__).resolve().parent), os.environ.get("PYTHONPATH")]))


def send(to, text="hello"):
    return {"messages": [{"to": to, "text": text}]}


def options(names=("a", "b", "c")):
    return dict(deployments={name: str(i) * 64 for i, name in enumerate(names)},
                routes={name: [p for p in names if p != name] for name in names}, user_id="alex")


def inventory(opts):
    return [dict(name=name, version=digest[:12], digest_sha256=digest, manifest={})
            for name, digest in opts["deployments"].items()]


class SwarmTests(unittest.TestCase):
    def setUp(self):
        self.opts = options()
        self.sessions = {}
        self.client = Client()
        self.client.list_agents = Mock(return_value=inventory(self.opts))
        self.client.list_sessions = lambda: list(self.sessions.values())
        self.client.get_session = self.sessions.__getitem__
        self.client.create_session = Mock(side_effect=self.create)
        self.client.result = Mock(side_effect=[send("b"), send("a"), {"final": "done"}])

    def create(self, **row):
        sid = str(uuid4())
        self.sessions[sid] = dict(row, id=sid, status="completed",
                                  agent_version=row["expected_digest_sha256"][:12])
        return self.sessions[sid]

    def execute(self, **kwargs):
        return self.client.run_swarm("trial-1", "a", "private question", **{**self.opts, **kwargs})

    def test_verified_round_trip_and_metadata_only_trace(self):
        result = self.execute()
        self.assertEqual((result["final"], result["messages"], result["rounds"]), ("done", 2, 3))
        self.assertNotIn("private", str(result["trace"]))
        for session in self.sessions.values():
            self.assertEqual(session["start_policy"], "cold-only")
            self.assertEqual(session["user_id"], "alex")
            self.assertEqual(session["expected_digest_sha256"], self.opts["deployments"][session["agent"]])

    def test_invalid_configuration_before_network(self):
        for bad in (dict(max_rounds=True), dict(max_sessions=0), dict(timeout=0), dict(concurrency=17),
                    dict(routes={"a": ["a"], "b": [], "c": []}), dict(user_id="../other"),
                    dict(deployments={"a": "x", "b": "b", "c": "c"})):
            with self.assertRaises(ValueError):
                self.execute(**bad)
        self.client.list_agents.assert_not_called()

    def test_manifest_can_only_narrow_routes(self):
        self.client.list_agents.return_value[0]["manifest"]["may_call"] = []
        with self.assertRaisesRegex(SwarmError, "policy"):
            self.execute()
        self.client.create_session.assert_not_called()

    def test_invalid_output_never_triggers_partial_delivery(self):
        for output in ({"messages": [{"to": "b", "text": "ok"}, {"to": "unknown", "text": "x"}]},
                       {"messages": [{"from": "a", "to": "b", "text": "x"}]}, send("a"),
                       send("b", "☕" * 2000), {"messages": []}, {"state": [], **send("b")}, "bad"):
            self.client.result = Mock(return_value=output)
            with self.assertRaises(SwarmError):
                self.execute()
            self.assertEqual(len(self.sessions), 1)

    def test_indirect_disclosure_denied(self):
        self.opts["routes"]["a"] = ["b"]
        self.client.result.side_effect = [send("b"), send("c")]
        with self.assertRaisesRegex(SwarmError, "denied"):
            self.execute()
        self.assertEqual(len(self.sessions), 2)

    def test_old_state_retains_origins(self):
        # A -> B -> A, then A -> C -> B. B cannot relay A's cached data
        # to a fourth agent that A has not authorized.
        self.opts = options(("a", "b", "c", "d"))
        self.opts["routes"]["a"].remove("d")
        self.client.list_agents.return_value = inventory(self.opts)
        self.client.result.side_effect = [send("b"), dict(send("a"), state="private"),
                                          send("c"), send("b"), send("d")]
        with self.assertRaisesRegex(SwarmError, "denied"):
            self.execute()
        self.assertEqual(len(self.sessions), 5)

    def test_only_leader_finishes(self):
        self.client.result.side_effect = [send("b"), {"final": "premature"}]
        with self.assertRaisesRegex(SwarmError, "final"):
            self.execute()

    def test_limits_stop_before_next_round(self):
        for config in (dict(max_messages=1), dict(max_sessions=1), dict(max_rounds=1)):
            self.client.result = Mock(return_value={"messages": send("b")["messages"] + send("c")["messages"]})
            with self.assertRaisesRegex(SwarmError, "budget"):
                self.execute(**config)
            self.assertEqual(len(self.sessions), 1)

    def test_stop_and_paused_guest(self):
        stop = threading.Event()
        stop.set()
        with self.assertRaisesRegex(SwarmError, "stopped"):
            self.execute(stop=stop)
        self.client.create_session.assert_not_called()
        self.client.get_session = lambda sid: dict(self.sessions[sid], status="running", waiting=True)
        with self.assertRaisesRegex(SwarmError, "attention") as error:
            self.execute()
        self.assertEqual(len(error.exception.trace), 1)
        self.client.result.assert_not_called()

    def test_resume_after_uncertain_start(self):
        def lost(**request):
            self.create(**request)
            raise TimeoutError("private")
        self.client.create_session.side_effect = lost
        with self.assertRaises(SwarmError) as error:
            self.execute()
        self.assertEqual(error.exception.trace[0]["state"], "unknown")
        self.client.create_session.side_effect = self.create
        self.assertEqual(self.execute()["final"], "done")
        self.assertEqual(len(self.sessions), 3)
        with self.assertRaisesRegex(SwarmError, "incomplete"):
            self.client.run_swarm("trial-1", "a", "changed question", **self.opts)
        self.assertEqual(len(self.sessions), 3)

    def test_identity_mismatch_and_deployment_drift(self):
        self.client.get_session = lambda sid: dict(self.sessions[sid], user_id="other")
        with self.assertRaisesRegex(SwarmError, "identity"):
            self.execute()
        self.client.get_session = self.sessions.__getitem__
        self.client.list_agents.return_value[1]["digest_sha256"] = "f" * 64
        with self.assertRaisesRegex(SwarmError, "deployment"):
            self.execute()
        self.assertEqual(len(self.sessions), 1)


class Runtime(BaseHTTPRequestHandler):
    """Loopback runtime stub. Execute the actual example guests under Node."""

    def log_message(self, *args):
        pass

    def reply(self, data, stream=False):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
        self.end_headers()
        raw = json.dumps(data)
        self.wfile.write((("data: " + raw + "\n\n") if stream else raw).encode())

    def do_GET(self):
        sessions = self.server.sessions
        if self.path == "/v1/agents":
            return self.reply({"items": inventory(self.server.opts)})
        if self.path == "/v1/sessions":
            return self.reply({"items": list(sessions.values())})
        sid = self.path.split("/")[3]
        if "/events?" in self.path:
            return self.reply(dict(session_id=sid, seq=1, kind="session.result",
                                   data=self.server.results[sid]), True)
        self.reply(sessions[sid])

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        request = body["request"]
        name = request["agent"]
        pin = self.server.opts["deployments"][name]
        if self.path != "/v1/sessions/verified" or body["expected_digest_sha256"] != pin:
            return self.send_error(412)
        payload = request["input"]
        concurrent = (payload["council"]["phase"] == "vote" if "council" in payload
                      else payload["round"] in (2, 3))
        if "dispatch" in payload:
            concurrent = payload["dispatch"]["phase"] == "quote"
        if concurrent:
            self.server.parallel.wait(timeout=5)
        script = f'import agent from "./{name}.ts"; console.log(JSON.stringify(await agent.run({{input:JSON.parse(process.argv[1])}})))'
        raw = subprocess.check_output(["node", "--input-type=module", "-e", script,
                                       json.dumps(request["input"])], cwd=self.server.folder, timeout=10)
        sid = str(uuid4())
        self.server.results[sid] = json.loads(raw)
        session = dict(request, id=sid, agent_version=pin[:12], status="completed")
        self.server.sessions[sid] = session
        self.reply(session)


@unittest.skipUnless(shutil.which("node"), "requires Node 22.18+")
class GuestIntegration(unittest.TestCase):
    def test_live_guest_exchange_over_local_http_and_sse(self):
        self.run_guests(("swarm-lead", "swarm-copy", "swarm-gate"))

    def test_council_over_local_http_and_sse(self):
        self.run_guests(("council-lead", "council-capacity", "council-risk"))

    def test_dispatch_over_local_http_and_sse(self):
        self.run_guests(("dispatch-lead", "dispatch-economy", "dispatch-express"))

    def test_verification_over_local_http_and_sse(self):
        self.run_guests(("dispatch-lead", "dispatch-economy", "dispatch-express", "dispatch-verifier"))

    def check_verification(self, client, server, folder):
        task = json.dumps(dict(sizeGiB=100, windowSeconds=300))
        policy = dict(max_cost=300, max_seconds=900, prefer="seconds",
                      verification=dict(reviewers=["dispatch-verifier"]))
        team = dict(leader="dispatch-lead", dispatch=policy, **server.opts)
        check = client.check_swarm(**{k: v for k, v in team.items() if k != "user_id"})
        self.assertEqual(check["worst_case"], dict(rounds=6, sessions=7, messages=10))
        result = client.run_swarm("audit", task=task, **team)
        self.assertEqual(result["decision"]["status"], "verified")
        self.assertEqual(result["final"], "dispatch-express estimates 200 s. Fits window.")
        self.assertEqual(len(server.sessions), 7)
        self.assertEqual(result["messages"], 10)
        last = result["trace"][-1]["session_id"]
        evidence = server.sessions[last]["input"]["messages"]
        self.assertEqual(evidence[0]["text"], task)
        self.assertEqual(evidence[3]["text"], result["final"])
        for sid, session in server.sessions.items():
            if sid != last:
                self.assertNotEqual(session["agent"], "dispatch-verifier")
        del server.sessions[last]
        plan = client.run_swarm("audit", task=task, inspect=True, **team)
        self.assertEqual(plan["next_agents"], ["dispatch-verifier"])
        self.assertNotIn("windowSeconds", str(plan))
        resumed = client.run_swarm("audit", task=task, resume_from=plan, **team)
        self.assertEqual(resumed["decision"], result["decision"])
        self.assertEqual(len(server.sessions), 7)

        # A fresh run with a faulty leader must withhold the proposed answer.
        source = folder / "dispatch-lead.ts"
        source.write_text(source.read_text().replace(
            'fits ? "Fits window."', 'fits ? (initial ? "Unverified text." : "Fits window.")'))
        config = folder / "verify.json"
        team.pop("user_id")
        config.write_text(json.dumps(team))
        command = [sys.executable, "-m", "sentra_swarm", str(config),
                   "--run-id", "fault", "--user-id", "alex"]
        env = dict(os.environ, SENTRA_AGENT_TOKEN="loopback-only",
                   SENTRA_AGENT_URL=f"http://127.0.0.1:{server.server_port}")
        for flags in ([], ["--counts-only"]):
            held = subprocess.run(command + flags, env=env, timeout=20,
                                  input=task.encode(), capture_output=True)
            self.assertEqual(held.returncode, 3, held.stderr)
            body = json.loads(held.stdout)
            if flags:
                self.assertEqual(body["tally"]["reject"], 1)
                for hidden in ("dispatch-", "windowSeconds", "alex", "summary", "fault"):
                    self.assertNotIn(hidden, str(body))
            else:
                self.assertIsNone(body["final"])
                self.assertEqual(body["decision"]["status"], "human_review")
                self.assertNotIn("Unverified text", str(body))
        self.assertEqual(len(server.sessions), 14)

        # With explicit correction support, only the leader and reviewer run again.
        policy["verification"]["revisions"] = 1
        corrected = client.run_swarm("fix", task=task, user_id="alex", **team)
        self.assertEqual(corrected["final"], result["final"])
        self.assertEqual(corrected["decision"]["outcome"], "approved")
        self.assertEqual((corrected["rounds"], corrected["messages"]), (8, 15))
        self.assertEqual(len(server.sessions), 23)
        turns = corrected["trace"]
        payloads = [server.sessions[t["session_id"]]["input"] for t in turns]
        self.assertEqual([p["dispatch"]["phase"] for p in payloads],
                         ["brief", "quote", "quote", "award", "work", "review",
                          "verify", "revise", "verify"])
        self.assertEqual(payloads[-2]["state"], payloads[-3]["messages"][2]["text"])
        self.assertEqual(payloads[-2]["messages"][0]["from"], "dispatch-verifier")
        self.assertEqual(payloads[-1]["dispatch"]["revision"], 1)
        self.assertEqual([m["text"] for m in payloads[-1]["messages"][:3]],
                         [m["text"] for m in payloads[-3]["messages"][:3]])
        for turn in turns[-2:]:
            del server.sessions[turn["session_id"]]
        plan = client.run_swarm("fix", task=task, user_id="alex", inspect=True, **team)
        self.assertEqual(plan["next_agents"], ["dispatch-lead"])
        self.assertNotIn("summary differs", str(plan))
        recovered = client.run_swarm("fix", task=task, user_id="alex", resume_from=plan, **team)
        self.assertEqual(recovered["decision"], corrected["decision"])
        self.assertEqual(len(server.sessions), 23)

    def check_dispatch(self, client, server, folder):
        task = json.dumps(dict(sizeGiB=100, windowSeconds=300))
        policy = dict(max_cost=300, max_seconds=900, prefer="seconds")
        team = dict(leader="dispatch-lead", dispatch=policy, **server.opts)
        result = client.run_swarm("transfer", task=task, **team)
        self.assertEqual(result["final"], "dispatch-express estimates 200 s. Fits window.")
        self.assertEqual((result["messages"], result["rounds"]), (6, 5))
        self.assertEqual(len(server.sessions), 6)
        for row in server.sessions.values():
            if row["agent"] == "dispatch-economy":
                self.assertEqual(row["input"]["round"], 2)
                self.assertNotIn("windowSeconds", json.dumps(row["input"]))

        # Simulate a stop after the award and resume only work and review.
        for turn in result["trace"]:
            if turn["round"] >= 4:
                del server.sessions[turn["session_id"]]
        plan = client.run_swarm("transfer", task=task, inspect=True, **team)
        self.assertEqual(plan["next_agents"], ["dispatch-express"])
        self.assertNotIn("windowSeconds", json.dumps(plan))
        resumed = client.run_swarm("transfer", task=task, resume_from=plan, **team)
        self.assertEqual(resumed["decision"], result["decision"])
        self.assertEqual(len(server.sessions), 6)

        config = folder / "team.json"
        team.pop("user_id")
        policy["max_cost"] = 99
        config.write_text(json.dumps(team))
        command = [sys.executable, "-m", "sentra_swarm", str(config),
                   "--run-id", "hold", "--user-id", "alex"]
        env = dict(os.environ, SENTRA_AGENT_TOKEN="loopback-only",
                   SENTRA_AGENT_URL=f"http://127.0.0.1:{server.server_port}")
        held = subprocess.run(command, env=env, timeout=20, input=task.encode(), capture_output=True)
        self.assertEqual(held.returncode, 3, held.stderr)
        self.assertEqual(json.loads(held.stdout)["decision"]["status"], "human_review")
        self.assertEqual(len(server.sessions), 9)

    def run_guests(self, names):
        major, minor = map(int, subprocess.check_output(
            ["node", "-p", "process.versions.node"]).decode().split(".")[:2])
        if (major, minor) < (22, 18):
            self.skipTest("requires Node 22.18+")
        root = Path(__file__).resolve().parents[2]
        with tempfile.TemporaryDirectory() as directory, ThreadingHTTPServer(("127.0.0.1", 0), Runtime) as server:
            server.opts = options(names)
            server.sessions, server.results = {}, {}
            server.parallel = threading.Barrier(2)
            server.folder = directory
            folder = Path(directory)
            (folder / "package.json").write_text('{"type":"module"}')
            sdk = root / "sdk/agent-runtime/src/index.js"
            for name in server.opts["deployments"]:
                source = (root / "examples/merion-agents" / name / "agent.ts").read_text()
                (folder / (name + ".ts")).write_text(source.replace("@zyvor/sentra-agent", sdk.as_uri()))
            thread = threading.Thread(target=server.serve_forever, args=(0.01,))
            thread.start()
            try:
                client = Client(f"http://127.0.0.1:{server.server_port}", timeout=10)
                if "dispatch-verifier" in names:
                    return self.check_verification(client, server, folder)
                if names[0] == "dispatch-lead":
                    return self.check_dispatch(client, server, folder)
                if names[0] == "council-lead":
                    return self.check_council(client, server, folder)
                task = json.dumps(dict(remainingMiB=92160, rateMiBs=128, budgetSeconds=300, overheadSeconds=60))
                for _ in range(2):
                    result = client.run_swarm("cutover", "swarm-lead", task, **server.opts)
                    self.assertEqual(result["final"], "Hold. Transfer 720 s, total downtime 780 s.")
                    self.assertEqual((result["rounds"], result["messages"]), (4, 6))
                    self.assertEqual(len(server.sessions), 6)
                inbox = [s["input"] for s in server.sessions.values() if s["input"]["round"] == 4][0]
                self.assertEqual([m["from"] for m in inbox["messages"]], ["swarm-copy", "swarm-gate"])
                self.assertIsNone(inbox["state"])
                config = folder / "team.json"
                config.write_text(json.dumps(dict(leader="swarm-lead", **{
                    k: server.opts[k] for k in ("deployments", "routes")})))
                command = [sys.executable, "-m", "sentra_swarm", str(config),
                           "--run-id", "cli-test", "--user-id", "alex"]
                env = dict(os.environ, SENTRA_AGENT_TOKEN="loopback-only",
                           SENTRA_AGENT_URL=f"http://127.0.0.1:{server.server_port}")
                output = subprocess.check_output(command, env=env, timeout=20,
                                                 input=task.replace("300", "900").encode())
                self.assertEqual(json.loads(output)["final"],
                                 "Fits the time budget. Transfer 720 s, total downtime 780 s.")
                self.assertEqual(len(server.sessions), 12)

                def inspect_run():
                    return json.loads(subprocess.check_output(
                        command + ["--inspect"], env=env, timeout=20,
                        input=task.replace("300", "900").encode()))

                complete = inspect_run()
                self.assertEqual(complete["status"], "complete")
                self.assertNotIn("Transfer", str(complete))
                # Model a coordinator stopping before the final leader admission.
                last = complete["trace"][-1]["session_id"]
                del server.sessions[last]
                del server.results[last]
                prefix = set(server.sessions)
                plan = inspect_run()
                self.assertEqual(plan["next_agents"], ["swarm-lead"])
                self.assertEqual(set(server.sessions), prefix)
                checkpoint = folder / "plan.json"
                checkpoint.write_text(json.dumps(plan))
                resumed = subprocess.check_output(
                    command + ["--resume-from", str(checkpoint)], env=env, timeout=20,
                    input=task.replace("300", "900").encode())
                self.assertEqual(json.loads(resumed)["final"], json.loads(output)["final"])
                self.assertEqual(len(set(server.sessions) - prefix), 1)
                self.assertEqual(inspect_run()["status"], "complete")
            finally:
                server.shutdown()
                thread.join()

    def check_council(self, client, server, folder):
        policy = {"quorum": 2, "must_support": ["council-risk"], "revisions": 1}
        task = dict(replicas=100, spare=15, canary=20, limit=10)
        for _ in range(2):
            result = client.run_swarm("rollout", "council-lead", json.dumps(task),
                                      council=policy, **server.opts)
            self.assertEqual(result["decision"]["status"], "supported")
            self.assertEqual(json.loads(result["final"])["canary"], 10)
            self.assertEqual([row["tally"]["support"] for row in result["decision"]["history"]], [0, 2])
            self.assertEqual((result["rounds"], result["messages"]), (4, 6))
            self.assertEqual(len(server.sessions), 6)
        config = folder / "team.json"
        plan = client.run_swarm("rollout", "council-lead", json.dumps(task),
                                council=policy, inspect=True, **server.opts)
        self.assertEqual(plan["status"], "complete")
        self.assertNotIn("canary", str(plan))
        # Resume at the revision boundary and run both the proposal and vote.
        for row in plan["trace"]:
            if row["round"] > 2:
                del server.sessions[row["session_id"]]
        plan = client.run_swarm("rollout", "council-lead", json.dumps(task),
                                council=policy, inspect=True, **server.opts)
        resumed = client.run_swarm("rollout", "council-lead", json.dumps(task),
                                   council=policy, resume_from=plan, **server.opts)
        self.assertEqual(resumed["decision"], result["decision"])
        self.assertEqual(len(server.sessions), 6)
        config.write_text(json.dumps(dict(leader="council-lead", council=policy,
                                          deployments=server.opts["deployments"], routes=server.opts["routes"])))
        command = [sys.executable, "-m", "sentra_swarm", str(config),
                   "--run-id", "hold", "--user-id", "alex", "--counts-only"]
        env = dict(os.environ, SENTRA_AGENT_TOKEN="loopback-only",
                   SENTRA_AGENT_URL=f"http://127.0.0.1:{server.server_port}")
        task["spare"] = 0
        held = subprocess.run(command, env=env, timeout=20, input=json.dumps(task).encode(),
                              capture_output=True)
        self.assertEqual(held.returncode, 3, held.stderr)
        summary = json.loads(held.stdout)
        self.assertEqual(summary["status"], "human_review")
        self.assertEqual(summary["history"][-1]["tally"]["challenge"], 2)
        for hidden in ("canary", "council-risk", "alex", "maximum", "spare"):
            self.assertNotIn(hidden, str(summary))
