# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Round-based agent messaging over verified Sentra sessions."""

from concurrent.futures import ThreadPoolExecutor
import re
import time
from uuid import UUID

from sentra_dispatch import Dispatch, DispatchError, dispatch_counts
from sentra_batch import _match, _same
from sentra_council import Council, CouncilError, counts_only


class SwarmError(RuntimeError):
    """A stopped conversation. Trace entries never include messages or results."""

    def __init__(self, reason, trace=()):
        super().__init__(reason)
        self.trace = list(trace)


def _text(value, limit):
    if not isinstance(value, str) or not value.strip():
        return False
    try:
        return len(value.encode("utf-8")) <= limit
    except UnicodeError:
        return False


def _name(value, limit=64):
    return (isinstance(value, str) and 1 <= len(value) <= limit
            and re.fullmatch(r"[a-z0-9][a-z0-9._-]*", value) and ".." not in value)


def _check_routes(client, deployments, routes):
    records = {}
    for record in client.list_agents():
        name = record["name"]
        if name in deployments:
            if name in records:
                raise SwarmError("ambiguous deployment")
            records[name] = record
    for name, digest in deployments.items():
        record = records.get(name, {})
        if record.get("digest_sha256") != digest or record.get("version") != digest[:12]:
            raise SwarmError("deployment unavailable or changed")
        manifest = record.get("manifest")
        if not isinstance(manifest, dict):
            raise SwarmError("deployment manifest unavailable")
        allowed = manifest.get("may_call")
        if allowed is not None and (not isinstance(allowed, list)
                                    or not routes[name].issubset(allowed)):
            raise SwarmError("route forbidden by deployment policy")


def _route(outputs, inboxes, routes, leader, budget, trace, states):
    """Validate every output before dispatching any message from this round."""
    pending = {}
    next_states = states.copy()
    final = None
    sent = 0
    for sender, result in outputs:
        if not isinstance(result, dict):
            raise SwarmError("expected a swarm reply", trace)
        if set(result) == {"final"}:
            if sender != leader or not _text(result["final"], 16384):
                raise SwarmError("invalid final answer", trace)
            final = result["final"]
            continue
        messages = result.get("messages")
        if set(result) - {"messages", "state"} or not isinstance(messages, list):
            raise SwarmError("expected a messages array", trace)
        # A summary can carry data from any input, even if the agent omits attribution.
        origins = {sender}
        for incoming in inboxes[sender]:
            origins.update(incoming["origins"])
        if sender in states:
            origins.update(states[sender][1])
        if "state" in result:
            if not _text(result["state"], 4096):
                raise SwarmError("invalid private turn state", trace)
            next_states[sender] = (result["state"], frozenset(origins))
        else:
            next_states.pop(sender, None)
        for message in messages:
            sent += 1
            if sent > budget:
                raise SwarmError("message budget exceeded", trace)
            if (not isinstance(message, dict) or set(message) != {"to", "text"}
                    or not _text(message["text"], 4096)):
                raise SwarmError("invalid outbound message", trace)
            recipient = message["to"]
            if (not isinstance(recipient, str) or recipient not in routes[sender]
                    or any(recipient != origin and recipient not in routes[origin]
                           for origin in origins)):
                raise SwarmError("message route denied", trace)
            mailbox = pending.setdefault(recipient, [])
            if len(mailbox) >= 16:
                raise SwarmError("recipient inbox full", trace)
            mailbox.append({"from": sender, "text": message["text"], "origins": sorted(origins)})
    if final is not None and pending:
        raise SwarmError("final answer conflicts with outstanding messages", trace)
    if final is None and not pending:
        raise SwarmError("swarm stopped without a final answer", trace)
    return pending, final, sent, next_states


