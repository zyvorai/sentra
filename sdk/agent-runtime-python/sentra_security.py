# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Loopback security dashboard for a single trusted operator and runtime."""
import argparse
import json
import os
import secrets
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from sentra_behavior import _scope, _session_scope
from sentra_desk import _desk, _offers, _sync, _transition, audit
from sentra_experiments import _name, _require
from sentra_operator import connect
from sentra_timeline import timeline

_WEIGHTS = {"alert": 55, "reserved": 80, "unconfirmed": 90, "already-reserved": 70,
            "interrupted": 30, "cancelled": 15}


def _checkable(event):
    return bool(event["state"] in ("reserved", "unconfirmed") and event.get("scope")
                and event.get("signer"))


@dataclass(frozen=True)
class Deadlines:
    claim_minutes: int = 15
    resolve_minutes: int = 60
    warning_minutes: int = 5

    def __post_init__(self):
        values = self.warning_minutes, self.claim_minutes, self.resolve_minutes
        _require(all(type(v) is int for v in values)
                 and 0 <= self.warning_minutes <= self.claim_minutes <= self.resolve_minutes <= 43200
                 and self.claim_minutes > 0, "invalid incident deadlines")

    def evaluate(self, status, at, now):
        if status == "resolved":
            return None
        stage = "claim" if status == "open" else "resolve"
        minutes = self.claim_minutes if stage == "claim" else self.resolve_minutes
        due = at + 60000 * minutes
        phase = "overdue" if now >= due else (
            "due-soon" if due - now <= 60000 * self.warning_minutes else "on-track")
        return dict(stage=stage, due_ms=due, phase=phase)


def snapshot(directory, actor, enabled=False, *, checks=False, deadlines=Deadlines()):
    with _desk(directory) as db:
        _sync(db)
        rows = db.execute("""SELECT review,session,seq,event,status,owner,revision,
            EXISTS(SELECT 1 FROM stops WHERE stops.session=cases.session)
            FROM cases ORDER BY seq DESC""")
        cases, scores = [], {}
        offers = _offers(db)
        now = time.time_ns() // 1000000
        for review, sid, seq, raw, status, owner, rev, reserved in rows:
            event = json.loads(raw)
            agent = event.get("agent")
            counters = event.get("counters", [])
            points = 0 if status == "resolved" else _WEIGHTS[event["state"]] + 10*len(counters)
            key = agent or sid
            scores[key] = min(100, scores.get(key, 0) + points)
            cases.append(dict(review=review, session=sid, sequence=seq, state=event["state"],
                              agent=agent, counters=counters, at=event["at_ns"]//1000000,
                              status=status, owner=owner, revision=rev, points=points,
                              handoff=offers.get(review),
                              observation=event.get("observation"),
                              can_check=bool(checks and reserved and _checkable(event)
                                             and status == "claimed" and owner == actor),
                              can_stop=bool(enabled and not reserved and event.get("scope")
                                            and event.get("signer") and event["state"] == "alert"
                                            and status == "claimed" and owner == actor)))
    for case in cases:
        case["deadline"] = deadlines.evaluate(case["status"], case["at"], now)
        case["risk"] = scores[case["agent"] or case["session"]]
    cases.sort(key=lambda c: (c["status"] == "resolved", -c["risk"], -c["sequence"]))
    return dict(actor=actor, cases=cases)


def deadline_report(directory, deadlines=Deadlines()):
    """Summarize current exposure without exporting session data or actor names in metrics."""
    _require(os.path.isfile(os.path.join(directory, "behavior.sqlite")), "missing behavior journal")
    cases = snapshot(directory, None, deadlines=deadlines)["cases"]
    counts = {stage: {phase: 0 for phase in ("on-track", "due-soon", "overdue")}
              for stage in ("claim", "resolve")}
    attention = []
    for case in cases:
        deadline = case["deadline"]
        if deadline is None:
            continue
        stage, phase = deadline["stage"], deadline["phase"]
        counts[stage][phase] += 1
        if phase != "on-track":
            attention.append(dict(review=case["review"], owner=case["owner"],
                                  sequence=case["sequence"], **deadline))
    attention.sort(key=lambda row: (row["due_ms"], row["sequence"]))
    return dict(counts=counts, attention=attention)


