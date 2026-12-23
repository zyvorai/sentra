# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Small reviewed runtime operations shared by terminal and editor clients."""
import argparse
import json
import os
import sys

from sentra_agent import Client
from sentra_batch import _prepare
from sentra_experiments import _id, _name, _require
from sentra_harness import _digest


def connect(url, token):
    client = Client(url, token=token)
    _require(client._url.scheme == "https" or client._url.hostname in ("127.0.0.1", "::1"),
             "use HTTPS for nonlocal runtimes")
    return client


def operate(client, request):
    op = request["op"]
    if op == "launch":
        row, = _prepare([request["request"]], True)
        _name(row["agent"])
        return client.submit_batch([row], require_verified=True)[0]
    sid = _id(request["session"])
    session = client.get_session(sid)
    _require(session["id"] == sid, "session changed")
    if op == "status":
        return dict(session=sid, agent=session["agent"], status=session["status"],
                    sequence=session["last_event_seq"], updated=session["updated_at"])
    _require(op in ("pending", "decide"), "unknown operation")
    items = client._request("GET", "approvals")["items"]
    pending = []
    for item in items:
        if item["session_id"] == sid and item["status"] == "pending":
            pending.append(dict(id=_id(item["id"]), session=sid, agent=session["agent"],
                                review=_digest(item), record=item))
    if op == "pending":
        return pending
    selected = [row for row in pending if row["review"] == request["review"]]
    _require(len(selected) == 1, "approval changed, refresh first")
    choice = request["decision"]
    _require(choice in ("approved", "denied"), "unknown decision")
    aid = selected[0]["id"]
    reply = client._request("POST", "approvals/" + aid, dict(decision=choice, scope="once"))
    _require(reply["session_id"] == sid and reply["id"] == aid and reply["status"] == choice,
             "decision unconfirmed")
    return dict(session=sid, id=aid, decision=choice, apply_error=bool(reply.get("apply_error")))


def main():
    parser = argparse.ArgumentParser(description="Sentra runtime operator")
    parser.add_argument("op", choices=["launch", "status", "pending", "decide"])
    parser.add_argument("target", help="session UUID or verified launch request JSON file")
    parser.add_argument("--review")
    parser.add_argument("--decision", choices=["approved", "denied"])
    args = parser.parse_args()
    try:
        client = connect(os.environ["SENTRA_URL"], os.environ.get("SENTRA_TOKEN"))
        request = dict(op=args.op, session=args.target, review=args.review, decision=args.decision)
        if args.op == "launch":
            with open(args.target, encoding="utf8") as handle:
                request["request"] = json.load(handle)
        result = operate(client, request)
        print(json.dumps(result, indent=2, ensure_ascii=True))
        return int(bool(isinstance(result, dict) and (result.get("apply_error") or
                   (args.op == "launch" and result["state"] not in ("accepted", "existing")))))
    except Exception:
        sys.exit("Operation failed. Check the runtime before retrying a write.")