def _prepare(leader, deployments, routes, council, dispatch, max_rounds, max_sessions,
             max_messages, concurrency, timeout, task=None):
    limits = [(max_rounds, 32), (max_sessions, 128), (max_messages, 512),
              (concurrency, 16), (timeout, 86400)]
    if any(type(n) is not int or not 1 <= n <= limit for n, limit in limits):
        raise ValueError("invalid swarm limits")
    if (not isinstance(deployments, dict) or not 2 <= len(deployments) <= 16
            or not _name(leader) or leader not in deployments
            or not isinstance(routes, dict) or routes.keys() != deployments.keys()):
        raise ValueError("provide 2–16 pinned agents and a route list for each")
    deployments = dict(deployments)
    for name, pin in deployments.items():
        peers = routes[name]
        if (not _name(name) or not isinstance(pin, str) or not re.fullmatch("[0-9a-f]{64}", pin)
                or not isinstance(peers, list) or len(peers) > 15
                or any(not _name(peer) or peer == name or peer not in deployments for peer in peers)
                or len(set(peers)) != len(peers)):
            raise ValueError("invalid deployment or route")
    routes = {name: frozenset(peers) for name, peers in routes.items()}
    panel = None
    if council is not None:
        panel = Council(leader, deployments, routes, council, max_rounds, max_sessions, max_messages)
    broker = None
    if dispatch is not None:
        if panel:
            raise ValueError("choose either council or dispatch")
        broker = Dispatch(leader, deployments, routes, dispatch, max_rounds, max_sessions, max_messages, task)
    return deployments, routes, panel, broker


def check_swarm(client, leader, *, deployments, routes, council=None, dispatch=None, max_rounds=8,
                max_sessions=32, max_messages=64, concurrency=4, timeout=300):
    """Read the live deployment inventory without inspecting or starting any session."""
    deployments, routes, panel, broker = _prepare(
        leader, deployments, routes, council, dispatch, max_rounds,
        max_sessions, max_messages, concurrency, timeout)
    try:
        _check_routes(client, deployments, routes)
    except SwarmError:
        raise
    except Exception:
        raise SwarmError("cannot verify deployment inventory") from None
    # Every descendant of the operator task carries the leader as an origin.
    # Even an indirect delivery needs a leader-to-recipient route.
    others = set(deployments) - {leader}
    unreachable = others - routes[leader]
    no_reply = sorted(name for name in others if leader not in routes[name])
    summary = dict(mode="council" if panel else "swarm", agents=len(deployments),
                   routes=sum(map(len, routes.values())), unreachable=sorted(unreachable),
                   no_reply=no_reply, limits=dict(rounds=max_rounds, sessions=max_sessions,
                   messages=max_messages, concurrency=concurrency, timeout=timeout))
    if panel:
        cycles = panel.policy["revisions"] + 1
        summary["worst_case"] = dict(rounds=2 * cycles, sessions=len(deployments) * cycles,
                                     messages=len(others) * (2 * cycles - 1))
    if broker:
        summary.update(mode="dispatch", worst_case=broker.worst_case, policy=broker.policy)
    return summary


