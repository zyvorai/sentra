// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

//! The console's Cloud page: the facts `sentractl cloud check` already gathers (same detection code, `crate::readiness`),
//! plus two more read-only host facts (the default route's MTU and whether the metadata guard rule is loaded), shaped for
//! one JSON answer. Nothing here calls a cloud API: the only network traffic is the instance metadata request the check
//! already makes, and `nft list table` is a local read.
//!
//! Remediation text is never written here: each condition carries the `fix` of the check that failed.

use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::{detect_and_check_at, Check, Provider, Report, Status, IMDS_BASE};

/// The nftables table `scripts/cloud/imds-guard.sh` loads.
pub const GUARD_TABLE: &str = "sentra_imds";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionKind {
    /// DMI does not name a public cloud: no metadata request was made.
    NotCloud,
    /// A cloud was recognised but its metadata service did not answer.
    MetadataUnreachable,
    /// `/dev/kvm` is missing: FluxVM microVMs cannot start here.
    KvmMissing,
    /// Spot or preemptible capacity the provider can reclaim.
    Spot,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Condition {
    pub kind: ConditionKind,
    pub title: String,
    pub detail: String,
    /// Empty when there is nothing to do.
    pub remediation: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GuardState {
    /// The table is loaded and holds the metadata drop rule.
    Active,
    /// The table is missing, or loaded without the drop rule.
    Inactive,
    /// This process could not read nftables (no `nft`, or no permission): nothing is claimed.
    Unknown,
    /// Not a cloud host: there is no metadata endpoint to guard.
    NotApplicable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImdsGuard {
    pub state: GuardState,
    pub detail: String,
    /// Empty unless the guard is inactive.
    pub remediation: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Mtu {
    /// The default route's interface; empty when there is none.
    pub interface: String,
    /// `None` when it could not be read.
    pub mtu: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Kvm {
    /// `/dev/kvm` exists.
    pub dev_kvm: bool,
    /// `vmx` or `svm` is visible in `/proc/cpuinfo`.
    pub cpu_virt_flags: bool,
    /// Running inside someone else's hypervisor, so KVM is nested.
    pub nested: bool,
    pub bare_metal: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloudView {
    /// A public cloud was recognised.
    pub cloud: bool,
    pub provider: Provider,
    pub region: String,
    pub zone: String,
    pub instance_type: String,
    pub instance_id: String,
    pub spot: bool,
    pub kvm: Kvm,
    pub time_sync: Check,
    pub mtu: Mtu,
    pub imds_guard: ImdsGuard,
    /// Every preflight verdict, with its remediation, in the order `sentractl cloud check` prints them.
    pub checks: Vec<Check>,
    pub conditions: Vec<Condition>,
    /// No check failed (warnings allowed): the exit status of `sentractl cloud check`.
    pub ok: bool,
}

/// What reading the nftables table produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Probe {
    /// `nft list table` succeeded with this output.
    Output(String),
    /// It exited non-zero with this stderr.
    Failed(String),
    /// It could not run (not installed, or timed out).
    Unavailable(String),
}

const GUARD_INSTALL: &str =
    "On a host that runs FluxVM guests: sudo scripts/cloud/imds-guard.sh install (not persistent across reboot; see docs/cloud/hardening.md). The host itself is unaffected: the rules sit in the forward hook only.";

pub fn classify_guard(cloud: bool, probe: &Probe) -> ImdsGuard {
    let g = |state, detail: &str, remediation: &str| ImdsGuard {
        state,
        detail: detail.into(),
        remediation: remediation.into(),
    };
    if !cloud {
        return g(
            GuardState::NotApplicable,
            "not a cloud host: there is no metadata endpoint to guard",
            "",
        );
    }
    match probe {
        Probe::Output(out) => {
            let rules = out
                .lines()
                .filter(|l| l.contains("169.254.169.254") && l.contains("drop"))
                .count();
            if rules > 0 {
                g(
                    GuardState::Active,
                    &format!("table inet {GUARD_TABLE} is loaded and drops forwarded traffic to the metadata address"),
                    "",
                )
            } else {
                g(
                    GuardState::Inactive,
                    &format!("table inet {GUARD_TABLE} is loaded but has no drop rule for 169.254.169.254"),
                    GUARD_INSTALL,
                )
            }
        }
        Probe::Failed(err) => {
            let e = err.to_ascii_lowercase();
            if e.contains("operation not permitted") || e.contains("permission denied") {
                g(
                    GuardState::Unknown,
                    "sentrad cannot read nftables (it needs CAP_NET_ADMIN), so the guard state is not known",
                    "",
                )
            } else if e.contains("no such file or directory") {
                g(
                    GuardState::Inactive,
                    &format!("table inet {GUARD_TABLE} is not loaded"),
                    GUARD_INSTALL,
                )
            } else {
                g(
                    GuardState::Unknown,
                    &format!(
                        "nft answered with an error, so the guard state is not known: {}",
                        err.trim().lines().next().unwrap_or("")
                    ),
                    "",
                )
            }
        }
        Probe::Unavailable(why) => g(
            GuardState::Unknown,
            &format!("could not run nft ({why}), so the guard state is not known"),
            "",
        ),
    }
}

/// Read the table with `nft list table inet sentra_imds` (no root needed to *try*; without CAP_NET_ADMIN it reports Unknown).
pub async fn probe_nft() -> Probe {
    let run = tokio::process::Command::new("nft")
        .args(["list", "table", "inet", GUARD_TABLE])
        .kill_on_drop(true)
        .output();
    match tokio::time::timeout(Duration::from_secs(2), run).await {
        Err(_) => Probe::Unavailable("timed out".into()),
        Ok(Err(e)) => Probe::Unavailable(e.to_string()),
        Ok(Ok(o)) if o.status.success() => {
            Probe::Output(String::from_utf8_lossy(&o.stdout).into_owned())
        }
        Ok(Ok(o)) => Probe::Failed(String::from_utf8_lossy(&o.stderr).into_owned()),
    }
}

/// The default route's interface (lowest metric among routes to 0.0.0.0/0 that are up) and its MTU, from `/proc` and `/sys`.
pub fn read_mtu(root: &Path) -> Mtu {
    let routes = std::fs::read_to_string(root.join("proc/net/route")).unwrap_or_default();
    let iface = routes
        .lines()
        .skip(1)
        .filter_map(|l| {
            let f: Vec<&str> = l.split_whitespace().collect();
            // Iface Destination Gateway Flags RefCnt Use Metric Mask ...
            let up = u32::from_str_radix(f.get(3)?, 16).ok()? & 1 == 1;
            if f.get(1) != Some(&"00000000") || !up {
                return None;
            }
            Some((f.get(6)?.parse::<u32>().ok()?, f[0].to_string()))
        })
        .min_by_key(|(m, _)| *m)
        .map(|(_, i)| i)
        .unwrap_or_default();
    // An interface name comes from the kernel's table but is still kept to a plain file name before it joins a path.
    let plain = !iface.is_empty()
        && iface.len() <= 15
        && iface
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'));
    let mtu = plain
        .then(|| std::fs::read_to_string(root.join("sys/class/net").join(&iface).join("mtu")).ok())
        .flatten()
        .and_then(|s| s.trim().parse().ok());
    Mtu {
        interface: if plain { iface } else { String::new() },
        mtu,
    }
}

fn find<'a>(r: &'a Report, name: &str) -> Option<&'a Check> {
    r.checks.iter().find(|c| c.name == name)
}

/// Shape a report and the two extra facts into the console's answer. Pure: no I/O.
pub fn build(report: Report, mtu: Mtu, guard: ImdsGuard) -> CloudView {
    let cloud = report.provider != Provider::Other;
    let kvm = Kvm {
        dev_kvm: report.kvm_ready,
        cpu_virt_flags: find(&report, "cpu_virt_flags").is_some_and(|c| c.status == Status::Pass),
        nested: report.virtualized,
        bare_metal: report.bare_metal,
    };
    let time_sync = find(&report, "time_sync").cloned().unwrap_or(Check {
        name: "time_sync".into(),
        status: Status::Warn,
        detail: "not checked".into(),
        fix: String::new(),
    });
    let mut conditions = Vec::new();
    if !cloud {
        conditions.push(Condition {
            kind: ConditionKind::NotCloud,
            title: "Not a cloud host".into(),
            detail: "No public cloud was recognised from the machine's DMI strings, so no metadata request was made. Region, zone and instance fields stay empty.".into(),
            remediation: String::new(),
        });
    }
    if !report.kvm_ready {
        let (detail, fix) = ["dev_kvm", "cpu_virt_flags"]
            .iter()
            .filter_map(|n| find(&report, n))
            .find(|c| c.status == Status::Fail)
            .map(|c| (c.detail.clone(), c.fix.clone()))
            .unwrap_or(("/dev/kvm missing".into(), String::new()));
        conditions.push(Condition {
            kind: ConditionKind::KvmMissing,
            title: "KVM missing".into(),
            detail,
            remediation: fix,
        });
    }
    if let Some(m) = find(&report, "metadata").filter(|c| c.status == Status::Warn) {
        conditions.push(Condition {
            kind: ConditionKind::MetadataUnreachable,
            title: "Metadata unreachable".into(),
            detail: m.detail.clone(),
            remediation: m.fix.clone(),
        });
    }
    if let Some(s) = find(&report, "spot") {
        conditions.push(Condition {
            kind: ConditionKind::Spot,
            title: "Spot or preemptible capacity".into(),
            detail: s.detail.clone(),
            remediation: s.fix.clone(),
        });
    }
    CloudView {
        cloud,
        provider: report.provider,
        region: report.info.region.clone(),
        zone: report.info.zone.clone(),
        instance_type: report.info.instance_type.clone(),
        instance_id: report.info.instance_id.clone(),
        spot: report.info.spot,
        kvm,
        time_sync,
        mtu,
        imds_guard: guard,
        ok: report.ok(),
        checks: report.checks,
        conditions,
    }
}

/// Collect against a filesystem root and metadata base URL (fixtures and a mock in tests).
pub async fn collect_at(root: &Path, imds_base: &str, probe: Probe) -> CloudView {
    let report = detect_and_check_at(root, imds_base).await;
    let guard = classify_guard(report.provider != Provider::Other, &probe);
    build(report, read_mtu(root), guard)
}

/// Collect for this machine. The nftables table is only read on a recognised cloud host.
pub async fn collect() -> CloudView {
    let root = Path::new("/");
    let report = detect_and_check_at(root, IMDS_BASE).await;
    let cloud = report.provider != Provider::Other;
    let guard = if cloud {
        classify_guard(true, &probe_nft().await)
    } else {
        classify_guard(false, &Probe::Output(String::new()))
    };
    build(report, read_mtu(root), guard)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tests::{mkroot, mock};

    fn put(root: &Path, rel: &str, body: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, body).unwrap();
    }

    const NFT_ACTIVE: &str = "table inet sentra_imds {\n  chain forward {\n    type filter hook forward priority -10; policy accept;\n    ip daddr 169.254.169.254 counter packets 0 bytes 0 drop comment \"sentra: cloud metadata (IPv4)\"\n  }\n}\n";

    #[tokio::test]
    async fn aws_view_carries_every_fact_from_the_fixtures() {
        let m = mock(200).await;
        let root = mkroot("aws", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        put(root.path(), "proc/net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nens5\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\n");
        put(root.path(), "sys/class/net/ens5/mtu", "9001\n");
        put(root.path(), "run/systemd/timesync/synchronized", "");
        let v = collect_at(root.path(), &m.base, Probe::Output(NFT_ACTIVE.into())).await;
        assert!(v.cloud && v.ok);
        assert_eq!(v.provider, Provider::Aws);
        assert_eq!(
            (
                v.region.as_str(),
                v.zone.as_str(),
                v.instance_type.as_str(),
                v.instance_id.as_str()
            ),
            (
                crate::tests::fx("aws/imds", "region").as_str(),
                crate::tests::fx("aws/imds", "az").as_str(),
                crate::tests::fx("aws/imds", "instance-type").as_str(),
                crate::tests::fx("aws/imds", "instance-id").as_str()
            )
        );
        assert!(v.spot, "the aws fixture life-cycle is spot");
        assert!(v.kvm.dev_kvm && v.kvm.cpu_virt_flags && v.kvm.nested && !v.kvm.bare_metal);
        assert_eq!(v.time_sync.status, Status::Pass);
        assert_eq!(
            v.mtu,
            Mtu {
                interface: "ens5".into(),
                mtu: Some(9001)
            }
        );
        assert_eq!(v.imds_guard.state, GuardState::Active);
        let kinds: Vec<_> = v.conditions.iter().map(|c| c.kind).collect();
        assert_eq!(kinds, vec![ConditionKind::Spot]);
        assert!(v.checks.iter().any(|c| c.name == "dev_kvm"));
    }

    #[tokio::test]
    async fn spot_is_a_condition_with_the_check_remediation() {
        let m = mock(200).await;
        let root = mkroot("gcp", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        let v = collect_at(
            root.path(),
            &m.base,
            Probe::Failed("Error: No such file or directory".into()),
        )
        .await;
        assert!(v.spot, "the gcp fixture is preemptible");
        let c = v
            .conditions
            .iter()
            .find(|c| c.kind == ConditionKind::Spot)
            .unwrap();
        assert!(c.remediation.contains("off-instance"));
        assert_eq!(v.imds_guard.state, GuardState::Inactive);
        assert!(v.imds_guard.remediation.contains("imds-guard.sh install"));
    }

    #[tokio::test]
    async fn not_a_cloud_host_makes_no_request_and_says_so() {
        let m = mock(200).await;
        let root = mkroot("other", "fpu vmx", true, &["kvm", "kvm_intel"]);
        let v = collect_at(
            root.path(),
            &m.base,
            Probe::Unavailable("never read".into()),
        )
        .await;
        assert!(m.seen.lock().unwrap().is_empty());
        assert!(!v.cloud);
        assert_eq!(v.provider, Provider::Other);
        assert!(v.region.is_empty() && v.zone.is_empty() && v.instance_id.is_empty());
        let kinds: Vec<_> = v.conditions.iter().map(|c| c.kind).collect();
        assert_eq!(kinds, vec![ConditionKind::NotCloud]);
        assert_eq!(v.imds_guard.state, GuardState::NotApplicable);
        assert_eq!(
            v.mtu,
            Mtu {
                interface: String::new(),
                mtu: None
            }
        );
    }

    #[tokio::test]
    async fn unreachable_metadata_keeps_the_provider_and_names_the_condition() {
        let root = mkroot("gcp", "fpu hypervisor vmx", true, &["kvm", "kvm_intel"]);
        let v = collect_at(
            root.path(),
            "http://127.0.0.1:9",
            Probe::Output(NFT_ACTIVE.into()),
        )
        .await;
        assert_eq!(v.provider, Provider::Gcp);
        assert!(v.ok, "an unreachable metadata service is a warning");
        let c = v
            .conditions
            .iter()
            .find(|c| c.kind == ConditionKind::MetadataUnreachable)
            .unwrap();
        assert!(c.detail.contains("did not answer"));
        assert!(c.remediation.contains("firewall"));
        assert!(v.region.is_empty() && v.zone.is_empty());
    }

    #[tokio::test]
    async fn kvm_missing_carries_the_providers_remediation_and_fails() {
        let m = mock(200).await;
        for (p, needle) in [
            ("aws", "NestedVirtualization=enabled"),
            ("gcp", "--enable-nested-virtualization"),
            ("azure", "Nested Virtualization: Supported"),
        ] {
            let root = mkroot(p, "fpu hypervisor", false, &[]);
            let v = collect_at(root.path(), &m.base, Probe::Output(String::new())).await;
            assert!(!v.ok, "{p}");
            assert!(!v.kvm.dev_kvm && !v.kvm.cpu_virt_flags, "{p}");
            let c = v
                .conditions
                .iter()
                .find(|c| c.kind == ConditionKind::KvmMissing)
                .unwrap();
            assert!(c.remediation.contains(needle), "{p}: {}", c.remediation);
        }
    }

    #[tokio::test]
    async fn view_json_has_the_documented_keys() {
        let root = mkroot("other", "fpu vmx", true, &["kvm", "kvm_intel"]);
        let v = collect_at(
            root.path(),
            "http://127.0.0.1:9",
            Probe::Output(String::new()),
        )
        .await;
        let j = serde_json::to_value(&v).unwrap();
        for k in [
            "cloud",
            "provider",
            "region",
            "zone",
            "instance_type",
            "instance_id",
            "spot",
            "kvm",
            "time_sync",
            "mtu",
            "imds_guard",
            "checks",
            "conditions",
            "ok",
        ] {
            assert!(j.get(k).is_some(), "missing {k}");
        }
        assert_eq!(j["provider"], "other");
        assert_eq!(j["conditions"][0]["kind"], "not_cloud");
        assert_eq!(j["imds_guard"]["state"], "not_applicable");
        let back: CloudView = serde_json::from_value(j).unwrap();
        assert_eq!(back, v);
    }

    #[test]
    fn guard_classification_never_claims_more_than_it_read() {
        use GuardState::*;
        assert_eq!(
            classify_guard(true, &Probe::Output(NFT_ACTIVE.into())).state,
            Active
        );
        // table present but without the drop rule
        assert_eq!(
            classify_guard(true, &Probe::Output("table inet sentra_imds {\n}\n".into())).state,
            Inactive
        );
        assert_eq!(
            classify_guard(
                true,
                &Probe::Failed(
                    "Error: No such file or directory\nlist table inet sentra_imds".into()
                )
            )
            .state,
            Inactive
        );
        assert_eq!(
            classify_guard(
                true,
                &Probe::Failed("Operation not permitted (you must be root)".into())
            )
            .state,
            Unknown
        );
        assert_eq!(
            classify_guard(
                true,
                &Probe::Failed("netlink: Error: Permission denied".into())
            )
            .state,
            Unknown
        );
        assert_eq!(
            classify_guard(true, &Probe::Failed("something odd".into())).state,
            Unknown
        );
        assert_eq!(
            classify_guard(
                true,
                &Probe::Unavailable("No such file or directory (os error 2)".into())
            )
            .state,
            Unknown
        );
        assert_eq!(
            classify_guard(false, &Probe::Output(NFT_ACTIVE.into())).state,
            NotApplicable
        );
        assert!(classify_guard(true, &Probe::Failed("nope".into()))
            .remediation
            .is_empty());
    }

    #[test]
    fn mtu_follows_the_lowest_metric_default_route_that_is_up() {
        let d = crate::tests::tempdir::Dir::new();
        let r = d.path();
        put(r, "proc/net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nwg0\t00000000\t0100000A\t0003\t0\t0\t50\t00000000\nens5\t00000000\t0100000A\t0003\t0\t0\t100\t00000000\neth9\t00000000\t0100000A\t0002\t0\t0\t10\t00000000\nens5\t0000010A\t00000000\t0001\t0\t0\t0\t00FFFFFF\n");
        put(r, "sys/class/net/wg0/mtu", "1420\n");
        put(r, "sys/class/net/ens5/mtu", "1500\n");
        assert_eq!(
            read_mtu(r),
            Mtu {
                interface: "wg0".into(),
                mtu: Some(1420)
            }
        );
        // an unreadable MTU file is None, not a guess
        put(r, "proc/net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\nlo2\t00000000\t00000000\t0001\t0\t0\t1\t00000000\n");
        assert_eq!(
            read_mtu(r),
            Mtu {
                interface: "lo2".into(),
                mtu: None
            }
        );
        // a name that is not a plain file name is dropped, never joined into a path
        put(r, "proc/net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\n../../x\t00000000\t00000000\t0001\t0\t0\t1\t00000000\n");
        assert_eq!(
            read_mtu(r),
            Mtu {
                interface: String::new(),
                mtu: None
            }
        );
    }
}
