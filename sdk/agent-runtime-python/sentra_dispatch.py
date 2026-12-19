# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Budgeted specialist selection for the swarm router."""

import json


class DispatchError(ValueError):
    """A participant violated the dispatch protocol."""


def _integer(value, maximum=1_000_000_000):
    return type(value) is int and 0 <= value <= maximum


def _field(reply, name):
    if not isinstance(reply, dict) or set(reply) != {name}:
        raise DispatchError("unexpected dispatch response")
    return reply[name]


def _message(agent, text):
    return {"to": agent, "text": text}


def _reviewers(policy, leader, deployments):
    if "verification" not in policy:
        return None
    config = policy["verification"]
    if not isinstance(config, dict) or set(config) - {"reviewers", "quorum", "required"}:
        raise ValueError("invalid verification policy")
    names = config.get("reviewers")
    required = config.get("required", [])
    if (not isinstance(names, list) or not names
            or any(not isinstance(n, str) or n == leader or n not in deployments for n in names)
            or len(set(names)) != len(names)
            or not isinstance(required, list) or any(n not in names for n in required)
            or len(set(required)) != len(required)):
        raise ValueError("invalid dispatch reviewer roster")
    pins = list(deployments.values())
    if any(pins.count(deployments[n]) != 1 for n in names):
        raise ValueError("each reviewer requires a distinct deployment digest")
    quorum = config.get("quorum", len(names))
    if type(quorum) is not int or not len(names) // 2 < quorum <= len(names):
        raise ValueError("verification requires a strict majority")
    return dict(reviewers=sorted(names), quorum=quorum, required=sorted(required))


def _verify(config, outputs):
    ballots = []
    for agent, reply in sorted(outputs, key=lambda item: item[0]):
        if (not isinstance(reply, dict) or set(reply) != {"verdict", "reason"}
                or reply["verdict"] not in ("approve", "reject", "abstain")):
            raise DispatchError("invalid verification verdict")
        reason = reply["reason"]
        try:
            valid = isinstance(reason, str) and reason.strip() and len(reason.encode()) <= 1024
        except UnicodeError:
            valid = False
        if not valid:
            raise DispatchError("invalid verification reason")
        ballots.append(dict(reviewer=agent, **reply))
    tally = {v: sum(b["verdict"] == v for b in ballots)
             for v in ("approve", "reject", "abstain")}
    approvals = {b["reviewer"] for b in ballots if b["verdict"] == "approve"}
    missing = sorted(set(config["required"]) - approvals)
    passed = not tally["reject"] and not missing and len(approvals) >= config["quorum"]
    return dict(passed=passed, tally=tally, missing_required=missing,
                quorum=config["quorum"], ballots=ballots)


def dispatch_counts(result):
    """Omit names, session IDs, prices, task content and free-form reasons."""
    decision = result["decision"]
    offers = decision["offers"]
    summary = dict(status=decision["status"], rounds=result["rounds"],
                   messages=result["messages"], sessions=len(result["trace"]),
                   offers={s: sum(o["status"] == s for o in offers)
                           for s in ("eligible", "declined", "over_budget", "too_slow")})
    if "verification" in decision:
        report = decision["verification"]
        summary.update(tally=report["tally"], quorum=report["quorum"],
                       missing_required=len(report["missing_required"]))
    return summary