class _History:
    """Replay only intact rounds. Check inventory again at each write boundary."""

    def __init__(self, client, run_id, user_id, limits, team, trace):
        self.client = client
        self.prefix = f"swarm:{run_id}:"
        self.trace = trace
        self.context = dict(format="sentra.recovery.v1", run_id=run_id, user_id=user_id,
                            limits=limits, team=team)
        self.expected = {}
        self.records = self.inventory()
        if not self.records:
            raise SwarmError("no recorded swarm sessions")
        self.last = max(self.records)

    def inventory(self):
        found = {}
        seen = set()
        try:
            rows = self.client.list_sessions()
            if not isinstance(rows, list):
                raise ValueError
            for row in rows:
                key = row.get("request_id") or ""
                if not key.startswith(self.prefix):
                    continue
                raw, agent = key[len(self.prefix):].split(":")
                number = int(raw)
                sid = row["id"]
                if (str(number) != raw or not 1 <= number <= self.context["limits"]["rounds"]
                        or agent not in self.context["team"]["deployments"]
                        or row["agent"] != agent or row.get("user_id") != self.context["user_id"]
                        or str(UUID(sid)) != sid or sid in seen
                        or agent in found.setdefault(number, {})
                        or len(seen) >= self.context["limits"]["sessions"]):
                    raise ValueError
                seen.add(sid)
                found[number][agent] = row
        except Exception:
            raise SwarmError("cannot verify swarm inventory", self.trace) from None
        return found

    def replay(self, number, requests):
        rows = self.records.get(number, {})
        if rows.keys() != {req["agent"] for req in requests}:
            raise SwarmError("missing or unexpected recorded turns", self.trace)
        outcomes = []
        for req in requests:
            row = rows[req["agent"]]
            if not _match(req, row):
                raise SwarmError("recorded turn does not match", self.trace)
            outcomes.append(dict(agent=req["agent"], session_id=row["id"], state="existing"))
        return outcomes

    def checkpoint(self, number, sent, recipients):
        if number < self.last:
            raise SwarmError("recorded sessions after final answer", self.trace)
        live = self.inventory()
        if sum(map(len, live.values())) != len(self.trace):
            raise SwarmError("swarm inventory changed", self.trace)
        for turn in self.trace:
            row = live.get(turn["round"], {}).get(turn["agent"], {})
            sid = turn["session_id"]
            if (row.get("id") != sid or row.get("status") != "completed"
                    or not _match(self.expected[sid], row)):
                raise SwarmError("swarm history changed", self.trace)
        return dict(self.context, status="ready" if recipients else "complete",
                    rounds=number, messages=sent, trace=list(self.trace),
                    next_agents=sorted(recipients))


_START = object()


