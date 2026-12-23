# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Count-only Linux workload telemetry and verified session alert correlation."""
import re
import subprocess

from sentra_experiments import _id, _require
from sentra_harness import _digest
from sentra_timeline import timeline

_COUNTERS = ("exec", "open", "connect")


def capture(session_id, cgroup_id, seconds=10):
    """Run beside the workload in its Linux kernel. No arguments or paths leave the probe."""
    sid = _id(session_id)
    _require(type(cgroup_id) is int and 0 < cgroup_id < 2**64 and
             type(seconds) is int and 1 <= seconds <= 60, "invalid probe scope")
    # Fixed tracepoints only. Initialize all buckets so missing output is an error.
    program = """
BEGIN { @exec = count(); @open = count(); @connect = count(); }
tracepoint:syscalls:sys_enter_execve,tracepoint:syscalls:sys_enter_execveat
/cgroup == CGID/ { @exec = count(); }
tracepoint:syscalls:sys_enter_openat,tracepoint:syscalls:sys_enter_openat2
/cgroup == CGID/ { @open = count(); }
tracepoint:syscalls:sys_enter_connect
/cgroup == CGID/ { @connect = count(); }
interval:s:WINDOW { exit(); }
""".replace("CGID", str(cgroup_id)).replace("WINDOW", str(seconds))
    run = subprocess.run(["bpftrace", "-q", "-e", program], capture_output=True,
                         timeout=seconds+30, text=True, check=True)
    _require(not run.stderr.strip(), "probe reported a warning")
    counts = {}
    for line in run.stdout.splitlines():
        if not line.strip():
            continue
        match = re.fullmatch(r"@(exec|open|connect):\s*(\d+)", line.strip())
        _require(match and match[1] not in counts, "unexpected probe output")
        _require(int(match[2]) >= 1, "missing probe initialization")
        counts[match[1]] = int(match[2]) - 1
    _require(set(counts) == set(_COUNTERS), "incomplete probe")
    return dict(session_id=sid, cgroup_id=cgroup_id, seconds=seconds, counts=counts)


def assess(client, session_id, signer, sample, policy, *, expect_stop=None):
    """Review an operator-supplied sample against a pinned recording. Never stop on preview."""
    sid = _id(session_id)
    _require(sample["session_id"] == sid and set(sample["counts"]) == set(_COUNTERS)
             and type(sample["seconds"]) is int and 1 <= sample["seconds"] <= 60
             and type(sample["cgroup_id"]) is int and 0 < sample["cgroup_id"] < 2**64,
             "invalid sample")
    _require(isinstance(policy, dict) and set(policy) == {"cgroup_id", "seconds", "limits"}
             and policy["cgroup_id"] == sample["cgroup_id"] and policy["seconds"] == sample["seconds"]
             and set(policy["limits"]) == set(_COUNTERS)
             and all(type(n) is int and n >= 0 for n in
                     [*sample["counts"].values(), *policy["limits"].values()]), "invalid policy")
    report = timeline(client, sid, signer)
    violations = [key for key in _COUNTERS if sample["counts"][key] > policy["limits"][key]]
    review = _digest([sid, signer, report["recording_digest"], policy, sample])
    if expect_stop is None:
        return dict(review=review, violations=violations, counts=sample["counts"],
                    recording=report["recording_digest"], status=report["status"],
                    failed_actions=report["counts"]["failed_actions"])
    _require(violations and expect_stop == review and report["status"] == "running",
             "no reviewed active incident")
    session = client.get_session(sid)
    _require(session["id"] == sid and session["status"] == "running", "session changed")
    result = client.cancel(sid)
    _require(result["id"] == sid and result["status"] == "cancelled", "stop unconfirmed")
    return dict(review=review, session_id=sid, state="cancelled")
