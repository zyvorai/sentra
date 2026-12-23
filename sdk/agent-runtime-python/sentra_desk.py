# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Cross-session behavior incident triage and a personal Teams bot adapter."""
import json
import re
import secrets
import time
from contextlib import contextmanager

from sentra_behavior import _journal
from sentra_experiments import _id, _name, _require
from sentra_harness import _digest

_STATES = ("alert", "reserved", "cancelled", "unconfirmed", "interrupted", "already-reserved")


@contextmanager
def _desk(directory):
    with _journal(directory) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS cases(
            review TEXT PRIMARY KEY, session TEXT, seq INTEGER, event TEXT,
            status TEXT DEFAULT 'open', owner TEXT, revision INTEGER DEFAULT 1)""")
        db.execute("""CREATE TABLE IF NOT EXISTS actions(
            token TEXT PRIMARY KEY, principal TEXT, expires INTEGER, body TEXT, state TEXT)""")
        db.execute("""CREATE TABLE IF NOT EXISTS decisions(
            approval TEXT PRIMARY KEY, actor TEXT, decision TEXT, state TEXT, at INTEGER)""")
        db.execute("""CREATE TABLE IF NOT EXISTS triage(
            review TEXT, revision INTEGER, actor TEXT, action TEXT, at INTEGER)""")
        db.execute("CREATE TABLE IF NOT EXISTS progress(id INTEGER PRIMARY KEY, cursor INTEGER)")
        db.execute("INSERT OR IGNORE INTO progress VALUES(1,0)")
        db.execute("""CREATE TABLE IF NOT EXISTS handoffs(
            review TEXT PRIMARY KEY, revision INTEGER, recipient TEXT, expires INTEGER)""")
        db.execute("""CREATE TABLE IF NOT EXISTS case_intervals(
            id INTEGER PRIMARY KEY, review TEXT, seq INTEGER, opened_ms INTEGER,
            status TEXT, owner TEXT, ended_ms INTEGER)""")
        db.execute("""CREATE TABLE IF NOT EXISTS deadline_offsets(
            policy TEXT PRIMARY KEY, interval_id INTEGER, sampled_ms INTEGER)""")
        yield db


def _close_interval(db, review, ended_ms):
    """Save only deadline inputs before replacing a case or changing responsibility."""
    db.execute("""INSERT INTO case_intervals(review,seq,opened_ms,status,owner,ended_ms)
        SELECT review,seq,json_extract(event,'$.at_ns') / 1000000,status,owner,?
        FROM cases WHERE review=? AND EXISTS (SELECT 1 FROM deadline_offsets)""", (ended_ms, review))


def _sync(db):
    cursor = db.execute("SELECT cursor FROM progress WHERE id=1").fetchone()[0]
    for seq, sid, raw in db.execute("SELECT id,session,body FROM incidents WHERE id>? ORDER BY id", (cursor,)):
        cursor = seq
        event = json.loads(raw)
        if event["state"] not in _STATES:
            continue
        _close_interval(db, event["review"], event.get("at_ns", 0) // 1000000)
        db.execute("""INSERT INTO cases(review,session,seq,event) VALUES(?,?,?,?)
            ON CONFLICT(review) DO UPDATE SET seq=excluded.seq,event=excluded.event,
            revision=cases.revision+1,status='open',owner=NULL""", (event["review"], sid, seq, raw))
    db.execute("UPDATE progress SET cursor=? WHERE id=1", (cursor,))


def queue(directory, *, status="open", after=0, limit=50):
    """Operator view across one runtime. New evidence reopens the affected case."""
    _require(status in ("open", "claimed", "resolved") and type(limit) is int and 1 <= limit <= 500
             and type(after) is int and after >= 0, "invalid queue filter")
    with _desk(directory) as db:
        _sync(db)
        rows = db.execute("""SELECT seq,session,event,owner,revision FROM cases
            WHERE status=? AND seq>? ORDER BY seq LIMIT ?""", (status, after, limit))
        return [dict(json.loads(raw), sequence=seq, session=sid, owner=owner,
                     revision=revision, status=status) for seq, sid, raw, owner, revision in rows]


def _offers(db):
    """Only expose offers for the exact claimed revision reviewed by the sender."""
    return {review: dict(recipient=recipient, expires=expires)
            for review, recipient, expires in db.execute("""
                SELECT review,recipient,expires FROM handoffs JOIN cases USING(review,revision)
                WHERE status='claimed' AND expires>?""", (int(time.time()),))}


def _transition(db, review, revision, actor, action, *, recipient=None):
    _require(action in ("claim", "release", "resolve", "offer", "accept", "decline", "withdraw")
             and type(revision) is int, "invalid incident action")
    _sync(db)
    row = db.execute("SELECT status,owner FROM cases WHERE review=? AND revision=?",
                     (review, revision)).fetchone()
    _require(row is not None, "stale incident")
    status, owner = row
    now = int(time.time())
    entry = action
    if action == "claim":
        _require(status == "open" and owner is None, "already claimed")
        status, owner = "claimed", actor
    else:
        _require(status == "claimed", "incident not claimed")
        pending = db.execute("""SELECT recipient FROM handoffs WHERE review=? AND revision=?
            AND expires>?""", (review, revision, now)).fetchone()
        if action in ("accept", "decline"):
            _require(pending == (actor,), "no pending handoff for actor")
            if action == "accept":
                owner = actor
        else:
            _require(owner == actor, "wrong owner")
            if action == "offer":
                _require(not pending and _name(recipient) != owner, "invalid handoff")
                entry = "offered to " + recipient
            elif action == "withdraw":
                _require(pending, "no pending handoff")
            elif action == "release":
                status, owner = "open", None
            else:
                status = "resolved"
    db.execute("DELETE FROM handoffs WHERE review=?", (review,))
    if action == "offer":
        db.execute("INSERT INTO handoffs VALUES(?,?,?,?)", (review, revision+1, recipient, now+900))
    if action in ("claim", "release", "resolve", "accept"):
        _close_interval(db, review, time.time_ns() // 1000000)
    db.execute("UPDATE cases SET status=?,owner=?,revision=revision+1 WHERE review=?",
               (status, owner, review))
    db.execute("INSERT INTO triage VALUES(?,?,?,?,?)", (review, revision+1, actor, entry, now))
    return dict(status=status, revision=revision+1, owner=owner)


def audit(directory, review):
    with _desk(directory) as db:
        return [dict(revision=r, actor=a, action=v, at=t) for r, a, v, t in db.execute(
            "SELECT revision,actor,action,at FROM triage WHERE review=? ORDER BY revision", (review,))]


def decision_status(directory, approval):
    """Read-only reconciliation aid. Reserved decisions may already be applied."""
    with _desk(directory) as db:
        row = db.execute("SELECT actor,decision,state,at FROM decisions WHERE approval=?",
                         (_id(approval),)).fetchone()
    if row is None:
        return None
    return dict(actor=row[0], decision=row[1], state=row[2], at=row[3])


class TeamsDesk:
    """Use only behind an authenticated Teams bot, with trusted server-side identity mapping."""

    def __init__(self, directory, tenant, users, *, responders=()):
        self.directory = directory
        self.tenant = _id(tenant)
        self.users = {_id(key): value for key, value in users.items()}
        self.responders = {_id(key) for key in responders}
        _require(self.responders <= self.users.keys() and
                 len({self.users[u] for u in self.responders}) == len(self.responders) and
                 all(re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,31}", v) for v in self.users.values()),
                 "invalid roster")

    def _principal(self, tenant, user):
        uid = _id(user)
        _require(_id(tenant) == self.tenant and uid in self.users, "unmapped Teams identity")
        return _digest([self.tenant, uid, self.users[uid]])

    def _card(self, principal, text, operations):
        actions = []
        now = int(time.time())
        with _desk(self.directory) as db:
            db.execute("DELETE FROM actions WHERE expires<=?", (now,))
            group = secrets.token_hex(16)
            for title, payload in operations:
                token = secrets.token_urlsafe(32)
                db.execute("INSERT INTO actions VALUES (?,?,?,?,?)",
                           (_digest(token), principal, now+300, json.dumps(dict(payload, group=group)), "pending"))
                actions.append(dict(type="Action.Submit", title=title, data={"sentra": token}))
        card = dict(type="AdaptiveCard", version="1.4", actions=actions,
                    body=[dict(type="TextBlock", text=text, wrap=True)])
        return dict(contentType="application/vnd.microsoft.card.adaptive", content=card)

    def incoming(self, tenant, user):
        """List pending review IDs for the authenticated responder's personal chat."""
        self._principal(tenant, user)
        _require(_id(user) in self.responders, "responder required")
        with _desk(self.directory) as db:
            _sync(db)
            return [review for review, offer in _offers(db).items()
                    if offer["recipient"] == self.users[_id(user)]]

    def offer_card(self, tenant, user, review, recipient):
        """Build a confirmation card for the current owner after a roster selection."""
        principal = self._principal(tenant, user)
        sender, target = _id(user), _id(recipient)
        _require(sender in self.responders and target in self.responders
                 and self.users[sender] != self.users[target], "distinct responders required")
        with _desk(self.directory) as db:
            _sync(db)
            row = db.execute("""SELECT seq,revision FROM cases WHERE review=?
                AND status='claimed' AND owner=?""", (review, self.users[sender])).fetchone()
            _require(row and review not in _offers(db), "handoff unavailable")
        return self._card(principal, f"Offer incident {row[0]} to {self.users[target]} for 15 minutes?",
                          [("Offer", dict(kind="incident", review=review, revision=row[1],
                                          action="offer", target=target, recipient=self.users[target]))])

    def incident(self, tenant, user, review):
        principal = self._principal(tenant, user)
        _require(_id(user) in self.responders, "responder required")
        with _desk(self.directory) as db:
            _sync(db)
            row = db.execute("SELECT event,status,owner,revision,seq FROM cases WHERE review=?", (review,)).fetchone()
            offer = _offers(db).get(review)
        _require(row is not None, "unknown incident")
        raw, status, owner, revision, seq = row
        choices = ["claim"] if status == "open" else (
            ["release", "resolve"] if status == "claimed" and owner == self.users[_id(user)] else [])
        if offer:
            if owner == self.users[_id(user)]:
                choices.append("withdraw")
            elif offer["recipient"] == self.users[_id(user)]:
                choices = ["accept", "decline"]
        text = f"Sentra incident {seq} · {json.loads(raw)['state']} · {status}"
        if offer and choices:
            text += f" · {owner} offered to {offer['recipient']}"
        return self._card(principal, text,
                          [(a.title(), dict(kind="incident", review=review, revision=revision, action=a))
                           for a in choices])

    def _pending(self, client, user, approval):
        # A user-scoped runtime credential is required. An operator request without user_id fails.
        inbox = client._request("GET", "inbox")
        _require(inbox["user_id"] == self.users[_id(user)], "runtime identity mismatch")
        rows = [a for a in inbox["pending_approvals"] if a["id"] == approval and a["status"] == "pending"]
        _require(len(rows) == 1, "approval no longer pending")
        return rows[0]

    def approval(self, tenant, user, client, approval, *, reviewed=None):
        principal = self._principal(tenant, user)
        record = self._pending(client, user, _id(approval))
        actions = []
        label = "Review in the console or on your enrolled device."
        if reviewed is not None and record.get("sign") is None and not decision_status(self.directory, approval):
            _require(reviewed == _digest(record), "approval changed")
            label = "Confirm the record you reviewed in Sentra."
            actions = [(title, dict(kind="approval", approval=record["id"], review=reviewed,
                                    session=record["session_id"], action=choice))
                       for title, choice in (("Approve once", "approved"), ("Deny", "denied"))]
        return self._card(principal, f"Sentra approval {record['id']} · {label}", actions)

    def submit(self, tenant, user, value, *, client=None):
        principal = self._principal(tenant, user)
        _require(isinstance(value, dict) and set(value) == {"sentra"} and
                 isinstance(value["sentra"], str), "invalid action")
        token = _digest(value["sentra"])
        with _desk(self.directory) as db:
            row = db.execute("""SELECT body FROM actions WHERE token=? AND principal=?
                AND expires>? AND state='pending'""", (token, principal, int(time.time()))).fetchone()
            _require(row is not None, "expired, used or unauthorized action")
            item = json.loads(row[0])
            db.execute("""UPDATE actions SET state='used' WHERE state='pending'
                AND json_extract(body,'$.group')=?""", (item["group"],))
            if item["kind"] == "incident":
                _require(_id(user) in self.responders, "responder required")
                if item["action"] == "offer":
                    _require(item["target"] in self.responders and
                             self.users[item["target"]] == item["recipient"], "recipient changed")
                return _transition(db, item["review"], item["revision"], self.users[_id(user)],
                                   item["action"], recipient=item.get("recipient"))
            _require(client is not None, "runtime client required")
            db.execute("UPDATE actions SET state='reserved' WHERE token=?", (token,))
        # Reserve before the network call. Never replay an ambiguous decision.
        record = self._pending(client, user, item["approval"])
        _require(record.get("sign") is None and _digest(record) == item["review"], "approval changed")
        with _desk(self.directory) as db:
            inserted = db.execute("INSERT OR IGNORE INTO decisions VALUES (?,?,?,?,?)",
                                  (item["approval"], self.users[_id(user)], item["action"],
                                   "reserved", int(time.time())))
            _require(inserted.rowcount, "decision already reserved")
        result = client._request("POST", "approvals/" + item["approval"],
                                 dict(decision=item["action"], scope="once"))
        _require(result["id"] == item["approval"] and result["session_id"] == item["session"]
                 and result["status"] == item["action"], "unconfirmed approval")
        with _desk(self.directory) as db:
            db.execute("UPDATE actions SET state='confirmed' WHERE token=?", (token,))
            db.execute("UPDATE decisions SET state=? WHERE approval=?",
                       ("apply-error" if result.get("apply_error") else "confirmed", item["approval"]))
        return dict(status=result["status"], apply_error=bool(result.get("apply_error")))

    def handle_verified(self, activity, *, client=None):
        """Dispatch a personal-chat submission after the bot SDK authenticates the activity."""
        _require(activity["channelId"] == "msteams"
                 and activity["conversation"]["conversationType"] == "personal"
                 and activity["type"] in ("message", "invoke"), "personal Teams activity required")
        return self.submit(activity["channelData"]["tenant"]["id"], activity["from"]["aadObjectId"],
                           activity["value"], client=client)