def run_swarm(client, run_id, leader, task, *, deployments, routes, user_id,
              max_rounds=8, max_sessions=32, max_messages=64, concurrency=4,
              timeout=300, stop=None, council=None, dispatch=None, inspect=False, resume_from=_START):
    """Use inspect=True to read history or resume_from=<snapshot> to continue it."""
    if not _name(run_id, 48) or not _name(user_id, 32) or not _text(task, 4096):
        raise ValueError("invalid swarm ID, user ID or task")
    deployments, routes, panel, broker = _prepare(
        leader, deployments, routes, council, dispatch, max_rounds,
        max_sessions, max_messages, concurrency, timeout, task)
    deadline = time.monotonic() + timeout
    trace = []
    sent = 0
    states = {}
    inboxes = {leader: [{"from": None, "text": task, "origins": []}]}

    def check():
        if stop is not None and stop.is_set():
            raise SwarmError("swarm stopped", trace)
        if time.monotonic() >= deadline:
            raise SwarmError("swarm deadline reached", trace)

    if type(inspect) is not bool or (resume_from is not _START and
            (inspect or not isinstance(resume_from, dict))):
        raise ValueError("provide either inspect=True or a recovery snapshot")
    history = None
    if inspect or resume_from is not _START:
        check()
        limits = dict(rounds=max_rounds, sessions=max_sessions, messages=max_messages)
        team = dict(leader=leader, deployments=deployments,
                    routes={k: sorted(v) for k, v in routes.items()},
                    council=panel.policy if panel else None)
        if broker:
            team["dispatch"] = broker.policy
        history = _History(client, run_id, user_id, limits, team, trace)

    def finish(result):
        if history:
            snapshot = history.checkpoint(result["rounds"], sent, [])
            if inspect:
                return snapshot
            if resume_from is not _START and not _same(snapshot, resume_from):
                raise SwarmError("stale recovery snapshot", trace)
        return result

    def receive(turn):
        check()
        return turn["agent"], client.result(turn["session_id"], max_event_bytes=262144)

    for number in range(1, max_rounds + 1):
        check()
        if len(trace) + len(inboxes) > max_sessions:
            raise SwarmError("session budget exceeded", trace)
        try:
            _check_routes(client, deployments, routes)
        except Exception as exc:
            reason = str(exc) if isinstance(exc, SwarmError) else "cannot verify deployment inventory"
            raise SwarmError(reason, trace) from None
        requests = []
        for agent, messages in sorted(inboxes.items()):
            payload = {"protocol": "sentra.swarm.v1", "run_id": run_id, "round": number,
                       "agent": agent, "leader": leader, "peers": sorted(routes[agent]),
                       "messages": messages, "state": states[agent][0] if agent in states else None}
            if panel:
                payload["council"] = panel.envelope(number)
            if broker:
                payload["dispatch"] = broker.envelope(number)
            requests.append(dict(agent=agent, input=payload, user_id=user_id,
                                 request_id=f"swarm:{run_id}:{number}:{agent}",
                                 expected_digest_sha256=deployments[agent], start_policy="cold-only"))
        check()
        if history and number <= history.last:
            outcomes = history.replay(number, requests)
        else:
            if history:
                snapshot = history.checkpoint(number - 1, sent, inboxes)
                if inspect:
                    return snapshot
                if resume_from is not _START:
                    if not _same(snapshot, resume_from):
                        raise SwarmError("stale recovery snapshot", trace)
                    resume_from = _START
                check()
            try:
                outcomes = client.submit_batch(requests, concurrency=concurrency, stop=stop,
                                               require_verified=True)
            except Exception:
                raise SwarmError("swarm admission unconfirmed", trace) from None
        turns = [dict(round=number, agent=row["agent"], session_id=row["session_id"],
                      state=row["state"], received=len(inboxes[row["agent"]])) for row in outcomes]
        trace.extend(turns)
        if len(turns) != len(requests) or any(t["state"] not in ("accepted", "existing") for t in turns):
            raise SwarmError("swarm admission incomplete", trace)
        if history:
            by_agent = {req["agent"]: req for req in requests}
            for turn in turns:
                history.expected[turn["session_id"]] = by_agent[turn["agent"]]
        # Poll first so a paused guest does not occupy a streaming worker indefinitely.
        waiting = {turn["agent"]: turn for turn in turns}
        try:
            while waiting:
                for agent, turn in list(waiting.items()):
                    check()
                    sid = str(UUID(turn["session_id"]))
                    session = client.get_session(sid)
                    if (session["id"] != sid or session["agent"] != agent
                            or session.get("user_id") != user_id
                            or session.get("agent_version") != deployments[agent][:12]
                            or session.get("request_id") != f"swarm:{run_id}:{number}:{agent}"):
                        raise SwarmError("session identity changed", trace)
                    if history and not _match(history.expected[sid], session):
                        raise SwarmError("session input changed", trace)
                    if history and number <= history.last and session["status"] != "completed":
                        status = session["status"]
                        turn["state"] = status if status in (
                            "failed", "expired", "cancelled", "hibernating", "hibernated"
                        ) else "waiting" if session.get("waiting") else "pending"
                        raise SwarmError("recorded turn is unfinished", trace)
                    turn["state"] = session["status"]
                    if session["status"] in ("failed", "expired", "cancelled"):
                        raise SwarmError("agent turn failed", trace)
                    if session["status"] == "completed":
                        del waiting[agent]
                    elif session.get("waiting") or session["status"] in ("hibernating", "hibernated"):
                        raise SwarmError("agent turn needs attention", trace)
                if waiting:
                    time.sleep(min(0.25, max(0, deadline - time.monotonic())))
            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                outputs = list(pool.map(receive, turns))
        except SwarmError:
            raise
        except Exception:
            raise SwarmError("agent result unavailable", trace) from None
        check()
        if panel:
            try:
                if number % 2:
                    outputs = panel.propose(outputs)
                else:
                    outputs, decision = panel.vote(outputs)
                    if decision:
                        answer = panel.proposals[-1] if decision["status"] == "supported" else None
                        return finish(dict(final=answer, decision=decision, messages=sent,
                                    rounds=number, trace=trace))
            except CouncilError as exc:
                raise SwarmError(str(exc), trace) from None
        if broker:
            try:
                outputs = broker.advance(number, outputs)
            except DispatchError as exc:
                raise SwarmError(str(exc), trace) from None
            if outputs is None:
                return finish(dict(final=broker.answer, decision=broker.decision(), rounds=number,
                                   messages=sent, trace=trace))
        inboxes, final, count, states = _route(
            outputs, inboxes, routes, leader, max_messages - sent, trace, states)
        sent += count
        if final is not None:
            result = dict(final=final, messages=sent, rounds=number, trace=trace)
            if broker:
                result["decision"] = broker.decision()
            return finish(result)
    raise SwarmError("round budget exceeded", trace)