class Dispatch:
    """Solicit offers, select one specialist and return its work to the leader."""

    phases = ("brief", "quote", "award", "work", "review", "verify")

    def __init__(self, leader, deployments, routes, policy, rounds, sessions, messages, task=None):
        self.leader = leader
        self.roster = dict(deployments)
        allowed = {"max_cost", "max_seconds", "min_offers", "prefer", "verification"}
        if not isinstance(policy, dict) or set(policy) - allowed:
            raise ValueError("invalid dispatch policy")
        self.verification = _reviewers(policy, leader, deployments)
        self.reviewers = self.verification["reviewers"] if self.verification else []
        self.workers = sorted(set(deployments) - {leader} - set(self.reviewers))
        count = len(self.workers)
        if count < 2:
            raise ValueError("dispatch requires at least two workers")
        self.task = task
        self.report = None
        self.answer = None
        cost = policy.get("max_cost")
        seconds = policy.get("max_seconds")
        minimum = policy.get("min_offers", 1)
        prefer = policy.get("prefer", "cost")
        if (not _integer(cost) or not _integer(seconds, 86400) or not seconds
                or not _integer(minimum, count) or not minimum or prefer not in ("cost", "seconds")):
            raise ValueError("invalid dispatch limits or preference")
        # The award can reveal information about every competing offer.
        if any(set(deployments) - {name} != routes[name] for name in deployments):
            raise ValueError("competitive selection requires all peer routes")
        reviewers = len(self.reviewers)
        self.worst_case = dict(rounds=6 if reviewers else 5, sessions=count + 4 + reviewers,
                               messages=2 * count + 2 + 4 * reviewers)
        if (rounds < self.worst_case["rounds"] or sessions < self.worst_case["sessions"]
                or messages < self.worst_case["messages"]):
            raise ValueError("swarm budgets cannot cover dispatch")
        self.policy = dict(max_cost=cost, max_seconds=seconds, min_offers=minimum, prefer=prefer)
        if self.verification:
            self.policy["verification"] = self.verification
        self.offers = []
        self.winner = None

    def envelope(self, number):
        return dict(phase=self.phases[number - 1], policy=self.policy, deployments=self.roster,
                    selected=self.winner)

    def _rank(self, outputs):
        eligible = []
        for agent, reply in sorted(outputs, key=lambda pair: pair[0]):
            if isinstance(reply, dict) and set(reply) == {"decline"} and reply["decline"] is True:
                self.offers.append(dict(agent=agent, status="declined"))
                continue
            quote = _field(reply, "quote")
            if (not isinstance(quote, dict) or set(quote) != {"cost", "seconds"}
                    or not _integer(quote["cost"]) or not _integer(quote["seconds"], 86400)
                    or not quote["seconds"]):
                raise DispatchError("invalid dispatch quote")
            status = "eligible"
            if quote["cost"] > self.policy["max_cost"]:
                status = "over_budget"
            elif quote["seconds"] > self.policy["max_seconds"]:
                status = "too_slow"
            else:
                first, second = quote["cost"], quote["seconds"]
                if self.policy["prefer"] == "seconds":
                    first, second = second, first
                eligible.append((first, second, agent))
            self.offers.append(dict(agent=agent, status=status, **quote))
        if len(eligible) >= self.policy["min_offers"]:
            self.winner = min(eligible)[2]

    def decision(self):
        decision = dict(status="assigned" if self.winner else "human_review",
                        selected=self.winner, offers=self.offers)
        if self.report:
            decision.update(status="verified" if self.report["passed"] else "human_review",
                            verification=self.report)
        return decision

    def advance(self, number, outputs):
        """Return ordinary router outputs, or None for a terminal decision."""
        expected = self.workers if number == 2 else [self.winner if number == 4 else self.leader]
        if number == 6:
            expected = self.reviewers
        if not expected or sorted(agent for agent, _ in outputs) != expected:
            raise DispatchError("unexpected dispatch participants")
        agent, reply = outputs[0]
        if number == 1:
            if not isinstance(reply, dict) or set(reply) != {"brief", "state"}:
                raise DispatchError("expected a brief and private leader state")
            return [(agent, dict(state=reply["state"], messages=[
                _message(worker, reply["brief"]) for worker in self.workers]))]
        if number == 2:
            self._rank(outputs)
            if not self.winner:
                return None
            return [(offer["agent"], dict(messages=[_message(
                self.leader, json.dumps(offer, sort_keys=True))])) for offer in self.offers]
        if number == 3:
            self.assignment = _field(reply, "assignment")
            return [(agent, dict(messages=[_message(self.winner, self.assignment)]))]
        if number == 4:
            self.work = _field(reply, "result")
            return [(agent, dict(messages=[_message(self.leader, self.work)]))]
        if number == 5 and self.verification:
            self.candidate = _field(reply, "final")
            # Preserve exact text and route all evidence through the ordinary
            # message size, provenance and budget checks before verification.
            evidence = (self.task, self.assignment, self.work, self.candidate)
            return [(agent, dict(messages=[_message(name, text)
                                          for name in self.reviewers for text in evidence]))]
        if number == 6:
            self.report = _verify(self.verification, outputs)
            if self.report["passed"]:
                self.answer = self.candidate
            return None
        return [(agent, dict(final=_field(reply, "final")))]
