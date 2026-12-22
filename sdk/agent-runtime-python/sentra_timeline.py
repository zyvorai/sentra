# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Verified Merion session timelines, derived from masked recording metadata."""
import argparse
import json
import os
import re
import sys
from collections import Counter
from datetime import datetime
from html import escape
from uuid import UUID

# Guest event names can carry arbitrary text. Never copy unknown names, event
# data, hashes, subjects, detail fields or approval IDs into the report.
_LABELS = set("""
session.created session.started session.running session.waiting session.steer
session.steer.requested session.hibernated session.resumed session.hibernate.failed
session.checkpoint session.agent_paused session.agent_resumed session.delegated
session.delegate.failed session.fork session.forked session.fork_created session.result
session.cancelled session.expired session.failed session.log session.ephemeral
model.call model.failover model.cache_hit model.budget_refused egress.connect
egress.http egress.request egress.loop egress.tool_budget egress.project_budget
changeset.apply changeset.reject changeset.restore changeset.snapshot changeset.verify
changeset.policy approval.changeset approval.custom approval.egress approval.send
approval.purchase sandbox.broker_unreachable tool.call tool.result tool.failed
""".split())
_END = {"session.result", "session.failed", "session.cancelled", "session.expired"}
_STATUS = {"creating", "running", "hibernating", "hibernated", "completed", "failed",
           "cancelled", "expired"}


def _require(ok, message):
    if not ok:
        raise ValueError(message)


def _stamp(value):
    _require(isinstance(value, str) and re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z", value),
        "expected UTC recording timestamp")
    return datetime.fromisoformat(value[:-1] + "+00:00")


def _ms(delta):
    return (delta.days * 86400 + delta.seconds) * 1000 + delta.microseconds // 1000


def _union(spans):
    total = right = 0
    for start, end in sorted(spans):
        total += max(0, end - max(start, right))
        right = max(right, end)
    return total


def _build(bundle, digest, signer):
    session = bundle["session"]
    start = _stamp(session["created_at"])
    end = _stamp(session["updated_at"])
    _require(end >= start and session["status"] in _STATUS, "invalid session metadata")
    _require(isinstance(bundle["steps"], list) and len(bundle["steps"]) <= 100000,
             "invalid recording length")
    rows, approvals, holds = [], set(), {}
    spans = {"approval": [], "waiting": [], "hibernated": []}
    counts, warnings = Counter(), Counter()
    previous = start
    event_seq = None
    for n, step in enumerate(bundle["steps"]):
        at = _stamp(step["at"])
        _require(type(step["n"]) is int and step["n"] == n and at >= previous,
                 "invalid recording order")
        previous, end = at, max(end, at)
        elapsed = _ms(at-start)
        source = step["source"]
        _require(source in ("event", "journal", "approval"), "unknown source")
        row = dict(step=n, offset_ms=elapsed, source=source, outcome="")
        if source == "approval":
            aid = UUID(step["id"])
            _require(aid not in approvals, "duplicate approval")
            approvals.add(aid)
            status = step["status"]
            _require(status in ("pending", "approved", "denied", "expired"), "invalid approval")
            kind = step["kind"]
            _require(kind in ("egress", "purchase", "send", "changeset", "custom"), "invalid kind")
            row.update(label=kind, outcome="requested")
            counts[status] += 1
            if status == "pending":
                _require(step["decided_at"] is None, "pending approval has a decision")
                holds[aid] = elapsed
            elif step["decided_at"] is None:
                warnings["missing_decision_time"] += 1
            else:
                decision = _stamp(step["decided_at"])
                _require(decision >= at, "decision precedes request")
                end = max(end, decision)
                finish = _ms(decision-start)
                spans["approval"].append((elapsed, finish))
                rows.append(dict(step=n, source="decision", label=kind, outcome=status,
                                 offset_ms=finish, duration_ms=finish-elapsed))
        else:
            name = step["action" if source == "journal" else "kind"]
            row["label"] = name if name in _LABELS else "other"
            if source == "journal":
                _require(step["phase"] in ("planned", "performed", "approved", "denied", "failed"),
                         "invalid journal phase")
                row["outcome"] = step["phase"]
                if step["phase"] == "failed":
                    counts["failed_actions"] += 1
            else:
                seq = step["seq"]
                _require(type(seq) is int and seq >= 0, "invalid event sequence")
                if event_seq is not None and seq != event_seq + 1:
                    warnings["event_discontinuity"] += 1
                event_seq = seq
                if name == "session.checkpoint":
                    counts["checkpoints"] += 1
                for key, begin, close in (("waiting", "session.waiting", "session.running"),
                                          ("hibernated", "session.hibernated", "session.resumed")):
                    if name == begin:
                        holds.setdefault(key, elapsed)
                    elif (name == close or name in _END) and key in holds:
                        spans[key].append((holds.pop(key), elapsed))
        rows.append(row)
    horizon = _ms(end-start)
    for key, offset in holds.items():
        spans["approval" if isinstance(key, UUID) else key].append((offset, horizon))
    # At identical times keep recording order, then derived decision markers.
    rows.sort(key=lambda r: (r["offset_ms"], r["source"] == "decision", r["step"]))
    totals = {key + "_ms": _union(values) for key, values in spans.items()}
    totals["any_hold_ms"] = _union([pair for group in spans.values() for pair in group])
    totals["observed_ms"] = horizon
    return dict(session_id=session["id"], recording_digest=digest, signer=signer,
                created_at=session["created_at"], status=session["status"], totals=totals,
                counts={k: counts[k] for k in ("approved", "denied", "expired", "pending",
                                               "checkpoints", "failed_actions")},
                warnings=dict(warnings), rows=rows)


