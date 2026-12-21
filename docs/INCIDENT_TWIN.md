# Rehearse a recovery plan over time

The offline twin sends projected inventories to the four incident council
agents locally. It models whether a new recovery could be approved at each
minute. A blocked minute means no site won unanimous support. It does
not measure service downtime or track an in-flight restore. No credentials,
cluster connection or model are used.

With Node 22 or later and the agent SDK dependencies installed, run from
the repository root.

```sh
node scripts/incident-twin.mjs scripts/incident-twin.example.json
node scripts/incident-twin.mjs scripts/incident-twin.example.json --minimize
node --test scripts/incident-*.test.mjs
```

The example intentionally exits 1. Its reserve network goes offline at
minute 3. Demand increases at minute 8 and a primary host fails at minute
10. Adding a three-GPU host cuts the unsupported interval from nine minutes
to two. The reserve network returns at minute 12. Duplicate the addition
in the JSON array to model a second identical host and rerun the search.
Both hosts are required to keep an approved option throughout this scenario.

## Inputs

Start from [the example](../scripts/incident-twin.example.json). Use free
resources after existing reservations, in whole CPU cores, MiB and GPUs.
The original incident plan includes recovery deadlines, a rollback window,
review evidence and sites in operator preference order. Each projected
proposal must still fit the incident council's 4095-byte envelope.

- `minutes` spans 1 to 1440 whole minutes. The first minute is zero.
- `additions` appends up to 16 hosts to named sites from minute zero.
- `events` holds up to 128 changes in any order. All times are offsets
  from the initial plan. Outages include the start and exclude the end.

| Kind | Fields besides kind and at | Effect |
| --- | --- | --- |
| demand | replicas | Replace required replica count until the next change |
| host | target, index, until | Disable an original host by zero-based index |
| network | target, until | Mark a site unreachable |
| site | target, until | Remove reachability and all capacity including additions |
| snapshot | target | Reset snapshot age only |
| review | target | Reset evidence age only |

Review and snapshot events are hypothetical successful refreshes. They
never change access approval or restore test outcomes. Ages increase every
minute. An age exactly on its limit is accepted. Other deadlines stay fixed
and apply to a recovery started at that minute. Outages stack, and the
capacity agent continues requiring headroom for one more host failure.

## Reading the result

Inspect intervals for both selections and per-site objections. Switches count
changes between successive supported targets, including across a gap.
The isolated outage sweep separately tests every single host and site loss
against the initial snapshot without timeline events. Its raw case counts
can differ when new hosts are added. Check the additional hosts there
because only original hosts have stable indices in the shared timeline.

The default command exits 0 for a fully supported proposed timeline, 1 for
any blocked minutes and 2 for invalid inputs or execution errors. The
isolated sweep is informational. Input files are limited to 64 KiB.

Use `--minimize` to find the fewest additional hosts from the supplied list
that cover the timeline. The search returns zero-based addition indices.
It minimizes host count, not price. Ties follow ascending subset bit masks.
It first checks the empty and full sets. Adding a host cannot decrease
capacity after subtracting the largest host, and the other agents do not
vote on host count. Therefore the search can skip baseline-supported
intervals and stop if even the full set fails. Enumeration accepts up to
eight additions and 8192 subset-interval comparisons. A result applies
only to the supplied events, resource assumptions and council rules.
