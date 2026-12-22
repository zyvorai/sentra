# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Resumable client-side admission for a bounded batch of Merion GPU sessions."""
import argparse
import hashlib
import json
import os
import re
import sys
import tempfile
import time
from collections import defaultdict, deque
from contextlib import contextmanager, nullcontext
from pathlib import Path
from uuid import UUID

from sentra_agent import Client, RuntimeAPIError
from sentra_batch import _match, _prepare


def _check(ok, message):
    if not ok:
        raise ValueError(message)


def _prepare_gpu(requests, cap):
    _check(type(cap) is int and 1 <= cap <= 2048, "invalid GPU cap")
    _check(isinstance(requests, (list, tuple)) and 1 <= len(requests) <= 256,
           "supply 1-256 requests")
    rows = _prepare(requests, True)
    for row in rows:
        agent = row["agent"]
        _check(re.fullmatch("[a-zA-Z0-9_.-]{1,80}", agent) and agent not in (".", ".."),
               "invalid agent")
        _check(row.setdefault("start_policy", "cold-only") == "cold-only",
               "GPU sessions require cold-only admission")
        _check(row.get("ttl_seconds", 0) > 0, "set a positive session TTL")
    return rows


def _requirements(client, rows, cap):
    agents = {}
    for row in rows:
        name = row["agent"]
        if name in agents:
            continue
        record = client._request("GET", f"agents/{name}")
        digest = row["expected_digest_sha256"]
        _check(record["name"] == name and record["digest_sha256"] == digest
               and record["version"] == digest[:12], "unexpected deployment")
        manifest = record["manifest"]
        count = manifest.get("gpus")
        _check(manifest.get("cell_backend") == "qemu" and type(count) is int and 1 <= count <= 8,
               "expected a GPU-enabled QEMU deployment")
        _check(count <= cap, "request exceeds queue capacity")
        agents[name] = count
    return [agents[row["agent"]] for row in rows]


def _fair(rows):
    owners = defaultdict(deque)
    for i, row in enumerate(rows):
        owners[row.get("user_id")].append(i)
    active = deque(owners.values())
    order = []
    while active:
        group = active.popleft()
        order.append(group.popleft())
        if group:
            active.append(group)
    return order


