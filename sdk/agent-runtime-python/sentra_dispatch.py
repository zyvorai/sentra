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


class Dispatch:
    """Solicit offers, select one specialist and return its work to the leader."""

    phases = ("brief", "quote", "award", "work", "review")

    def __init__(self, leader, deployments, routes, policy, rounds, sessions, messages):
        self.leader = leader
        self.roster = dict(deployments)
        self.workers = sorted(set(deployments) - {leader})
        count = len(self.workers)
        allowed = {"max_cost", "max_seconds", "min_offers", "prefer"}
        if not isinstance(policy, dict) or set(policy) - allowed or count < 2:
            raise ValueError("dispatch requires a policy and at least two workers")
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
        self.worst_case = dict(rounds=5, sessions=count + 4, messages=2 * count + 2)
        if rounds < 5 or sessions < count + 4 or messages < 2 * count + 2:
            raise ValueError("swarm budgets cannot cover dispatch")
        self.policy = dict(max_cost=cost, max_seconds=seconds, min_offers=minimum, prefer=prefer)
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
        return dict(status="assigned" if self.winner else "human_review",
                    selected=self.winner, offers=self.offers)

    def advance(self, number, outputs):
        """Return ordinary router outputs, or None if no award is possible."""
        expected = self.workers if number == 2 else [self.winner if number == 4 else self.leader]
        if sorted(agent for agent, _ in outputs) != expected:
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
            return [(agent, dict(messages=[_message(self.winner, _field(reply, "assignment"))]))]
        if number == 4:
            return [(agent, dict(messages=[_message(self.leader, _field(reply, "result"))]))]
        return [(agent, dict(final=_field(reply, "final")))]