def _verified_bundle(client, session_id, signer):
    """Ask the trusted runtime to verify its export and enforce the operator's signer pin."""
    sid = str(UUID(str(session_id)))
    _require(isinstance(signer, str) and re.fullmatch("[0-9a-f]{64}", signer),
             "expected a pinned recording public key")
    signed = client.recording(sid)
    _require(signed.get("signer") == signer and re.fullmatch("[0-9a-f]{64}", signed["digest"]),
             "unexpected recording signer or digest")
    receipt = client.verify_recording(signed)
    _require(receipt.get("valid") is True and receipt.get("signer") == signer,
             "runtime rejected the recording or returned a different signer")
    bundle = signed["bundle"]
    _require(bundle["format"] == "merion-recording/1" and bundle["session"]["id"] == sid,
             "unexpected recording format or session")
    return bundle, signed["digest"]


def timeline(client, session_id, signer):
    """Build a masked timeline from a verified recording."""
    bundle, digest = _verified_bundle(client, session_id, signer)
    return _build(bundle, digest, signer)


def compare(current, baseline):
    """Compare masked activity order independently of timing and session identifiers."""
    _require(current["signer"] == baseline["signer"], "signer mismatch")
    def sequence(report):
        return [(r["source"], r["label"], r["outcome"]) for r in report["rows"]]
    left, right = sequence(baseline), sequence(current)
    index = next((i for i, pair in enumerate(zip(left, right)) if pair[0] != pair[1]),
                 min(len(left), len(right)))
    change = None
    if index != len(left) or index != len(right):
        change = dict(index=index, baseline=left[index] if index < len(left) else None,
                      current=right[index] if index < len(right) else None)
    return dict(baseline_id=baseline["session_id"], baseline_digest=baseline["recording_digest"],
                first_change=change, delta={k: v-baseline["totals"][k] for k, v in current["totals"].items()})


