# SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
"""Optional proposal and ballot protocol for the Sentra swarm router."""

import json


class CouncilError(ValueError):
    """Invalid agent output. The message contains no agent-supplied text."""


def _bounded(text, limit):
    if not isinstance(text, str) or not text.strip():
        return False
    try:
        return len(text.encode("utf-8")) <= limit
    except UnicodeError:
        return False


class Council:
    """Each cycle has a proposal barrier and an independent ballot barrier."""

    def __init__(self, leader, deployments, routes, policy, max_rounds, max_sessions, max_messages):
        if not isinstance(policy, dict) or set(policy) - {"quorum", "must_support", "revisions"}:
            raise ValueError("invalid council policy")
        self.leader = leader
        self.reviewers = sorted(set(deployments) - {leader})
        count = len(self.reviewers)
        quorum = policy.get("quorum", count)
        revisions = policy.get("revisions", 0)
        required = policy.get("must_support", [])
        if count < 2 or type(quorum) is not int or not count // 2 < quorum <= count:
            raise ValueError("council needs at least two reviewers and a strict majority")
        if type(revisions) is not int or not 0 <= revisions <= 5:
            raise ValueError("revisions must be an integer from zero to five")
        if (not isinstance(required, list) or any(name not in self.reviewers for name in required)
                or len(set(required)) != len(required)):
            raise ValueError("must_support must contain distinct reviewer names")
        for reviewer in self.reviewers:
            if reviewer not in routes[leader] or leader not in routes[reviewer]:
                raise ValueError("council needs two-way leader routes")
            # A revised proposal can carry information from every earlier reviewer.
            if revisions and not (set(self.reviewers) - {reviewer}) <= routes[reviewer]:
                raise ValueError("revision feedback requires all reviewer routes")
        cycles = revisions + 1
        if (max_rounds < 2 * cycles or max_sessions < cycles * (count + 1)
                or max_messages < count * (2 * cycles - 1)):
            raise ValueError("swarm budgets cannot cover the council's worst case")
        self.policy = dict(quorum=quorum, must_support=sorted(required), revisions=revisions)
        self.roster = dict(sorted(deployments.items()))
        self.proposals = []
        self.history = []

    def envelope(self, number):
        # Bind both the panel and decision rule to every replayed input.
        return dict(phase="propose" if number % 2 else "vote", revision=(number - 1) // 2,
                    policy=self.policy, deployments=self.roster)

    def propose(self, outputs):
        if len(outputs) != 1 or outputs[0][0] != self.leader:
            raise CouncilError("unexpected proposal sender")
        result = outputs[0][1]
        if (not isinstance(result, dict) or set(result) != {"proposal"}
                or not _bounded(result["proposal"], 4096)):
            raise CouncilError("leader must return exactly one bounded proposal")
        proposal = result["proposal"]
        if proposal in self.proposals:
            raise CouncilError("leader repeated a previous proposal")
        self.proposals.append(proposal)
        # Preserve the previous proposal for the leader's next turn only.
        return [(self.leader, dict(state=proposal, messages=[
            {"to": reviewer, "text": proposal} for reviewer in self.reviewers
        ]))]

    def vote(self, outputs):
        if sorted(name for name, _ in outputs) != self.reviewers:
            raise CouncilError("incomplete or duplicate reviewer roster")
        ballots = []
        feedback = []
        for name, ballot in sorted(outputs):
            if (not isinstance(ballot, dict) or set(ballot) != {"vote", "reason"}
                    or ballot["vote"] not in ("support", "challenge", "abstain")
                    or not _bounded(ballot["reason"], 2048)):
                raise CouncilError("invalid ballot")
            # Identity comes from the verified turn, never from guest output.
            ballots.append({"reviewer": name, **ballot})
            text = json.dumps(ballot, ensure_ascii=False, sort_keys=True)
            if not _bounded(text, 4096):
                raise CouncilError("encoded ballot exceeds the message limit")
            feedback.append((name, {"messages": [{"to": self.leader, "text": text}]}))
        supporters = {b["reviewer"] for b in ballots if b["vote"] == "support"}
        missing = sorted(set(self.policy["must_support"]) - supporters)
        tally = {v: sum(b["vote"] == v for b in ballots) for v in ("support", "challenge", "abstain")}
        self.history.append(dict(revision=len(self.history), proposal=self.proposals[-1],
                                 ballots=ballots, tally=tally, missing_required=missing))
        supported = len(supporters) >= self.policy["quorum"] and not missing
        if not supported and len(self.history) <= self.policy["revisions"]:
            return feedback, None
        return [], dict(status="supported" if supported else "human_review", policy=self.policy,
                        history=self.history)


def counts_only(result):
    """Produce a shareable summary with no tasks, agent identifiers or ballot text."""
    decision = result["decision"]
    return dict(status=decision["status"], quorum=decision["policy"]["quorum"],
                rounds=result["rounds"], sessions=len(result["trace"]), messages=result["messages"],
                history=[dict(revision=h["revision"], tally=h["tally"],
                              missing_required=len(h["missing_required"])) for h in decision["history"]])