@contextmanager
def _exclusive(path):
    import fcntl
    # Lock a stable sibling, since each journal update replaces the file.
    fd = os.open(str(path) + ".lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, "r+") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def _save(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(state, tmp, separators=(",", ":"))
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
            directory = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def _identity(client, rows):
    raw = json.dumps([client._url.geturl(), rows], sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode()).hexdigest()


def _load(path, identity, count):
    if path is None or not os.path.lexists(path):
        return dict(format=1, identity=identity,
                    jobs=[dict(state="queued", attempts=0, session_id=None) for _ in range(count)])
    _check(path.is_file() and not path.is_symlink() and path.stat().st_uid == os.getuid()
           and not path.stat().st_mode & 0o077, "expected a private queue journal")
    state = json.loads(path.read_bytes())
    _check(state["format"] == 1 and state["identity"] == identity and len(state["jobs"]) == count,
           "journal belongs to another runtime or request list")
    for job in state["jobs"]:
        _check(job["state"] in ("queued", "busy", "uncertain", "accepted", "rejected")
               and type(job["attempts"]) is int and job["attempts"] >= 0, "invalid journal")
        if job["state"] == "accepted":
            UUID(job["session_id"])
    return state


def _matches(row, record):
    return (_match(row, record) and record.get("start_mode") == "cold"
            and record.get("user_id") == row.get("user_id")
            and record.get("rerun_of") is None and record.get("forked_from") is None
            and type(record.get("sandbox_released")) is bool
            and str(UUID(record["id"])) == record["id"])


def _refresh(client, rows, jobs, sizes):
    inventory = defaultdict(list)
    for session in client.list_sessions():
        if session.get("request_id"):
            inventory[session["agent"], session["request_id"]].append(session)
    held = 0
    seen = set()
    for row, job, size in zip(rows, jobs, sizes):
        found = inventory[row["agent"], row["request_id"]]
        if not found:
            if job["state"] == "accepted":
                return held, "history-missing"
            continue
        record = found[0]
        if (len(found) != 1 or not _matches(row, record) or record["id"] in seen
                or job["session_id"] not in (None, record["id"])):
            return held, "conflict"
        seen.add(record["id"])
        job.pop("http_status", None)
        job.update(state="accepted", session_id=record["id"])
        if not record["sandbox_released"]:
            held += size
    for terminal in ("uncertain", "rejected"):
        if any(job["state"] == terminal for job in jobs):
            return held, terminal
    return held, None


def _attempt(client, row, job):
    try:
        reply = client.create_session(**row)
        if _matches(row, reply):
            job.update(state="accepted", session_id=reply["id"])
    except RuntimeAPIError as exc:
        job["http_status"] = exc.status
        if (exc.status == 503 and isinstance(exc.detail, str)
                and exc.detail.startswith("no GPU is free for this agent: ")):
            job.update(state="busy")
        elif 400 <= exc.status < 500 and exc.status != 408:
            job.update(state="rejected")
    except Exception:
        # No authoritative receipt. Only a matching inventory entry can
        # release this hold; never infer failure from an absent response.
        pass


def queue(client, requests, *, cap, journal=None, confirm=False, polls=1, interval=2, stop=None,
          _before_submit=None):
    """Preview by default. Confirmation requires an exclusive durable journal."""
    rows = _prepare_gpu(requests, cap)
    _check(type(polls) is int and 1 <= polls <= 600 and type(interval) in (int, float)
           and .1 <= interval <= 60, "invalid polling bounds")
    write = confirm is True
    path = Path(journal).absolute() if journal is not None else None
    _check(not write or path is not None, "confirmation requires a journal")
    with _exclusive(path) if write else nullcontext():
        state = _load(path, _identity(client, rows), len(rows))
        jobs = state["jobs"]
        sizes = _requirements(client, rows, cap)
        order = _fair(rows)
        result = dict(cap=cap, polls=0, held=None, order=order, jobs=jobs, gpus=sizes)
        for i in range(polls):
            if stop is not None and stop.is_set():
                return dict(result, state="stopped")
            held, halt = _refresh(client, rows, jobs, sizes)
            result.update(polls=i+1, held=held if halt not in ("history-missing", "conflict") else None)
            if halt:
                return dict(result, state=halt)
            if write:
                _save(path, state)
            if all(job["state"] == "accepted" for job in jobs):
                return dict(result, state="complete")
            if not write:
                available = cap - held
                candidates = []
                for index in order:
                    if jobs[index]["state"] != "accepted" and sizes[index] <= available:
                        candidates.append(index)
                        available -= sizes[index]
                return dict(result, state="planned", candidates=candidates)
            # Backfill smaller requests when a larger one cannot fit. A
            # capacity refusal also rules out equal/larger jobs this pass.
            refused = 9
            for index in order:
                job, size = jobs[index], sizes[index]
                if job["state"] == "accepted" or size >= refused or held + size > cap:
                    continue
                if stop is not None and stop.is_set():
                    return dict(result, state="stopped")
                if _before_submit is not None:
                    reason = _before_submit(index, size)
                    if reason:
                        return dict(result, state="blocked", reason=reason)
                job.pop("http_status", None)
                job.update(state="uncertain", attempts=job["attempts"]+1)
                _save(path, state)
                _attempt(client, rows[index], job)
                _save(path, state)
                if job["state"] == "accepted":
                    held += size
                    result["held"] = held
                elif job["state"] == "busy":
                    refused = size
                else:
                    return dict(result, state=job["state"])
            if all(job["state"] == "accepted" for job in jobs):
                return dict(result, state="complete")
            if i + 1 < polls:
                if stop is None:
                    time.sleep(interval)
                elif stop.wait(interval):
                    return dict(result, state="stopped")
        return dict(result, state="waiting")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("requests")
    parser.add_argument("--cap", required=True, type=int)
    parser.add_argument("--journal")
    parser.add_argument("--confirm", action="store_true")
    parser.add_argument("--polls", type=int, default=1)
    parser.add_argument("--interval", type=float, default=2)
    args = vars(parser.parse_args(argv))
    try:
        with open(args.pop("requests"), "rb") as src:
            data = src.read(1048577)
        _check(len(data) <= 1048576, "oversized requests")
        client = Client(os.getenv("SENTRA_AGENT_URL", "http://127.0.0.1:9096"),
                        token=os.getenv("SENTRA_AGENT_TOKEN"))
        result = queue(client, json.loads(data), **args)
        print(json.dumps(result, indent=2))
        return 0 if result["state"] in ("complete", "planned") else 1
    except Exception as error:
        print(f"GPU admission failed ({type(error).__name__}). Check deployment, access and journal.",
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