def html(report):
    """Script-free report. No network resources or session payloads."""
    totals = report["totals"]
    parts = ["""<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
<title>Sentra | Execution timeline</title>
<style>
*{box-sizing:border-box}body{max-width:1080px;margin:auto;padding:4vw;background:#f6f7f9;
color:#182435;font:15px/1.5 system-ui,sans-serif}h1{font-size:clamp(28px,4vw,48px);letter-spacing:-.04em;margin:8px 0}
small,th{color:#526277}header{border-top:4px solid #ec6927;padding-top:16px}
section{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}
article,details,table{background:white;border:1px solid #dde2e9;border-radius:12px}
article,details{padding:14px}strong{display:block;font-size:23px}summary,label,input{cursor:pointer}
code{overflow-wrap:anywhere}label{margin-right:12px}div{overflow:auto}table{width:100%;border-spacing:0;margin-top:16px}
th,td{text-align:left;padding:11px;border-bottom:1px solid #ecedf1;white-space:nowrap}
td:first-child{font-variant-numeric:tabular-nums}.decision,.approval{color:#075da2}.problem{color:#a32c10}
#journals:not(:checked)~div .journal,#events:not(:checked)~div .event,
#holds:not(:checked)~div .approval,#holds:not(:checked)~div .decision{display:none}
</style><header><b>SENTRA &nbsp; / &nbsp; MERION</b><h1>Execution timeline</h1>"""]
    parts.append(f'<code>{escape(report["session_id"])}</code> · {escape(report["status"])}'
                 f' · {escape(report["created_at"])}</header><section>')
    for field, caption in (("observed_ms", "Observed span"), ("approval_ms", "Approval open"),
                           ("waiting_ms", "Guest waiting"), ("hibernated_ms", "Hibernated"),
                           ("any_hold_ms", "Any hold")):
        parts.append(f'<article><small>{caption}</small><strong>{totals[field]:,} ms</strong></article>')
    parts.append("</section><p>Overlapping holds count once in the combined time. "
                 "Open intervals end at the last observation.</p>")
    parts.append("<p>" + " · ".join(f"{v} {escape(k.replace('_', ' '))}"
                                    for k, v in report["counts"].items()) + "</p>")
    if report["warnings"]:
        parts.append('<p class="problem">Incomplete timing or ordering evidence &nbsp; ' +
                     escape(json.dumps(report["warnings"])) + "</p>")
    if "comparison" in report:
        diff = report["comparison"]
        parts.append("<h2>Change from baseline</h2><code>" + escape(diff["baseline_id"]) + "</code>")
        parts.append("<p>" + " · ".join(f"{escape(k[:-3].replace('_', ' '))} {v:+,} ms"
                                        for k, v in diff["delta"].items()) + "</p>")
        change = diff["first_change"]
        if change:
            parts.append(f'<p>First activity change at row {change["index"]+1} &nbsp; ' +
                         escape(" → ".join(" / ".join(change[k] or ["end"]) for k in ("baseline", "current"))) + "</p>")
        else:
            parts.append("<p>Same masked activity sequence.</p>")
    parts.append("<details><summary>Recording identity</summary>")
    for key in ("recording_digest", "signer"):
        parts.append(f'<p>{key} <code>{escape(report[key])}</code></p>')
    if "comparison" in report:
        parts.append('<p>baseline_digest <code>' + escape(report["comparison"]["baseline_digest"]) + '</code></p>')
    parts.append("</details><h2>Activity</h2>")
    for key, text in (("events", "Events"), ("journals", "Journal"), ("holds", "Approvals")):
        parts.append(f'<input id="{key}" type="checkbox" checked><label for="{key}">{text}</label>')
    parts.append("<div><table><thead><tr><th>Offset</th><th>Step</th><th>Source</th>"
                 "<th>Activity</th><th>Outcome</th><th>Decision time</th></tr></thead><tbody>")
    for row in report["rows"]:
        style = " problem" if row["outcome"] in ("denied", "expired", "failed") else ""
        cells = [f'{row["offset_ms"]:,} ms', str(row["step"]), row["source"], row["label"],
                 row["outcome"], f'{row["duration_ms"]:,} ms' if "duration_ms" in row else ""]
        parts.append(f'<tr class="{escape(row["source"])}{style}">' +
                     "".join("<td>" + escape(cell) + "</td>" for cell in cells) + "</tr>")
    parts.append("</tbody></table></div></html>")
    return "".join(parts)


def main(argv=None):
    from sentra_agent import Client
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("session_id")
    parser.add_argument("--signer", default=os.getenv("SENTRA_RECORDING_SIGNER"),
                        help="trusted 64-character hex public key")
    parser.add_argument("--baseline", help="second session ID for comparison")
    parser.add_argument("--html", help="create a private standalone HTML file")
    parser.add_argument("--max-approval-ms", type=int)
    parser.add_argument("--require-clean", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.max_approval_ms is not None:
            _require(args.max_approval_ms >= 0, "invalid approval threshold")
        if args.baseline is not None:
            _require(UUID(args.baseline) != UUID(args.session_id), "choose distinct sessions")
        client = Client(os.getenv("SENTRA_AGENT_URL", "http://127.0.0.1:9096"),
                        token=os.getenv("SENTRA_AGENT_TOKEN"))
        report = timeline(client, args.session_id, args.signer)
        if args.baseline:
            report["comparison"] = compare(report, timeline(client, args.baseline, args.signer))
        if args.html:
            content = html(report)
            with open(args.html, "x", encoding="utf-8", opener=lambda p, f: os.open(p, f, 0o600)) as dst:
                dst.write(content)
        else:
            print(json.dumps(report, indent=2))
        counts = report["counts"]
        if args.max_approval_ms is not None and (report["warnings"] or counts["pending"] or
                report["totals"]["approval_ms"] > args.max_approval_ms):
            return 1
        if args.require_clean and (report["warnings"] or report["status"] != "completed" or
                any(counts[k] for k in ("denied", "expired", "pending", "failed_actions"))):
            return 1
        return 0
    except Exception as error:
        print(f"Timeline failed ({type(error).__name__}). Check the recording, signer, access and destination.",
              file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