def main():
    """Run an explicitly configured conversation. Read the task from stdin."""
    import argparse
    import json
    import os
    import sys
    from sentra_agent import Client

    parser = argparse.ArgumentParser(description="Route a bounded Sentra agent conversation")
    parser.add_argument("config", help="JSON file with leader, deployments, routes and optional limits")
    parser.add_argument("--run-id", help="unique ID, reused only for recovery")
    parser.add_argument("--user-id", help="runtime owner of every turn")
    parser.add_argument("--counts-only", action="store_true",
                        help="council or dispatch: emit aggregate counts without identifiers")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--inspect", action="store_true",
                      help="reconstruct recorded rounds without admitting sessions")
    mode.add_argument("--resume-from", metavar="FILE",
                      help="continue only if the inspected snapshot still matches")
    mode.add_argument("--check", action="store_true",
                        help="verify configuration and live deployment pins without starting sessions")
    args = parser.parse_args()
    if args.inspect and args.counts_only:
        parser.error("--inspect produces a snapshot with identifiers")
    if args.check and (args.run_id or args.user_id or args.counts_only):
        parser.error("--check accepts only the config file")
    if not args.check and (not args.run_id or not args.user_id):
        parser.error("provide --run-id and --user-id to start a swarm")
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate JSON field")
            result[key] = value
        return result

    try:
        with open(args.config, encoding="utf-8") as handle:
            options = json.load(handle, object_pairs_hook=unique)
        valid = {"leader", "deployments", "routes", "max_rounds", "max_sessions",
                 "max_messages", "concurrency", "timeout", "council", "dispatch"}
        if not isinstance(options, dict) or set(options) - valid:
            raise ValueError("unexpected options")
        if args.counts_only and options.get("council") is None and options.get("dispatch") is None:
            parser.error("--counts-only requires council or dispatch mode")
        client = Client(os.environ["SENTRA_AGENT_URL"], token=os.environ["SENTRA_AGENT_TOKEN"])
        if args.check:
            summary = check_swarm(client, **options)
            print(json.dumps(summary))
            return 4 if summary["unreachable"] or summary["no_reply"] else 0
        task = sys.stdin.buffer.read(4097)
        if len(task) > 4096:
            raise ValueError("oversized task")
        if args.resume_from is not None:
            with open(args.resume_from, encoding="utf-8") as handle:
                raw = handle.read(131073)
                if len(raw) > 131072:
                    raise ValueError("oversized snapshot")
                snapshot = json.loads(raw, object_pairs_hook=unique)
            if not isinstance(snapshot, dict):
                raise ValueError("invalid snapshot")
            options["resume_from"] = snapshot
        if args.inspect:
            options["inspect"] = True
        result = run_swarm(client, args.run_id, options.pop("leader"), task.decode("utf-8"),
                                  user_id=args.user_id, **options)
    except SwarmError as error:
        failure = {"error": str(error)}
        if not args.counts_only:
            failure["trace"] = error.trace
        print(json.dumps(failure), file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError):
        parser.error("check the configuration, UTF-8 task and runtime environment")
    summarize = dispatch_counts if options.get("dispatch") is not None else counts_only
    print(json.dumps(summarize(result) if args.counts_only else result))
    return 3 if result.get("decision", {}).get("status") == "human_review" else 0


if __name__ == "__main__":
    raise SystemExit(main())
