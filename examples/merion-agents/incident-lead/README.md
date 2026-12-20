# Rehearse a recovery decision with four agents

An incident leader proposes the preferred target. Three independently
bundled agents check placement, continuity and policy. Each evaluates
every option. If any reviewer challenges the first target, the leader
chooses the first remaining target every reviewer allowed and asks for a
fresh vote. If the intersection is empty the leader proposes a hold
(choice -1), all reviewers challenge it and the council requires human
review. Support is advice only. No guest has deployment or recovery tools.

## Offline rehearsal

From the repository root with Node 22 and Python 3.10 or later, install
the agent SDK dependencies once. The rehearsal itself needs no connection.

```sh
(cd sdk/agent-runtime && npm ci)
node scripts/incident-council.mjs examples/merion-agents/incident-lead/example.json
node --test scripts/incident-council.test.mjs
python3 scripts/test_incident_council.py
```

The example needs three replicas with a GPU each. Primary has four free
GPUs, but losing the largest host leaves only one. Reserve has six free
GPUs and four after a host loss. The second ballot supports reserve.
Change reserve's accessReviewed to false to exercise the hold path.
The local CLI exits 0 for support, 1 for human review and 2 for invalid
input or setup. It prints target labels and ballot evidence. Avoid
sensitive identifiers. The Python test uses the actual swarm router and
pack builder with local session transport.

## Evidence contract

Supply one to five ordered options. Each host lists free CPU cores, MiB
of memory and whole GPUs after reservations. Each identical replica must
fit on one host. The capacity reviewer removes the largest host by slot
count. This models single-host loss and fragmentation, not zones,
affinity, GPU models, scheduling queues or application health.

The continuity reviewer requires a tested restore, snapshot age within
RPO, restore plus verification within RTO and enough window left to
roll back. The policy reviewer requires access review, network readiness,
workload compatibility and recent evidence. Times are whole minutes.
Collect these inputs from trusted inventory and recovery exercises. They
are assertions, not live provider checks. Validate both the source and
the recommendation before any change.

## Runtime council

Keep the four sibling directories together for bundling. Deploy each
pack on a configured host, review its digest and fill in the team file
with the actual pins. All three reviewers are mandatory. Allow up to
eight sessions. Each reviewer receives the full scenario.

```sh
for role in lead capacity continuity policy; do
  ./scripts/merionctl deploy "examples/merion-agents/incident-$role"
done
cp examples/merion-agents/incident-lead/team.json /tmp/incident-team.json
# Replace each placeholder with the reviewed deployment digest.
sentra-swarm /tmp/incident-team.json --check
sentra-swarm /tmp/incident-team.json --user-id operator --run-id rehearsal-001 \
  < examples/merion-agents/incident-lead/example.json
```

Use a fresh run ID for changed inputs. The runtime CLI returns exit 3
for human review. Proposal and message limits apply to compact JSON.