def deadline_events(directory, deadlines=Deadlines(), *, after=0, limit=100):
    """Sample current deadlines and replay observed changes after a durable cursor."""
    _require(type(after) is int and 0 <= after < 2**63 and type(limit) is int and 1 <= limit <= 500,
             "invalid deadline cursor or page size")
    _require(os.path.isfile(os.path.join(directory, "behavior.sqlite")), "missing behavior journal")
    policy = f"{deadlines.claim_minutes}/{deadlines.resolve_minutes}/{deadlines.warning_minutes}"
    with _desk(directory) as db:
        _sync(db)
        db.execute("""CREATE TABLE IF NOT EXISTS deadline_active(
            policy TEXT, review TEXT, body TEXT, PRIMARY KEY(policy,review))""")
        db.execute("""CREATE TABLE IF NOT EXISTS deadline_changes(
            policy TEXT, cursor INTEGER, body TEXT, PRIMARY KEY(policy,cursor))""")
        offset = db.execute("SELECT interval_id,sampled_ms FROM deadline_offsets WHERE policy=?",
                            (policy,)).fetchone()
        latest = db.execute("""SELECT cursor,body FROM deadline_changes WHERE policy=?
            ORDER BY cursor DESC LIMIT 1""", (policy,)).fetchone()
        cursor = latest[0] if latest else 0
        _require(after <= cursor, "cursor beyond deadline history")
        now = time.time_ns() // 1000000
        if latest:
            _require(now >= json.loads(latest[1])["observed_ms"], "clock precedes last deadline event")

        def emit(kind, item):
            nonlocal cursor
            cursor += 1
            body = dict(item, kind=kind, observed_ms=now)
            db.execute("INSERT INTO deadline_changes VALUES(?,?,?)", (policy, cursor, json.dumps(body)))

        active = {review: json.loads(body) for review, body in db.execute(
            "SELECT review,body FROM deadline_active WHERE policy=?", (policy,))}

        def observe(review, seq, status, owner, deadline):
            previous = active.get(review)
            current = None
            if deadline and deadline["phase"] != "on-track":
                current = dict(review=review, sequence=seq, owner=owner, **deadline)
            if previous == current:
                return
            if previous and (not current or previous["sequence"] != seq
                             or previous["stage"] != current["stage"]):
                reason = "new-evidence" if previous["sequence"] != seq else status
                emit("cleared", dict(previous, reason=reason))
                db.execute("DELETE FROM deadline_active WHERE policy=? AND review=?", (policy, review))
                del active[review]
                previous = None
            if current:
                if previous and previous["owner"] != owner:
                    emit("reassigned", dict(current, previous_owner=previous["owner"]))
                if not previous or previous["phase"] != current["phase"]:
                    emit(current["phase"], current)
                db.execute("INSERT OR REPLACE INTO deadline_active VALUES(?,?,?)",
                           (policy, review, json.dumps(current)))
                active[review] = current

        # The first sample establishes a baseline. Later samples replay each closed
        # interval before evaluating the final state, even for now-resolved cases.
        starts = {}
        if offset:
            _require(now >= offset[1], "clock precedes previous sample")

        def visit(review, seq, opened, status, owner, end):
            start = max(opened, starts.get(review, offset[1] if offset else now))
            end = max(start, min(now, end))
            deadline = deadlines.evaluate(status, opened, end)
            if deadline and deadline["phase"] == "overdue" and deadlines.warning_minutes:
                # A warning window may have passed entirely between samples.
                warning = deadline["due_ms"] - deadlines.warning_minutes * 60000
                if start < deadline["due_ms"] and offset:
                    observe(review, seq, status, owner, deadlines.evaluate(status, opened, max(start, warning)))
            observe(review, seq, status, owner, deadline)
            starts[review] = end

        if offset:
            for row in db.execute("""SELECT review,seq,opened_ms,status,owner,ended_ms
                    FROM case_intervals WHERE id>? ORDER BY id""", (offset[0],)):
                visit(*row)
        for review, seq, raw, status, owner in db.execute(
                "SELECT review,seq,event,status,owner FROM cases ORDER BY seq"):
            if status != "resolved" or review in active:
                visit(review, seq, json.loads(raw)["at_ns"] // 1000000, status, owner, now)
        db.execute("""INSERT OR REPLACE INTO deadline_offsets
            SELECT ?,COALESCE(MAX(id),0),? FROM case_intervals""", (policy, now))

        # Retain the high-water row so SQLite never reuses an acknowledged ID.
        db.execute("DELETE FROM case_intervals WHERE id < (SELECT MIN(interval_id) FROM deadline_offsets)")
        page = db.execute("""SELECT cursor,body FROM deadline_changes
            WHERE policy=? AND cursor>? ORDER BY cursor LIMIT ?""", (policy, after, limit))
        events = [dict(json.loads(raw), cursor=number) for number, raw in page]
        end = events[-1]["cursor"] if events else after
        return dict(policy=policy, events=events, next_after=end, has_more=end < cursor)


def deadline_metrics(report):
    lines = ["# HELP sentra_incident_deadlines Active cases by next deadline and urgency.",
             "# TYPE sentra_incident_deadlines gauge"]
    for stage, phases in report["counts"].items():
        for phase, count in phases.items():
            lines.append(f'sentra_incident_deadlines{{stage="{stage}",phase="{phase}"}} {count}')
    return "\n".join(lines) + "\n"


def details(directory, review):
    with _desk(directory) as db:
        _sync(db)
        sid, = db.execute("SELECT session FROM cases WHERE review=?", (review,)).fetchone()
        rows = db.execute("""SELECT body FROM incidents WHERE session=? AND json_extract(body,'$.review')=?
            ORDER BY id DESC LIMIT 30""", (sid, review))
        events = [json.loads(raw) for raw, in rows]
    return dict(samples=[dict(window=e["window"], counts=e["counts"], violations=e["violations"])
                         for e in events if e["state"] == "sample"], audit=audit(directory, review))


def reconcile(directory, actor, review, revision, client):
    """Record the observed runtime state without retrying or releasing a stop."""
    _require(client is not None and type(revision) is int, "runtime check unavailable")

    def read(db):
        _sync(db)
        row = db.execute("""SELECT cases.session,event FROM cases JOIN stops USING(session)
            WHERE review=? AND revision=? AND status='claimed' AND owner=?""",
                         (review, revision, actor)).fetchone()
        _require(row, "stale or unowned incident")
        event = json.loads(row[1])
        _require(_checkable(event), "no verifiable pending stop")
        return row[0], event

    with _desk(directory) as db:
        sid, event = read(db)
    report = timeline(client, sid, event["signer"])
    session = client.get_session(sid)
    _require(session["id"] == sid and session["status"] == report["status"]
             and _session_scope(session) == event["scope"], "session changed")
    observation = dict(status=report["status"], recording=report["recording_digest"],
                       actor=actor, at=int(time.time()))
    with _desk(directory) as db:
        _require(read(db) == (sid, event), "case changed during verification")
        db.execute("INSERT INTO incidents(session,body) VALUES (?,?)",
                   (sid, json.dumps(dict(state="observation", at_ns=time.time_ns(),
                                         review=review, observation=observation))))
        db.execute("UPDATE cases SET event=?,revision=revision+1 WHERE review=?",
                   (json.dumps(dict(event, observation=observation)), review))
        db.execute("INSERT INTO triage VALUES(?,?,?,?,?)",
                   (review, revision+1, actor, "observed " + report["status"], observation["at"]))
    return observation


def check_pending(directory, actor, client, *, limit=50, after=0):
    """Visit one page of owned pending stops. Never include raw runtime errors."""
    _require(type(limit) is int and 1 <= limit <= 100 and type(after) is int and after >= 0,
             "invalid page")
    with _desk(directory) as db:
        _sync(db)
        rows = db.execute("""SELECT review,seq,revision,event FROM cases JOIN stops USING(session)
            WHERE status='claimed' AND owner=? AND seq>? ORDER BY seq""", (_name(actor), after))
        pending = []
        for review, seq, revision, raw in rows:
            if _checkable(json.loads(raw)):
                pending.append(dict(review=review, sequence=seq, revision=revision))
                if len(pending) > limit:
                    break
    results = []
    for case in pending[:limit]:
        row = dict(review=case["review"], sequence=case["sequence"])
        try:
            row["observation"] = reconcile(directory, actor, case["review"], case["revision"], client)
        except Exception:
            row["error"] = "verification unavailable or incident changed"
        results.append(row)
    return dict(results=results, next_after=results[-1]["sequence"] if len(pending) > limit else None)


def act(directory, actor, request, client=None, *, verifier=None):
    action, review, revision = (request[k] for k in ("action", "review", "revision"))
    if action == "check":
        return reconcile(directory, actor, review, revision, verifier)
    if action != "cancel":
        with _desk(directory) as db:
            return _transition(db, review, revision, actor, action, recipient=request.get("recipient"))
    _require(client is not None, "containment disabled")

    def read(db):
        _sync(db)
        row = db.execute("""SELECT session,event FROM cases WHERE review=? AND revision=?
            AND status='claimed' AND owner=?""", (review, revision, actor)).fetchone()
        _require(row and request.get("confirm") == row[0], "stale or unconfirmed incident")
        event = json.loads(row[1])
        _require(event["state"] == "alert" and event.get("scope") and event.get("signer"),
                 "incident not eligible for containment")
        return row[0], event

    with _desk(directory) as db:
        sid, event = read(db)
    report = timeline(client, sid, event["signer"])
    _require(report["status"] == "running" and _scope(client, sid) == event["scope"], "scope changed")

    def record(db, state):
        data = dict(event, state=state, actor=actor, at_ns=time.time_ns(),
                    recording=report["recording_digest"])
        db.execute("INSERT INTO incidents(session,body) VALUES (?,?)", (sid, json.dumps(data)))
        _sync(db)
        db.execute("""INSERT INTO triage SELECT review,revision,?,?,? FROM cases WHERE review=?""",
                   (actor, state, int(time.time()), review))

    with _desk(directory) as db:
        _require(read(db) == (sid, event), "incident changed")
        _require(db.execute("INSERT OR IGNORE INTO stops VALUES (?)", (sid,)).rowcount,
                 "stop already reserved")
        record(db, "reserved")
    try:
        reply = client.cancel(sid)
        _require(reply["id"] == sid and reply["status"] == "cancelled", "unconfirmed")
    except Exception:
        with _desk(directory) as db:
            record(db, "unconfirmed")
        raise
    with _desk(directory) as db:
        record(db, "cancelled")
    return dict(status="cancelled")


def serve(directory, actor, client=None, *, verifier=None, deadlines=Deadlines()):
    actor = _name(actor)
    key = secrets.token_urlsafe(32)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, payload, mime="application/json"):
            raw = (payload if mime.startswith("text") else json.dumps(payload)).encode()
            self.send_response(status)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Security-Policy", "default-src 'none'; connect-src 'self'; "
                             "script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            pages = {"/": (PAGE, "text/html"), "/app.js": (SCRIPT, "text/javascript"),
                     "/app.css": (CSS, "text/css")}
            if self.headers.get("Host") != host or self.path not in pages:
                return self.reply(404, {})
            self.reply(200, *pages[self.path])

        def do_POST(self):
            if (self.headers.get("Host") != host or self.headers.get("Origin") != origin
                    or not secrets.compare_digest(self.headers.get("Authorization", "").encode(),
                                                  ("Bearer " + key).encode())):
                return self.reply(403, {})
            try:
                size = int(self.headers["Content-Length"])
                _require(0 < size <= 4096, "invalid length")
                body = json.loads(self.rfile.read(size))
                if self.path == "/snapshot":
                    result = snapshot(directory, actor, client is not None, checks=verifier is not None,
                                      deadlines=deadlines)
                elif self.path == "/details":
                    result = details(directory, body["review"])
                elif self.path == "/action":
                    result = act(directory, actor, body, client, verifier=verifier)
                else:
                    return self.reply(404, {})
            except Exception:
                return self.reply(409, {})
            self.reply(200, result)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    host = "127.0.0.1:" + str(server.server_port)
    origin = "http://" + host
    return server, origin + "/#" + key


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory")
    parser.add_argument("--actor")
    parser.add_argument("--claim-minutes", type=int, default=15)
    parser.add_argument("--resolve-minutes", type=int, default=60)
    parser.add_argument("--warning-minutes", type=int, default=5)
    parser.add_argument("--allow-cancel", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--report", choices=("json", "prometheus", "events"), help="report local deadlines and exit")
    mode.add_argument("--allow-check", action="store_true", help="enable runtime status checks")
    mode.add_argument("--check-once", action="store_true", help="check up to 50 owned stops and exit")
    parser.add_argument("--after", type=int, default=0, help="cursor for --check-once or --report events")
    args = parser.parse_args()
    if args.after < 0 or (args.after and not args.check_once and args.report != "events"):
        parser.error("use a nonnegative --after with --check-once or --report events")
    if args.check_once and args.allow_cancel:
        parser.error("omit --allow-cancel with --check-once")
    try:
        deadlines = Deadlines(args.claim_minutes, args.resolve_minutes, args.warning_minutes)
    except ValueError as exc:
        parser.error(str(exc))
    if args.report:
        if args.allow_cancel:
            parser.error("reports cannot enable cancellation")
        try:
            if args.report == "events":
                print(json.dumps(deadline_events(args.directory, deadlines, after=args.after)))
                return 0
            report = deadline_report(args.directory, deadlines)
        except ValueError as exc:
            parser.error(str(exc))
        if args.report == "prometheus":
            print(deadline_metrics(report), end="")
            return 0
        print(json.dumps(report))
        return int(any(row["phase"] == "overdue" for row in report["attention"]))
    if not args.actor:
        parser.error("--actor is required unless using --report")
    client = None
    if args.allow_cancel or args.allow_check or args.check_once:
        client = connect(os.environ["SENTRA_URL"], os.environ["SENTRA_TOKEN"])
    if args.check_once:
        page = check_pending(args.directory, args.actor, client, after=args.after)
        print(json.dumps(page))
        return int(any("error" in row for row in page["results"]))
    server, url = serve(args.directory, args.actor, client if args.allow_cancel else None,
                        verifier=client if args.allow_check else None, deadlines=deadlines)
    print("Private dashboard", url, flush=True)
    with server:
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sentra · Security operations</title>
<link rel="stylesheet" href="/app.css"><script defer src="/app.js"></script></head>
<body><header><strong>SENTRA</strong> Security operations <span id="live">Connecting</span></header>
<main><h1>Incident queue</h1><div id="stats"></div>
<p role="alert" id="error"></p>
<section><div><nav><input type="search" aria-label="Search incidents" placeholder="Agent, session or counter">
<select aria-label="Incident status"><option value="active">Unresolved</option>
<option value="overdue">Overdue</option><option value="due-soon">Due soon</option>
<option value="incoming">Offered to me</option><option value="pending">Uncertain stops</option><option>open</option><option>claimed</option><option>resolved</option><option>all</option></select></nav>
<div id="rows"></div></div><aside></aside></section></main></body></html>"""

CSS = """
*{box-sizing:border-box}
body{margin:0;background:#f4f7fa;color:#14243b;font:15px/1.5 system-ui,sans-serif}
header,nav,#stats,.row{display:flex;align-items:center;gap:12px}
header{padding:18px 5%;background:#11233d;color:white;flex-wrap:wrap}
strong{letter-spacing:3px;color:#80e8cd}
#live{margin-left:auto;font-size:13px}
main{width:90%;max-width:1200px;margin:auto}
h1{font-size:28px;margin:32px 0 12px}
h2,h3{margin:0 0 8px}
h3{margin-top:22px;font-size:15px}
#stats{flex-wrap:wrap;color:#475974}
section{display:grid;grid-template-columns:1.25fr 1fr;gap:20px;align-items:start}
section>div,aside{min-width:0;background:white;border:1px solid #dbe3eb;border-radius:14px;overflow:hidden}
aside,nav,#rows>p{padding:20px;overflow-wrap:anywhere}
button,input,select{font:inherit;background:white;border:1px solid #cad5e1;border-radius:8px;padding:8px 12px;color:inherit}
input{flex:1;min-width:0}
button{cursor:pointer}
.row{text-align:left;width:100%;border:0;border-radius:0;border-top:1px solid #e2e8ef;padding:16px}
.row:hover,.row[aria-pressed=true]{background:#edf5ff}
.row[aria-pressed=true]{box-shadow:inset 4px 0 #1664cc}
.row span{flex:1;overflow-wrap:anywhere}
small{display:block;color:#536580}
b{background:#e4edf8;border-radius:8px;padding:7px;min-width:44px;text-align:center}
.high,#error{color:#ac3028}
.high{background:#ffebe7}
aside button{margin:12px 8px 0 0;text-transform:capitalize}
.primary{background:#135cc0;color:white}
.danger{color:#ac3028;border-color:#da867e}
aside p{font-size:14px;margin:6px 0}
@media(max-width:800px){section{grid-template-columns:1fr}#rows{max-height:40vh;overflow:auto}nav{padding:12px}header{font-size:13px}}
"""

SCRIPT = r"""
const $ = q => document.querySelector(q);
const key = location.hash.slice(1) || sessionStorage.keyForDesk;
history.replaceState(null, '', '/');
if (key) sessionStorage.keyForDesk = key;
let data = {cases:[]}, selected, generation = 0, busy = false;
async function post(path, body) {
  const r = await fetch('/'+path, {method:'POST', body:JSON.stringify(body),
    headers:{Authorization:'Bearer '+key, 'Content-Type':'application/json'}});
  if (!r.ok) throw Error(r.status);
  return r.json();
}
function add(parent, tag, text, cls='') {
  const el = document.createElement(tag);
  el.className = cls;
  el.textContent = text;
  parent.append(el);
  return el;
}
function render() {
  const current = ++generation;
  const rows = $('#rows'), panel = $('aside');
  rows.replaceChildren();
  panel.replaceChildren();
  const filter = $('select').value, query = $('input').value.toLowerCase();
  const cases = data.cases.filter(c =>
    (filter === 'all' || filter === c.status || filter === c.deadline?.phase ||
     (filter === 'incoming' && c.handoff?.recipient === data.actor) ||
     (filter === 'pending' && c.status !== 'resolved' && ['reserved','unconfirmed'].includes(c.state)) || (filter === 'active' && c.status !== 'resolved')) &&
    [c.agent,c.session,c.owner,c.state,c.review,...c.counters].join(' ').toLowerCase().includes(query));
  if (['overdue','due-soon'].includes(filter)) {
    cases.sort((a,b) => a.deadline.due_ms - b.deadline.due_ms);
  }
  const item = cases.find(c => c.review === selected) || cases[0];
  if (!item) {
    add(rows,'p','No matching incidents');
    add(panel,'small','Select an incident to review evidence.');
    return;
  }
  selected = item.review;
  for (const c of cases) {
    const row = add(rows,'button','','row');
    row.setAttribute('aria-pressed',c === item);
    add(row,'b',c.risk,c.risk >= 80 ? 'high' : '').title = 'Risk out of 100';
    const title = add(row,'span',c.agent || c.session);
    add(title,'small',[c.state,...c.counters].join(' · '));
    if (c.deadline && c.deadline.phase !== 'on-track') {
      add(title,'small',c.deadline.stage+' · '+c.deadline.phase.replace('-', ' '),
          c.deadline.phase === 'overdue' ? 'high' : '');
    }
    add(row,'small',c.handoff ? 'Offered to '+c.handoff.recipient : c.status);
    row.onclick = () => { selected = c.review; render(); };
  }
  add(panel,'h2',item.agent || 'Session review');
  add(panel,'small',item.session);
  add(panel,'p',new Date(item.at).toLocaleString()+' · '+item.state+' · '+item.points+' points');
  add(panel,'p',item.status+(item.owner ? ' by '+item.owner : '')+' · revision '+item.revision);
  if (item.deadline) {
    const d = item.deadline;
    add(panel,'p',(d.stage === 'claim' ? 'Claim' : 'Resolve')+' by '+
        new Date(d.due_ms).toLocaleString()+' · '+d.phase.replace('-', ' '));
  }
  if (item.observation) {
    const o = item.observation;
    add(panel,'p','Observed '+o.status+' at '+new Date(o.at*1000).toLocaleString()+' by '+o.actor);
    add(panel,'small','Recording '+o.recording);
  }
  function action(name, cls) {
    const btn = add(panel,'button',name === 'cancel' ? 'Cancel session' : name === 'check' ? 'Check runtime' : name,cls);
    btn.onclick = async () => {
      if (busy) return;
      const request = {action:name,review:item.review,revision:item.revision};
      if (name === 'offer') {
        const recipient = prompt('Offer this case for 15 minutes. Enter the responder ID.');
        if (!recipient?.trim()) return;
        request.recipient = recipient.trim();
      }
      if (name === 'cancel') {
        if (!confirm('Cancel running session '+item.session+'? This cannot be undone.')) return;
        request.confirm = item.session;
      }
      busy = true;
      $('#error').textContent = '';
      try { await post('action',request); }
      catch { $('#error').textContent = 'Action unconfirmed. Check the latest evidence and history before proceeding.'; }
      finally { busy = false; refresh(); }
    };
  }
  if (item.handoff) {
    add(panel,'p','Offered to '+item.handoff.recipient+' until '+
        new Date(item.handoff.expires*1000).toLocaleTimeString());
    if (item.handoff.recipient === data.actor) {
      action('accept','primary');
      action('decline');
    }
  }
  if (item.status === 'open') action('claim','primary');
  if (item.status === 'claimed' && item.owner === data.actor) {
    action('resolve','primary');
    action('release');
    action(item.handoff ? 'withdraw' : 'offer');
    if (item.can_check) action('check');
    if (item.can_stop) action('cancel','danger');
  }
  post('details',{review:item.review}).then(d => {
    if (generation !== current) return;
    add(panel,'h3','Recent samples');
    if (!d.samples.length) add(panel,'small','No recent samples');
    for (const s of d.samples) {
      const line = add(panel,'p','Window '+s.window+' · '+Object.entries(s.counts)
        .map(([k,v]) => k+' '+v).join(' · '));
      if (s.violations.length) add(line,'small','Exceeded '+s.violations.join(', '),'high');
    }
    add(panel,'h3','Review history');
    if (!d.audit.length) add(panel,'small','No actions yet');
    for (const a of d.audit) add(panel,'p',new Date(a.at*1000).toLocaleString()+' · '+a.actor+' · '+a.action);
  }).catch(() => { if (generation === current) add(panel,'p','Evidence unavailable'); });
}
async function refresh() {
  if (busy) return;
  busy = true;
  try {
    data = await post('snapshot',{});
    $('#live').textContent = data.actor+' · Updated '+new Date().toLocaleTimeString();
    $('#stats').textContent = ['open','claimed','resolved']
      .map(s => data.cases.filter(c => c.status === s).length+' '+s).join(' / ')+' · '+
        data.cases.filter(c => c.deadline?.phase === 'overdue').length+' overdue · '+
        data.cases.filter(c => c.deadline?.phase === 'due-soon').length+' due soon';
    render();
  } catch {
    $('#live').textContent = 'Offline · Reopen the private URL';
    data = {cases:[]};
    render();
  } finally { busy = false; }
}
$('input').oninput = $('select').onchange = render;
refresh();
setInterval(refresh,5000);
"""

if __name__ == "__main__":
    raise SystemExit(main())
