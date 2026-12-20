# Proven infrastructure (Phase 4)

Closes the remaining P2 items from the v0.3 foundation epic:

| Issue | Deliverable |
|-------|-------------|
| #14 | [`../../benchmarks/`](https://github.com/zyvorai/sentra/blob/main/benchmarks/README.md) harness + published baseline template |
| #15 | [Chaos / HA qualification](CHAOS.md) + crate tests |
| #16 | [`../../scripts/upgrade-rollback.sh`](https://github.com/zyvorai/sentra/blob/main/scripts/upgrade-rollback.sh) N→N+1 contract |
| #17 | [Compatibility matrix](COMPATIBILITY.md) + [SLOs](SLOS.md) |
| Cloud | [Cloud readiness](../cloud/readiness.md): unit/fixture tested only, **not run on a real cloud** |

These documents record **what is measured in-tree** versus **what still requires a live FluxVM lab**. They do not reintroduce the fictional etcd-cluster / memory-live-migration claims removed in 0.2.0.
